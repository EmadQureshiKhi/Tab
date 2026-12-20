/**
 * Parameter sets in the shape of `deploy/lib/params.mjs`, and the per-denom
 * view the model runs on. The deployed values are imported from that file, so
 * the simulation always measures exactly what the deploy scripts instantiate.
 */

// The deploy scripts' own file, one source of truth for every deployed value.
import { TESTNET, TESTNET_VAULT, MAINNET } from "../../../deploy/lib/params.mjs";

export { TESTNET, TESTNET_VAULT, MAINNET };

export const HOUR = 3_600;
export const DAY = 86_400;

/** The vault's rates and caps, as `tab-vault` takes them. */
export interface VaultParamSet {
  readonly advance_bps: number;
  readonly discount_bps: number;
  readonly bond_cover_bps: number;
  readonly did_cap_bps: number;
  readonly treasury_share_bps: number;
  readonly write_down_windows: number;
  readonly min_hold_secs: number;
}

/** Credit terms for one denom, as tab-book's instantiate message takes them. */
export interface CreditSet {
  readonly denom: string;
  readonly decimals: number;
  readonly baseline: string;
  readonly ceiling: string;
  readonly min_counterparty_contribution: string | null;
  /** Least free Bond a service must hold when paid for the settlement to count as bonded. */
  readonly min_bond: string;
}

/** Every value the simulation varies, with the deploy file's names. */
export interface ParamSet {
  readonly registry_timelock_secs: number;
  readonly registry_min_timelock_secs: number;
  readonly registry_migrate_delay_secs: number;
  readonly max_settlement_window_secs: number;
  readonly bond_notice_secs: number;
  readonly bond_credit_grace_secs: number;
  readonly response_window_secs: number;
  readonly escalation_window_secs: number;
  readonly ruling_window_secs: number;
  readonly min_settlement_window_secs: number;
  readonly min_dispute_window_secs: number;
  readonly service_settlement_window_secs: number;
  readonly service_dispute_window_secs: number;
  readonly ramp_secs: number;
  readonly growth_factor_bps: number;
  readonly protocol_fee_bps: number;
  readonly cover_share_bps: number;
  readonly claim_max_age_secs: number;
  readonly dispute_cap_bps: number;
  readonly max_open_disputes: number;
  readonly lost_dispute_cooldown_secs: number;
  readonly rounds_max_chunk: number;
  readonly curation_voting_secs: number;
  readonly credit: readonly CreditSet[];
  readonly vault: VaultParamSet;
}

/** The testnet set as a {@link ParamSet}: TESTNET's values, the demo services' windows and the vault's testnet values. */
export function testnetSet(): ParamSet {
  return {
    registry_timelock_secs: TESTNET.registry_timelock_secs,
    registry_min_timelock_secs: TESTNET.registry_min_timelock_secs,
    registry_migrate_delay_secs: TESTNET.registry_migrate_delay_secs,
    max_settlement_window_secs: TESTNET.max_settlement_window_secs,
    bond_notice_secs: TESTNET.bond_notice_secs,
    bond_credit_grace_secs: TESTNET.bond_credit_grace_secs,
    response_window_secs: TESTNET.response_window_secs,
    escalation_window_secs: TESTNET.escalation_window_secs,
    ruling_window_secs: TESTNET.ruling_window_secs,
    min_settlement_window_secs: TESTNET.min_settlement_window_secs,
    min_dispute_window_secs: TESTNET.min_dispute_window_secs,
    service_settlement_window_secs: TESTNET.max_settlement_window_secs,
    service_dispute_window_secs: TESTNET.min_dispute_window_secs,
    ramp_secs: TESTNET.ramp_secs,
    growth_factor_bps: TESTNET.growth_factor_bps,
    protocol_fee_bps: TESTNET.protocol_fee_bps,
    cover_share_bps: TESTNET.cover_share_bps,
    claim_max_age_secs: TESTNET.claim_max_age_secs,
    dispute_cap_bps: TESTNET.dispute_cap_bps,
    max_open_disputes: TESTNET.max_open_disputes,
    lost_dispute_cooldown_secs: TESTNET.lost_dispute_cooldown_secs,
    rounds_max_chunk: TESTNET.rounds_max_chunk,
    curation_voting_secs: TESTNET.curation_voting_secs,
    credit: [
      {
        denom: "umec",
        decimals: 8,
        baseline: TESTNET.tier_two_baseline_umec,
        ceiling: TESTNET.tier_two_ceiling_umec,
        min_counterparty_contribution: null,
        min_bond: TESTNET.tier_two_min_bond_umec,
      },
    ],
    vault: TESTNET_VAULT,
  };
}

/** The mainnet set from the deploy file. */
export function mainnetSet(): ParamSet {
  return MAINNET;
}

/** One value changed, for sweeps. */
export function withValues(base: ParamSet, change: Partial<ParamSet>): ParamSet {
  return { ...base, ...change };
}

/** `base` with one denom's credit terms changed. */
export function withCredit(base: ParamSet, denom: string, change: Partial<CreditSet>): ParamSet {
  return { ...base, credit: base.credit.map((c) => (c.denom === denom ? { ...c, ...change } : c)) };
}

/** `base` with vault values changed. */
export function withVault(base: ParamSet, change: Partial<VaultParamSet>): ParamSet {
  return { ...base, vault: { ...base.vault, ...change } };
}

/** The credit terms of `denom`, or a throw: a scenario names only denoms its set covers. */
export function creditOf(set: ParamSet, denom: string): CreditSet {
  const entry = set.credit.find((c) => c.denom === denom);
  if (!entry) throw new Error(`no credit terms for ${denom}`);
  return entry;
}

/** A base-unit amount as a decimal in whole tokens, trimmed. */
export function tokens(amount: bigint, decimals: number): string {
  const negative = amount < 0n;
  const abs = negative ? -amount : amount;
  const unit = 10n ** BigInt(decimals);
  const whole = abs / unit;
  const fraction = (abs % unit).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${negative ? "-" : ""}${whole}${fraction ? `.${fraction}` : ""}`;
}

/** Seconds as a short duration: `90 s`, `5 min`, `6 h`, `35 d`. */
export function duration(secs: number): string {
  if (secs % DAY === 0 && secs >= DAY) return `${secs / DAY} d`;
  if ((2 * secs) % DAY === 0 && secs >= 3 * DAY) return `${secs / DAY} d`;
  if (secs % HOUR === 0 && secs >= HOUR) return `${secs / HOUR} h`;
  if (secs % 60 === 0 && secs >= 60) return `${secs / 60} min`;
  return `${secs} s`;
}
