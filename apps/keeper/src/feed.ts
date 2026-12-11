/**
 * The indexer's keeper feeds: candidates only. Every candidate is checked
 * against the chain before anything is simulated or sent, because the index
 * trails the chain and a stale hint must never become a transaction.
 */

import { isDenom, isMeAddress, isServiceId, ok, type Result } from "@tabai/shared";

export interface OverdueHint {
  readonly did: string;
  readonly serviceId: string;
  readonly denom: string;
  readonly seq: number;
}

export interface DisputeHint {
  readonly did: string;
  readonly serviceId: string;
  readonly denom: string;
  readonly seq: number;
}

export interface LimitHint {
  readonly did: string;
  readonly denom: string;
}

/** Money a contract (tab-book) holds after a failed vault hook. */
export interface VaultHookHint {
  readonly contract: string;
  readonly id: number;
}

export interface KeeperFeed {
  overdue(before: number): Promise<Result<readonly OverdueHint[]>>;
  disputes(before: number): Promise<Result<readonly DisputeHint[]>>;
  rounds(): Promise<Result<readonly number[]>>;
  limits(): Promise<Result<readonly LimitHint[]>>;
  /** Held vault hooks. */
  vaultHooks(): Promise<Result<readonly VaultHookHint[]>>;
  /** Services the vault has dealt with (it may owe them holdback). */
  vaultServices(vault: string): Promise<Result<readonly string[]>>;
  /** Disputes the owner won on deliveries the vault financed, with no loss booked yet. */
  vaultRefunds(vault: string): Promise<Result<readonly DisputeHint[]>>;
  /**
   * A Merkle round's published tree document as the indexer serves it
   * (`GET /rounds/:id/tree`), unchecked, or `null` when it holds none. The
   * keeper rebuilds it and trusts it only when it matches the chain round.
   */
  tree(roundId: number): Promise<Result<unknown>>;
}

/** A tree document can be 25 MB; it gets longer than a feed to arrive. */
export const TREE_TIMEOUT_MS = 120_000;

export type FetchLike = (url: string, init: { readonly signal?: AbortSignal; readonly headers?: Record<string, string> }) => Promise<{
  readonly status: number;
  json(): Promise<unknown>;
}>;

const failure = (message: string): Result<never> => ({ ok: false, error: { category: "UPSTREAM", code: "INDEXER_READ_FAILED", message, retryable: true } });

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null;
const isSeq = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isAddress = (value: unknown): value is string => typeof value === "string" && isMeAddress(value);
const isDid = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.length <= 256;

/** The feed over the indexer's HTTP API. A malformed row fails the read rather than shortening the list. */
export class HttpKeeperFeed implements KeeperFeed {
  readonly #base: string;
  readonly #fetch: FetchLike;
  readonly #timeoutMs: number;

  constructor(baseUrl: string, fetchImpl: FetchLike = globalThis.fetch as unknown as FetchLike, timeoutMs = 15_000) {
    this.#base = baseUrl.replace(/\/+$/, "");
    this.#fetch = fetchImpl;
    this.#timeoutMs = timeoutMs;
  }

  async #list(path: string, field: string): Promise<Result<readonly unknown[]>> {
    const url = `${this.#base}${path}`;
    let body: unknown;
    try {
      const response = await this.#fetch(url, { signal: AbortSignal.timeout(this.#timeoutMs), headers: { accept: "application/json" } });
      body = await response.json();
      if (response.status !== 200) return failure(`the indexer answered ${response.status} for ${path}`);
    } catch (error) {
      return failure(`the indexer could not be read at ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const list = isRecord(body) ? body[field] : undefined;
    return Array.isArray(list) ? ok(list) : failure(`the indexer's ${path} carries no ${field} list`);
  }

  async #parsed<T>(path: string, field: string, parse: (row: Record<string, unknown>) => T | undefined): Promise<Result<readonly T[]>> {
    const list = await this.#list(path, field);
    if (!list.ok) return list;
    const out: T[] = [];
    for (const row of list.value) {
      const parsed = isRecord(row) ? parse(row) : undefined;
      if (parsed === undefined) return failure(`the indexer's ${path} holds a malformed row`);
      out.push(parsed);
    }
    return ok(out);
  }

  overdue(before: number) {
    return this.#parsed(`/keeper/overdue?before=${before}&limit=200`, "overdue", (row) =>
      isDid(row["did"]) && isServiceId(row["serviceId"]) && isDenom(row["denom"]) && isSeq(row["seq"])
        ? { did: row["did"], serviceId: row["serviceId"], denom: row["denom"], seq: row["seq"] }
        : undefined,
    );
  }

  disputes(before: number) {
    return this.#parsed(`/keeper/disputes?before=${before}&limit=200`, "disputes", (row) =>
      isDid(row["did"]) && isServiceId(row["serviceId"]) && isDenom(row["denom"]) && isSeq(row["seq"])
        ? { did: row["did"], serviceId: row["serviceId"], denom: row["denom"], seq: row["seq"] }
        : undefined,
    );
  }

  rounds() {
    return this.#parsed("/keeper/rounds", "rounds", (row) => (isSeq(row["roundId"]) ? row["roundId"] : undefined));
  }

  limits() {
    return this.#parsed("/keeper/limits?limit=100", "people", (row) =>
      isDid(row["did"]) && isDenom(row["denom"]) ? { did: row["did"], denom: row["denom"] } : undefined,
    );
  }

  vaultHooks() {
    return this.#parsed("/keeper/vault-hooks", "hooks", (row) =>
      isAddress(row["contract"]) && isSeq(row["id"]) ? { contract: row["contract"], id: row["id"] } : undefined,
    );
  }

  vaultServices(vault: string) {
    return this.#parsed(`/keeper/vault-services?vault=${encodeURIComponent(vault)}`, "services", (row) =>
      isServiceId(row["serviceId"]) ? row["serviceId"] : undefined,
    );
  }

  vaultRefunds(vault: string) {
    return this.#parsed(`/keeper/vault-refunds?vault=${encodeURIComponent(vault)}`, "refunds", (row) =>
      isDid(row["did"]) && isServiceId(row["serviceId"]) && isDenom(row["denom"]) && isSeq(row["seq"])
        ? { did: row["did"], serviceId: row["serviceId"], denom: row["denom"], seq: row["seq"] }
        : undefined,
    );
  }

  async tree(roundId: number): Promise<Result<unknown>> {
    if (!isSeq(roundId)) return failure(`${String(roundId)} is not a round id`);
    const path = `/rounds/${roundId}/tree`;
    try {
      const response = await this.#fetch(`${this.#base}${path}`, {
        signal: AbortSignal.timeout(Math.max(this.#timeoutMs, TREE_TIMEOUT_MS)),
        headers: { accept: "application/json" },
      });
      const body = await response.json();
      if (response.status === 404) return ok(null);
      if (response.status !== 200) return failure(`the indexer answered ${response.status} for ${path}`);
      return ok(body);
    } catch (error) {
      return failure(`the indexer could not be read at ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
