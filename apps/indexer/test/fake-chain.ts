/**
 * A synthetic ME chain for the tests: blocks with times, transactions whose
 * events are built exactly as wasmd emits Tab's (`wasm-tab_<name>`,
 * `_contract_address` first, then every attribute of EVENTS.md in order,
 * `none` for an absent value), and contract state for the reads the indexer
 * makes. It implements the same seams the process uses.
 */

import { TAB_EVENTS, tabEventType, type BlockStamp, type PositionedTx, type RawEvent, type TabEventName } from "@tabai/chain";
import { ok, toBech32, type Result } from "@tabai/shared";

import type { ContractSet } from "../src/config.js";
import type { ChainSource, CreditChain, StateReader } from "../src/source.js";

export const address = (seed: number, length = 20): string => toBech32("me", Uint8Array.from({ length }, (_, i) => (seed * 31 + i * 7) % 256));

export const CONTRACTS = {
  registry: address(1, 32),
  bond: address(2, 32),
  book: address(3, 32),
  rounds: address(4, 32),
  vault: address(17, 32),
} satisfies ContractSet;

export const FORGER = address(9, 32);

/** A Tab event as wasmd shows it. Unlisted attributes are `none`. */
export function tabEvent(name: TabEventName, contract: string, values: Record<string, string | number | boolean | null>): RawEvent {
  const listed = TAB_EVENTS[name].attributes as readonly string[];
  for (const key of Object.keys(values)) if (!listed.includes(key)) throw new Error(`tab_${name} has no attribute ${key}`);
  return {
    type: tabEventType(name),
    attributes: [
      { key: "_contract_address", value: contract },
      ...listed.map((key) => {
        const value = values[key];
        return { key, value: value === null || value === undefined ? "none" : String(value) };
      }),
    ],
  };
}

export const executeEvent = (contract: string): RawEvent => ({ type: "execute", attributes: [{ key: "_contract_address", value: contract }] });

const ante: RawEvent[] = [
  { type: "coin_spent", attributes: [{ key: "spender", value: "x" }] },
  { type: "tx", attributes: [{ key: "fee", value: "10000umec" }] },
  { type: "message", attributes: [{ key: "action", value: "/cosmwasm.wasm.v1.MsgExecuteContract" }] },
];

let hashCounter = 0;
const nextHash = (): string => (++hashCounter).toString(16).toUpperCase().padStart(64, "0");

export interface FakeTx extends PositionedTx {
  readonly contracts: readonly string[];
}

/** One message's worth of events: `execute` for the contract, then its Tab events. */
export interface Call {
  readonly contract: string;
  readonly events: readonly RawEvent[];
}

export class FakeChain implements ChainSource, StateReader, CreditChain {
  readonly txs: FakeTx[] = [];
  readonly times = new Map<number, number>();
  height: number;
  genesisTime: number;
  /** Heights the node has pruned: state reads there fail. */
  pruneBelow = 0;
  /** Heights whose transactions the search does not return yet. */
  searchLagsAt = new Set<number>();
  services = new Map<string, unknown>();
  priceLists = new Map<string, unknown[]>();
  changes = new Map<number, unknown>();
  roundInfos = new Map<number, unknown>();
  roundLines = new Map<number, unknown>();
  stateReads: { what: string; height: number | undefined }[] = [];
  credit: {
    config?: unknown;
    limit?: unknown;
    history?: unknown[];
    free?: Map<string, string>;
    /** What counts toward credit where it is not the free Bond: a Bond contract from 0.4.0 answers it. */
    counted?: Map<string, string>;
    headAfter?: BlockStamp;
    fail?: string;
    /** The book's cw2 version; a book before 0.6.0 unless set. */
    bookVersion?: string;
  } = {};

  constructor(startHeight = 100, genesisTime = 1_800_000_000) {
    this.height = startHeight;
    this.genesisTime = genesisTime;
    for (let h = 1; h <= startHeight; h += 1) this.times.set(h, genesisTime + h * 5);
  }

  /** Commits one block holding the given transactions (each a list of calls), and returns their hashes. */
  block(txs: readonly (readonly Call[])[], options: { failed?: readonly number[]; gapSeconds?: number } = {}): string[] {
    this.height += 1;
    const previous = this.times.get(this.height - 1) ?? this.genesisTime;
    this.times.set(this.height, previous + (options.gapSeconds ?? 5));
    const hashes: string[] = [];
    txs.forEach((calls, index) => {
      const hash = nextHash();
      hashes.push(hash);
      const events: RawEvent[] = [...ante];
      for (const call of calls) events.push(executeEvent(call.contract), ...call.events);
      this.txs.push({
        hash,
        height: this.height,
        index,
        code: options.failed?.includes(index) === true ? 5 : 0,
        events,
        contracts: calls.map((call) => call.contract),
      });
    });
    return hashes;
  }

  /** Advances empty blocks. */
  idle(blocks: number): void {
    for (let i = 0; i < blocks; i += 1) this.block([]);
  }

  timeAt(height: number): number {
    return this.times.get(height) ?? this.genesisTime;
  }

  async head(): Promise<Result<BlockStamp>> {
    return ok({ height: this.height, time: this.timeAt(this.height) });
  }

  async contractTxs(contract: string, fromHeight: number, toHeight: number): Promise<Result<readonly PositionedTx[]>> {
    return ok(
      this.txs.filter(
        (tx) => tx.height >= fromHeight && tx.height <= toHeight && tx.contracts.includes(contract) && !this.searchLagsAt.has(tx.height),
      ),
    );
  }

  async blockTimes(minHeight: number, maxHeight: number): Promise<Result<ReadonlyMap<number, number>>> {
    const out = new Map<number, number>();
    for (let h = minHeight; h <= maxHeight; h += 1) out.set(h, this.timeAt(h));
    return ok(out);
  }

  async blockTime(height: number): Promise<Result<number>> {
    return ok(this.timeAt(height));
  }

  #read<T>(what: string, height: number | undefined, value: T): Result<T> {
    this.stateReads.push({ what, height });
    if (height !== undefined && height < this.pruneBelow) {
      return { ok: false, error: { category: "UPSTREAM", code: "HEIGHT_UNAVAILABLE", message: "pruned", retryable: false } };
    }
    return ok(value);
  }

  async service(serviceId: string, height?: number) {
    return this.#read("service", height, (this.services.get(serviceId) ?? null) as never);
  }

  async prices(serviceId: string, height?: number) {
    return this.#read("prices", height, (this.priceLists.get(serviceId) ?? []) as never);
  }

  async pendingChange(changeId: number, height?: number) {
    return this.#read("pendingChange", height, (this.changes.get(changeId) ?? null) as never);
  }

  async round(roundId: number, height?: number) {
    return this.#read("round", height, (this.roundInfos.get(roundId) ?? null) as never);
  }

  async lines(roundId: number, height?: number) {
    return this.#read("lines", height, (this.roundLines.get(roundId) ?? null) as never);
  }

  #creditRead<T>(value: T | undefined, what: string): Result<T> {
    if (this.credit.fail === what) return { ok: false, error: { category: "UPSTREAM", code: "READ_FAILED", message: `${what} timed out`, retryable: true } };
    if (value === undefined) return { ok: false, error: { category: "UPSTREAM", code: "READ_FAILED", message: `no ${what} recorded`, retryable: false } };
    return ok(value);
  }

  async bookConfig() {
    return this.#creditRead(this.credit.config as never, "config");
  }

  async creditLimit() {
    return this.#creditRead(this.credit.limit as never, "credit_limit");
  }

  async history() {
    return this.#creditRead((this.credit.history ?? []) as never, "history");
  }

  async bookVersion() {
    return this.#creditRead(this.credit.bookVersion ?? "0.5.0", "version");
  }

  async freeSum(serviceIds: readonly string[], denom: string) {
    const entries = serviceIds.map((serviceId) => ({ service_id: serviceId, free: this.credit.free?.get(serviceId) ?? "0", ...(this.credit.counted?.has(serviceId) ? { credit: this.credit.counted.get(serviceId) } : {}) }));
    const total = entries.reduce((sum, entry) => sum + BigInt(entry.free), 0n).toString();
    return this.#creditRead({ denom, entries, total } as never, "free_sum");
  }
}
