/**
 * Whether a person's live ME ID lets a round pay them, by the contract's own
 * rules and in its order: no ME ID (or another one than the payout names), not
 * active, another region, too low a KYC level.
 *
 * tab-rounds reads each ME ID again when it pays, so this is a forecast made
 * before any money moves, not a promise.
 */

import type { MeChainConfig, MeIdLookup } from "@tabai/chain";
import { ok, type Result } from "@tabai/shared";

import { upstreamError } from "../errors.js";
import type { Payout, PayoutList } from "./payouts.js";
import { regionProblem, type RegionProblem } from "./regions.js";

/** Whom a round pays: an active ME ID in exactly this region, at this KYC level or above. */
export interface PayeeRules {
  readonly region: string;
  /** 1 to 5. */
  readonly minKyc: number;
}

/** Why a round would skip a person, in the contract's own words. */
export type SkipReason = "no_id" | "inactive" | "region" | "kyc";

/** Reads the live ME ID of an address. */
export type MeIdReader = (address: string) => Promise<Result<MeIdLookup>>;

export interface PayeeStanding {
  readonly payout: Payout;
  /** Absent when the round would pay this person now. */
  readonly skip?: SkipReason;
  /** What a person reads. */
  readonly words: string;
  /** The ME ID number the payout is pinned to; absent when the address has none. */
  readonly did?: string;
  readonly kycLevel?: number;
  readonly region?: string;
}

export interface PayoutCheck {
  readonly rules: PayeeRules;
  readonly denom: string;
  readonly payees: readonly PayeeStanding[];
  /** Those the round would pay now. */
  readonly payable: readonly PayeeStanding[];
  /** Those it would skip now. */
  readonly skipped: readonly PayeeStanding[];
  readonly payableTotal: bigint;
  readonly skippedTotal: bigint;
  /** Set when nobody here is in the region asked for: the region itself may be the mistake. */
  readonly regionProblem?: RegionProblem;
}

/** The contract's verdict on one ME ID. `did` is the ME ID the payout is pinned to, when it is. */
export function skipReasonOf(lookup: MeIdLookup, rules: PayeeRules, did?: string): { readonly skip?: SkipReason; readonly words: string } {
  if (!lookup.found) return { skip: "no_id", words: "no ME ID on this address (a sub-account has none of its own; the main ME Pass address does)" };
  const { id } = lookup;
  if (did !== undefined && id.did !== did) return { skip: "no_id", words: `the address now holds ME ID ${id.did}, not ${did}` };
  if (!id.active) return { skip: "inactive", words: `ME ID ${id.did} is not active` };
  if (id.regionId !== rules.region) return { skip: "region", words: `ME ID ${id.did} is in region ${id.regionId}, not ${rules.region}` };
  if (id.kycLevel < rules.minKyc) return { skip: "kyc", words: `ME ID ${id.did} is at KYC level ${id.kycLevel}, below ${rules.minKyc}` };
  return { words: `ME ID ${id.did}, KYC level ${id.kycLevel}, region ${id.regionId}` };
}

/** Runs `work` over `items` with at most `width` at once, keeping their order. */
export async function pooled<T, R>(items: readonly T[], width: number, work: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(Math.max(1, width), items.length) }, async () => {
      for (let at = next++; at < items.length; at = next++) out[at] = await work(items[at] as T, at);
    }),
  );
  return out;
}

/** How many ME IDs are read at once. */
const READS_AT_ONCE = 8;

/**
 * Reads every payee's live ME ID and sorts out who would be paid. A read that
 * fails is never taken as "no ME ID": the whole check fails instead, naming
 * the lines, and can be run again. `approvers` are the regions of a new round's approvers.
 */
export async function checkPayees(
  context: { readonly readId: MeIdReader; readonly chain: { readonly config: MeChainConfig } },
  list: Pick<PayoutList, "payouts" | "denom">,
  rules: PayeeRules,
  approvers?: readonly string[],
): Promise<Result<PayoutCheck>> {
  const reads = await pooled(list.payouts, READS_AT_ONCE, (payout) => context.readId(payout.address));
  const unread = list.payouts.flatMap((payout, index) => (reads[index]?.ok === true ? [] : [payout.line]));
  const failed = reads.find((read) => !read.ok);
  if (failed !== undefined && !failed.ok) {
    return upstreamError(
      "ME_ID_UNREADABLE",
      `the ME ID of ${unread.length} of ${list.payouts.length} people could not be read (line ${unread.slice(0, 10).join(", ")}${unread.length > 10 ? " and more" : ""}); run the check again: ${failed.error.message}`,
      { retryable: true, details: { lines: unread.slice(0, 200).join(",") } },
    );
  }
  const payees = list.payouts.map((payout, index): PayeeStanding => {
    const lookup = (reads[index] as { value: MeIdLookup }).value;
    const verdict = skipReasonOf(lookup, rules, payout.did);
    return { payout, ...verdict, ...(lookup.found ? { did: lookup.id.did, kycLevel: lookup.id.kycLevel, region: lookup.id.regionId } : {}) };
  });
  const payable = payees.filter((payee) => payee.skip === undefined);
  const skipped = payees.filter((payee) => payee.skip !== undefined);
  const sum = (part: readonly PayeeStanding[]): bigint => part.reduce((total, payee) => total + payee.payout.amount, 0n);
  const problem = await regionProblem(context.chain.config, rules.region, payees.flatMap((payee) => payee.region ?? []), approvers);
  return ok({ rules, denom: list.denom, payees, payable, skipped, payableTotal: sum(payable), skippedTotal: sum(skipped), ...(problem === undefined ? {} : { regionProblem: problem }) });
}
