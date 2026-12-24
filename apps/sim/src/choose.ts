/**
 * Why each value is what it is. Values that follow from a rule (a window
 * long enough for 95% of a party to act, a notice that covers a dispute) are
 * computed here and the tests hold `MAINNET` to them; values chosen from a
 * simulated trade-off carry their reason and the table that shows it.
 */

import { bounds } from "./bounds.js";
import { DAY, HOUR, TESTNET, TESTNET_VAULT, MAINNET, duration, tokens, type ParamSet } from "./params.js";
import { inTime } from "./reaction.js";
import { MAINNET_DELAYS, type DelayTable } from "./scenario.js";

/** The share of a party that must be able to act inside each dispute window. */
export const IN_TIME_TARGET = 0.95;
/** Dispute windows the rule chooses among. */
export const WINDOW_CANDIDATES = [12, 24, 36, 48, 72, 96, 120].map((h) => h * HOUR);

/** The shortest candidate window inside which `target` of a party acts. */
export function shortestWindow(delays: DelayTable, target = IN_TIME_TARGET): number {
  const hit = WINDOW_CANDIDATES.find((w) => inTime(delays, w) >= target);
  if (hit === undefined) throw new Error("no candidate window is long enough");
  return hit;
}

export interface Rule {
  readonly name: string;
  readonly reason: string;
  readonly value: (p: ParamSet) => number;
  readonly pick: () => number;
}

/** The values a rule fixes, given the reaction times in `scenario.ts`. */
export function rules(): Rule[] {
  const response = shortestWindow(MAINNET_DELAYS.service);
  const escalation = shortestWindow(MAINNET_DELAYS.owner);
  const ruling = shortestWindow(MAINNET_DELAYS.curation);
  const maxSettlement = 72 * HOUR;
  return [
    { name: "response_window_secs", reason: "95% of services answer inside it", value: (p) => p.response_window_secs, pick: () => response },
    { name: "escalation_window_secs", reason: "95% of owners escalate inside it", value: (p) => p.escalation_window_secs, pick: () => escalation },
    { name: "ruling_window_secs", reason: "95% of rulings (two of three stewards) land inside it", value: (p) => p.ruling_window_secs, pick: () => ruling },
    {
      name: "bond_notice_secs",
      reason: "the longest settlement window plus a whole dispute",
      value: (p) => p.bond_notice_secs,
      pick: () => maxSettlement + response + escalation + ruling,
    },
    { name: "curation_voting_secs", reason: "a ruling proposal stays open as long as the ruling window", value: (p) => p.curation_voting_secs, pick: () => ruling },
    { name: "max_settlement_window_secs", reason: "a day above the 48 h window services register", value: (p) => p.max_settlement_window_secs, pick: () => maxSettlement },
    { name: "service_settlement_window_secs", reason: "the shortest window with under 1% of honest calls refused for a missed window", value: (p) => p.service_settlement_window_secs, pick: () => 48 * HOUR },
    { name: "registry_migrate_delay_secs", reason: "35 days, above every exit", value: (p) => p.registry_migrate_delay_secs, pick: () => 35 * DAY },
  ];
}

/** Where a value comes from: a simulated trade-off, a rule over assumed reaction times, or kept because nothing simulated argues for a change. */
export type Basis = "simulated" | "rule" | "kept";

export interface Row {
  readonly name: string;
  readonly mainnet: string;
  readonly testnet: string;
  readonly bound: string;
  readonly basis: Basis;
  readonly reason: string;
}

const bps = (v: number): string => `${v} bps`;

/** Every deployed value with its testnet value, bound, basis and reason, in docs order. */
export function chosen(main: ParamSet = MAINNET): Row[] {
  const usd = main.credit.find((c) => c.denom === "uusdt");
  const mec = main.credit.find((c) => c.denom === "umec");
  const v = main.vault;
  const fv = TESTNET_VAULT;
  const row = (name: string, mainnet: string, testnet: string, bound: string, basis: Basis, reason: string): Row => ({ name, mainnet, testnet, bound, basis, reason });
  return [
    row("Registry timelock", `${duration(main.registry_timelock_secs)} (${duration(1 * HOUR)} at launch)`, duration(TESTNET.registry_timelock_secs), "1 s to 30 d", "kept", "Time for anyone to see a queued change and leave. One hour at launch so fixes landed quickly, then the launch's `harden` batch raised it to 48 hours. Curation can change it."),
    row("Registry timelock floor", `${duration(main.registry_min_timelock_secs)} (${duration(1 * HOUR)} for a fresh deploy, which starts at the launch timelock)`, duration(TESTNET.registry_min_timelock_secs), "1 s to the timelock, fixed at instantiation or by the migration that adds it", "rule", "No timelock change can go lower, so even a curation that lowers it as far as it can still gives a day's warning of every later change. The live mainnet registry gets it at its migration to tab-registry 0.3.0."),
    row("Migrate delay", duration(main.registry_migrate_delay_secs), duration(TESTNET.registry_migrate_delay_secs), "1 s to 120 d, fixed at instantiation; only new registry code, after this same wait, could change it", "rule", "Longer than every exit (table below), so whoever starts leaving when a migration is queued is out before it lands."),
    row("Maximum settlement window", duration(main.max_settlement_window_secs), duration(TESTNET.max_settlement_window_secs), "1 s to 30 d; within the Bond notice", "rule", "A day of room above the 48 h window services register, for services whose payers pay less often; the Bond notice is sized to it. Curation can change it, keeping it within the notice."),
    row("Settlement window services register", duration(main.service_settlement_window_secs), duration(TESTNET.max_settlement_window_secs), "at least the book's minimum, at most the maximum", "simulated", "The shortest window where one skipped day of a person who pays by hand is not a default: about 0.2% of honest calls refused while delinquent, against about 2.4% at 24 h and 22% at 6 h, and almost no person's 512-record history wraps. The cost is a service waiting about 14 h to be paid instead of 9.5 h. If people who pay by hand look twice a day, 24 h refuses as few calls but wraps one person's history in six."),
    row("Dispute window services register", duration(main.service_dispute_window_secs), duration(TESTNET.min_dispute_window_secs), "above zero, at most the settlement window", "kept", "Equal to the settlement window: a person can dispute anything they have not yet had to pay."),
    row("Book minimum settlement and dispute windows", `${duration(main.min_settlement_window_secs)} and ${duration(main.min_dispute_window_secs)}`, `${duration(TESTNET.min_settlement_window_secs)} and ${duration(TESTNET.min_dispute_window_secs)}`, "dispute above zero and at most settlement", "kept", "No service can make a person delinquent, or close their dispute window, in less than six hours."),
    row("Response, escalation and ruling windows", `${duration(main.response_window_secs)}, ${duration(main.escalation_window_secs)}, ${duration(main.ruling_window_secs)}`, `${duration(TESTNET.response_window_secs)}, ${duration(TESTNET.escalation_window_secs)}, ${duration(TESTNET.ruling_window_secs)}`, "each above zero; together under the migrate delay", "rule", "The shortest windows in which 95% of services, owners and two of three stewards act, under the reaction times assumed below; silence favours the payer, so a window too short decides disputes by the clock."),
    row("Bond withdrawal notice", duration(main.bond_notice_secs), duration(TESTNET.bond_notice_secs), "at least the maximum settlement window; twice it plus a second under the migrate delay; at most 90 d", "rule", "The longest settlement window plus a whole dispute, so a Bond cannot leave ahead of a charge it stands behind. A vault proposal waits twice the notice plus a second (23 d) before it can be accepted."),
    row("Bond credit grace", duration(main.bond_credit_grace_secs), duration(TESTNET.bond_credit_grace_secs), "below the Bond notice", "kept", "A requested withdrawal keeps counting toward its counterparties' limits for this long, so one request does not cut every limit it backs at once; it stops counting well before the Bond can leave."),
    row(
      "Tier 2 baseline and ceiling (USDT)",
      usd ? `${tokens(BigInt(usd.baseline), usd.decimals)} and ${tokens(BigInt(usd.ceiling), usd.decimals)} USDT` : "-",
      "-",
      "baseline at most ceiling",
      "simulated",
      "The baseline stays near the price of a bought ID, since anyone with an ID can take it and leave. The ceiling is what a ring with four curated services takes per ID within two days, so it sits above what 90% of honest people reach in 60 days (about 6 USDT) and no higher: halving it from 20 refused no more honest calls.",
    ),
    row(
      "Tier 2 baseline and ceiling (MEC)",
      mec ? `${tokens(BigInt(mec.baseline), mec.decimals)} and ${tokens(BigInt(mec.ceiling), mec.decimals)} MEC` : "-",
      `${tokens(BigInt(TESTNET.tier_two_baseline_umec), 8)} and ${tokens(BigInt(TESTNET.tier_two_ceiling_umec), 8)} MEC`,
      "baseline at most ceiling",
      "simulated",
      "The USDT terms at one MEC for ten USDT, the ratio of the launch terms; a listed MEC price is the trigger to revisit them. Testnet keeps 0.2 and 2 MEC so a demonstration has room from its first call.",
    ),
    row("Minimum contribution per counterparty", "10% of the baseline (default)", "10% of the baseline (default)", "any amount", "kept", "Three counterparties must each carry real on-time volume before growth; dust cannot reach the threshold."),
    row(
      "Minimum Bond for a settlement to count",
      [usd ? `${tokens(BigInt(usd.min_bond), usd.decimals)} USDT` : null, mec ? `${tokens(BigInt(mec.min_bond), mec.decimals)} MEC` : null].filter((x) => x !== null).join(", "),
      `${tokens(BigInt(TESTNET.tier_two_min_bond_umec), 8)} MEC for a fresh deploy; the live book keeps the earlier rule (one base unit) since it was migrated from tab-book 0.4.0`,
      "above zero, fixed at instantiation",
      "rule",
      "A quarter of the ceiling, the most one counterparty may give a person at the ceiling: a service bonded below it vouches for no one, and each counterparty adds at most its own Bond to growth anyway. Every honest service in the simulation holds at least twice it. Testnet keeps it small so the 0.05 MEC and 0.15 MEC testnet service Bonds count.",
    ),
    row("Growth factor", bps(main.growth_factor_bps), bps(TESTNET.growth_factor_bps), "at most 10000", "simulated", "Half of aged on-time volume becomes credit: the median honest limit triples in 60 days. Doubling it nearly halves a ring's fees and time to the ceiling; halving it halves honest growth."),
    row("Age ramp", duration(main.ramp_secs), duration(TESTNET.ramp_secs), "a positive multiple of 30 s", "simulated", "A settlement counts a quarter on its day and fully after 30 days, so honest credit follows a month of history. Its length does not slow a ring, which farms at the first-day quarter weight within two days whatever the ramp; testnet runs it in 30 minutes."),
    row("Protocol fee", bps(main.protocol_fee_bps), bps(TESTNET.protocol_fee_bps), "at most 500", "simulated", "Small against a service's margin. Financed volume pays no fee (the vault's treasury share replaces it), and half of every fee stays in the cover pool, so the treasury's revenue is about 21.5 bps of settled volume; a ring pays about 4% of the credit it farms, so the fee is not the ring defence: curation and the Bond rules are."),
    row("Cover pool share of the fee", bps(main.cover_share_bps), bps(TESTNET.cover_share_bps), "at most 10000", "kept", "Half of every protocol fee stays in the book's cover pool, which pays a curated service for a tab its person left unpaid; the treasury takes the rest, and the revenue above counts the treasury's part alone."),
    row("Claim max age", duration(main.claim_max_age_secs), duration(TESTNET.claim_max_age_secs), "1 s to 1 h", "kept", "A gateway's batch lands within minutes; an older claim is refused, not replayed."),
    row("Dispute cap", `${bps(main.dispute_cap_bps)}, ${main.max_open_disputes} open per tab`, `${bps(TESTNET.dispute_cap_bps)}, ${TESTNET.max_open_disputes} open per tab`, "at most 10000; 1 to 64 open", "simulated", "Disputes stay open for days, so their total against a person's unsettled charges builds up: at 20% the cap refused 7.8% of fair disputes against bad services, at 30% 4.4%, for about a fifth more frivolous disputes, which escrow makes worthless to the payer."),
    row("Lost-dispute cooldown", duration(main.lost_dispute_cooldown_secs), duration(TESTNET.lost_dispute_cooldown_secs), "1 s to 365 d", "kept", "For this long after a person loses a dispute, a tab of theirs with no open dispute no longer opens one past the dispute cap, so losing disputes cannot be repeated for free."),
    row("Rounds payout chunk", String(main.rounds_max_chunk), String(TESTNET.rounds_max_chunk), "above zero", "kept", "100 outputs fit one multi_send well inside a block's gas (measured on testnet)."),
    row("Curation voting period", duration(main.curation_voting_secs), duration(TESTNET.curation_voting_secs), "cw3 maximum voting period", "rule", "As long as the ruling window, so a ruling proposal never expires before the ruling could land."),
    row("Vault advance and discount", `${bps(v.advance_bps)} and ${bps(v.discount_bps)}`, `${bps(fv.advance_bps)} and ${bps(fv.discount_bps)}`, "advance minus discount at least 5000", "kept", "A service gets 78.5% of face at once; the 20% holdback absorbs disputes before any Bond is touched. Not varied in the simulation: lenders earned about 3.5% over 90 days with no loss."),
    row("Vault Bond cover", bps(v.bond_cover_bps), bps(fv.bond_cover_bps), "1 to 10000", "kept", "Advanced cash stays under the Bond that answers for it, so lenders lose only if a Bond left while the vault was silent; the simulation's lenders lost nothing by construction."),
    row("Vault per-person cap", bps(v.did_cap_bps), bps(fv.did_cap_bps), "1 to 10000", "kept", "No one person holds more than 5% of the vault; it refused no advance in either simulation."),
    row("Vault treasury share", bps(v.treasury_share_bps), bps(fv.treasury_share_bps), "at most 10000", "kept", "A tenth of the discount; lenders keep 1.35% of each financed face. 3,333 bps would make financed volume pay the treasury the same 50 bps as the fee."),
    row("Vault write-down", `${v.write_down_windows} settlement windows`, `${fv.write_down_windows} settlement windows`, "1 to 30", "simulated", "Five 48 h windows (10 days): 3% of write-downs were later paid, against 26% at three windows and none from seven, so a late but honest payer rarely costs a service its Bond, and a lender's cash is back well inside the migrate delay."),
    row("Vault minimum hold", duration(v.min_hold_secs), duration(fv.min_hold_secs), "at most 30 d", "kept", "One settlement window, so a deposit cannot ride one settlement in and out."),
  ];
}

/** Every bound broken by `p`, by name. */
export function broken(p: ParamSet): string[] {
  return bounds(p)
    .filter((b) => !b.ok)
    .map((b) => b.name);
}
