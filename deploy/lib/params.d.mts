// Types for params.mjs, so TypeScript readers (apps/sim) check what they use.

export interface TestnetParams {
  readonly registry_timelock_secs: number;
  readonly registry_migrate_delay_secs: number;
  readonly max_settlement_window_secs: number;
  readonly bond_notice_secs: number;
  readonly response_window_secs: number;
  readonly escalation_window_secs: number;
  readonly ruling_window_secs: number;
  readonly min_settlement_window_secs: number;
  readonly min_dispute_window_secs: number;
  readonly ramp_secs: number;
  readonly tier_two_baseline_umec: string;
  readonly tier_two_ceiling_umec: string;
  readonly tier_two_min_bond_umec: string;
  readonly growth_factor_bps: number;
  readonly protocol_fee_bps: number;
  readonly claim_max_age_secs: number;
  readonly dispute_cap_bps: number;
  readonly max_open_disputes: number;
  readonly rounds_max_chunk: number;
  readonly curation_voting_secs: number;
}

export interface VaultParamValues {
  readonly advance_bps: number;
  readonly discount_bps: number;
  readonly bond_cover_bps: number;
  readonly did_cap_bps: number;
  readonly treasury_share_bps: number;
  readonly write_down_windows: number;
  readonly min_hold_secs: number;
}

export interface CreditValues {
  readonly denom: string;
  readonly decimals: number;
  readonly baseline: string;
  readonly ceiling: string;
  readonly min_counterparty_contribution: string | null;
  readonly min_bond: string;
}

export interface MainnetParams {
  readonly registry_timelock_secs: number;
  readonly registry_launch_timelock_secs: number;
  readonly registry_migrate_delay_secs: number;
  readonly max_settlement_window_secs: number;
  readonly bond_notice_secs: number;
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
  readonly claim_max_age_secs: number;
  readonly dispute_cap_bps: number;
  readonly max_open_disputes: number;
  readonly rounds_max_chunk: number;
  readonly curation_voting_secs: number;
  readonly credit: readonly CreditValues[];
  readonly vault: VaultParamValues;
}

export declare const TESTNET: TestnetParams;
export declare const TESTNET_VAULT: VaultParamValues;
export declare const MAINNET: MainnetParams;
export declare const PARAMS: { readonly testnet: TestnetParams; readonly mainnet: MainnetParams };
