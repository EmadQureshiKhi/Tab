/**
 * The transaction pipeline: simulate, fee, sign, broadcast once, poll by hash.
 *
 * 1. Read the signer's account number and sequence (EVM-style accounts included).
 * 2. Build the body, and auth info carrying the public key under the type URL
 *    of the signer's key style (`/cosmos.crypto.secp256k1.PubKey` or
 *    `/ethermint.crypto.v1.ethsecp256k1.PubKey`); simulate with an empty
 *    signature.
 * 3. Fee: `max(ceil(gas * adjustment * live minimum gas price), 10,000 umec)`,
 *    with the fee granter when one sponsors it. Both the gas and the price are
 *    the node's word, so a fee above a ceiling is refused before anything is
 *    signed: {@link MAX_SIGNED_FEE_UMEC}, unless the call names its own.
 * 4. Sign (SHA-256 or Keccak-256 of the sign bytes, by key style) and compute
 *    the hash from the final bytes before sending anything.
 * 5. Broadcast once with `broadcast_tx_sync`. A refusal at CheckTx means nothing
 *    entered the mempool; only a sequence mismatch there is retried, for an
 *    in-process key, about one block later with the sequence read again (a
 *    wallet is never re-prompted on its own). If the broadcast call itself fails, the outcome is
 *    unknown and the transaction is looked up by its hash; it is never sent
 *    again blindly. The same call made twice before the first is in a block
 *    gives the very same bytes, which the chain takes once: the second is
 *    refused as `ALREADY_SENT`, never answered as a send of its own.
 * 6. Poll `tx` by hash until it is in a block or the timeout passes.
 *
 * Every step returns a `Result`; `execute` (for the generated clients) alone throws.
 */

import type { StdFee } from "@cosmjs/amino";
import { wasmTypes } from "@cosmjs/cosmwasm-stargate";
import { makeAuthInfoBytes, makeSignDoc, Registry, type EncodeObject } from "@cosmjs/proto-signing";
import { defaultRegistryTypes } from "@cosmjs/stargate";
import { MsgExecuteContract } from "cosmjs-types/cosmwasm/wasm/v1/tx";
import { AllowedMsgAllowance, BasicAllowance } from "cosmjs-types/cosmos/feegrant/v1beta1/feegrant";
import {
  AcceptedMessageKeysFilter,
  AcceptedMessagesFilter,
  AllowAllMessagesFilter,
  CombinedLimit,
  ContractExecutionAuthorization,
  MaxCallsLimit,
  MaxFundsLimit,
} from "cosmjs-types/cosmwasm/wasm/v1/authz";
import { causeOf, err, fromBech32, isMeAddress, ok, type Result, type TabError } from "@tabai/shared";

import { pubkeyAny } from "../accounts.js";
import { failedTxError, jsonBytes, type ChainTx, type MeChainClient } from "../client.js";
import type { ISigningCosmWasmClient } from "../contract-client.js";
import { CHAIN_ERROR, ChainError, chainFail, chainTabError, invalidInput } from "../errors.js";
import { sleep } from "../retry.js";
import { classifyTxFailure } from "./classify.js";
import { DEFAULT_GAS_ADJUSTMENT_PERCENT, MAX_GAS, feeFor, type MeFee } from "./fee.js";
import { normaliseFunds, txHashOf, txRawBytes, type CoinInput } from "./raw.js";
import { MAX_SIGNED_FEE_UMEC } from "./signed-parts.js";
import type { MeTxSigner } from "./signer.js";

/**
 * The registry every transaction is built from: the SDK modules (authz
 * included), wasm, the fee allowance types, and wasm's contract execution
 * authorization with its limits and filters (delegated settlement).
 */
export function meRegistry(): Registry {
  const registry = new Registry([...defaultRegistryTypes, ...wasmTypes]);
  registry.register("/cosmos.feegrant.v1beta1.BasicAllowance", BasicAllowance);
  registry.register("/cosmos.feegrant.v1beta1.AllowedMsgAllowance", AllowedMsgAllowance);
  registry.register("/cosmwasm.wasm.v1.ContractExecutionAuthorization", ContractExecutionAuthorization);
  registry.register("/cosmwasm.wasm.v1.MaxCallsLimit", MaxCallsLimit);
  registry.register("/cosmwasm.wasm.v1.MaxFundsLimit", MaxFundsLimit);
  registry.register("/cosmwasm.wasm.v1.CombinedLimit", CombinedLimit);
  registry.register("/cosmwasm.wasm.v1.AcceptedMessageKeysFilter", AcceptedMessageKeysFilter);
  registry.register("/cosmwasm.wasm.v1.AcceptedMessagesFilter", AcceptedMessagesFilter);
  registry.register("/cosmwasm.wasm.v1.AllowAllMessagesFilter", AllowAllMessagesFilter);
  return registry;
}

/** Whether `address` is a contract's: its bech32 data is 32 bytes, an account's 20. */
export function isContractAddress(address: string): boolean {
  return fromBech32(address)?.bytes.length === 32;
}

/**
 * The first contract a plain bank send (`MsgSend` or `MsgMultiSend`) in
 * `messages` would pay, if any. A contract takes coins as the funds of one of
 * its own messages; a plain send to one belongs to nothing it tracks and no
 * message returns it, so this client never builds one.
 */
export function plainSendToContract(messages: readonly EncodeObject[]): string | undefined {
  for (const message of messages) {
    const value = message.value as Record<string, unknown> | undefined;
    if (message.typeUrl === "/cosmos.bank.v1beta1.MsgSend") {
      const to = value?.["toAddress"];
      if (typeof to === "string" && isContractAddress(to)) return to;
    } else if (message.typeUrl === "/cosmos.bank.v1beta1.MsgMultiSend") {
      const outputs = value?.["outputs"];
      if (!Array.isArray(outputs)) continue;
      for (const output of outputs as { address?: unknown }[]) {
        if (typeof output?.address === "string" && isContractAddress(output.address)) return output.address;
      }
    }
  }
  return undefined;
}

/** Options for one transaction. */
export interface SendOptions {
  readonly memo?: string;
  /**
   * The fee granter. `undefined` uses the client's default granter; `null`
   * means the signer pays even when the client has a default granter.
   */
  readonly feeGranter?: string | null;
  /** Percent of simulated gas to allow. Default 130. */
  readonly gasAdjustmentPercent?: number;
  /** A fixed fee instead of simulating; still refused below the floor. It is the caller's own figure, so no ceiling applies. */
  readonly fee?: StdFee;
  /** The most the fee may come to, in base units of the fee denom. Default {@link MAX_SIGNED_FEE_UMEC}, 0.01 MEC. */
  readonly maxFee?: bigint;
  /**
   * Called with the hash (and the sequence it is signed at) once it is known,
   * before broadcasting, so a caller can record it. It is awaited, and nothing
   * is broadcast when it throws or rejects: a transaction whose record could
   * not be written is one a restart would send again. A sequence retry signs
   * again, so it is called again: the last hash is the one that was sent.
   */
  readonly onHash?: (hash: string, sequence: number) => void | Promise<void>;
  /**
   * Sign at exactly this account sequence, or not at all: when the account is
   * at another one the send is refused as `SEQUENCE_MISMATCH` before anything
   * is signed, and it is never tried again at a later sequence. The chain
   * takes one transaction per sequence, so a transaction whose fate is unknown
   * can be sent again at its own sequence and at most one of the two lands.
   */
  readonly atSequence?: number;
}

/** A transaction that landed and succeeded. */
export interface TxOutcome extends ChainTx {
  readonly code: 0;
  /** The fee the transaction offered. */
  readonly fee: MeFee;
  readonly signer: string;
}

export interface MeSigningClientOptions {
  /** Granter applied to every transaction unless `feeGranter: null` is passed. */
  readonly feeGranter?: string;
  readonly gasAdjustmentPercent?: number;
  /** Delay between lookups by hash. Default 2.5 s (ME blocks take about 5 s). */
  readonly pollIntervalMs?: number;
  /** How long to look a transaction up before reporting a timeout. Default 120 s. */
  readonly pollTimeoutMs?: number;
  /**
   * Fresh attempts after a CheckTx sequence mismatch, for in-process keys only
   * (a wallet signer is never re-prompted on its own). Default 2.
   */
  readonly sequenceRetries?: number;
  /**
   * Wait before re-reading the sequence, so a transaction from the same key
   * still in the mempool can land first. Default 5.5 s, about one ME block.
   */
  readonly sequenceRetryDelayMs?: number;
  readonly registry?: Registry;
  /**
   * Asked with each transaction's final fee and the sequence it will be
   * signed at, after the fee is known and before anything is signed; an error
   * stops the send there, so nothing is signed or broadcast. A daily fee
   * budget (`DailyFeeBudget.guard`) plugs in here.
   */
  readonly feeGuard?: (fee: MeFee, sequence: number) => Promise<Result<void>>;
}

/** A transaction given to the network and not yet looked for in a block. */
export interface SubmittedTx {
  readonly hash: string;
  /** The fee the transaction offered. */
  readonly fee: MeFee;
  /** Why the node's answer to the broadcast never arrived, when it did not: the network may or may not have the transaction. */
  readonly unanswered?: string;
  /** Set when the node already had these very bytes: they were sent before this call, by another client over the same key. */
  readonly repeat?: true;
}

/** How a node answers `broadcast_tx_sync` for bytes it was given before. */
const ALREADY_KNOWN = /already exists in cache/i;

/** How long a transaction is looked for in a block, unless told otherwise. */
const POLL_TIMEOUT_MS = 120_000;

interface Prepared {
  readonly txBytes: Uint8Array;
  readonly hash: string;
  readonly sequence: number;
  readonly fee: MeFee;
}

/** A `MsgExecuteContract` for one JSON message. */
export function executeMessage(sender: string, contract: string, msg: unknown, funds: { denom: string; amount: string }[]): EncodeObject {
  return {
    typeUrl: "/cosmwasm.wasm.v1.MsgExecuteContract",
    value: MsgExecuteContract.fromPartial({ sender, contract, msg: jsonBytes(msg), funds }),
  };
}

/** The signing client for one signer. */
export class MeSigningClient implements ISigningCosmWasmClient {
  readonly chain: MeChainClient;
  readonly signer: MeTxSigner;
  readonly #registry: Registry;
  readonly #options: MeSigningClientOptions;
  /** What this client gave the network and may still see in a block: when, by hash. */
  readonly #onItsWay = new Map<string, number>();

  constructor(chain: MeChainClient, signer: MeTxSigner, options: MeSigningClientOptions = {}) {
    this.chain = chain;
    this.signer = signer;
    this.#registry = options.registry ?? meRegistry();
    this.#options = options;
  }

  get address(): string {
    return this.signer.address;
  }

  get registry(): Registry {
    return this.#registry;
  }

  queryContractSmart(contractAddress: string, query: unknown): Promise<any> {
    return this.chain.queryContractSmart(contractAddress, query);
  }

  /** Sends one `MsgExecuteContract` and waits for it. */
  async executeContract(
    contract: string,
    msg: unknown,
    funds: readonly CoinInput[] = [],
    options: SendOptions = {},
  ): Promise<Result<TxOutcome>> {
    if (!isMeAddress(contract)) return invalidInput(`${contract} is not a me1 contract address`);
    const coins = normaliseFunds(funds);
    if (!coins.ok) return coins;
    return this.send([executeMessage(this.address, contract, msg, coins.value)], options);
  }

  /**
   * The generated clients' `execute`. `fee` is `"auto"` (simulate with the
   * default adjustment), a number (a gas multiplier such as 1.5), or a fixed
   * fee; the floor and the client's granter apply in every case. Throws a
   * `ChainError` on failure.
   */
  async execute(
    sender: string,
    contractAddress: string,
    msg: unknown,
    fee: number | StdFee | "auto" = "auto",
    memo?: string,
    funds?: readonly CoinInput[],
  ): Promise<TxOutcome> {
    if (sender !== this.address) {
      throw new ChainError(chainTabError("VALIDATION", CHAIN_ERROR.invalidInput, `this client signs for ${this.address}, not ${sender}`));
    }
    const options: SendOptions =
      fee === "auto"
        ? {}
        : typeof fee === "number"
          ? { gasAdjustmentPercent: Math.round(fee * 100) }
          : { fee };
    const outcome = await this.executeContract(contractAddress, msg, funds ?? [], { ...options, ...(memo === undefined ? {} : { memo }) });
    if (!outcome.ok) throw new ChainError(outcome.error);
    return outcome.value;
  }

  /** Simulates `messages` and returns the gas they would use. */
  async simulate(messages: readonly EncodeObject[], memo = "", feeGranter?: string): Promise<Result<bigint>> {
    const account = await this.#account();
    if (!account.ok) return account;
    const body = this.#registry.encodeTxBody({ messages: [...messages], memo });
    const authInfo = makeAuthInfoBytes(
      [{ pubkey: pubkeyAny(this.signer.kind, this.signer.pubkey), sequence: account.value.sequence }],
      [],
      0,
      feeGranter,
      undefined,
    );
    return this.chain.simulate(txRawBytes(body, authInfo, [new Uint8Array()]));
  }

  /** The whole pipeline for `messages`: {@link submit}, then the wait for a block. */
  async send(messages: readonly EncodeObject[], options: SendOptions = {}): Promise<Result<TxOutcome>> {
    const submitted = await this.submit(messages, options);
    if (!submitted.ok) return submitted;
    const landed = await this.#poll(submitted.value);
    // Its caller was told that nobody knows, so the same call again is the same transaction again, not a second one.
    if (!landed.ok && landed.error.code === CHAIN_ERROR.txTimeout) this.#onItsWay.delete(submitted.value.hash);
    return landed;
  }

  /**
   * The pipeline up to the broadcast, for a caller that follows the
   * transaction by its hash itself. A success means the network was given the
   * transaction once: it is found by its hash, never sent again. The same call
   * while that one is on its way is `ALREADY_SENT`; to send two alike, wait for
   * the first one's block or give the second a memo of its own.
   */
  async submit(messages: readonly EncodeObject[], options: SendOptions = {}): Promise<Result<SubmittedTx>> {
    if (messages.length === 0) return invalidInput("a transaction needs at least one message");
    const stray = plainSendToContract(messages);
    if (stray !== undefined) {
      return invalidInput(
        `a plain bank send to the contract ${stray} would be stranded: a contract takes coins as the funds of one of its messages, and nothing returns coins sent any other way`,
      );
    }
    const granter = options.feeGranter === null ? undefined : (options.feeGranter ?? this.#options.feeGranter);
    if (granter !== undefined && !isMeAddress(granter)) return invalidInput(`fee granter ${granter} is not a me1 address`);
    const retries = this.signer.interactive === true || options.atSequence !== undefined ? 0 : Math.max(0, this.#options.sequenceRetries ?? 2);
    let last: Result<SubmittedTx> | undefined;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      if (attempt > 0) await sleep(this.#options.sequenceRetryDelayMs ?? 5_500);
      const prepared = await this.#prepare(messages, options.memo ?? "", granter, options);
      if (!prepared.ok) return prepared;
      const { hash, sequence } = prepared.value;
      // A caller that names the sequence means the same transaction again, and at most one of the two can land.
      if (options.atSequence === undefined && this.#isOnItsWay(hash)) {
        return chainFail("CONFLICT", CHAIN_ERROR.alreadySent, `nothing was sent: this is the same transaction as ${hash}, sent before; look that one up, and to send a second one alike wait for its block or give this one a memo of its own`, {
          details: { txHash: hash },
        });
      }
      this.#onItsWay.set(hash, Date.now());
      try {
        await options.onHash?.(hash, sequence);
      } catch (error) {
        this.#onItsWay.delete(hash);
        return chainFail("UNAVAILABLE", CHAIN_ERROR.hashNotRecorded, `nothing was sent: the hash ${hash} could not be recorded first (${causeOf(error).message})`);
      }
      last = await this.#broadcastOnce(prepared.value);
      if (last.ok) return last;
      this.#onItsWay.delete(hash);
      if (last.error.code !== CHAIN_ERROR.sequenceMismatch) return last;
    }
    return last ?? invalidInput("no attempt was made");
  }

  /**
   * Whether `hash` was sent so lately that it may still land. After the time a
   * send looks for its transaction it counts as lost, and may be sent again:
   * the bytes are the same, so the chain still takes them once.
   */
  #isOnItsWay(hash: string): boolean {
    const since = Date.now() - (this.#options.pollTimeoutMs ?? POLL_TIMEOUT_MS);
    for (const [known, at] of this.#onItsWay) if (at < since) this.#onItsWay.delete(known);
    return this.#onItsWay.has(hash);
  }

  async #account(): Promise<Result<{ accountNumber: number; sequence: number }>> {
    const account = await this.chain.getAccount(this.address);
    if (!account.ok) return account;
    if (account.value === null) {
      return chainFail("NOT_FOUND", CHAIN_ERROR.accountNotFound, `${this.address} has no account on ${this.chain.config.network.chainId} yet; fund it first`);
    }
    return ok({ accountNumber: account.value.accountNumber, sequence: account.value.sequence });
  }

  async #prepare(
    messages: readonly EncodeObject[],
    memo: string,
    granter: string | undefined,
    options: SendOptions,
  ): Promise<Result<Prepared>> {
    const network = this.chain.config.network;
    const ceiling: unknown = options.maxFee ?? MAX_SIGNED_FEE_UMEC;
    // A number that is not one (NaN) compares as below everything, and would switch the ceiling off.
    if (typeof ceiling !== "bigint") return invalidInput(`maxFee must be a bigint of base units, like 2000000n; got ${String(ceiling)}`);
    const account = await this.#account();
    if (!account.ok) return account;
    if (options.atSequence !== undefined && options.atSequence !== account.value.sequence) {
      return chainFail("CHAIN", CHAIN_ERROR.sequenceMismatch, `nothing was sent: ${this.address} is at sequence ${account.value.sequence}, not ${options.atSequence}`, {
        details: { stage: "sign", expected: options.atSequence, sequence: account.value.sequence },
      });
    }
    const pubkey = pubkeyAny(this.signer.kind, this.signer.pubkey);
    let body: Uint8Array;
    try {
      body = this.#registry.encodeTxBody({ messages: [...messages], memo });
    } catch (error) {
      return invalidInput(`the messages could not be serialised: ${causeOf(error).message}`);
    }

    let fee: MeFee;
    if (options.fee !== undefined) {
      const fixed = fixedFee(options.fee, network.feeDenom, network.minFee, granter);
      if (!fixed.ok) return fixed;
      fee = fixed.value;
    } else {
      const simulationAuth = makeAuthInfoBytes([{ pubkey, sequence: account.value.sequence }], [], 0, granter, undefined);
      const gas = await this.chain.simulate(txRawBytes(body, simulationAuth, [new Uint8Array()]));
      if (!gas.ok) return gas;
      const computed = feeFor({
        gasUsed: gas.value,
        price: await this.chain.minGasPrice(),
        floor: network.minFee,
        gasAdjustmentPercent: options.gasAdjustmentPercent ?? this.#options.gasAdjustmentPercent ?? DEFAULT_GAS_ADJUSTMENT_PERCENT,
        granter,
      });
      if (!computed.ok) return computed;
      fee = computed.value;
      if (fee.amount > ceiling) {
        return chainFail("UPSTREAM", CHAIN_ERROR.feeTooHigh, `nothing was signed: by the node's figures (${gas.value} gas, and its gas price) the fee is ${fee.amount} ${fee.denom}, above the ceiling of ${ceiling}; use another node, or pass a higher maxFee`, {
          details: { fee: fee.amount.toString(10), maxFee: ceiling.toString(10), denom: fee.denom },
        });
      }
    }

    if (this.#options.feeGuard !== undefined) {
      const allowed = await this.#options.feeGuard(fee, account.value.sequence);
      if (!allowed.ok) return allowed;
    }

    const authInfo = makeAuthInfoBytes(
      [{ pubkey, sequence: account.value.sequence }],
      [{ denom: fee.denom, amount: fee.amount.toString(10) }],
      Number(fee.gasLimit),
      fee.granter,
      undefined,
    );
    const signDoc = makeSignDoc(body, authInfo, network.chainId, account.value.accountNumber);
    const signed = await this.signer.signDirect(signDoc);
    if (!signed.ok) return signed;
    if (signed.value.signature.length !== 64) {
      return chainFail("UNAVAILABLE", CHAIN_ERROR.signerFailed, `the signer returned a ${signed.value.signature.length}-byte signature, not 64`);
    }
    const txBytes = txRawBytes(signed.value.signed.bodyBytes, signed.value.signed.authInfoBytes, [signed.value.signature]);
    return ok({ txBytes, hash: txHashOf(txBytes), sequence: account.value.sequence, fee });
  }

  async #broadcastOnce({ txBytes, hash, fee }: Prepared): Promise<Result<SubmittedTx>> {
    try {
      const response = await this.chain.comet.broadcastTxSync({ tx: txBytes });
      if (response.code !== 0) {
        return err(classifyTxFailure({ code: response.code, codespace: response.codespace, log: response.log, stage: "check", hash }));
      }
      return ok({ hash, fee });
    } catch (error) {
      // The node may or may not have the transaction. Look it up; never resend.
      const { message } = causeOf(error);
      return ok({ hash, fee, unanswered: message, ...(ALREADY_KNOWN.test(message) ? { repeat: true as const } : {}) });
    }
  }

  async #poll({ hash, fee, unanswered }: SubmittedTx): Promise<Result<TxOutcome>> {
    const interval = this.#options.pollIntervalMs ?? 2_500;
    const deadline = Date.now() + (this.#options.pollTimeoutMs ?? POLL_TIMEOUT_MS);
    let lastRead: TabError | undefined;
    for (;;) {
      const found = await this.chain.getTx(hash);
      if (found.ok && found.value !== null) {
        if (found.value.code !== 0) return err(failedTxError(found.value));
        return ok({ ...found.value, code: 0, fee, signer: this.address });
      }
      if (!found.ok) lastRead = found.error;
      if (Date.now() >= deadline) break;
      await sleep(interval);
    }
    return chainFail(
      "UPSTREAM",
      CHAIN_ERROR.txTimeout,
      unanswered === undefined
        ? `transaction ${hash} was accepted but not seen in a block in time; look it up later, do not send it again`
        : `the broadcast of ${hash} failed (${unanswered}) and it was not seen in a block; look it up later before sending again`,
      {
        details: {
          txHash: hash,
          broadcast: unanswered === undefined ? "accepted" : "unknown",
          ...(lastRead === undefined ? {} : { lastReadError: lastRead.message.slice(0, 200) }),
        },
      },
    );
  }
}

function fixedFee(fee: StdFee, denom: string, floor: bigint, granter: string | undefined): Result<MeFee> {
  const coin = fee.amount.find((candidate) => candidate.denom === denom);
  if (fee.amount.length !== 1 || coin === undefined || !/^[0-9]+$/.test(coin.amount)) {
    return invalidInput(`a fixed fee must be one coin in ${denom}`);
  }
  const amount = BigInt(coin.amount);
  if (amount < floor) return invalidInput(`a fee of ${amount} ${denom} is below the chain's floor of ${floor}`);
  if (!/^[1-9][0-9]*$/.test(fee.gas)) return invalidInput("a fixed fee needs a positive gas limit");
  const gasLimit = BigInt(fee.gas);
  if (gasLimit > MAX_GAS) return invalidInput(`a gas limit of ${gasLimit} is beyond any block`);
  const effectiveGranter = fee.granter ?? granter;
  return ok({
    gasLimit,
    amount,
    denom,
    ...(effectiveGranter === undefined ? {} : { granter: effectiveGranter }),
    std: { ...fee, ...(effectiveGranter === undefined ? {} : { granter: effectiveGranter }) },
  });
}
