/**
 * What Tab has done on a network so far, as totals only.
 *
 * Read on this app's server from the indexer's public lists and added up
 * there, so no person's address or ME ID reaches a page that is not about
 * them. Each list is followed page by page up to a bound (10 pages of 100);
 * past it `partial` is set and the calls figure says "at least".
 */

export interface NetworkTotals {
  /** Curated services that are not paused. */
  readonly services: readonly string[];
  readonly calls: number;
  readonly settled: readonly { readonly denom: string; readonly amount: string; readonly count: number }[];
  /** `split`: an escalated dispute curation never ruled on (tab-book 0.6.0). */
  readonly disputes: { readonly refunded: number; readonly released: number; readonly split: number; readonly open: number };
  readonly rounds: { readonly count: number; readonly paid: readonly { readonly denom: string; readonly amount: string }[] };
  /** Some list was longer than what was read. */
  readonly partial: boolean;
}

const PAGE = 100;
const MAX_PAGES = 10;

export type TotalsFetch = (url: string) => Promise<{ readonly ok: boolean; json(): Promise<unknown> }>;

type Row = Record<string, unknown>;

/** Every row of one of the indexer's lists, or `undefined` when a page cannot be read. */
async function listOf(base: string, path: string, key: string, fetchImpl: TotalsFetch): Promise<{ rows: Row[]; more: boolean } | undefined> {
  const rows: Row[] = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const join = path.includes("?") ? "&" : "?";
    const answer = await fetchImpl(`${base}${path}${join}limit=${PAGE}${cursor === undefined ? "" : `&cursor=${encodeURIComponent(cursor)}`}`);
    if (!answer.ok) return undefined;
    const body = (await answer.json()) as Row;
    const list = body[key];
    if (!Array.isArray(list)) return undefined;
    rows.push(...(list as Row[]));
    const next = body["nextCursor"];
    if (typeof next !== "string") return { rows, more: false };
    cursor = next;
  }
  return { rows, more: true };
}

const whole = (value: unknown): bigint => (typeof value === "string" && /^[0-9]+$/.test(value) ? BigInt(value) : 0n);

function byDenom(rows: readonly Row[], amount: string): { denom: string; amount: string; count: number }[] {
  const sums = new Map<string, { amount: bigint; count: number }>();
  for (const row of rows) {
    const denom = String(row["denom"]);
    const sum = sums.get(denom) ?? { amount: 0n, count: 0 };
    sums.set(denom, { amount: sum.amount + whole(row[amount]), count: sum.count + 1 });
  }
  return [...sums].sort(([a], [b]) => a.localeCompare(b)).map(([denom, sum]) => ({ denom, amount: sum.amount.toString(), count: sum.count }));
}

/** The totals, or `undefined` when the indexer cannot be read in full. */
export async function readTotals(base: string, fetchImpl: TotalsFetch): Promise<NetworkTotals | undefined> {
  try {
    const [services, deliveries, settlements, disputes, rounds] = await Promise.all([
      listOf(base, "/services", "services", fetchImpl),
      listOf(base, "/deliveries", "deliveries", fetchImpl),
      listOf(base, "/settlements", "settlements", fetchImpl),
      listOf(base, "/disputes", "disputes", fetchImpl),
      listOf(base, "/rounds", "rounds", fetchImpl),
    ]);
    if (services === undefined || deliveries === undefined || settlements === undefined || disputes === undefined || rounds === undefined) return undefined;
    const ended = (status: string): number => disputes.rows.filter((row) => row["status"] === status).length;
    const paidRounds = rounds.rows.filter((row) => whole(row["paid"]) > 0n);
    const refunded = ended("refunded");
    const released = ended("upheld");
    const split = ended("split");
    return {
      services: services.rows.filter((row) => row["paused"] !== true && row["tier"] === "curated").map((row) => String(row["serviceId"])).sort(),
      calls: deliveries.rows.length,
      settled: byDenom(settlements.rows, "due"),
      disputes: { refunded, released, split, open: disputes.rows.length - refunded - released - split },
      rounds: { count: rounds.rows.length, paid: byDenom(paidRounds, "paid").map(({ denom, amount }) => ({ denom, amount })) },
      partial: [services, deliveries, settlements, disputes, rounds].some((list) => list.more),
    };
  } catch {
    return undefined;
  }
}
