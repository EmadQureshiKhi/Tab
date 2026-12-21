/**
 * The experiments behind each chosen value, as Markdown tables for the docs
 * page (`apps/docs/content/docs/operations/parameters.mdx`). Every table is a
 * mean over the same seeds, so a rerun with the same seeds prints the same
 * page.
 */

import { exits, type Exit } from "./bounds.js";
import { DAY, HOUR, creditOf, duration, testnetSet, mainnetSet, tokens, withCredit, withValues, withVault, type ParamSet } from "./params.js";
import { metrics, type Metrics } from "./metrics.js";
import { chosen } from "./choose.js";
import { inTime } from "./reaction.js";
import { MAINNET_DELAYS } from "./scenario.js";
import { testnetScenario, mainnetMec, mainnetUsdt, type MainnetOptions } from "./scenarios.js";
import { run, type Result } from "./world.js";

export interface ReportOptions {
  readonly seeds: number;
  /** Shorter runs for tests: fewer people and days. */
  readonly quick?: boolean;
}

interface Measured {
  readonly results: readonly Result[];
  readonly metrics: readonly Metrics[];
}

const mean = (xs: readonly number[]): number => (xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length);
const meanB = (xs: readonly bigint[]): bigint => (xs.length === 0 ? 0n : xs.reduce((a, b) => a + b, 0n) / BigInt(xs.length));
const pct = (x: number, digits = 1): string => `${x.toFixed(digits)}%`;
const bpsText = (v: number): string => `${v} bps`;

/** Whole tokens to at most `digits` decimals, trimmed. */
function amount(value: bigint, decimals: number, digits = 2): string {
  const scale = 10n ** BigInt(decimals - digits);
  const rounded = (value + scale / 2n) / scale;
  return tokens(rounded, digits);
}

function table(head: readonly string[], rows: readonly (readonly string[])[]): string {
  const line = (cells: readonly string[]) => `| ${cells.join(" | ")} |`;
  return [line(head), line(head.map(() => "---")), ...rows.map(line)].join("\n");
}

class Runner {
  private readonly seeds: number[];
  private readonly base: MainnetOptions;

  constructor(o: ReportOptions) {
    this.seeds = Array.from({ length: o.seeds }, (_, i) => i + 1);
    this.base = o.quick ? { people: 120, days: 40 } : {};
  }

  usdt(set: ParamSet, o: MainnetOptions = {}): Measured {
    const results = this.seeds.map((seed) => run(set, mainnetUsdt({ ...this.base, ...o, seed })));
    return { results, metrics: results.map(metrics) };
  }

  mec(set: ParamSet, o: MainnetOptions = {}): Measured {
    const results = this.seeds.map((seed) => run(set, mainnetMec({ ...this.base, ...o, seed })));
    return { results, metrics: results.map(metrics) };
  }

  testnetScenario(set: ParamSet): Measured {
    const results = this.seeds.map((seed) => run(set, testnetScenario({ seed })));
    return { results, metrics: results.map(metrics) };
  }
}

const m = (x: Measured, f: (m: Metrics) => number): number => mean(x.metrics.map(f));
const mb = (x: Measured, f: (m: Metrics) => bigint): bigint => meanB(x.metrics.map(f));
const rb = (x: Measured, f: (r: Result) => bigint): bigint => meanB(x.results.map(f));

/** Per ring id: what one ID took, its fees, the attack day, and the break-even price of an ID. */
function ring(x: Measured, id: number) {
  const rings = x.results.map((r) => r.rings.find((g) => g.id === id)).filter((g) => g !== undefined);
  const ids = BigInt(rings[0]?.ids ?? 1);
  const take = meanB(rings.map((g) => (g.takenFromServices + g.takenFromVault - g.recoveredFromRing) / ids));
  const fees = meanB(rings.map((g) => g.feesPaid / ids));
  const day = mean(rings.map((g) => g.daysToAttack ?? Number.NaN));
  return { take, fees, day, breakEven: take - fees, bond: rings[0]?.ringBond ?? 0n, vault: meanB(rings.map((g) => g.takenFromVault / ids)), back: meanB(rings.map((g) => g.recoveredFromRing / ids)) };
}

export function report(o: ReportOptions): string {
  const runner = new Runner(o);
  const main = mainnetSet();
  const D = 6;
  const out: string[] = [];
  const seedsLine = `Seeds ${runner["seeds"].join(", ")}; ${o.quick ? "quick runs (120 people, 40 days)" : "400 people over 90 days, hourly ticks"}; amounts in USDT.`;

  // ----------------------------------------------------------- the chosen set
  const chosen = runner.usdt(main);
  out.push("### The chosen mainnet set in USDT");
  out.push("");
  out.push(seedsLine);
  out.push("");
  const ages = [0, DAY, 7 * DAY, 14 * DAY, 30 * DAY, 60 * DAY];
  out.push(
    table(
      ["Age of the person on Tab", "Median limit", "90th percentile"],
      ages.map((age) => [
        age === 0 ? "first call" : duration(age),
        amount(mb(chosen, (x) => x.medianLimitByAge.get(age) ?? 0n), D),
        amount(mb(chosen, (x) => x.p90LimitByAge.get(age) ?? 0n), D),
      ]),
    ),
  );
  out.push("");
  out.push(
    table(
      ["Metric", "Result"],
      [
        ["Honest calls refused for the limit (after the agent settles and retries)", pct(m(chosen, (x) => x.refusedLimitPct), 2)],
        ["Honest calls refused while delinquent (a missed window)", pct(m(chosen, (x) => x.refusedDelinquentPct), 2)],
        ["Honest people with useful credit at their first call (one window of their spend fits)", pct(100 - m(chosen, (x) => x.neverUsefulPct) - 0, 1) + " reach it; median wait " + `${(m(chosen, (x) => (Number.isFinite(x.usefulMedianSecs) ? x.usefulMedianSecs : 0)) / DAY).toFixed(1)} d`],
        ["Honest settlements that were late and earn nothing", pct(m(chosen, (x) => x.lateRecordPct), 2)],
        ["Honest people whose 512-record history wrapped", pct(m(chosen, (x) => x.wrappedPct), 1)],
        ["Unpaid per defaulter", amount(mb(chosen, (x) => x.lossPerDefaulter), D)],
        ["Peak open charges at one honest service against its own Bond (a person's cap sums all their services' Bonds, so one service's charges can exceed its own)", pct(m(chosen, (x) => x.peakBondUtilisationPct), 0)],
        ["Treasury revenue (its share of the protocol fee plus the vault's treasury share), in basis points of settled volume", m(chosen, (x) => x.feeOfVolumeBps).toFixed(1)],
        ["Cover pool: kept from fees / paid to curated services / paid back by settlements", `${amount(mb(chosen, (x) => x.coverFunded), D)} / ${amount(mb(chosen, (x) => x.coverPaid), D)} / ${amount(mb(chosen, (x) => x.coverRefilled), D)}`],
        ["Cover pool at the end: left / paid and never paid back / still claimable that it cannot pay", `${amount(mb(chosen, (x) => x.coverLeft), D)} / ${amount(mb(chosen, (x) => x.coverLost), D)} / ${amount(mb(chosen, (x) => x.coverShortfall), D)}`],
        ["Escalated disputes curation let expire, split in half", pct(m(chosen, (x) => x.splitPct), 1)],
        ["Disputes decided against the fair side because a party ran out of time", pct(m(chosen, (x) => x.wrongOutcomePct), 1)],
        ["Vault lenders' loss, basis points of cash advanced", m(chosen, (x) => x.vaultLenderLossBps).toFixed(2)],
        ["Vault lenders' realised income over the run, basis points of deposits", m(chosen, (x) => x.vaultYieldBps).toFixed(0)],
      ],
    ),
  );
  out.push("");

  // ---------------------------------------------------- baseline and ceiling
  out.push("### Baseline and ceiling (USDT)");
  out.push("");
  const bc: [number, number][] = [
    [0.25, 20],
    [0.5, 5],
    [0.5, 10],
    [0.5, 20],
    [1, 20],
  ];
  const rowsBc = bc.map(([b, c]) => {
    const set = withCredit(main, "uusdt", { baseline: String(b * 1e6), ceiling: String(c * 1e6) });
    const x = runner.usdt(set);
    const r4 = ring(x, 0);
    const r3 = ring(x, 1);
    return [
      `${b} / ${c}`,
      pct(m(x, (y) => y.refusedLimitPct), 2),
      amount(mb(x, (y) => y.medianLimitByAge.get(60 * DAY) ?? 0n), D),
      amount(mb(x, (y) => y.p90LimitByAge.get(60 * DAY) ?? 0n), D),
      amount(mb(x, (y) => y.lossPerDefaulter), D),
      `${amount(r4.take, D)} (${amount(r4.fees, D)} fees)`,
      amount(r3.take, D),
    ];
  });
  out.push(
    table(
      ["Baseline / ceiling", "Honest refused (limit)", "Median at 60 d", "p90 at 60 d", "Unpaid per defaulter", "Ring of 4 services: taken per ID", "Ring of 3: per ID"],
      rowsBc,
    ),
  );
  out.push("");

  // -------------------------------------------------------- growth and ramp
  out.push("### Growth factor and age ramp");
  out.push("");
  const gr: [number, number][] = [
    [2500, 30],
    [5000, 14],
    [5000, 30],
    [5000, 60],
    [10000, 30],
  ];
  out.push(
    table(
      ["Growth factor (bps) / ramp", "Median at 30 d", "p90 at 30 d", "p90 at 60 d", "Ring of 4: days to attack", "Ring of 4: fees per ID"],
      gr.map(([g, ramp]) => {
        const x = runner.usdt(withValues(main, { growth_factor_bps: g, ramp_secs: ramp * DAY }));
        const r4 = ring(x, 0);
        return [
          `${g} / ${ramp} d`,
          amount(mb(x, (y) => y.medianLimitByAge.get(30 * DAY) ?? 0n), D),
          amount(mb(x, (y) => y.p90LimitByAge.get(30 * DAY) ?? 0n), D),
          amount(mb(x, (y) => y.p90LimitByAge.get(60 * DAY) ?? 0n), D),
          r4.day.toFixed(1),
          amount(r4.fees, D),
        ];
      }),
    ),
  );
  out.push("");

  // ------------------------------------------------------ settlement window
  out.push("### Settlement window (the window services register)");
  out.push("");
  out.push("The windows follow from how often people who pay by hand look at their tabs (once a day here, skipping one day in twelve); the last row checks the 24-hour window with people who look twice a day.");
  out.push("");
  const windowRow = (label: string, h: number, o: MainnetOptions = {}) => {
    const x = runner.usdt(withValues(main, { service_settlement_window_secs: h * HOUR, service_dispute_window_secs: h * HOUR, max_settlement_window_secs: Math.max(main.max_settlement_window_secs, h * HOUR) }), o);
    return [
      label,
      pct(m(x, (y) => y.refusedDelinquentPct), 2),
      pct(m(x, (y) => y.lateRecordPct), 2),
      pct(m(x, (y) => y.wrappedPct), 1),
      `${(m(x, (y) => y.meanWaitSecs) / HOUR).toFixed(1)} h`,
      pct(m(x, (y) => y.falseWriteDownPct), 0),
    ];
  };
  out.push(
    table(
      ["Window", "Honest calls refused while delinquent", "Honest late settlements", "History wrapped", "Mean wait for a service to be paid", "Vault write-downs later paid"],
      [...[6, 12, 24, 48, 72].map((h) => windowRow(`${h} h`, h)), windowRow("24 h, hand payers look twice a day", 24, { lookEverySecs: 12 * HOUR })],
    ),
  );
  out.push("");

  // ------------------------------------------------------------ dispute cap
  out.push("### Dispute cap");
  out.push("");
  out.push(
    table(
      ["Cap", "Fair disputes refused by the cap", "Frivolous disputes opened (per run)", "Decided against the fair side by the clock"],
      [2000, 3000, 5000].map((cap) => {
        const x = runner.usdt(withValues(main, { dispute_cap_bps: cap }));
        return [
          bpsText(cap),
          pct(m(x, (y) => y.fairRefusedPct), 1),
          mean(x.results.map((r) => r.disputes.opened - r.disputes.fair)).toFixed(0),
          pct(m(x, (y) => y.wrongOutcomePct), 1),
        ];
      }),
    ),
  );
  out.push("");

  // ------------------------------------------------------- dispute windows
  out.push("### Dispute windows: who can act in time");
  out.push("");
  out.push("Share of each party able to act within the window, from the reaction times assumed below (exact, not sampled).");
  out.push("");
  const delays = MAINNET_DELAYS;
  out.push(
    table(
      ["Window", "Service answers (response)", "Owner escalates (escalation)", "Two stewards rule (ruling)"],
      [12, 24, 36, 48, 72, 96].map((h) => [`${h} h`, pct(100 * inTime(delays.service, h * HOUR)), pct(100 * inTime(delays.owner, h * HOUR)), pct(100 * inTime(delays.curation, h * HOUR))]),
    ),
  );
  out.push("");

  // --------------------------------------------------------- protocol fee
  out.push("### Protocol fee");
  out.push("");
  out.push(
    table(
      ["Fee (bps)", "Treasury revenue (this population, 90 d; the cover pool keeps its share)", "Of settled volume (bps, vault volume pays none)", "Ring of 4: fees per ID to reach the ceiling"],
      [25, 50, 100].map((f) => {
        const x = runner.usdt(withValues(main, { protocol_fee_bps: f }));
        return [String(f), amount(mb(x, (y) => y.feeRevenue), D), m(x, (y) => y.feeOfVolumeBps).toFixed(1), amount(ring(x, 0).fees, D)];
      }),
    ),
  );
  out.push("");

  // ----------------------------------------------------------------- vault
  out.push("### Vault");
  out.push("");
  out.push(
    table(
      ["Write-down after", "Write-downs later paid", "Bond and holdback taken", "Lenders' loss (bps of advanced)", "Lenders' income (bps of deposits, 90 d)"],
      [3, 5, 7, 10].map((w) => {
        const x = runner.usdt(withVault(main, { write_down_windows: w }));
        return [
          `${w} windows`,
          pct(m(x, (y) => y.falseWriteDownPct), 0),
          amount(mb(x, (y) => y.vaultBondTaken), D),
          m(x, (y) => y.vaultLenderLossBps).toFixed(2),
          m(x, (y) => y.vaultYieldBps).toFixed(0),
        ];
      }),
    ),
  );
  out.push("");
  const r2 = ring(chosen, 2);
  out.push(
    `A ring cashing out through advances on its own services drew ${amount(r2.vault, D)} USDT per ID from the vault and lost ${amount(r2.back, D)} of its own Bond and holdback to it: the Bond cover keeps every advance under the Bond that answers for it.`,
  );
  out.push("");

  // ----------------------------------------------------------- ring Bonds
  out.push("### A colluding ring against its Bond");
  out.push("");
  out.push(
    table(
      ["Bond of each ring service", "Taken per ID (4 services)", "Ring's total Bond", "Taken by 8 IDs / ring's Bond"],
      [0.000001, 2.5, 10, 100].map((b) => {
        const x = runner.usdt(main, { ringBond: BigInt(Math.round(b * 1e6)) });
        const r4 = ring(x, 0);
        const total = r4.take * 8n;
        const ratio = Number(total) / Number(r4.bond);
        return [amount(BigInt(Math.round(b * 1e6)), D, 6), amount(r4.take, D), amount(r4.bond, D, 6), r4.bond === 0n ? "-" : `${ratio < 100 ? ratio.toFixed(1) : Math.round(ratio).toLocaleString("en-US")} times`];
      }),
    ),
  );
  out.push("");

  // ---------------------------------------------------------------- MEC
  const mecRun = runner.mec(main);
  const mecCredit = creditOf(main, "umec");
  out.push("### The same population in MEC");
  out.push("");
  out.push(
    `With MEC amounts at a tenth of the USDT ones (the ratio of the two denoms' terms), the chosen MEC terms (${tokens(BigInt(mecCredit.baseline), 8)} and ${tokens(BigInt(mecCredit.ceiling), 8)} MEC) give a median limit at 60 days of ${amount(mb(mecRun, (y) => y.medianLimitByAge.get(60 * DAY) ?? 0n), 8, 4)} MEC, ${pct(m(mecRun, (y) => y.refusedLimitPct), 2)} of honest calls refused for the limit, and ${amount(ring(mecRun, 0).take, 8, 4)} MEC taken per ring ID.`,
  );
  out.push("");

  // -------------------------------------------------------------- exits
  out.push("### Exits against the migrate delay");
  out.push("");
  out.push(exitTable(exits(main), main.registry_migrate_delay_secs));
  out.push("");

  // -------------------------------------------------------------- testnet
  const f = testnetSet();
  const fr = runner.testnetScenario(f);
  out.push("### Testnet (demonstration values)");
  out.push("");
  out.push(
    table(
      ["Age", "Median limit (MEC)", "90th percentile"],
      [0, 60, 300, 900, 1800, 3600].map((age) => [
        age === 0 ? "first call" : duration(age),
        amount(mb(fr, (y) => y.medianLimitByAge.get(age) ?? 0n), 8, 4),
        amount(mb(fr, (y) => y.p90LimitByAge.get(age) ?? 0n), 8, 4),
      ]),
    ),
  );
  out.push("");
  out.push(
    `Over a three-hour demonstration (40 people, ten-second ticks, the three demo services at 0.15 MEC Bonds each): ${pct(m(fr, (y) => y.refusedLimitPct), 2)} of honest calls refused for the limit, ${pct(m(fr, (y) => y.refusedDelinquentPct), 2)} while delinquent, disputes answered in time by ${pct(m(fr, (y) => y.serviceInTimePct), 0)} of services, ${pct(m(fr, (y) => y.ownerInTimePct), 0)} of owners and ${pct(m(fr, (y) => y.curationInTimePct), 0)} of curation, the vault's 5% per-person cap refused ${mean(fr.results.map((r) => r.vault?.refusedDidCap ?? 0)).toFixed(0)} advances, and the Bond cap (${tokens((3n * 15_000_000n * 9_500n) / 10_000n, 8)} MEC) is the most a demo person reaches.`,
  );
  out.push("");
  out.push(exitTable(exits(f), f.registry_migrate_delay_secs));
  out.push("");
  return out.join("\n");
}

function exitTable(list: readonly Exit[], delay: number): string {
  return table(
    ["Exit", "Longest it takes", "Under the migrate delay"],
    list.map((e) => [e.name, duration(e.secs), e.secs < delay ? `yes (${duration(delay)})` : e.enforced ? "no" : `no (${duration(delay)}; not enforced by the contracts)`]),
  );
}

/** The parameter table at the top of the docs page: value, testnet value, bound and reason. Fast; the tests hold the page to it. */
export function parameterTable(): string {
  return table(
    ["Parameter", "Mainnet", "Testnet", "Bound", "Basis", "Why"],
    chosen().map((r) => [r.name, r.mainnet, r.testnet, r.bound, r.basis, r.reason]),
  );
}

/** Replaces the text between `{/* <name>:begin *\/}` and `{/* <name>:end *\/}` in `page`. */
export function splice(page: string, name: string, body: string): string {
  const begin = `{/* ${name}:begin */}`;
  const end = `{/* ${name}:end */}`;
  const i = page.indexOf(begin);
  const j = page.indexOf(end);
  if (i < 0 || j < i) throw new Error(`markers for ${name} not found`);
  return `${page.slice(0, i + begin.length)}\n\n${body.trim()}\n\n${page.slice(j)}`;
}
