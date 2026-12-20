// Types for params.mjs, so TypeScript readers (apps/sim) check what they use.

export interface TestnetParams {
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
  readonly ramp_secs: number;
  readonly tier_two_baseline_umec: string;
  readonly tier_two_ceiling_umec: string;
  readonly tier_two_min_bond_umec: string;
  readonly growth_factor_bps: number;
  readonly protocol_fee_bps: number;
  readonly cover_share_bps: number;
  readonly lost_dispute_cooldown_secs: number;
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
  readonly lost_dispute_cooldown_secs: number;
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

/** A contract of the set being upgraded, resolved to its address: `{ $contract: "curation" }`. */
export interface ContractRef {
  readonly $contract: string;
}

export declare const TODO: "$todo";
export declare const V2_RELEASE: string;
export declare const V2_ORDER: readonly string[];
export declare const V2_MIGRATE: {
  readonly testnet: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly mainnet: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
};
export declare const V2_CONFIG_FIELDS: Readonly<Record<string, readonly string[]>>;
export declare function contractRef(name: string): ContractRef;
export declare function unfilled(value: unknown, path?: string): { path: string; what: string }[];
export declare function resolveContracts<T>(value: T, addresses: Readonly<Record<string, string>>): T;
export declare function v2Migrate(
  network: "testnet" | "mainnet",
  contract: string,
  addresses: Readonly<Record<string, string>>,
  options?: { schema?: object | null },
): { msg: Record<string, unknown> | null; config: Record<string, unknown>; problems: string[] };
