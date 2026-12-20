import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import {
  ageWeightBps,
  bondCap,
  BOND_CAP_BPS,
  BPS,
  CONCENTRATION_BPS,
  creditLimit,
  creditLimitDetail,
  creditLimitOrZero,
  defaultMinContribution,
  fillOwners,
  MAX_COUNTERPARTIES,
  MAX_HISTORY,
  MAX_WEIGHT_BPS,
  MIN_COUNTERPARTIES,
  MIN_WEIGHT_BPS,
  RAMP_STEPS,
  rampStepSecs,
  termsForTier,
  validateParams,
} from "../dist/index.js";

const read = (name) => JSON.parse(readFileSync(new URL(`../../../contracts/packages/tab-limit/golden/${name}`, import.meta.url), "utf8"));
/** The owner rule (tab-book 0.6.0 on). */
const golden = read("vectors.json");
/** The frozen service rule (tab-book before 0.6.0). */
const byService = read("vectors-by-service.json");

const record = (r) => ({
  serviceId: r.service_id,
  ...(r.owner_did === undefined ? {} : { ownerDid: r.owner_did }),
  denom: r.denom,
  amount: BigInt(r.amount),
  settledAt: BigInt(r.settled_at),
  firstDeliveryAt: BigInt(r.first_delivery_at),
  curated: r.curated,
  bonded: r.bonded,
  onTime: r.on_time,
});
const bond = (b) => ({ serviceId: b.service_id, denom: b.denom, amount: BigInt(b.amount) });
const params = (p) => ({
  denom: p.denom,
  ...(p.person_did === undefined ? {} : { countBy: "owner", personDid: p.person_did }),
  terms: { baseline: BigInt(p.baseline), ceiling: BigInt(p.ceiling) },
  growthFactorBps: BigInt(p.growth_factor_bps),
  rampSecs: BigInt(p.ramp_secs),
  evaluatedAt: BigInt(p.evaluated_at),
  minCounterpartyContribution: BigInt(p.min_counterparty_contribution),
});

test("the golden files are the ones this suite was written against", () => {
  assert.equal(golden.schema, "tab-limit golden vectors v2");
  assert.ok(golden.vectors.length >= 100);
  assert.ok(golden.age_weights.length >= 60);
  assert.ok(golden.vectors.every((v) => v.params.person_did !== undefined));
  assert.equal(byService.schema, "tab-limit golden vectors v1");
  assert.ok(byService.vectors.length >= 100);
  assert.ok(byService.vectors.every((v) => v.params.person_did === undefined));
});

test("constants match the crate", () => {
  const c = golden.constants;
  assert.equal(BOND_CAP_BPS, BigInt(c.bond_cap_bps));
  assert.equal(BPS, BigInt(c.bps));
  assert.equal(CONCENTRATION_BPS, BigInt(c.concentration_bps));
  assert.equal(BigInt(MAX_COUNTERPARTIES), BigInt(c.max_counterparties));
  assert.equal(BigInt(MAX_HISTORY), BigInt(c.max_history));
  assert.equal(MAX_WEIGHT_BPS, BigInt(c.max_weight_bps));
  assert.equal(BigInt(MIN_COUNTERPARTIES), BigInt(c.min_counterparties));
  assert.equal(MIN_WEIGHT_BPS, BigInt(c.min_weight_bps));
  assert.equal(RAMP_STEPS, BigInt(c.ramp_steps));
});

test("every golden age weight", () => {
  for (const w of golden.age_weights) {
    const step = rampStepSecs(BigInt(w.ramp_secs));
    assert.ok(step.ok);
    assert.equal(ageWeightBps(BigInt(w.settled_at), BigInt(w.evaluated_at), step.value), BigInt(w.weight_bps), JSON.stringify(w));
  }
});

for (const [file, set] of [["owner rule", golden], ["service rule", byService]]) {
  for (const [index, vector] of set.vectors.entries()) {
    test(`${file} limit vector ${index}: ${vector.name}`, () => {
      const history = vector.history.map(record);
      const bonds = vector.bonds.map(bond);
      const p = params(vector.params);
      const result = creditLimit(history, bonds, p);
      if (vector.expected.error !== undefined) {
        assert.equal(result.ok, false);
        assert.equal(result.error.details.reason, vector.expected.error);
        assert.equal(creditLimitOrZero(history, bonds, p), 0n);
        return;
      }
      assert.ok(result.ok, result.ok ? "" : result.error.message);
      assert.equal(result.value, BigInt(vector.expected.limit));
      assert.equal(creditLimitOrZero(history, bonds, p), BigInt(vector.expected.limit));
      const cap = bondCap(bonds, p.denom);
      assert.ok(cap.ok);
      assert.equal(cap.value, BigInt(vector.expected.bond_cap));
    });
  }
}

test("the owner rule with every service its own owner is the service rule", () => {
  for (const vector of byService.vectors) {
    const history = vector.history.map((r) => ({ ...record(r), ownerDid: `owner of ${r.service_id}` }));
    const bonds = vector.bonds.map(bond);
    const service = creditLimit(history, bonds, params(vector.params));
    const owner = creditLimit(history, bonds, { ...params(vector.params), countBy: "owner", personDid: "person" });
    assert.deepEqual(owner.ok ? owner.value : owner.error.details.reason, service.ok ? service.value : service.error.details.reason, vector.name);
  }
});

test("an owner's contribution is laid over its services' Bonds in order", () => {
  const v = golden.vectors.find((x) => x.name === "an owner's Bonds together cap its growth");
  const detail = creditLimitDetail(v.history.map(record), v.bonds.map(bond), params(v.params));
  assert.ok(detail.ok);
  assert.equal(detail.value.limit, BigInt(v.expected.limit));
  assert.deepEqual(detail.value.bondsUsed, [
    ["s1", 1_000_000n],
    ["s2", 2_000_000n],
    ["s3", 50_000_000n],
    ["s4", 50_000_000n],
  ]);
});

test("records from before 0.6.0 take their owner from the registry, as the book fills them", () => {
  const v = golden.vectors.find((x) => x.name === "four services of three owners grow");
  const stored = v.history.map((r) => ({ ...record(r), ownerDid: null }));
  const owners = new Map(v.history.map((r) => [r.service_id, r.owner_did]));
  const p = params(v.params);
  assert.equal(creditLimit(stored, v.bonds.map(bond), p).value, BigInt(v.params.baseline), "unknown owners never count");
  const filled = fillOwners(stored, (id) => owners.get(id) ?? null);
  assert.equal(creditLimit(filled, v.bonds.map(bond), p).value, BigInt(v.expected.limit));
  // A record that cannot count is left alone, and an empty owner stays unknown.
  const late = { ...stored[0], onTime: false };
  assert.equal(fillOwners([late], () => "someone")[0].ownerDid, null);
  assert.equal(fillOwners([stored[0]], () => "")[0].ownerDid, null);
  // At most 32 distinct services are read.
  const many = Array.from({ length: 40 }, (_, i) => ({ ...stored[0], serviceId: `s${i}` }));
  const seen = [];
  const filledMany = fillOwners(many, (id) => {
    seen.push(id);
    return `owner of ${id}`;
  });
  assert.equal(seen.length, 32);
  assert.equal(filledMany[39].ownerDid, null);
});

test("ramp and growth factor validation", () => {
  assert.equal(rampStepSecs(0n).ok, false);
  assert.equal(rampStepSecs(31n).ok, false);
  assert.equal(rampStepSecs(2n ** 64n * 30n).ok, false);
  assert.equal(rampStepSecs(60n).value, 2n);
  assert.equal(validateParams({ rampSecs: 30n, growthFactorBps: 10_001n }).error.details.reason, "invalid_growth_factor");
  assert.equal(validateParams({ rampSecs: 30n, growthFactorBps: -1n }).ok, false);
  assert.equal(validateParams({ rampSecs: 30n, growthFactorBps: 10_000n }).value, 1n);
});

test("age weight edges: before settlement and a zero step", () => {
  assert.equal(ageWeightBps(100n, 50n, 10n), MIN_WEIGHT_BPS);
  assert.equal(ageWeightBps(100n, 100n, 10n), MIN_WEIGHT_BPS);
  assert.equal(ageWeightBps(0n, 100n, 0n), MIN_WEIGHT_BPS);
});

test("tier terms and the default minimum contribution", () => {
  const tierTwo = { baseline: 20_000_000n, ceiling: 200_000_000n };
  assert.deepEqual(termsForTier(0, tierTwo), { baseline: 0n, ceiling: 0n });
  assert.deepEqual(termsForTier(1, tierTwo), { baseline: 0n, ceiling: 0n });
  assert.deepEqual(termsForTier(2, tierTwo), tierTwo);
  assert.equal(defaultMinContribution(20_000_009n), 2_000_000n);
});

test("inputs outside the contract's integer types are refused, not truncated", () => {
  const p = params(golden.vectors[0].params);
  const r = record(golden.vectors[0].history[0]);
  assert.equal(creditLimit([{ ...r, amount: -1n }], [], p).error.details.reason, "out_of_range");
  assert.equal(creditLimit([{ ...r, amount: 2n ** 128n }], [], p).error.details.reason, "out_of_range");
  assert.equal(creditLimit([], [{ serviceId: "s", denom: "umec", amount: -5n }], p).error.details.reason, "out_of_range");
  assert.equal(creditLimit([], [], { ...p, evaluatedAt: 2n ** 64n }).error.details.reason, "out_of_range");
  assert.equal(creditLimit([], [], { ...p, terms: { baseline: -1n, ceiling: 0n } }).error.details.reason, "out_of_range");
});

test("bonds in other denoms are ignored and a duplicate is refused only within the denom", () => {
  const bonds = [
    { serviceId: "s1", denom: "umec", amount: 100n },
    { serviceId: "s1", denom: "uusdt", amount: 100n },
  ];
  assert.equal(bondCap(bonds, "umec").value, 95n);
  assert.equal(bondCap([...bonds, { serviceId: "s1", denom: "umec", amount: 1n }], "umec").error.details.reason, "duplicate_bond");
});
