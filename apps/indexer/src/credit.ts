/**
 * The credit limit this service serves, and the rule that lets it serve one:
 * a figure leaves only when `@tabai/chain`'s port of `tab-limit` and the book's
 * own `credit_limit` answer agree at the same height.
 *
 * At height H (the last height the index has fully written):
 *
 * - the counterparties come from the index (the services the person authorised
 *   or settled with in the denom, in the order the book adds them);
 * - the history, the book's config and the counterparties' free Bonds are read
 *   from the chain at H, and so is `credit_limit`, which reports the tier from
 *   its live ME ID read, `computed` and `effective`;
 * - the port computes the limit from those inputs.
 *
 * The contract evaluates ages at `env.block.time`. A query at a past height
 * presumably runs with the node's latest header (Cosmos SDK 0.47's query
 * context), so the evaluation time lies somewhere between H's block time and
 * the head read after the queries. The port is run at both ends: if the two
 * differ (an age-ramp step fell inside the window) the figure is withheld
 * rather than guessed, which is right whichever clock the node uses.
 *
 * The rule follows the book's cw2 version at H (`bookCapabilities`): from
 * tab-book 0.6.0 credit counts service owners (records written before 0.6.0
 * take their owner from the index's services, as the book takes it from the
 * registry), before it each service counts. A reader without the version is
 * taken as a book before 0.6.0.
 *
 * The figure is withheld, with a stated reason and every number it has, when
 * the index is not primed, a chain read fails, the evaluation time is
 * ambiguous, or any of `computed`, `effective` and the delinquency flag
 * disagree. The index's own derivation of the history is compared too and
 * reported, so a drift between the indexer's projections and the book is seen.
 */

import {
  bookCapabilities,
  bondCap,
  creditLimit,
  defaultMinContribution,
  fillOwners,
  termsForTier,
  type BondEntry,
  type LimitParams,
  type SettlementRecord,
} from "@tabai/chain";

import type { Db } from "./db.js";
import type { CreditChain } from "./source.js";
import { DEFAULT_STREAM, readCursor } from "./store.js";

export type CreditUnavailableCode =
  | "INDEX_NOT_PRIMED"
  | "CHAIN_READER_UNCONFIGURED"
  | "CHAIN_READ_FAILED"
  | "EVALUATION_TIME_AMBIGUOUS"
  | "CROSS_CHECK_DISAGREED";

export interface CreditUnavailable {
  readonly code: CreditUnavailableCode;
  readonly message: string;
  /** What the port computed, when it computed something. Never served as the limit. */
  readonly recomputed?: string;
  /** What the chain answered, when it answered. */
  readonly onChain?: string;
}

export interface CounterpartyView {
  readonly serviceId: string;
  readonly freeBond: string;
}

export interface CreditView {
  readonly did: string;
  readonly denom: string;
  /** The cross-checked limit in base units, or `null` with the reason in `unavailable`. */
  readonly limit: string | null;
  readonly unavailable: CreditUnavailable | null;
  /** The height the figure was derived and checked at. */
  readonly height: number | null;
  readonly tier: string | null;
  /** The full recomputation before delinquency, the tier ceiling and the live bond cap. */
  readonly computed: string | null;
  readonly ceiling: string | null;
  readonly baseline: string | null;
  readonly bondCap: string | null;
  readonly delinquent: boolean | null;
  readonly counterparties: readonly CounterpartyView[];
  readonly settlements: number;
  /** The bounds of the contract's evaluation time, unix seconds. */
  readonly evaluatedBetween: readonly [number, number] | null;
  /** Whether the index's own settlement records equal the book's, and the first difference. */
  readonly indexHistory: { readonly agrees: boolean; readonly difference: string | null } | null;
}

const TIER_NUMBER: Record<string, number> = { refused: 0, verified: 1, credit: 2 };

interface IndexHistoryRow {
  ring_index: number;
  service_id: string;
  amount: string;
  settled_at: number;
  first_delivery_at: number;
  curated: boolean;
  bonded: boolean;
  on_time: boolean;
}

/** The first field where the index's records and the book's differ, or `null`. */
export function historyDifference(
  index: readonly IndexHistoryRow[],
  chain: readonly { readonly index: number; readonly record: { readonly service_id: string; readonly amount: string; readonly settled_at: number; readonly first_delivery_at: number; readonly curated: boolean; readonly bonded: boolean; readonly on_time: boolean } }[],
): string | null {
  if (index.length !== chain.length) return `the index holds ${index.length} records and the book ${chain.length}`;
  const byRing = new Map(index.map((row) => [row.ring_index, row]));
  for (const entry of chain) {
    const mine = byRing.get(entry.index);
    if (mine === undefined) return `the index has no record at ring index ${entry.index}`;
    const fields: [string, unknown, unknown][] = [
      ["service_id", mine.service_id, entry.record.service_id],
      ["amount", mine.amount, entry.record.amount],
      ["settled_at", mine.settled_at, entry.record.settled_at],
      ["first_delivery_at", mine.first_delivery_at, entry.record.first_delivery_at],
      ["curated", mine.curated, entry.record.curated],
      ["bonded", mine.bonded, entry.record.bonded],
      ["on_time", mine.on_time, entry.record.on_time],
    ];
    for (const [field, left, right] of fields) {
      if (String(left) !== String(right)) return `record ${entry.index} differs in ${field}: index ${String(left)}, book ${String(right)}`;
    }
  }
  return null;
}

const minOf = (...values: bigint[]): bigint => values.reduce((least, value) => (value < least ? value : least));

/** Recomputes and cross-checks one person's limit in one denom. Never throws for a chain fault. */
export async function computeCredit(sql: Db, chain: CreditChain | undefined, did: string, denom: string, stream = DEFAULT_STREAM): Promise<CreditView> {
  const counterpartyIds = (
    await sql<{ service_id: string }[]>`SELECT service_id FROM indexer.counterparty WHERE did = ${did} AND denom = ${denom} ORDER BY ordinal`
  ).map((row) => row.service_id);
  const indexHistory = await sql<IndexHistoryRow[]>`
    SELECT ring_index, service_id, amount::text, settled_at, first_delivery_at, curated, bonded, on_time
    FROM indexer.history WHERE did = ${did} AND denom = ${denom} ORDER BY ring_index`;
  const base = {
    did,
    denom,
    tier: null,
    computed: null,
    ceiling: null,
    baseline: null,
    bondCap: null,
    delinquent: null,
    counterparties: counterpartyIds.map((serviceId) => ({ serviceId, freeBond: "0" })),
    settlements: indexHistory.length,
    evaluatedBetween: null,
    indexHistory: null,
  };
  const withheld = (height: number | null, unavailable: CreditUnavailable, extra: Partial<CreditView> = {}): CreditView => ({
    ...base,
    ...extra,
    limit: null,
    unavailable,
    height,
  });

  const height = await readCursor(sql, stream);
  if (height === null || height < 1) {
    return withheld(null, { code: "INDEX_NOT_PRIMED", message: "the index has not written a height yet, so there is no height to check a limit at" });
  }
  if (chain === undefined) {
    return withheld(height, { code: "CHAIN_READER_UNCONFIGURED", message: "no chain reader is wired into this process, so the limit cannot be cross-checked and is not served" });
  }
  const failed = (what: string, message: string): CreditView =>
    withheld(height, { code: "CHAIN_READ_FAILED", message: `${what} could not be read at height ${height}: ${message}` });

  const blockTime = await chain.blockTime(height);
  if (!blockTime.ok) return failed("the block time", blockTime.error.message);
  const config = await chain.bookConfig(height);
  if (!config.ok) return failed("the book's config", config.error.message);
  const answer = await chain.creditLimit(did, denom, height);
  if (!answer.ok) return failed("credit_limit", answer.error.message);
  const history = await chain.history(did, denom, height);
  if (!history.ok) return failed("the settlement history", history.error.message);
  const free = counterpartyIds.length === 0 ? { ok: true as const, value: { denom, entries: [], total: "0" } } : await chain.freeSum(counterpartyIds, denom, height);
  if (!free.ok) return failed("the counterparties' free Bonds", free.error.message);
  const after = await chain.head();
  if (!after.ok) return failed("the head", after.error.message);
  const version = chain.bookVersion === undefined ? { ok: true as const, value: "0.5.0" } : await chain.bookVersion(height);
  if (!version.ok) return failed("the book's version", version.error.message);
  const byOwner = bookCapabilities(version.value).creditByOwner;

  const credit = config.value.credit.find((entry) => entry.denom === denom);
  const tierTwo = credit === undefined ? { baseline: 0n, ceiling: 0n } : { baseline: BigInt(credit.tier_two.baseline), ceiling: BigInt(credit.tier_two.ceiling) };
  const tier = answer.value.tier;
  const terms = termsForTier(TIER_NUMBER[tier] ?? 0, tierTwo);
  const minContribution =
    credit?.min_counterparty_contribution === null || credit?.min_counterparty_contribution === undefined
      ? defaultMinContribution(tierTwo.baseline)
      : BigInt(credit.min_counterparty_contribution);
  const stored: SettlementRecord[] = history.value.map((entry) => ({
    serviceId: entry.record.service_id,
    ownerDid: entry.record.owner_did ?? null,
    denom: entry.record.denom,
    amount: BigInt(entry.record.amount),
    settledAt: BigInt(entry.record.settled_at),
    firstDeliveryAt: BigInt(entry.record.first_delivery_at),
    curated: entry.record.curated,
    bonded: entry.record.bonded,
    onTime: entry.record.on_time,
  }));
  // From 0.6.0 a record with no owner (written before) counts under the owner the registry names.
  let records = stored;
  if (byOwner) {
    const owners = new Map(
      (await sql<{ service_id: string; owner_did: string }[]>`SELECT service_id, owner_did FROM indexer.service`).map((row) => [row.service_id, row.owner_did]),
    );
    records = fillOwners(stored, (serviceId) => owners.get(serviceId) ?? null);
  }
  // As the book reads it: a Bond contract from 0.4.0 says what counts toward credit, which includes a Bond
  // under notice until its credit grace ends; an older one says only what is free.
  const counted = (entry: { readonly free: string; readonly credit?: string }): bigint => BigInt(entry.credit ?? entry.free);
  const bonds: BondEntry[] = free.value.entries
    .filter((entry) => counted(entry) > 0n)
    .map((entry) => ({ serviceId: entry.service_id, denom, amount: counted(entry) }));
  const freeByService = new Map(free.value.entries.map((entry) => [entry.service_id, entry.free]));
  const lowTime = Math.min(blockTime.value, after.value.time);
  const highTime = after.value.time;
  const paramsAt = (evaluatedAt: number): LimitParams => ({
    denom,
    ...(byOwner ? { countBy: "owner" as const, personDid: did } : {}),
    terms,
    growthFactorBps: BigInt(config.value.growth_factor_bps),
    rampSecs: BigInt(config.value.ramp_secs),
    evaluatedAt: BigInt(evaluatedAt),
    minCounterpartyContribution: minContribution,
  });
  // The book reads a refused computation as zero (`unwrap_or_default`), and so does this check.
  const portAt = (evaluatedAt: number): bigint => {
    if (terms.ceiling === 0n) return 0n;
    const limit = creditLimit(records, bonds, paramsAt(evaluatedAt));
    return limit.ok ? limit.value : 0n;
  };
  const low = portAt(lowTime);
  const high = portAt(highTime);
  const cap = bondCap(bonds, denom);
  const capValue = cap.ok ? cap.value : 0n;
  const delinquentIndex = (await sql<{ delinquent_tabs: number }[]>`SELECT delinquent_tabs FROM indexer.owner WHERE did = ${did}`)[0]?.delinquent_tabs;
  const difference = historyDifference(indexHistory, history.value);
  const detail: Partial<CreditView> = {
    tier,
    computed: answer.value.computed,
    ceiling: terms.ceiling.toString(),
    baseline: terms.baseline.toString(),
    bondCap: capValue.toString(),
    delinquent: answer.value.delinquent,
    counterparties: counterpartyIds.map((serviceId) => ({ serviceId, freeBond: freeByService.get(serviceId) ?? "0" })),
    settlements: history.value.length,
    evaluatedBetween: [lowTime, highTime],
    indexHistory: { agrees: difference === null, difference },
  };

  if (low !== high) {
    return withheld(
      height,
      {
        code: "EVALUATION_TIME_AMBIGUOUS",
        message: `an age-ramp step fell between ${lowTime} and ${highTime}, the bounds of the contract's clock for this query; ask again`,
        recomputed: `${low}..${high}`,
        onChain: answer.value.computed,
      },
      detail,
    );
  }
  if (low.toString() !== answer.value.computed) {
    return withheld(
      height,
      {
        code: "CROSS_CHECK_DISAGREED",
        message: `the recomputed limit and the book's computed limit differ at height ${height}`,
        recomputed: low.toString(),
        onChain: answer.value.computed,
      },
      detail,
    );
  }
  const effective = answer.value.delinquent ? 0n : minOf(low, terms.ceiling, capValue);
  if (effective.toString() !== answer.value.effective) {
    return withheld(
      height,
      {
        code: "CROSS_CHECK_DISAGREED",
        message: `the effective limit after the ceiling, the bond cap and delinquency differs from the book's at height ${height}`,
        recomputed: effective.toString(),
        onChain: answer.value.effective,
      },
      detail,
    );
  }
  if (delinquentIndex !== undefined && delinquentIndex > 0 !== answer.value.delinquent) {
    return withheld(
      height,
      {
        code: "CROSS_CHECK_DISAGREED",
        message: `the index says the person is ${delinquentIndex > 0 ? "" : "not "}delinquent and the book says otherwise at height ${height}`,
        recomputed: effective.toString(),
        onChain: answer.value.effective,
      },
      detail,
    );
  }
  return { ...base, ...detail, limit: effective.toString(), unavailable: null, height } as CreditView;
}
