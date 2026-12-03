// The testnet and mainnet parameter sets and the instantiate messages
// built from them. The integration tests in contracts/tests-integration run
// with the same numbers.

export const TESTNET = {
  registry_timelock_secs: 120,
  // Least delay of a migration, fixed at instantiation: above the Bond notice
  // (840 s) and the dispute windows together (540 s), so every exit started
  // when a migration is queued finishes before it can land. Mainnet: 35 days.
  registry_migrate_delay_secs: 1_800,
  // Services choose at most this settlement window on testnet; Tab's testnet services use it.
  max_settlement_window_secs: 300,
  // At least the longest settlement window plus the response, escalation and ruling windows.
  bond_notice_secs: 300 + 120 + 120 + 300,
  response_window_secs: 120,
  escalation_window_secs: 120,
  ruling_window_secs: 300,
  min_settlement_window_secs: 300,
  min_dispute_window_secs: 240,
  ramp_secs: 30 * 60,
  // 0.2 MEC and 2 MEC in umec (8 decimals).
  tier_two_baseline_umec: "20000000",
  tier_two_ceiling_umec: "200000000",
  // 0.01 MEC: least free Bond for a settlement to count as bonded. Small, so
  // Tab's testnet services (0.15 MEC Bonds) count; mainnet uses a quarter of the ceiling.
  tier_two_min_bond_umec: "1000000",
  growth_factor_bps: 5000,
  protocol_fee_bps: 50,
  claim_max_age_secs: 300,
  dispute_cap_bps: 2000,
  max_open_disputes: 16,
  rounds_max_chunk: 100,
  // One day for a steward to vote on a curation proposal.
  curation_voting_secs: 86_400,
};

/**
 * The testnet vault's rates and caps (tab-vault's `VaultParams`): mainnet's,
 * with the hold at one five-minute settlement window.
 */
export const TESTNET_VAULT = {
  advance_bps: 8000,
  discount_bps: 150,
  bond_cover_bps: 9500,
  did_cap_bps: 500,
  treasury_share_bps: 1000,
  write_down_windows: 3,
  // One settlement window.
  min_hold_secs: 300,
};

const HOUR = 3_600;
const DAY = 86_400;

/**
 * Mainnet values, chosen with the simulation in apps/sim (`pnpm --filter
 * @tabai/sim sim report`); apps/docs/content/docs/operations/parameters.mdx
 * gives each value's bound, reason and the metric behind it. Book, bond and
 * registry values are fixed at instantiation except the registry's timelock
 * and maximum settlement window (curation changes, behind the timelock) and
 * the vault's values (`propose_params`).
 */
export const MAINNET = {
  // 48 h in production; the deploy starts at the launch value below and a
  // queued `set_timelock` raises it.
  registry_timelock_secs: 48 * HOUR,
  registry_launch_timelock_secs: 1 * HOUR,
  // Longer than every exit: Bond notice, the dispute chain, a 28-day round.
  registry_migrate_delay_secs: 35 * DAY,
  max_settlement_window_secs: 72 * HOUR,
  // The longest settlement window plus the response, escalation and ruling windows (11.5 d).
  bond_notice_secs: 72 * HOUR + 36 * HOUR + 72 * HOUR + 96 * HOUR,
  // The shortest windows in which 95% of services, owners and stewards act.
  response_window_secs: 36 * HOUR,
  escalation_window_secs: 72 * HOUR,
  ruling_window_secs: 96 * HOUR,
  min_settlement_window_secs: 6 * HOUR,
  min_dispute_window_secs: 6 * HOUR,
  // The windows Tab's own services register and the docs recommend.
  service_settlement_window_secs: 48 * HOUR,
  service_dispute_window_secs: 48 * HOUR,
  ramp_secs: 30 * DAY,
  growth_factor_bps: 5000,
  protocol_fee_bps: 50,
  claim_max_age_secs: 300,
  // 30%: with disputes open for days, 20% refused 6.7% of fair disputes in the simulation.
  dispute_cap_bps: 3000,
  max_open_disputes: 16,
  rounds_max_chunk: 100,
  // As long as a ruling may take, so a ruling proposal never expires first.
  curation_voting_secs: 96 * HOUR,
  // `min_bond`: least free Bond for a settlement to count as bonded, a
  // quarter of the ceiling (the most one counterparty may give a person at it).
  credit: [
    // 0.05 MEC and 1 MEC (8 decimals); minimum Bond 0.25 MEC.
    { denom: "umec", decimals: 8, baseline: "5000000", ceiling: "100000000", min_counterparty_contribution: null, min_bond: "25000000" },
    // 0.5 USDT and 10 USDT (6 decimals); minimum Bond 2.5 USDT.
    { denom: "uusdt", decimals: 6, baseline: "500000", ceiling: "10000000", min_counterparty_contribution: null, min_bond: "2500000" },
  ],
  vault: {
    advance_bps: 8000,
    discount_bps: 150,
    bond_cover_bps: 9500,
    did_cap_bps: 500,
    treasury_share_bps: 1000,
    write_down_windows: 5,
    // One settlement window of the services' 48 h.
    min_hold_secs: 2 * DAY,
  },
};

/** The values for one network. */
export const PARAMS = { testnet: TESTNET, mainnet: MAINNET };

/** tab-book's `credit` entries for a parameter set (TESTNET keeps its flat testnet keys). */
export function creditEntries(p = TESTNET) {
  if (p.credit) {
    return p.credit.map((c) => ({
      denom: c.denom,
      tier_two: { baseline: c.baseline, ceiling: c.ceiling },
      min_counterparty_contribution: c.min_counterparty_contribution,
      min_bond: c.min_bond,
    }));
  }
  return [
    {
      denom: "umec",
      tier_two: { baseline: p.tier_two_baseline_umec, ceiling: p.tier_two_ceiling_umec },
      min_counterparty_contribution: null,
      min_bond: p.tier_two_min_bond_umec,
    },
  ];
}

/** The stock cw3-fixed-multisig 1.1.2: three stewards, any two decide. */
export function curationInstantiate(stewards, p = TESTNET) {
  return {
    voters: stewards.map((addr) => ({ addr, weight: 1 })),
    threshold: { absolute_count: { weight: 2 } },
    max_voting_period: { time: p.curation_voting_secs },
  };
}

export function roundsInstantiate(p = TESTNET) {
  return { max_chunk: p.rounds_max_chunk };
}

/**
 * Rounds, bond and book are listed from the first block. Bond and book do not
 * exist yet when the registry is instantiated (they read its config when they
 * are), so they are named by their predicted instantiate2 addresses.
 */
export function registryInstantiate({ curation, tabContracts }, p = TESTNET) {
  return {
    curation,
    // Mainnet starts at its launch timelock; a queued set_timelock raises it.
    timelock_secs: p.registry_launch_timelock_secs ?? p.registry_timelock_secs,
    max_settlement_window_secs: p.max_settlement_window_secs,
    tab_contracts: tabContracts,
    migrate_delay_secs: p.registry_migrate_delay_secs,
  };
}

export function bondInstantiate({ registry }, p = TESTNET) {
  return { registry, notice_secs: p.bond_notice_secs };
}


/**
 * The testnet vault's instantiation (phase two, testnet only): its share
 * token and `TESTNET_VAULT`'s rates and caps.
 */
export const VAULT = {
  denom: "umec",
  share_name: "Tab Vault MEC",
  share_symbol: "tvMEC",
  share_decimals: 8,
  params: TESTNET_VAULT,
};

/** The vault reads the registry's config when instantiated; book and bond accept it later. */
export function vaultInstantiate({ registry, book, bond, treasury }) {
  return {
    registry,
    book,
    bond,
    treasury,
    denom: VAULT.denom,
    share_name: VAULT.share_name,
    share_symbol: VAULT.share_symbol,
    share_decimals: VAULT.share_decimals,
    params: vaultParams(),
  };
}

export function bookInstantiate({ registry, bond, curation, treasury }, p = TESTNET) {
  return {
    registry,
    bond,
    curation,
    treasury,
    protocol_fee_bps: p.protocol_fee_bps,
    claim_max_age_secs: p.claim_max_age_secs,
    response_window_secs: p.response_window_secs,
    escalation_window_secs: p.escalation_window_secs,
    ruling_window_secs: p.ruling_window_secs,
    dispute_cap_bps: p.dispute_cap_bps,
    max_open_disputes: p.max_open_disputes,
    credit: creditEntries(p),
    growth_factor_bps: p.growth_factor_bps,
    ramp_secs: p.ramp_secs,
    min_settlement_window_secs: p.min_settlement_window_secs,
    min_dispute_window_secs: p.min_dispute_window_secs,
  };
}

/** tab-vault's `params` for a network's set. */
export function vaultParams(p = TESTNET) {
  return { ...(p === TESTNET ? TESTNET_VAULT : p.vault) };
}
