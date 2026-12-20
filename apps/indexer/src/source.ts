/**
 * The indexer's chain seams, and their implementation over `@tabai/chain`.
 *
 * - {@link ChainSource}: the head, bounded per-contract transaction searches,
 *   and block times. Everything the log is written from.
 * - {@link StateReader}: contract state at a height, for the few events that
 *   do not carry what a projection needs (a registration's prices, a queued
 *   change, a round's lines).
 * - {@link CreditChain}: the book's and the bond's answers at a height, for
 *   the credit cross-check.
 *
 * Tests implement the seams with recorded data; nothing in the indexer reaches
 * the network except through them.
 */

import {
  blockTimes,
  contractVersion,
  errorOfThrown,
  latestBlock,
  queryClientAtHeight,
  rawReaderAtHeight,
  searchContractTxs,
  TabBondContractQueryClient,
  TabBookContractQueryClient,
  TabRegistryContractQueryClient,
  TabRoundsContractQueryClient,
  type BlockStamp,
  type MeChainClient,
  type PositionedTx,
  type TabBondContractTypes,
  type TabBookContractTypes,
  type TabRegistryContractTypes,
  type TabRoundsContractTypes,
} from "@tabai/chain";
import { ok, type Result } from "@tabai/shared";

import type { ContractSet } from "./config.js";

type CometClient = MeChainClient["comet"];

export interface ChainSource {
  head(): Promise<Result<BlockStamp>>;
  /** Every transaction (failed ones included) that executed `contract` in `[from, to]`. */
  contractTxs(contract: string, fromHeight: number, toHeight: number): Promise<Result<readonly PositionedTx[]>>;
  blockTimes(minHeight: number, maxHeight: number): Promise<Result<ReadonlyMap<number, number>>>;
}

/** Contract state at `height`; `undefined` reads the latest. A missing item is `null`. */
export interface StateReader {
  service(serviceId: string, height?: number): Promise<Result<TabRegistryContractTypes.ServiceInfo | null>>;
  prices(serviceId: string, height?: number): Promise<Result<readonly TabRegistryContractTypes.Price[]>>;
  pendingChange(changeId: number, height?: number): Promise<Result<TabRegistryContractTypes.PendingChange | null>>;
  round(roundId: number, height?: number): Promise<Result<TabRoundsContractTypes.RoundInfo | null>>;
  lines(roundId: number, height?: number): Promise<Result<TabRoundsContractTypes.LinesResponse | null>>;
}

export interface CreditChain {
  head(): Promise<Result<BlockStamp>>;
  blockTime(height: number): Promise<Result<number>>;
  bookConfig(height: number): Promise<Result<TabBookContractTypes.ConfigResponse>>;
  creditLimit(did: string, denom: string, height: number): Promise<Result<TabBookContractTypes.CreditLimitResponse>>;
  /** Every stored record, oldest ring index first. */
  history(did: string, denom: string, height: number): Promise<Result<readonly TabBookContractTypes.HistoryEntry[]>>;
  freeSum(serviceIds: readonly string[], denom: string, height: number): Promise<Result<TabBondContractTypes.FreeSumResponse>>;
  /**
   * The book's cw2 version at `height`, which decides the credit rule (owners
   * from tab-book 0.6.0, services before). A reader without it is taken as a
   * book before 0.6.0.
   */
  bookVersion?(height: number): Promise<Result<string>>;
}

/** A refusal from the contract (an unknown id) read as "none". */
const orNull = <T>(answer: Result<T>): Result<T | null> =>
  !answer.ok && (answer.error.code === "CONTRACT_ERROR" || answer.error.code === "CONTRACT_NOT_FOUND") ? ok(null) : answer;

async function call<T>(read: () => Promise<T>): Promise<Result<T>> {
  try {
    return ok(await read());
  } catch (error) {
    return errorOfThrown(error);
  }
}

const PAGE = 100;

/** The seams over a CometBFT client. */
export class CometChain implements ChainSource, StateReader, CreditChain {
  readonly #comet: CometClient;
  readonly #contracts: ContractSet;

  constructor(comet: CometClient, contracts: ContractSet) {
    this.#comet = comet;
    this.#contracts = contracts;
  }

  head(): Promise<Result<BlockStamp>> {
    return latestBlock(this.#comet);
  }

  contractTxs(contract: string, fromHeight: number, toHeight: number): Promise<Result<readonly PositionedTx[]>> {
    return searchContractTxs(this.#comet, contract, fromHeight, toHeight);
  }

  blockTimes(minHeight: number, maxHeight: number): Promise<Result<ReadonlyMap<number, number>>> {
    return blockTimes(this.#comet, minHeight, maxHeight);
  }

  async blockTime(height: number): Promise<Result<number>> {
    const times = await this.blockTimes(height, height);
    if (!times.ok) return times;
    const time = times.value.get(height);
    return time === undefined ? { ok: false, error: { category: "UPSTREAM", code: "HEIGHT_UNAVAILABLE", message: `no block ${height}`, retryable: true } } : ok(time);
  }

  #registry(height?: number): TabRegistryContractQueryClient | undefined {
    const address = this.#contracts.registry;
    return address === undefined ? undefined : new TabRegistryContractQueryClient(queryClientAtHeight(this.#comet, height), address);
  }

  #rounds(height?: number): TabRoundsContractQueryClient | undefined {
    const address = this.#contracts.rounds;
    return address === undefined ? undefined : new TabRoundsContractQueryClient(queryClientAtHeight(this.#comet, height), address);
  }

  #book(height: number): Result<TabBookContractQueryClient> {
    const address = this.#contracts.book;
    if (address === undefined) return { ok: false, error: { category: "VALIDATION", code: "BOOK_UNCONFIGURED", message: "TAB_BOOK_ADDRESS is not set", retryable: false } };
    return ok(new TabBookContractQueryClient(queryClientAtHeight(this.#comet, height), address));
  }

  async service(serviceId: string, height?: number) {
    const client = this.#registry(height);
    if (client === undefined) return ok(null);
    return orNull(await call(async () => (await client.service({ serviceId })).service));
  }

  async prices(serviceId: string, height?: number): Promise<Result<readonly TabRegistryContractTypes.Price[]>> {
    const client = this.#registry(height);
    if (client === undefined) return ok([]);
    const all: TabRegistryContractTypes.Price[] = [];
    let startAfter: TabRegistryContractTypes.PriceKey | undefined;
    for (;;) {
      const page = await call(() => client.prices({ serviceId, limit: PAGE, ...(startAfter === undefined ? {} : { startAfter }) }));
      if (!page.ok) return orNull(page).ok ? ok(all) : page;
      all.push(...page.value.prices);
      const last = page.value.prices.at(-1);
      if (page.value.prices.length < PAGE || last === undefined) return ok(all);
      startAfter = { tool: last.tool, denom: last.denom };
    }
  }

  async pendingChange(changeId: number, height?: number) {
    const client = this.#registry(height);
    if (client === undefined) return ok(null);
    return orNull(await call(async () => (await client.pendingChange({ changeId })).change));
  }

  async round(roundId: number, height?: number) {
    const client = this.#rounds(height);
    if (client === undefined) return ok(null);
    return orNull(await call(async () => (await client.round({ roundId })).round));
  }

  async lines(roundId: number, height?: number): Promise<Result<TabRoundsContractTypes.LinesResponse | null>> {
    const client = this.#rounds(height);
    if (client === undefined) return ok(null);
    let first: TabRoundsContractTypes.LinesResponse | undefined;
    const lines: TabRoundsContractTypes.Line[] = [];
    let startAfter: number | undefined;
    for (;;) {
      const page = await call(() => client.lines({ roundId, limit: PAGE, ...(startAfter === undefined ? {} : { startAfter }) }));
      if (!page.ok) return first === undefined ? orNull(page) : page;
      first ??= page.value;
      lines.push(...page.value.lines);
      const last = page.value.lines.at(-1);
      if (page.value.lines.length < PAGE || last === undefined) return ok({ ...first, lines });
      startAfter = last.index;
    }
  }

  async bookConfig(height: number) {
    const book = this.#book(height);
    if (!book.ok) return book;
    return call(() => book.value.config());
  }

  async creditLimit(did: string, denom: string, height: number) {
    const book = this.#book(height);
    if (!book.ok) return book;
    return call(() => book.value.creditLimit({ did, denom }));
  }

  async history(did: string, denom: string, height: number): Promise<Result<readonly TabBookContractTypes.HistoryEntry[]>> {
    const book = this.#book(height);
    if (!book.ok) return book;
    const all: TabBookContractTypes.HistoryEntry[] = [];
    let startAfter: number | undefined;
    for (;;) {
      const page = await call(() => book.value.history({ did, denom, limit: PAGE, ...(startAfter === undefined ? {} : { startAfter }) }));
      if (!page.ok) return page;
      all.push(...page.value.records);
      const last = page.value.records.at(-1);
      if (page.value.records.length < PAGE || last === undefined) return ok(all);
      startAfter = last.index;
    }
  }

  async bookVersion(height: number): Promise<Result<string>> {
    const address = this.#contracts.book;
    if (address === undefined) return { ok: false, error: { category: "VALIDATION", code: "BOOK_UNCONFIGURED", message: "TAB_BOOK_ADDRESS is not set", retryable: false } };
    const found = await contractVersion(rawReaderAtHeight(this.#comet, height), address);
    if (!found.ok) return found;
    if (found.value === null) return { ok: false, error: { category: "CHAIN", code: "MALFORMED_RESPONSE", message: `${address} stores no cw2 version`, retryable: false } };
    return ok(found.value.version);
  }

  async freeSum(serviceIds: readonly string[], denom: string, height: number) {
    const address = this.#contracts.bond;
    if (address === undefined) {
      return { ok: false as const, error: { category: "VALIDATION" as const, code: "BOND_UNCONFIGURED", message: "TAB_BOND_ADDRESS is not set", retryable: false } };
    }
    const client = new TabBondContractQueryClient(queryClientAtHeight(this.#comet, height), address);
    return call(() => client.freeSum({ serviceIds: [...serviceIds], denom }));
  }
}
