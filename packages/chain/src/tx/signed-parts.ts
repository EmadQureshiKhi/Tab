/**
 * A transaction a wallet signed but did not send: reading it, checking it
 * against what was asked for, and the bytes and hash to send it with.
 *
 * ME Pass answers `sendAuthSign` with the three parts of a signed transaction
 * (`body_bytes`, `auth_info_bytes`, `signatures`) and sends nothing itself, so
 * the caller assembles `TxRaw` and broadcasts it. Before that, every message in
 * the body is compared with the call the caller asked the wallet to sign: same
 * type, sender, contract and funds, and the same `msg` as parsed JSON (the
 * wallet may reformat it, so whitespace and key order do not count). Anything
 * else is refused, so bytes the person did not mean to send are never sent.
 *
 * The chain id is not in the signed bytes (it is in the sign doc only), so the
 * network is the caller's to choose: the one its wallet signs on.
 */

import { fromUtf8 } from "@cosmjs/encoding";
import { ok, type Result } from "@tabai/shared";
import { MsgExecuteContract } from "cosmjs-types/cosmwasm/wasm/v1/tx";
import { AuthInfo, TxBody, TxRaw } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { SignMode } from "cosmjs-types/cosmos/tx/signing/v1beta1/signing";

import { addressOf, PUBKEY_TYPE_URL, type MeKeyKind } from "../address.js";
import { invalidInput } from "../errors.js";
import { txHashOf, txRawBytes } from "./raw.js";

const EXECUTE_TYPE_URL = "/cosmwasm.wasm.v1.MsgExecuteContract";

/** The three parts of a signed transaction, as a wallet hands them back. */
export interface SignedParts {
  readonly bodyBytes: Uint8Array;
  readonly authInfoBytes: Uint8Array;
  readonly signatures: readonly Uint8Array[];
}

/** One contract call read from a signed body. */
export interface SignedExecute {
  readonly typeUrl: string;
  readonly sender: string;
  readonly contract: string;
  /** The `msg` as the wallet wrote it (UTF-8 text). */
  readonly msgText: string;
  /** The `msg` parsed, or `undefined` when it is not JSON. */
  readonly msg: unknown;
  readonly funds: readonly { readonly denom: string; readonly amount: string }[];
}

/** Everything read from a signed transaction, and the bytes to send. */
export interface SignedTxReading {
  /** `TxRaw` assembled from the parts: what is broadcast. */
  readonly txBytes: Uint8Array;
  /** SHA-256 of `txBytes`, upper-case hex: the hash the chain will show. */
  readonly hash: string;
  readonly messages: readonly SignedExecute[];
  /** Type URLs of messages that are not contract calls (each one makes the check refuse). */
  readonly otherMessages: readonly string[];
  readonly memo: string;
  /** Extension options in the body (none expected). */
  readonly extensionOptions: readonly string[];
  readonly fee: {
    readonly amount: readonly { readonly denom: string; readonly amount: string }[];
    readonly gasLimit: string;
    readonly payer: string;
    readonly granter: string;
  };
  readonly signerCount: number;
  /** The one signer's key: its type URL, style, the address it derives to, and the sequence signed for. */
  readonly signer:
    | {
        readonly typeUrl: string;
        readonly kind: MeKeyKind | undefined;
        readonly address: string | undefined;
        readonly sequence: string;
        readonly signMode: string;
      }
    | undefined;
}

/** The contract call the wallet was asked to sign. */
export interface ExecuteRequest {
  readonly sender: string;
  readonly contract: string;
  readonly msg: unknown;
  readonly funds: readonly { readonly denom: string; readonly amount: string | bigint }[];
}

/** The three parts of a `TxRaw` given as bytes. */
export function signedPartsFromTxRaw(bytes: Uint8Array): Result<SignedParts> {
  try {
    const raw = TxRaw.decode(bytes);
    return ok({ bodyBytes: raw.bodyBytes, authInfoBytes: raw.authInfoBytes, signatures: raw.signatures });
  } catch (error) {
    return invalidInput(`the signed transaction is not a TxRaw: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Reads `PubKey { bytes key = 1; }`. */
function pubkeyKey(value: Uint8Array): Uint8Array | undefined {
  // A one-field message: tag 0x0a, a one-byte length, then the key.
  if (value.length < 2 || value[0] !== 0x0a || value[1] !== value.length - 2) return undefined;
  return value.slice(2);
}

const KIND_OF_TYPE_URL: Readonly<Record<string, MeKeyKind>> = {
  [PUBKEY_TYPE_URL.secp256k1]: "secp256k1",
  [PUBKEY_TYPE_URL.ethsecp256k1]: "ethsecp256k1",
};

const coins = (list: readonly { denom: string; amount: string }[]) => list.map((coin) => ({ denom: coin.denom, amount: coin.amount }));

/** Decodes the parts and assembles `TxRaw`; refuses parts that do not decode. */
export function readSignedTx(parts: SignedParts): Result<SignedTxReading> {
  let body: TxBody;
  let authInfo: AuthInfo;
  try {
    body = TxBody.decode(parts.bodyBytes);
  } catch (error) {
    return invalidInput(`body_bytes is not a transaction body: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    authInfo = AuthInfo.decode(parts.authInfoBytes);
  } catch (error) {
    return invalidInput(`auth_info_bytes is not a transaction's auth info: ${error instanceof Error ? error.message : String(error)}`);
  }
  const messages: SignedExecute[] = [];
  const otherMessages: string[] = [];
  for (const any of body.messages) {
    if (any.typeUrl !== EXECUTE_TYPE_URL) {
      otherMessages.push(any.typeUrl);
      continue;
    }
    let inner: MsgExecuteContract;
    try {
      inner = MsgExecuteContract.decode(any.value);
    } catch (error) {
      return invalidInput(`a contract call in the body does not decode: ${error instanceof Error ? error.message : String(error)}`);
    }
    let msgText: string;
    try {
      msgText = fromUtf8(inner.msg);
    } catch {
      return invalidInput("a contract call's msg is not UTF-8 text");
    }
    let msg: unknown;
    try {
      msg = JSON.parse(msgText) as unknown;
    } catch {
      msg = undefined;
    }
    messages.push({ typeUrl: any.typeUrl, sender: inner.sender, contract: inner.contract, msgText, msg, funds: coins(inner.funds) });
  }
  const info = authInfo.signerInfos[0];
  let signer: SignedTxReading["signer"];
  if (info !== undefined) {
    const typeUrl = info.publicKey?.typeUrl ?? "";
    const kind = KIND_OF_TYPE_URL[typeUrl];
    const key = info.publicKey === undefined ? undefined : pubkeyKey(info.publicKey.value);
    const derived = kind === undefined || key === undefined ? undefined : addressOf(kind, key);
    const mode = info.modeInfo?.single?.mode;
    signer = {
      typeUrl: typeUrl === "" ? "(none)" : typeUrl,
      kind,
      address: derived?.ok === true ? derived.value : undefined,
      sequence: info.sequence.toString(10),
      signMode: mode === undefined ? (info.modeInfo?.multi === undefined ? "(none)" : "multi") : mode === SignMode.SIGN_MODE_DIRECT ? "direct" : String(mode),
    };
  }
  const txBytes = txRawBytes(parts.bodyBytes, parts.authInfoBytes, parts.signatures);
  return ok({
    txBytes,
    hash: txHashOf(txBytes),
    messages,
    otherMessages,
    memo: body.memo,
    extensionOptions: [...body.extensionOptions, ...body.nonCriticalExtensionOptions].map((option) => option.typeUrl),
    fee: {
      amount: coins(authInfo.fee?.amount ?? []),
      gasLimit: (authInfo.fee?.gasLimit ?? 0n).toString(10),
      payer: authInfo.fee?.payer ?? "",
      granter: authInfo.fee?.granter ?? "",
    },
    signerCount: authInfo.signerInfos.length,
    signer,
  });
}

/** Whether two parsed JSON values are the same: objects by key regardless of order, arrays in order. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => sameJson(item, b[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && sameJson(left[key], right[key]));
}

/**
 * The most a transaction may pay in network fees unless its caller says
 * otherwise: 0.01 MEC, about a hundred times what one contract call costs and
 * more than the largest contract upgrade Tab has sent. The fee is someone
 * else's figure: a wallet picks it, or it follows from the gas price a node
 * gives. So it is checked, before a wallet's transaction is sent on and before
 * this package signs one of its own.
 */
export const MAX_SIGNED_FEE_UMEC = 1_000_000n;

/** Why a fee is refused, or `undefined` when it is one to send on: at most {@link MAX_SIGNED_FEE_UMEC}, in umec only. */
function feeProblem(fee: SignedTxReading["fee"]): string | undefined {
  for (const coin of fee.amount) {
    if (coin.denom !== "umec") return `its fee is paid in ${coin.denom}, not umec`;
    if (!/^[0-9]+$/.test(coin.amount) || BigInt(coin.amount) > MAX_SIGNED_FEE_UMEC) return `its fee is ${coin.amount} umec, above the ${MAX_SIGNED_FEE_UMEC.toString(10)} umec a signed call may pay`;
  }
  return undefined;
}

const fundsText = (list: readonly { denom: string; amount: string | bigint }[]): string =>
  list.length === 0 ? "none" : list.map((coin) => `${String(coin.amount)} ${coin.denom}`).join(", ");

function sameFunds(signed: readonly { denom: string; amount: string }[], asked: readonly { denom: string; amount: string | bigint }[]): boolean {
  const key = (list: readonly { denom: string; amount: string | bigint }[]) =>
    list
      .map((coin) => `${coin.denom}:${BigInt(coin.amount).toString(10)}`)
      .sort()
      .join(",");
  try {
    return key(signed) === key(asked);
  } catch {
    return false;
  }
}

/** `value` as JSON carries it, or `undefined` when it cannot be written as JSON (a bigint, a cycle). */
function jsonClone(value: unknown): { readonly value: unknown } | undefined {
  try {
    return { value: JSON.parse(JSON.stringify(value)) as unknown };
  } catch {
    return undefined;
  }
}

/**
 * Every way the signed transaction differs from the one contract call that was
 * asked for, in words; empty when it is exactly that call, signed by its sender.
 */
export function signedExecuteMismatches(reading: SignedTxReading, request: ExecuteRequest, signatures: number): string[] {
  const problems: string[] = [];
  if (reading.otherMessages.length > 0) problems.push(`it carries messages that were not asked for (${reading.otherMessages.join(", ")})`);
  if (reading.messages.length !== 1) problems.push(`it carries ${reading.messages.length} contract calls, not 1`);
  const fee = feeProblem(reading.fee);
  if (fee !== undefined) problems.push(fee);
  if (reading.extensionOptions.length > 0) problems.push(`its body carries extension options (${reading.extensionOptions.join(", ")})`);
  const call = reading.messages[0];
  if (call !== undefined) {
    if (call.sender !== request.sender) problems.push(`the sender is ${call.sender}, not ${request.sender}`);
    if (call.contract !== request.contract) problems.push(`the contract is ${call.contract}, not ${request.contract}`);
    if (!sameFunds(call.funds, request.funds)) problems.push(`the funds are ${fundsText(call.funds)}, not ${fundsText(request.funds)}`);
    if (call.msg === undefined) problems.push("the message is not JSON");
    else {
      const asked = jsonClone(request.msg);
      if (asked === undefined) problems.push("the requested message cannot be written as JSON");
      else if (!sameJson(call.msg, asked.value)) problems.push(`the message is ${JSON.stringify(call.msg)}, not ${JSON.stringify(asked.value)}`);
    }
  }
  if (reading.fee.payer !== "" && reading.fee.payer !== request.sender) problems.push(`its fee is charged to ${reading.fee.payer}, not ${request.sender}`);
  if (reading.signerCount !== 1 || reading.signer === undefined) problems.push(`it names ${reading.signerCount} signers, not 1`);
  else {
    if (reading.signer.kind === undefined) problems.push(`its signer key type ${reading.signer.typeUrl} is not one ME accepts`);
    else if (reading.signer.address === undefined) problems.push("its signer key is not a compressed secp256k1 key");
    else if (reading.signer.address !== request.sender) problems.push(`its signing key belongs to ${reading.signer.address}, not ${request.sender}`);
    if (reading.signer.signMode !== "direct") problems.push(`it is signed in mode ${reading.signer.signMode}, not direct`);
  }
  if (signatures !== 1) problems.push(`it carries ${signatures} signatures, not 1`);
  return problems;
}

/**
 * Reads the parts and checks them against `request`: the reading when the
 * transaction is exactly that call signed by its sender, else an error naming
 * every difference.
 */
export function checkSignedExecute(parts: SignedParts, request: ExecuteRequest): Result<SignedTxReading> {
  const read = readSignedTx(parts);
  if (!read.ok) return read;
  const badSignature = parts.signatures.find((signature) => signature.length !== 64);
  const problems = signedExecuteMismatches(read.value, request, parts.signatures.length);
  if (badSignature !== undefined) problems.push(`a signature is ${badSignature.length} bytes, not 64`);
  if (problems.length > 0) {
    return invalidInput(`the signed transaction is not the call that was asked for: ${problems.join("; ")}`, { problems: problems.join("; "), hash: read.value.hash });
  }
  return read;
}
