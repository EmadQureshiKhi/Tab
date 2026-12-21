/**
 * Reads from the indexer's API, and the rule for when to trust it.
 *
 * The indexer answers questions the chain cannot answer by key: which
 * disputes a service faces, which transaction paid a round's line, which
 * rounds named an address (Merkle leaves included), and whether one address
 * has paid another before. It is used only while it is healthy
 * (its own health says "ok" and it is at most {@link MAX_HEALTHY_LAG} blocks
 * behind the chain). Otherwise, or when a read from it fails, the app reads
 * the node instead and says so: every answer carries its {@link ReadSource},
 * and one answer never mixes the two.
 */

import type { TabBookContractTypes as Book, TabRoundsContractTypes as Rounds } from "@tabai/chain";
import { err, ok, type Result } from "@tabai/shared";

/** Most blocks behind the chain the indexer may be and still be used. */
export const MAX_HEALTHY_LAG = 20;

export type IndexerHealth =
  | { readonly state: "unset" }
  /** Configured, and its health not read yet: lists wait rather than fall back. */
  | { readonly state: "checking" }
  | { readonly state: "healthy"; readonly lagBlocks: number }
  | { readonly state: "unhealthy"; readonly reason: string; readonly lagBlocks: number | null };

/** Where one answer came from. */
export type ReadSource = { readonly kind: "indexer"; readonly lagBlocks: number } | { readonly kind: "node"; readonly reason: string };

export type IndexerFetch = (url: string) => Promise<{ readonly status: number; json(): Promise<unknown> }>;

interface Index {
  readonly lagBlocks: number | null;
}

const failed = (message: string): Result<never> => err({ category: "UPSTREAM", code: "INDEXER_READ_FAILED", message, retryable: true });

/** Reads the indexer's health into a verdict. */
export function healthFrom(status: number, body: unknown): IndexerHealth {
  const record = (body ?? {}) as { status?: unknown; index?: Index; error?: { code?: unknown } };
  if (status === 503 && record.error?.code === "INDEXER_NOT_CONFIGURED") return { state: "unset" };
  if (status !== 200) return { state: "unhealthy", reason: `the indexer answered HTTP ${status}`, lagBlocks: null };
  const lag = typeof record.index?.lagBlocks === "number" ? record.index.lagBlocks : null;
  if (record.status !== "ok") return { state: "unhealthy", reason: "the indexer reports itself degraded", lagBlocks: lag };
  if (lag === null) return { state: "unhealthy", reason: "the indexer does not know how far behind it is", lagBlocks: null };
  if (lag > MAX_HEALTHY_LAG) return { state: "unhealthy", reason: `the indexer is ${lag} blocks behind`, lagBlocks: lag };
  return { state: "healthy", lagBlocks: lag };
}

/** Words for where an answer came from. */
export function sourceWords(source: ReadSource): string {
  if (source.kind === "indexer") return source.lagBlocks === 0 ? "From the indexer, up to date." : `From the indexer, ${source.lagBlocks} block${source.lagBlocks === 1 ? "" : "s"} behind the chain.`;
  return `Read from the node because ${source.reason}; this may be incomplete.`;
}

/** The reason to read the node, given the indexer's health. */
export function nodeReason(health: IndexerHealth): string {
  if (health.state === "unset") return "this deployment has no indexer";
  if (health.state === "checking") return "the indexer has not answered yet";
  if (health.state === "unhealthy") return health.reason;
  return "the indexer is healthy";
}

/**
 * One answer from the indexer when it is healthy, else from the node, with its
 * source. A failed indexer read falls back to the node with the failure as the
 * reason, never silently.
 */
export async function readWithFallback<T>(health: IndexerHealth, fromIndexer: () => Promise<Result<{ value: T; lagBlocks: number | null }>>, fromNode: () => Promise<Result<T>>): Promise<Result<{ value: T; source: ReadSource }>> {
  if (health.state === "healthy") {
    const read = await fromIndexer();
    if (read.ok) return ok({ value: read.value.value, source: { kind: "indexer", lagBlocks: read.value.lagBlocks ?? health.lagBlocks } });
    const node = await fromNode();
    return node.ok ? ok({ value: node.value, source: { kind: "node", reason: `the indexer read failed (${read.error.message})` } }) : node;
  }
  const node = await fromNode();
  return node.ok ? ok({ value: node.value, source: { kind: "node", reason: nodeReason(health) } }) : node;
}

/** One line or Merkle leaf that names a payee, with the round around it. */
export interface PayeeReceipt {
  readonly roundId: number;
  readonly title: string;
  readonly mode: Rounds.RoundMode;
  readonly roundStatus: Rounds.RoundStatus;
  readonly denom: string;
  readonly payBy: number;
  readonly index: number;
  readonly amount: string;
  readonly state: Rounds.LineState;
  /** The transaction that paid the line, or the one that last skipped it; none while it waits. */
  readonly txHash: string | undefined;
}

const ROUND_STATUSES: readonly string[] = ["open", "drafting", "sealed", "approved", "closed", "cancelled"];
const SKIP_REASONS: readonly string[] = ["no_id", "inactive", "region", "kyc"];
/** At most this many receipts are read for one address (pages of 200). */
const MAX_RECEIPTS = 1_000;

function payeeReceipt(row: Record<string, unknown>): PayeeReceipt | undefined {
  const { roundId, index, payBy, title, mode, status, denom, amount, state, skipReason } = row;
  const hash = (row["provenance"] as { txHash?: unknown } | null | undefined)?.txHash;
  if (typeof roundId !== "number" || !Number.isSafeInteger(roundId) || typeof index !== "number" || !Number.isSafeInteger(index) || typeof payBy !== "number") return undefined;
  if ((typeof title !== "string" && title !== null) || (mode !== "lines" && mode !== "merkle") || typeof status !== "string" || !ROUND_STATUSES.includes(status)) return undefined;
  if (typeof denom !== "string" || typeof amount !== "string" || !/^\d+$/.test(amount)) return undefined;
  let lineState: Rounds.LineState;
  if (state === "paid" || state === "pending") lineState = state;
  else if (state === "skipped" && typeof skipReason === "string" && SKIP_REASONS.includes(skipReason)) lineState = { skipped: { reason: skipReason as Rounds.SkipReason } };
  else return undefined;
  if (hash !== undefined && typeof hash !== "string") return undefined;
  if (state !== "pending" && hash === undefined) return undefined;
  // A round indexed without its title (its creation read nothing back) still lists, untitled.
  return { roundId, title: title ?? "", mode, roundStatus: status as Rounds.RoundStatus, denom, payBy, index, amount, state: lineState, txHash: hash };
}

/** The indexer behind this app's `/api/indexer/<network>` route. */
export class IndexerClient {
  readonly #base: string;
  readonly #fetch: IndexerFetch;

  constructor(base: string, fetchImpl: IndexerFetch) {
    this.#base = base.replace(/\/+$/, "");
    this.#fetch = fetchImpl;
  }

  async #get(path: string): Promise<Result<{ status: number; body: unknown }>> {
    try {
      const response = await this.#fetch(`${this.#base}${path}`);
      let body: unknown = null;
      try {
        body = await response.json();
      } catch {
        body = null;
      }
      return ok({ status: response.status, body });
    } catch (error) {
      return failed(`the indexer could not be reached: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async #read<T>(path: string): Promise<Result<T & { index?: Index }>> {
    const answer = await this.#get(path);
    if (!answer.ok) return answer;
    if (answer.value.status !== 200) {
      const message = (answer.value.body as { error?: { message?: string } } | null)?.error?.message ?? `HTTP ${answer.value.status}`;
      return failed(`the indexer answered: ${message}`);
    }
    return ok(answer.value.body as T & { index?: Index });
  }

  async health(): Promise<IndexerHealth> {
    // `/health`, not `/healthz`: Cloud Run's front end answers `/healthz` itself with a 404.
    const answer = await this.#get("/health");
    if (!answer.ok) return { state: "unhealthy", reason: answer.error.message, lagBlocks: null };
    return healthFrom(answer.value.status, answer.value.body);
  }

  /** Every dispute against a service, newest first, in the book's own shape. */
  async disputesForService(serviceId: string): Promise<Result<{ value: Book.DisputeInfo[]; lagBlocks: number | null }>> {
    const read = await this.#read<{ disputes?: Record<string, unknown>[] }>(`/disputes?serviceId=${encodeURIComponent(serviceId)}&limit=100`);
    if (!read.ok) return read;
    const rows = read.value.disputes;
    if (!Array.isArray(rows)) return failed("the indexer's disputes answer has no list");
    const value: Book.DisputeInfo[] = [];
    for (const row of rows) {
      const seq = Number(row["seq"]);
      if (typeof row["did"] !== "string" || typeof row["denom"] !== "string" || !Number.isSafeInteger(seq) || typeof row["status"] !== "string") {
        return failed("a dispute from the indexer is missing a field");
      }
      value.push({
        did: row["did"],
        service_id: serviceId,
        denom: row["denom"],
        seq,
        amount: String(row["amount"] ?? "0"),
        credit: String(row["credit"] ?? "0"),
        reason_hash: String(row["reasonHash"] ?? ""),
        contest_hash: (row["contestHash"] as string | null | undefined) ?? null,
        status: row["status"] as Book.DisputeStatus,
        deadline: Number(row["deadline"] ?? 0),
        opened_at: Number(row["openedAt"] ?? 0),
        resolved_at: (row["resolvedAt"] as number | null | undefined) ?? null,
        resolved_by: (row["resolvedBy"] as Book.DisputeResolver | null | undefined) ?? null,
        financed: row["financed"] === true,
      });
    }
    return ok({ value, lagBlocks: read.value.index?.lagBlocks ?? null });
  }

  /** Every line and Merkle leaf that names `address`, newest round first, across its pages. */
  async payeeReceipts(address: string): Promise<Result<{ value: PayeeReceipt[]; lagBlocks: number | null }>> {
    const value: PayeeReceipt[] = [];
    let cursor: string | null = null;
    let lagBlocks: number | null = null;
    do {
      const query: string = cursor === null ? "limit=200" : `limit=200&cursor=${encodeURIComponent(cursor)}`;
      const read: Result<{ receipts?: unknown; nextCursor?: unknown; index?: Index }> = await this.#read<{ receipts?: unknown; nextCursor?: unknown }>(`/payees/${encodeURIComponent(address)}/receipts?${query}`);
      if (!read.ok) return read;
      if (!Array.isArray(read.value.receipts)) return failed("the indexer's receipts answer has no list");
      for (const row of read.value.receipts as unknown[]) {
        const receipt = typeof row === "object" && row !== null ? payeeReceipt(row as Record<string, unknown>) : undefined;
        if (receipt === undefined) return failed("a receipt from the indexer is missing a field");
        value.push(receipt);
      }
      lagBlocks ??= read.value.index?.lagBlocks ?? null;
      cursor = typeof read.value.nextCursor === "string" ? read.value.nextCursor : null;
    } while (cursor !== null && value.length < MAX_RECEIPTS);
    return ok({ value, lagBlocks });
  }

  /** The tabs with a service that are marked overdue now, as the person and the denom that name each one. */
  async delinquentTabs(serviceId: string): Promise<Result<{ value: { did: string; denom: string }[]; lagBlocks: number | null }>> {
    const read = await this.#read<{ tabs?: Record<string, unknown>[] }>(`/tabs?serviceId=${encodeURIComponent(serviceId)}&delinquent=true&limit=100`);
    if (!read.ok) return read;
    const rows = read.value.tabs;
    if (!Array.isArray(rows)) return failed("the indexer's tabs answer has no list");
    const value: { did: string; denom: string }[] = [];
    for (const row of rows) {
      if (typeof row["did"] !== "string" || typeof row["denom"] !== "string") return failed("a tab from the indexer is missing a field");
      value.push({ did: row["did"], denom: row["denom"] });
    }
    return ok({ value, lagBlocks: read.value.index?.lagBlocks ?? null });
  }

  /** Whether `from` has paid `to` before, from the indexer's payments. */
  async paidBefore(from: string, to: string): Promise<Result<{ value: boolean; lagBlocks: number | null }>> {
    const read = await this.#read<{ paidBefore?: unknown }>(`/payments?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}&limit=1`);
    if (!read.ok) return read;
    if (typeof read.value.paidBefore !== "boolean") return failed("the indexer's payments answer has no paidBefore");
    return ok({ value: read.value.paidBefore, lagBlocks: read.value.index?.lagBlocks ?? null });
  }
}
