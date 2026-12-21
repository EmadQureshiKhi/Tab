import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { compare, drawCase, type RandomFile } from "../src/agree.js";
import { bounds, exits } from "../src/bounds.js";
import { chosen, rules } from "../src/choose.js";
import { metrics } from "../src/metrics.js";
import { DAY, TESTNET, MAINNET, testnetSet, mainnetSet, withValues } from "../src/params.js";
import { parameterTable } from "../src/report.js";
import { SplitMix64 } from "../src/rng.js";
import { testnetScenario, mainnetUsdt } from "../src/scenarios.js";
import { run } from "../src/world.js";

const repo = new URL("../../../", import.meta.url);

test("the simulator's credit limit agrees with the contracts' tab-limit on every tracked random case", () => {
  const file = JSON.parse(readFileSync(new URL("contracts/packages/tab-limit/golden/random.json", repo), "utf8")) as RandomFile;
  assert.equal(file.cases.length, file.count);
  assert.ok(file.count >= 500);
  const diff = compare(file);
  assert.deepEqual(diff, [], `first disagreements: ${JSON.stringify(diff.slice(0, 3))}`);
});

test("the random cases reach growth, refusals and every filter", () => {
  const rng = new SplitMix64(123n);
  const cases = Array.from({ length: 200 }, () => drawCase(rng));
  assert.ok(cases.some((c) => c.history.length > 512));
  assert.ok(cases.some((c) => c.history.some((r) => !r.onTime)));
  assert.ok(cases.some((c) => c.history.some((r) => r.firstDeliveryAt === 0n)));
});

test("the deployed values sit inside every bound the contracts enforce", () => {
  for (const [name, set] of [
    ["testnet", testnetSet()],
    ["mainnet", mainnetSet()],
  ] as const) {
    const broken = bounds(set).filter((b) => !b.ok);
    assert.deepEqual(broken, [], `${name}: ${broken.map((b) => b.name).join(", ")}`);
  }
});

test("the claim age bound is tab-book's: 1 s to one hour, at instantiation and in every terms change", () => {
  const claimAge = (secs: number) => bounds(withValues(mainnetSet(), { claim_max_age_secs: secs })).find((b) => b.name === "claim_max_age_secs");
  assert.equal(claimAge(0)?.ok, false);
  assert.equal(claimAge(1)?.ok, true);
  assert.equal(claimAge(3_600)?.ok, true);
  assert.equal(claimAge(3_601)?.ok, false);
  assert.equal(claimAge(300)?.rule, "1 s to 1 h (book)");
  assert.equal(chosen().find((row) => row.name === "Claim max age")?.bound, "1 s to 1 h");
});

test("every mainnet exit finishes before a migration queued with it can land", () => {
  const set = mainnetSet();
  assert.equal(set.registry_migrate_delay_secs, 35 * DAY);
  for (const e of exits(set)) assert.ok(e.secs < set.registry_migrate_delay_secs, `${e.name}: ${e.secs} s`);
});

test("the testnet set is the deployed TESTNET set, unchanged", () => {
  const set = testnetSet();
  assert.equal(set.ramp_secs, TESTNET.ramp_secs);
  assert.equal(set.credit[0]?.baseline, TESTNET.tier_two_baseline_umec);
  assert.equal(set.bond_notice_secs, TESTNET.bond_notice_secs);
});

test("each mainnet value is the one its rule picks", () => {
  for (const rule of rules()) {
    assert.equal(rule.value(MAINNET), rule.pick(), `${rule.name}: ${rule.reason}`);
  }
  assert.ok(chosen().length >= 10);
});

test("the docs page's parameter table is current", () => {
  const page = readFileSync(new URL("apps/docs/content/docs/operations/parameters.mdx", repo), "utf8");
  const begin = page.indexOf("{/* parameters:begin */}");
  const end = page.indexOf("{/* parameters:end */}");
  assert.ok(begin >= 0 && end > begin, "markers present");
  const inPage = page.slice(begin + "{/* parameters:begin */}".length, end).trim();
  assert.equal(inPage, parameterTable().trim(), "regenerate with: pnpm --filter @tabai/sim sim report --write");
});

test("a run is deterministic for a seed", () => {
  const scenario = testnetScenario({ seed: 7, people: 12 });
  const a = metrics(run(testnetSet(), scenario));
  const b = metrics(run(testnetSet(), scenario));
  assert.deepEqual(a, b);
});

test("a short mainnet run keeps the book's invariants", () => {
  const r = run(mainnetSet(), mainnetUsdt({ seed: 3, people: 60, days: 20 }));
  const m = metrics(r);
  // Credit never exceeds the ceiling, and nobody lends without a Bond behind it.
  for (const values of r.honest.limitByAge.values()) for (const v of values) assert.ok(v <= 10_000_000n);
  assert.ok(r.honest.attempted > 0);
  assert.ok(m.refusedLimitPct >= 0 && m.refusedLimitPct < 100);
  assert.equal(r.vault?.lenderLoss ?? 0n, 0n, "the Bond cover keeps lenders whole");
  // A ring with four curated services reaches the ceiling per ID; with three it stops at four times the baseline.
  const four = r.rings.find((g) => g.id === 0);
  const three = r.rings.find((g) => g.id === 1);
  assert.ok(four && four.limitAtAttack.every((l) => l === 10_000_000n));
  assert.ok(three && three.limitAtAttack.every((l) => l === 2_000_000n));
});

test("revenue counts only the treasury's share of the fee, and the cover pool balances", () => {
  const r = run(mainnetSet(), mainnetUsdt({ seed: 3, people: 60, days: 20 }));
  const m = metrics(r);
  assert.equal(r.fees.treasury + r.fees.cover, r.fees.protocol, "every fee goes to the treasury or the pool");
  assert.equal(m.feeRevenue, r.fees.treasury + r.fees.vaultTreasury, "the pool's share is not revenue");
  assert.ok(r.fees.cover > 0n && r.fees.cover <= r.fees.protocol / 2n, "the pool keeps half of each fee, rounded down");
  // Nothing leaves the pool but cover, and nothing enters it but its fee share and repayments.
  assert.equal(r.cover.funded + r.cover.refilled - r.cover.paid, r.cover.pool);
  assert.ok(r.cover.claims > 0, "curated services claimed cover for delinquent tabs");
  assert.ok(r.cover.lost <= r.cover.paid);
  // With no share for the pool, revenue is the whole fee and the pool never pays.
  const none = run(withValues(mainnetSet(), { cover_share_bps: 0 }), mainnetUsdt({ seed: 3, people: 60, days: 20 }));
  assert.equal(none.fees.cover, 0n);
  assert.equal(none.cover.paid, 0n);
  assert.equal(none.fees.treasury, none.fees.protocol);
});

test("a lost dispute takes the cap exemption away for the cooldown", () => {
  let shorter = 0;
  let longer = 0;
  for (const seed of [3, 4, 5]) {
    const scenario = mainnetUsdt({ seed, people: 60, days: 20 });
    shorter += run(withValues(mainnetSet(), { lost_dispute_cooldown_secs: 1 }), scenario).disputes.refused;
    longer += run(withValues(mainnetSet(), { lost_dispute_cooldown_secs: 365 * DAY }), scenario).disputes.refused;
  }
  assert.ok(longer > shorter, `refused by the cap: ${longer} with a year's cooldown, ${shorter} with one second`);
});

test("a silent curation splits an escalated dispute", () => {
  const r = run(mainnetSet(), mainnetUsdt({ seed: 3, people: 60, days: 20 }));
  assert.ok(r.disputes.split > 0);
  assert.ok(metrics(r).splitPct > 0 && metrics(r).splitPct < 100);
});

test("a requested Bond withdrawal keeps counting for credit through the grace", () => {
  const base = mainnetUsdt({ seed: 3, people: 60, days: 20 });
  const leaving = { ...base, services: base.services.map((s) => (s.ring === null ? { ...s, withdrawAt: 5 * DAY } : s)) };
  const withGrace = run(withValues(mainnetSet(), { bond_credit_grace_secs: 30 * DAY }), leaving);
  const without = run(withValues(mainnetSet(), { bond_credit_grace_secs: 0 }), leaving);
  // With the grace the Bonds count to the end of this run; without it, credit falls from day 5.
  assert.ok(without.honest.refusedLimit > withGrace.honest.refusedLimit, `${without.honest.refusedLimit} refused without the grace, ${withGrace.honest.refusedLimit} with it`);
  const stay = run(withValues(mainnetSet(), { bond_credit_grace_secs: 30 * DAY }), base);
  assert.equal(withGrace.honest.refusedLimit, stay.honest.refusedLimit, "inside the grace, a leaving Bond counts as if it stayed");
});
