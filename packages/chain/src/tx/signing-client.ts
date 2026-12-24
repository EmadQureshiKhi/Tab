/**
 * The transaction pipeline: simulate, fee, sign, broadcast once, poll by hash.
 *
 * 1. Read the signer's account number and sequence (EVM-style accounts included).
 * 2. Build the body, and auth info carrying the public key under the type URL
 *    of the signer's key style (`/cosmos.crypto.secp256k1.PubKey` or
 *    `/ethermint.crypto.v1.ethsecp256k1.PubKey`); simulate with an empty
 *    signature.
 * 3. Fee: `max(ceil(gas * adjustment * live minimum gas price), 10,000 umec)`,
 *    with the fee granter when one sponsors it.
 * 4. Sign (SHA-256 or Keccak-256 of the sign bytes, by key style) and compute
 *    the hash from the final bytes before sending anything.
 * 5. Broadcast once with `broadcast_tx_sync`. A refusal at CheckTx means nothing
 *    entered the mempool; only a sequence mismatch there is retried, for an
 *    in-process key, about one block later with the sequence read again (a
 *    wallet is never re-prompted on its own). If the broadcast call itself fails, the outcome is
 *    unknown and the transaction is looked up by its hash; it is never sent
 *    again blindly.
 * 6. Poll `tx` by hash until it is in a block or the timeout passes.
 *
 * Every step returns a `Result`; `execute` (for the generated clients) alone throws.
 */

import type { StdFee } from "@cosmjs/amino";
import { sha256 } from "@cosmjs/crypto";
import { toHex } from "@cosmjs/encoding";
import { wasmTypes } from "@cosmjs/cosmwasm-stargate";
import { makeAuthInfoBytes, makeSignDoc, Registry, type EncodeObject } from "@cosmjs/proto-signing";
import { defaultRegistryTypes } from "@cosmjs/stargate";
import { BinaryWriter } from "cosmjs-types/binary";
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
import type { MeTxSigner } from "./signer.js";

/**
 * The registry every Tab transaction is built from: the SDK modules (authz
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
 * `messages` would pay, if any. Tab contracts take coins only as the funds of
 * one of their own messages; a plain send to one belongs to nothing it tracks
 * and no message returns it, so this client never builds one.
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

/** A coin as messages carry it: a denom and a decimal amount of base units. */
export interface CoinInput {
  readonly denom: string;
  readonly amount: string | bigint;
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
  /** A fixed fee instead of simulating; still refused below the floor. */
  readonly fee?: StdFee;
  /**
   * Called with the hash (and the sequence it is signed at) once it is known,
   * before broadcasting, so a caller can record it. It is awaited, and nothing
   * is broadcast when it throws or rejects: a transaction whose record could
   * not be written is one a restart would send again.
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

interface Prepared {
  readonly txBytes: Uint8Array;
  readonly hash: string;
  readonly sequence: number;
  readonly fee: MeFee;
}

/** Serialises `TxRaw { bytes body_bytes = 1; bytes auth_info_bytes = 2; repeated bytes signatures = 3; }`. */
export function txRawBytes(bodyBytes: Uint8Array, authInfoBytes: Uint8Array, signatures: readonly Uint8Array[]): Uint8Array {
  const writer = new BinaryWriter().uint32(10).bytes(bodyBytes).uint32(18).bytes(authInfoBytes);
  for (const signature of signatures) writer.uint32(26).bytes(signature);
  return writer.finish();
}

/** The transaction hash CometBFT uses: SHA-256 of the transaction bytes, upper-case hex. */
export const txHashOf = (txBytes: Uint8Array): string => toHex(sha256(txBytes)).toUpperCase();

/** Checks and sorts coins for a message: positive whole amounts, one entry per denom. */
export function normaliseFunds(funds: readonly CoinInput[] | undefined): Result<{ denom: string; amount: string }[]> {
  const out: { denom: string; amount: string }[] = [];
  for (const coin of funds ?? []) {
    const amount = typeof coin.amount === "bigint" ? coin.amount.toString(10) : coin.amount;
    if (!/^[1-9][0-9]*$/.test(amount)) return invalidInput(`a coin amount must be a positive whole number of base units, got ${amount}`);
    if (!/^[a-zA-Z][a-zA-Z0-9/:._-]{2,127}$/.test(coin.denom)) return invalidInput(`${coin.denom} is not a bank denom`);
    if (out.some((existing) => existing.denom === coin.denom)) return invalidInput(`funds name ${coin.denom} twice`);
    out.push({ denom: coin.denom, amount });
  }
  out.sort((a, b) => (a.denom < b.denom ? -1 : a.denom > b.denom ? 1 : 0));
  return ok(out);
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

  /** The whole pipeline for `messages`. */
  async send(messages: readonly EncodeObject[], options: SendOptions = {}): Promise<Result<TxOutcome>> {
    if (messages.length === 0) return invalidInput("a transaction needs at least one message");
    const stray = plainSendToContract(messages);
    if (stray !== undefined) {
      return invalidInput(
        `a plain bank send to the contract ${stray} would be stranded: Tab contracts take coins only as the funds of one of their messages, and none returns coins sent otherwise`,
      );
    }
    const granter = options.feeGranter === null ? undefined : (options.feeGranter ?? this.#options.feeGranter);
    if (granter !== undefined && !isMeAddress(granter)) return invalidInput(`fee granter ${granter} is not a me1 address`);
    const retries = this.signer.interactive === true || options.atSequence !== undefined ? 0 : Math.max(0, this.#options.sequenceRetries ?? 2);
    let last: Result<TxOutcome> | undefined;
    for (let attempt = 0; attempt <= retries; attempt += 1) {
      if (attempt > 0) await sleep(this.#options.sequenceRetryDelayMs ?? 5_500);
      const prepared = await this.#prepare(messages, options.memo ?? "", granter, options);
      if (!prepared.ok) return prepared;
      try {
        await options.onHash?.(prepared.value.hash, prepared.value.sequence);
      } catch (error) {
        return chainFail("UNAVAILABLE", CHAIN_ERROR.hashNotRecorded, `nothing was sent: the hash ${prepared.value.hash} could not be recorded first (${causeOf(error).message})`);
      }
      last = await this.#broadcastOnce(prepared.value);
      if (last.ok || last.error.code !== CHAIN_ERROR.sequenceMismatch || last.error.details?.["stage"] !== "check") return last;
    }
    return last ?? invalidInput("no attempt was made");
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

  async #broadcastOnce(prepared: Prepared): Promise<Result<TxOutcome>> {
    let unknownOutcome: string | undefined;
    try {
      const response = await this.chain.comet.broadcastTxSync({ tx: prepared.txBytes });
      if (response.code !== 0) {
        return err(
          classifyTxFailure({ code: response.code, codespace: response.codespace, log: response.log, stage: "check", hash: prepared.hash }),
        );
      }
    } catch (error) {
      // The node may or may not have the transaction. Look it up; never resend.
      unknownOutcome = causeOf(error).message;
    }
    return this.#poll(prepared, unknownOutcome);
  }

  async #poll(prepared: Prepared, unknownOutcome: string | undefined): Promise<Result<TxOutcome>> {
    const interval = this.#options.pollIntervalMs ?? 2_500;
    const deadline = Date.now() + (this.#options.pollTimeoutMs ?? 120_000);
    let lastRead: TabError | undefined;
    for (;;) {
      const found = await this.chain.getTx(prepared.hash);
      if (found.ok && found.value !== null) {
        if (found.value.code !== 0) return err(failedTxError(found.value));
        return ok({ ...found.value, code: 0, fee: prepared.fee, signer: this.address });
      }
      if (!found.ok) lastRead = found.error;
      if (Date.now() >= deadline) break;
      await sleep(interval);
    }
    return chainFail(
      "UPSTREAM",
      CHAIN_ERROR.txTimeout,
      unknownOutcome === undefined
        ? `transaction ${prepared.hash} was accepted but not seen in a block in time; look it up later, do not send it again`
        : `the broadcast of ${prepared.hash} failed (${unknownOutcome}) and it was not seen in a block; look it up later before sending again`,
      {
        details: {
          txHash: prepared.hash,
          broadcast: unknownOutcome === undefined ? "accepted" : "unknown",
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
