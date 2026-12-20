// The testnet and mainnet parameter sets, the instantiate messages built
// from them and the version-2 migrate messages. The integration tests in
// contracts/tests-integration run with the same numbers.

import { schemaErrors } from "./json-schema.mjs";

export const TESTNET = {
  registry_timelock_secs: 120,
  // The least timelock curation can ever set (tab-registry 0.3.0).
  registry_min_timelock_secs: 60,
  // Least delay of a migration, fixed at instantiation: above the Bond notice
  // (840 s) and the dispute windows together (540 s), so every exit started
  // when a migration is queued finishes before it can land. Mainnet: 35 days.
  registry_migrate_delay_secs: 1_800,
  // Services choose at most this settlement window on testnet; Tab's testnet services use it.
  max_settlement_window_secs: 300,
  // At least the longest settlement window plus the response, escalation and ruling windows.
  bond_notice_secs: 300 + 120 + 120 + 300,
  // How long a requested withdrawal still counts toward credit (tab-bond
  // 0.4.0): one settlement window, under the notice.
  bond_credit_grace_secs: 300,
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
  // Half of each protocol fee stays in the cover pool (tab-book 0.6.0).
  cover_share_bps: 5000,
  claim_max_age_secs: 300,
  dispute_cap_bps: 2000,
  max_open_disputes: 16,
  // Ten minutes without the dispute-cap exemption after a lost dispute.
  lost_dispute_cooldown_secs: 600,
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
  // The least timelock curation can ever set (tab-registry 0.3.0): 24 h. A
  // fresh deploy starts at its launch timelock, so its floor is at most that
  // (registryInstantiate); the live registry gets 24 h at its migration.
  registry_min_timelock_secs: 24 * HOUR,
  // Longer than every exit: Bond notice, the dispute chain, a 28-day round.
  registry_migrate_delay_secs: 35 * DAY,
  max_settlement_window_secs: 72 * HOUR,
  // The longest settlement window plus the response, escalation and ruling windows (11.5 d).
  bond_notice_secs: 72 * HOUR + 36 * HOUR + 72 * HOUR + 96 * HOUR,
  // How long a requested withdrawal still counts toward credit: 3 days.
  bond_credit_grace_secs: 3 * DAY,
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
  // Half of each protocol fee stays in the cover pool.
  cover_share_bps: 5000,
  // 30 days without the dispute-cap exemption after a lost dispute.
  lost_dispute_cooldown_secs: 30 * DAY,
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
  // Mainnet starts at its launch timelock; a queued set_timelock raises it.
  const timelock = p.registry_launch_timelock_secs ?? p.registry_timelock_secs;
  return {
    curation,
    timelock_secs: timelock,
    // The floor may not be above the timelock it starts at.
    min_timelock_secs: Math.min(p.registry_min_timelock_secs, timelock),
    max_settlement_window_secs: p.max_settlement_window_secs,
    tab_contracts: tabContracts,
    migrate_delay_secs: p.registry_migrate_delay_secs,
  };
}

export function bondInstantiate({ registry }, p = TESTNET) {
  return { registry, notice_secs: p.bond_notice_secs, credit_grace_secs: p.bond_credit_grace_secs };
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
    cover_share_bps: p.cover_share_bps,
    claim_max_age_secs: p.claim_max_age_secs,
    response_window_secs: p.response_window_secs,
    escalation_window_secs: p.escalation_window_secs,
    ruling_window_secs: p.ruling_window_secs,
    dispute_cap_bps: p.dispute_cap_bps,
    max_open_disputes: p.max_open_disputes,
    lost_dispute_cooldown_secs: p.lost_dispute_cooldown_secs,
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

// ---------------------------------------------------------------- contract version 2

/**
 * The key that marks what is still to be filled in a v2 migrate message.
 * `v2Migrate` reports every one left, so a message with one is never queued:
 * an unknown or missing field would only fail when the migration applies,
 * 35 days after it was queued on mainnet.
 */
export const TODO = "$todo";

/** The name the version-2 upgrade's batches, steps and record entries carry, so a later release never collides with it. */
export const V2_RELEASE = "v2";

/** A value taken from the set being upgraded: `contractRef("curation")` is that set's curation multisig. */
export const contractRef = (name) => ({ $contract: name });

/**
 * The order the migrations are queued and applied in, in one transaction.
 * The registry comes last: every other migration then runs while the
 * registry that queued it is still the code that queued it (so the registry's
 * own new code never has to read a change queued by the old one before it
 * applies), and the registry moves only once nothing else waits on it.
 * Contracts a set does not have (the vault on mainnet) are left out.
 */
export const V2_ORDER = ["tab-book", "tab-bond", "tab-rounds", "tab-vault", "tab-registry"];

/**
 * Each contract's version-2 migrate message, per network: tab-book 0.5.0 to
 * 0.6.0, tab-registry 0.2.0 to 0.3.0, tab-bond 0.3.0 to 0.4.0, tab-rounds
 * 0.3.0 to 0.4.0, and the testnet vault at its own version (its bytes change
 * with the shared crates). The launch rehearsal on testnet takes the mainnet
 * messages, as it takes every mainnet parameter. Each message holds every
 * field its contract's MigrateMsg needs from the stored version; `v2Migrate`
 * refuses one with a `$todo` left and checks each against the migrate schema
 * in contracts/schema. What each contract checks when it applies:
 * - tab-registry: `min_timelock_secs` from 1 to the stored timelock (testnet
 *   120 s; mainnet and the rehearsal 48 h); `migrate_delay_secs` absent.
 * - tab-bond: `credit_grace_secs` below the stored notice (testnet 840 s;
 *   mainnet and the rehearsal 11.5 d).
 * - tab-book: `treasury` a valid address that is not a Tab contract;
 *   `cover_share_bps` 0 to 10000; `lost_dispute_cooldown_secs` 1 s to 365 d.
 * - tab-rounds and tab-vault: `{}`.
 */
export const V2_MIGRATE = {
  testnet: {
    // The least timelock curation can set from now on (60 s).
    "tab-registry": { min_timelock_secs: TESTNET.registry_min_timelock_secs },
    // A requested withdrawal keeps counting toward credit this long (300 s).
    "tab-bond": { credit_grace_secs: TESTNET.bond_credit_grace_secs },
    // The protocol fee goes to the set's curation multisig from now on, half
    // of it stays in the cover pool, and a lost dispute takes the
    // dispute-cap exemption away for ten minutes.
    "tab-book": {
      treasury: contractRef("curation"),
      cover_share_bps: TESTNET.cover_share_bps,
      lost_dispute_cooldown_secs: TESTNET.lost_dispute_cooldown_secs,
    },
    "tab-rounds": {},
    // Same version, new bytes: the empty message every Tab contract took so far.
    "tab-vault": {},
  },
  mainnet: {
    // 24 h.
    "tab-registry": { min_timelock_secs: MAINNET.registry_min_timelock_secs },
    // 3 days.
    "tab-bond": { credit_grace_secs: MAINNET.bond_credit_grace_secs },
    // Half of each fee to the cover pool; a lost dispute takes the exemption away for 30 days.
    "tab-book": {
      treasury: contractRef("curation"),
      cover_share_bps: MAINNET.cover_share_bps,
      lost_dispute_cooldown_secs: MAINNET.lost_dispute_cooldown_secs,
    },
    "tab-rounds": {},
  },
};

/**
 * The fields of each v2 migrate message that the contract's `config` query
 * shows afterwards with the same value. The read-back after a migration
 * checks them, every other config field keeps its value, and the deployment
 * record keeps them under `parameters.applied`, which `pnpm verify:chain`
 * lays over the instantiation. Name a field here when a migrate message sets
 * another config value.
 */
export const V2_CONFIG_FIELDS = {
  "tab-registry": ["min_timelock_secs"],
  "tab-bond": ["credit_grace_secs"],
  "tab-book": ["treasury", "cover_share_bps", "lost_dispute_cooldown_secs"],
  "tab-rounds": [],
  "tab-vault": [],
};

/** Every `$todo` left in `value`: `[{ path, what }]`, the path `/` for the message itself. */
export function unfilled(value, path = "") {
  if (Array.isArray(value)) return value.flatMap((item, i) => unfilled(item, `${path}/${i}`));
  if (value === null || typeof value !== "object") return [];
  const here = Object.hasOwn(value, TODO) ? [{ path: path || "/", what: String(value[TODO]) }] : [];
  return here.concat(Object.entries(value).flatMap(([k, v]) => (k === TODO ? [] : unfilled(v, `${path}/${k}`))));
}

/** `value` with every `{ $contract: name }` replaced by `addresses[name]`; throws on a name the set does not have. */
export function resolveContracts(value, addresses) {
  if (Array.isArray(value)) return value.map((item) => resolveContracts(item, addresses));
  if (value === null || typeof value !== "object") return value;
  const keys = Object.keys(value);
  if (keys.length === 1 && keys[0] === "$contract") {
    const address = addresses[value.$contract];
    if (typeof address !== "string" || address === "") throw new Error(`the set has no ${value.$contract} address`);
    return address;
  }
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolveContracts(v, addresses)]));
}

/**
 * The v2 migrate message of `contract` for the set at `addresses` on
 * `network`, with what still stops it from being queued:
 * `{ msg, config, problems }`. `config` holds the `V2_CONFIG_FIELDS` the
 * read-back expects. `problems` lists every `$todo` left, a contract the set
 * does not name, and every way the message breaks `schema`, the contract's
 * migrate schema from contracts/schema (`null`: none was found, itself a
 * problem; left out: not checked). Never throws for the message's content,
 * so a plan can still be printed.
 */
export function v2Migrate(network, contract, addresses, { schema } = {}) {
  const table = V2_MIGRATE[network];
  if (!table) throw new Error(`no v2 migrate messages for ${network}`);
  if (!Object.hasOwn(table, contract)) return { msg: null, config: {}, problems: [`${contract}: no v2 migrate message on ${network} (V2_MIGRATE.${network} in deploy/lib/params.mjs)`] };
  const problems = unfilled(table[contract]).map((t) => `${contract} ${t.path}: ${t.what}`);
  let msg;
  try {
    msg = resolveContracts(table[contract], addresses);
  } catch (error) {
    return { msg: null, config: {}, problems: [...problems, `${contract}: ${error.message}`] };
  }
  if (schema === null) problems.push(`${contract}: no migrate schema in contracts/schema to check the message against`);
  else if (schema !== undefined && problems.length === 0) problems.push(...schemaErrors(msg, schema).map((e) => `${contract} migrate message ${e}`));
  const config = Object.fromEntries((V2_CONFIG_FIELDS[contract] ?? []).filter((k) => Object.hasOwn(msg, k)).map((k) => [k, msg[k]]));
  return { msg, config, problems };
}
