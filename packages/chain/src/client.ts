/**
 * Reads from ME Network: contract queries, accounts, balances, transactions
 * and the node's minimum gas price.
 *
 * Every read is retried on transport failures (`retry.ts`) and returns a
 * `Result`. `queryContractSmart` alone throws, because the generated contract
 * clients are written against that cosmjs shape.
 *
 * RPC calls stay within what a browser proxy for mainnet forwards: `status`,
 * `abci_query`, `tx`, `tx_search` and `broadcast_tx_sync`.
 */

import { toUtf8, fromHex, toHex } from "@cosmjs/encoding";
import { CosmWasmClient } from "@cosmjs/cosmwasm-stargate";
import { QueryClient, type Account } from "@cosmjs/stargate";
import { Comet1Client, Comet38Client, HttpClient, Tendermint37Client, type CometClient } from "@cosmjs/tendermint-rpc";
import { BinaryWriter } from "cosmjs-types/binary";
import { SimulateResponse } from "cosmjs-types/cosmos/tx/v1beta1/service";
import { QueryBalanceResponse } from "cosmjs-types/cosmos/bank/v1beta1/query";
import { causeOf, isMeAddress, ok, type Result, type TabError } from "@tabai/shared";

import { meAccountParser } from "./accounts.js";
import { CHAIN_ERROR, ChainError, chainFail, invalidInput, readFailed } from "./errors.js";
import type { ICosmWasmClient } from "./contract-client.js";
import type { MeChainConfig } from "./networks.js";
import { rawReaderAtHeight, smartQueryAtHeight } from "./raw-state.js";
import { restGet } from "./rest.js";
import { sleep, withReadRetry, type RetryOptions } from "./retry.js";
import { classifyTxFailure } from "./tx/classify.js";
import { parseGasPrice, publishedGasPrice, type GasPrice } from "./tx/fee.js";

/** A chain event as cosmjs and CometBFT report it. */
export interface RawEvent {
  readonly type: string;
  readonly attributes: readonly { readonly key: string; readonly value: string }[];
}

/** A transaction as found on chain, whatever its outcome. */
export interface ChainTx {
  /** 64 upper-case hex digits. */
  readonly hash: string;
  readonly height: number;
  /** 0 on success. */
  readonly code: number;
  readonly codespace: string;
  readonly log: string;
  readonly gasWanted: bigint;
  readonly gasUsed: bigint;
  readonly events: readonly RawEvent[];
  /** The raw transaction bytes. */
  readonly tx: Uint8Array;
}

export interface MeChainClientOptions {
  readonly retry?: RetryOptions;
  /** How long a live gas price read is reused. Default five minutes. */
  readonly gasPriceTtlMs?: number;
  /** Refuse a node whose chain id is not the configured network's. Default true. */
  readonly checkChainId?: boolean;
  /**
   * How long one call to the node's RPC may take. Default 20 seconds. Without
   * a limit, a connection that hangs would hold up whatever waits its turn
   * behind it for minutes.
   */
  readonly rpcTimeoutMs?: number;
}

const TX_HASH = /^[0-9A-Fa-f]{64}$/;

/**
 * A CometBFT client for the version the node runs, and the chain it serves.
 * cosmjs's `connectComet` reads the same status and keeps it to itself, so it
 * would have to be asked for twice.
 */
async function cometAt(rpcUrl: string, timeoutMs: number): Promise<{ readonly comet: CometClient; readonly chainId: string }> {
  const http = /^https?:/i.test(rpcUrl) ? new HttpClient(rpcUrl, timeoutMs) : undefined;
  const first = http === undefined ? await Tendermint37Client.connect(rpcUrl) : Tendermint37Client.create(http);
  const { version, network: chainId } = (await first.status()).nodeInfo;
  const Client = version.startsWith("0.38.") ? Comet38Client : version.startsWith("1.") ? Comet1Client : undefined;
  if (Client === undefined) return { comet: first, chainId };
  if (http !== undefined) return { comet: Client.create(http), chainId };
  first.disconnect();
  return { comet: await Client.connect(rpcUrl), chainId };
}

/** The connected read client. */
export class MeChainClient implements ICosmWasmClient {
  readonly config: MeChainConfig;
  readonly #comet: CometClient;
  readonly #cosmwasm: CosmWasmClient;
  readonly #query: QueryClient;
  readonly #retry: RetryOptions;
  readonly #gasPriceTtlMs: number;
  #gasPrice: { readonly value: GasPrice; readonly at: number } | undefined;

  private constructor(config: MeChainConfig, comet: CometClient, options: MeChainClientOptions) {
    this.config = config;
    this.#comet = comet;
    this.#cosmwasm = CosmWasmClient.create(comet, { accountParser: meAccountParser });
    this.#query = new QueryClient(comet);
    this.#retry = options.retry ?? {};
    this.#gasPriceTtlMs = options.gasPriceTtlMs ?? 300_000;
  }

  /** Connects to the configured RPC and, unless told otherwise, checks it serves the configured chain. */
  static async connect(config: MeChainConfig, options: MeChainClientOptions = {}): Promise<Result<MeChainClient>> {
    try {
      const { comet, chainId } = await withReadRetry(() => cometAt(config.rpcUrl, options.rpcTimeoutMs ?? 20_000), options.retry);
      return MeChainClient.#checked(config, comet, chainId, options);
    } catch (error) {
      return readFailed(`the RPC at ${config.rpcUrl}`, error);
    }
  }

  /**
   * A client over a CometBFT client the caller made (a websocket client, a
   * client with custom transport, a test double). Checks the chain id the same way.
   */
  static async fromComet(config: MeChainConfig, comet: CometClient, options: MeChainClientOptions = {}): Promise<Result<MeChainClient>> {
    if (options.checkChainId === false) return ok(new MeChainClient(config, comet, options));
    try {
      const status = await withReadRetry(() => comet.status(), options.retry);
      return MeChainClient.#checked(config, comet, status.nodeInfo.network, options);
    } catch (error) {
      comet.disconnect();
      return readFailed(`the status of ${config.rpcUrl}`, error);
    }
  }

  /** The client, once the node has said which chain it serves. */
  static #checked(config: MeChainConfig, comet: CometClient, chainId: string, options: MeChainClientOptions): Result<MeChainClient> {
    if (options.checkChainId !== false && chainId !== config.network.chainId) {
      comet.disconnect();
      return invalidInput(`the RPC at ${config.rpcUrl} serves ${chainId}, not ${config.network.chainId}`);
    }
    return ok(new MeChainClient(config, comet, options));
  }

  /** The underlying CometBFT client, for the transaction pipeline. */
  get comet(): CometClient {
    return this.#comet;
  }

  disconnect(): void {
    this.#comet.disconnect();
  }

  #read<T>(read: () => Promise<T>): Promise<T> {
    return withReadRetry(read, this.#retry);
  }

  /** A smart query answered as parsed JSON. Throws a `ChainError` (the generated clients' contract). */
  async queryContractSmart(contractAddress: string, query: unknown): Promise<any> {
    const answer = await this.smartQuery<unknown>(contractAddress, query);
    if (!answer.ok) throw new ChainError(answer.error);
    return answer.value;
  }

  /**
   * A smart query as a `Result`, never retried once the node has answered:
   * - the contract ran and refused (`... : query wasm contract failed`):
   *   `CHAIN`/`CONTRACT_ERROR`, with the contract's own text in `details.contractMessage`;
   * - no contract at that address (`no such contract`): `NOT_FOUND`/`CONTRACT_NOT_FOUND`;
   * - any other node answer: `UPSTREAM`/`QUERY_FAILED`.
   * The texts are wasmd 0.43's, checked live on testnet.
   */
  async smartQuery<T>(contractAddress: string, query: unknown): Promise<Result<T>> {
    if (!isMeAddress(contractAddress)) return invalidInput(`${contractAddress} is not a me1 contract address`);
    try {
      return ok((await this.#read(() => this.#cosmwasm.queryContractSmart(contractAddress, query as Record<string, unknown>))) as T);
    } catch (error) {
      const text = causeOf(error).message;
      const answered = /^Query failed with \((\d+)\): ([\s\S]*)$/.exec(text);
      if (answered === null) return readFailed(`a query of ${contractAddress}`, error);
      const log = answered[2] ?? "";
      const details = { contract: contractAddress, code: Number(answered[1]) };
      const refusal = /^([\s\S]*?): query wasm contract failed/.exec(log);
      if (refusal !== null) {
        const contractMessage = (refusal[1] ?? "").trim();
        return chainFail("CHAIN", CHAIN_ERROR.contractError, `the contract refused the query: ${contractMessage}`, {
          details: { ...details, contractMessage: contractMessage.slice(0, 400) },
        });
      }
      if (/no such contract/.test(log)) {
        return chainFail("NOT_FOUND", CHAIN_ERROR.contractNotFound, `there is no contract at ${contractAddress}`, { details });
      }
      return chainFail("UPSTREAM", CHAIN_ERROR.queryFailed, `the node could not run a query of ${contractAddress}: ${log.slice(0, 300)}`, {
        details,
      });
    }
  }

  /**
   * A smart query of the state at `height`. An RPC address can stand for several
   * nodes, one a block behind another, so reads that have to agree with each
   * other name one height. A node that is not there yet is asked again.
   */
  async smartQueryAt<T>(contractAddress: string, query: unknown, height: number): Promise<Result<T>> {
    for (let attempt = 1; ; attempt += 1) {
      const answer = await smartQueryAtHeight<T>(this.#comet, contractAddress, query, height, this.#retry);
      if (answer.ok || attempt === 6 || !/height in the future/.test(answer.error.message)) return answer;
      await (this.#retry.sleep ?? sleep)(1_000);
    }
  }

  /** The value a contract stores under `key`, or `null` when it holds none. */
  async rawQuery(contractAddress: string, key: Uint8Array): Promise<Result<Uint8Array | null>> {
    // Not cosmjs's own, which first asks the node whether the contract exists.
    return rawReaderAtHeight(this.#comet, undefined, this.#retry).rawQuery(contractAddress, key);
  }

  /** The account, or `null` when it has never received funds. Reads EVM-style accounts too. */
  async getAccount(address: string): Promise<Result<Account | null>> {
    if (!isMeAddress(address)) return invalidInput(`${address} is not a me1 address`);
    try {
      return ok(await this.#read(() => this.#cosmwasm.getAccount(address)));
    } catch (error) {
      return readFailed(`the account ${address}`, error);
    }
  }

  /** The bank balance of one denom, in base units. */
  async getBalance(address: string, denom: string): Promise<Result<bigint>> {
    if (!isMeAddress(address)) return invalidInput(`${address} is not a me1 address`);
    const request = new BinaryWriter().uint32(10).string(address).uint32(18).string(denom).finish();
    try {
      const response = await this.#read(() => this.#query.queryAbci("/cosmos.bank.v1beta1.Query/Balance", request));
      return ok(BigInt(QueryBalanceResponse.decode(response.value).balance?.amount ?? "0"));
    } catch (error) {
      return readFailed(`the ${denom} balance of ${address}`, error);
    }
  }

  async getHeight(): Promise<Result<number>> {
    try {
      return ok((await this.#read(() => this.#comet.status())).syncInfo.latestBlockHeight);
    } catch (error) {
      return readFailed("the latest height", error);
    }
  }

  /** A transaction by hash, or `null` while it is not in a block. */
  async getTx(hash: string): Promise<Result<ChainTx | null>> {
    if (!TX_HASH.test(hash)) return invalidInput("a transaction hash is 64 hexadecimal digits");
    try {
      const found = await this.#comet.tx({ hash: fromHex(hash) });
      return ok(chainTxOf(found));
    } catch (error) {
      const text = causeOf(error).message;
      if (/not found/i.test(text)) return ok(null);
      try {
        const found = await this.#read(() => this.#comet.tx({ hash: fromHex(hash) }));
        return ok(chainTxOf(found));
      } catch (retried) {
        if (/not found/i.test(causeOf(retried).message)) return ok(null);
        return readFailed(`transaction ${hash}`, retried);
      }
    }
  }

  /**
   * Transactions matching a CometBFT event query, oldest first. Keep queries
   * narrow (an exact attribute match, or a height range): broad searches time
   * out on ME's nodes.
   */
  async searchTxs(query: string, options: { readonly page?: number; readonly perPage?: number } = {}): Promise<Result<readonly ChainTx[]>> {
    try {
      const found = await this.#read(() =>
        this.#comet.txSearch({ query, page: options.page ?? 1, per_page: options.perPage ?? 30, order_by: "asc" }),
      );
      return ok(found.txs.map(chainTxOf));
    } catch (error) {
      return readFailed(`transactions matching ${query}`, error);
    }
  }

  /**
   * The node's minimum gas price, read live from REST and reused for a few
   * minutes; the network's published price if the live read fails.
   */
  async minGasPrice(): Promise<GasPrice> {
    const now = Date.now();
    if (this.#gasPrice !== undefined && now - this.#gasPrice.at < this.#gasPriceTtlMs) return this.#gasPrice.value;
    let price = publishedGasPrice(this.config.network);
    try {
      const answer = await restGet(this.config, "/cosmos/base/node/v1beta1/config", { retry: this.#retry });
      const raw = (answer.body as { minimum_gas_price?: unknown } | null)?.minimum_gas_price;
      if (answer.status === 200 && typeof raw === "string") {
        const parsed = parseGasPrice(raw);
        if (parsed.ok && parsed.value.denom === this.config.network.feeDenom) price = parsed.value;
      }
    } catch {
      // The published price stands; the fee floor dominates at today's gas anyway.
    }
    this.#gasPrice = { value: price, at: now };
    return price;
  }

  /** Gas a transaction would use, from its bytes with an empty signature. */
  async simulate(txBytes: Uint8Array): Promise<Result<bigint>> {
    const request = new BinaryWriter().uint32(18).bytes(txBytes).finish();
    try {
      const response = await this.#read(() => this.#query.queryAbci("/cosmos.tx.v1beta1.Service/Simulate", request));
      const gasUsed = SimulateResponse.decode(response.value).gasInfo?.gasUsed;
      if (gasUsed === undefined) {
        return chainFail("UPSTREAM", CHAIN_ERROR.malformedResponse, "the simulation answered without gas information");
      }
      return ok(gasUsed);
    } catch (error) {
      const text = causeOf(error).message;
      const refused = /^Query failed with \((\d+)\): ([\s\S]*)$/.exec(text);
      if (refused !== null) {
        const classified = classifyTxFailure({ code: Number(refused[1]), log: refused[2], stage: "simulate" });
        return { ok: false, error: classified };
      }
      return readFailed("a simulation", error);
    }
  }
}

function chainTxOf(found: {
  readonly hash: Uint8Array;
  readonly height: number;
  readonly tx: Uint8Array;
  readonly result: {
    readonly code: number;
    readonly codespace?: string;
    readonly log?: string;
    readonly events: readonly RawEvent[];
    readonly gasWanted: bigint;
    readonly gasUsed: bigint;
  };
}): ChainTx {
  return {
    hash: toHex(found.hash).toUpperCase(),
    height: found.height,
    code: found.result.code,
    codespace: found.result.codespace ?? "",
    log: found.result.log ?? "",
    gasWanted: found.result.gasWanted,
    gasUsed: found.result.gasUsed,
    events: found.result.events,
    tx: found.tx,
  };
}

/** Builds the `MsgExecuteContract` bytes cosmjs would; exported for the pipeline. */
export const jsonBytes = (value: unknown): Uint8Array => toUtf8(JSON.stringify(value));

/** The `TabError` for a transaction that was found and failed. */
export const failedTxError = (tx: ChainTx): TabError =>
  classifyTxFailure({ code: tx.code, codespace: tx.codespace, log: tx.log, stage: "deliver", hash: tx.hash });
