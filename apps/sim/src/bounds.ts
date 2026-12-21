/**
 * The bounds the contracts enforce on each value, mirrored so a parameter set
 * can be checked before any deploy, and the exits that must finish before a
 * queued migration can land.
 */

import { DAY, type ParamSet } from "./params.js";

/** `tab_types::registry::MAX_TIMELOCK_SECS`. */
export const MAX_TIMELOCK_SECS = 30 * DAY;
/** `tab_types::registry::MAX_MIGRATE_DELAY_SECS`. */
export const MAX_MIGRATE_DELAY_SECS = 120 * DAY;
/** `tab_types::registry::SETTLEMENT_WINDOW_CEILING_SECS`. */
export const SETTLEMENT_WINDOW_CEILING_SECS = 30 * DAY;
/** `tab_types::bond::MAX_NOTICE_SECS`. */
export const MAX_NOTICE_SECS = 90 * DAY;
/** tab-book's `MAX_OPEN_DISPUTES_LIMIT`. */
export const MAX_OPEN_DISPUTES_LIMIT = 64;
/** `tab_types::book_terms::MAX_PROTOCOL_FEE_BPS`. */
export const MAX_PROTOCOL_FEE_BPS = 500;
/** `tab_types::book_terms::MAX_CLAIM_MAX_AGE_SECS`: one hour. */
export const MAX_CLAIM_MAX_AGE_SECS = 3_600;
/** `tab_types::book::MAX_LOST_DISPUTE_COOLDOWN_SECS`. */
export const MAX_LOST_DISPUTE_COOLDOWN_SECS = 365 * DAY;
/** `tab_types::vault::MAX_MIN_HOLD_SECS`. */
export const MAX_MIN_HOLD_SECS = 30 * DAY;
/** `tab_types::vault::MAX_WRITE_DOWN_WINDOWS`. */
export const MAX_WRITE_DOWN_WINDOWS = 30;
/** `tab_types::book::MIN_FINANCE_BPS`. */
export const MIN_FINANCE_BPS = 5_000;
/** `tab_types::rounds::MAX_ROUND_SECS`: 21 days to approve plus 7 to pay. */
export const MAX_ROUND_SECS = 28 * DAY;

export interface Bound {
  readonly name: string;
  /** The rule in words, as the docs print it. */
  readonly rule: string;
  readonly ok: boolean;
  /** Enforced by a contract (true) or a deploy rule Tab keeps (false). */
  readonly enforced: boolean;
}

/** Every bound, enforced or kept by the deploy, for `p`. */
export function bounds(p: ParamSet): Bound[] {
  const disputeChain = p.response_window_secs + p.escalation_window_secs + p.ruling_window_secs;
  const v = p.vault;
  const b = (name: string, rule: string, ok: boolean, enforced = true): Bound => ({ name, rule, ok, enforced });
  const out: Bound[] = [
    b("registry_timelock_secs", "1 s to 30 d (registry)", p.registry_timelock_secs >= 1 && p.registry_timelock_secs <= MAX_TIMELOCK_SECS),
    b(
      "registry_min_timelock_secs",
      "1 s to the timelock, fixed for good (registry)",
      p.registry_min_timelock_secs >= 1 && p.registry_min_timelock_secs <= p.registry_timelock_secs,
    ),
    b("registry_migrate_delay_secs", "1 s to 120 d, fixed at instantiation (registry)", p.registry_migrate_delay_secs >= 1 && p.registry_migrate_delay_secs <= MAX_MIGRATE_DELAY_SECS),
    b("max_settlement_window_secs", "1 s to 30 d (registry)", p.max_settlement_window_secs >= 1 && p.max_settlement_window_secs <= SETTLEMENT_WINDOW_CEILING_SECS),
    b(
      "bond_notice_secs",
      "at least the maximum settlement window; twice it plus a second under the migrate delay; at most 90 d (bond)",
      p.bond_notice_secs >= p.max_settlement_window_secs && 2 * p.bond_notice_secs + 1 < p.registry_migrate_delay_secs && p.bond_notice_secs <= MAX_NOTICE_SECS,
    ),
    b(
      "bond_notice_secs covers a dispute",
      "at least the maximum settlement window plus the response, escalation and ruling windows (deploy rule)",
      p.bond_notice_secs >= p.max_settlement_window_secs + disputeChain,
      false,
    ),
    b("bond_credit_grace_secs", "below the Bond notice (bond)", p.bond_credit_grace_secs >= 0 && p.bond_credit_grace_secs < p.bond_notice_secs),
    b("dispute windows", "each above zero; together under the migrate delay (book)", p.response_window_secs > 0 && p.escalation_window_secs > 0 && p.ruling_window_secs > 0 && disputeChain < p.registry_migrate_delay_secs),
    b("claim_max_age_secs", "1 s to 1 h (book)", p.claim_max_age_secs >= 1 && p.claim_max_age_secs <= MAX_CLAIM_MAX_AGE_SECS),
    b("min_dispute_window_secs", "above zero and at most min_settlement_window_secs (book)", p.min_dispute_window_secs > 0 && p.min_dispute_window_secs <= p.min_settlement_window_secs),
    b("protocol_fee_bps", "at most 500 (book)", p.protocol_fee_bps >= 0 && p.protocol_fee_bps <= MAX_PROTOCOL_FEE_BPS),
    b("cover_share_bps", "at most 10000 (book)", p.cover_share_bps >= 0 && p.cover_share_bps <= 10_000),
    b("dispute_cap_bps", "at most 10000 (book)", p.dispute_cap_bps >= 0 && p.dispute_cap_bps <= 10_000),
    b("max_open_disputes", "1 to 64 (book)", p.max_open_disputes >= 1 && p.max_open_disputes <= MAX_OPEN_DISPUTES_LIMIT),
    b(
      "lost_dispute_cooldown_secs",
      "1 s to 365 d (book)",
      p.lost_dispute_cooldown_secs >= 1 && p.lost_dispute_cooldown_secs <= MAX_LOST_DISPUTE_COOLDOWN_SECS,
    ),
    b("growth_factor_bps", "at most 10000 (book, tab-limit)", p.growth_factor_bps >= 0 && p.growth_factor_bps <= 10_000),
    b("ramp_secs", "a positive multiple of 30 (book, tab-limit)", p.ramp_secs > 0 && p.ramp_secs % 30 === 0),
    b(
      "credit terms",
      "baseline at most ceiling, minimum Bond above zero, one entry per denom (book)",
      p.credit.every((c) => BigInt(c.baseline) <= BigInt(c.ceiling) && BigInt(c.min_bond) > 0n) && new Set(p.credit.map((c) => c.denom)).size === p.credit.length,
    ),
    b(
      "service windows",
      "0 < dispute <= settlement <= maximum settlement window (registry)",
      p.service_dispute_window_secs > 0 && p.service_dispute_window_secs <= p.service_settlement_window_secs && p.service_settlement_window_secs <= p.max_settlement_window_secs,
    ),
    b("rounds_max_chunk", "above zero (rounds)", p.rounds_max_chunk > 0),
    b("advance_bps", "1 to 10000 (vault)", v.advance_bps >= 1 && v.advance_bps <= 10_000),
    b("discount_bps", "below advance_bps, and advance minus discount at least 5000 (vault)", v.discount_bps < v.advance_bps && v.advance_bps - v.discount_bps >= MIN_FINANCE_BPS),
    b("bond_cover_bps", "1 to 10000 (vault)", v.bond_cover_bps >= 1 && v.bond_cover_bps <= 10_000),
    b("did_cap_bps", "1 to 10000 (vault)", v.did_cap_bps >= 1 && v.did_cap_bps <= 10_000),
    b("treasury_share_bps", "at most 10000 (vault)", v.treasury_share_bps >= 0 && v.treasury_share_bps <= 10_000),
    b("write_down_windows", "1 to 30 (vault)", v.write_down_windows >= 1 && v.write_down_windows <= MAX_WRITE_DOWN_WINDOWS),
    b("min_hold_secs", "at most 30 d (vault)", v.min_hold_secs >= 0 && v.min_hold_secs <= MAX_MIN_HOLD_SECS),
  ];
  return out;
}

export interface Exit {
  readonly name: string;
  readonly secs: number;
  /** The contracts refuse a configuration where this exit is not under the delay. */
  readonly enforced: boolean;
}

/**
 * Every way out that must finish before a migration queued at the same time
 * can land, at its longest.
 */
export function exits(p: ParamSet): Exit[] {
  const chain = p.response_window_secs + p.escalation_window_secs + p.ruling_window_secs;
  return [
    { name: "Bond withdrawal (request, then the notice)", secs: p.bond_notice_secs, enforced: true },
    // Twice the notice plus one second; the second is left out of the table, and the bond checks it exactly.
    { name: "Bond withdrawal while the vault does not answer (one more notice)", secs: 2 * p.bond_notice_secs, enforced: true },
    { name: "A dispute opened now: response, escalation and ruling", secs: chain, enforced: true },
    { name: "A delivery made now: its settlement window, then a dispute to the end", secs: p.max_settlement_window_secs + chain, enforced: false },
    { name: "A round's pool, created now (approve by 21 d, pay by 7 d more)", secs: MAX_ROUND_SECS, enforced: false },
    {
      name: "A vault lender: the hold, then the cash of financed tabs (settled, or written down after its windows)",
      secs: p.vault.min_hold_secs + (p.vault.write_down_windows + 1) * p.max_settlement_window_secs,
      enforced: false,
    },
  ];
}
