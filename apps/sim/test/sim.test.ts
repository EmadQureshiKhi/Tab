import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { compare, drawCase, type RandomFile } from "../src/agree.js";
import { bounds, exits } from "../src/bounds.js";
import { chosen, rules } from "../src/choose.js";
import { metrics } from "../src/metrics.js";
import { DAY, TESTNET, MAINNET, testnetSet, mainnetSet } from "../src/params.js";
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
