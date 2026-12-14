/**
 * Delegated settlement against its golden explanations, plus the properties
 * the sheet depends on: every refusal the chain gave on testnet is predicted,
 * nothing throws, and the output is deterministic.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { explainDelegation, type DelegationExplanation } from "../src/index.js";
import { DELEGATION_CASES, setupDelegation } from "./delegation-cases.js";

const here = dirname(fileURLToPath(import.meta.url));
const golden = JSON.parse(readFileSync(join(here, "golden", "delegation.json"), "utf8")) as Record<string, DelegationExplanation>;

test("every delegation case matches its golden explanation", async (t) => {
  assert.deepEqual(Object.keys(golden).sort(), DELEGATION_CASES.map((c) => c.name).sort(), "one golden entry per case");
  for (const c of DELEGATION_CASES) {
    await t.test(c.name, async () => {
      const { input, host } = setupDelegation(c);
      const actual = JSON.parse(JSON.stringify(await explainDelegation(input, host))) as DelegationExplanation;
      assert.deepEqual(actual, golden[c.name]);
    });
  }
});

const refusalsOf = (explanation: DelegationExplanation | undefined): string[] =>
  explanation?.status === "explained" ? explanation.warnings.filter((w) => w.level === "refused").map((w) => w.code) : [];

test("the refusals the chain gave on testnet are predicted before signing", () => {
  // deploy/records/testnet-delegated-settlement.json: above the budget, a key the filter refuses, after the revoke
  // (sent with the earlier settle keys; the chain's authz checks do not depend on which key).
  assert.deepEqual(refusalsOf(golden["delegate settle above the budget left"]), ["ABOVE_BUDGET"]);
  assert.deepEqual(refusalsOf(golden["delegate settle_batch_own the grant does not let through"]), ["NOT_ALLOWED_BY_GRANT"]);
  assert.deepEqual(refusalsOf(golden["delegate settle with no grant"]), ["NO_GRANT"]);
  assert.deepEqual(refusalsOf(golden["delegate settle after the grant expired"]), ["GRANT_EXPIRED"]);
  assert.deepEqual(refusalsOf(golden["delegate settle with no calls left"]), ["NO_CALLS_LEFT"]);
  assert.deepEqual(refusalsOf(golden["revoke with no grant in force"]), ["NO_GRANT"]);
  assert.deepEqual(refusalsOf(golden["grant to yourself"]), ["GRANTEE_IS_GRANTER"]);
  assert.deepEqual(refusalsOf(golden["grant with an expiry already past"]), ["EXPIRY_PAST"]);
  assert.deepEqual(refusalsOf(golden["delegate settles the person's tab within the grant"]), []);
  // tab-book refuses settle_own and settle_batch_own for anyone else's tab.
  assert.deepEqual(refusalsOf(golden["delegate aims the grant at another person's tab"]), ["NOT_OWN_TAB"]);
  assert.deepEqual(refusalsOf(golden["delegate settle_batch_own with another person's tab in it"]), ["NOT_OWN_TAB"]);
  // A non-settlement never reaches the chain from Tab: it is not explained, so the app will not offer it.
  assert.equal(golden["delegate exec of a message that is not a settlement"]?.status, "cannot_explain");
  assert.equal(golden["grant letting through a message that is not a settlement"]?.status, "cannot_explain");
  // Nor does a grant or exec of plain settle, which would let a delegate pay anyone's tabs.
  assert.equal(golden["grant letting through plain settle, which pays anyone's tabs"]?.status, "cannot_explain");
  assert.equal(golden["delegate exec of plain settle, which a grant should never let through"]?.status, "cannot_explain");
});

test("every grant sheet says the budget pays only the person's own tabs", () => {
  for (const c of DELEGATION_CASES) {
    const result = golden[c.name];
    if (c.input.type !== "grant" || result?.status !== "explained") continue;
    assert.ok(result.facts.some((f) => f.label === "Whose tabs" && /Only yours/.test(f.value)), c.name);
    assert.ok(!result.warnings.some((w) => w.code === "ANY_TAB"), c.name);
  }
});

test("the delegate's settle is explained as the book sees it: the person pays, the delegate pays only the fee", () => {
  const result = golden["delegate settles the person's tab within the grant"];
  assert.equal(result?.status, "explained");
  if (result?.status !== "explained") return;
  assert.equal(result.inner?.message, "settle_own");
  assert.equal(result.inner?.sender, result.parties.find((p) => p.role.startsWith("Person who pays"))?.address);
  assert.match(result.fee.sentence, /delegate, pay the network fee/);
});

test("a delegate key with no ME ID is shown as a key, never as a refused person", () => {
  const result = golden["grant to a key with no ME ID"];
  assert.equal(result?.status, "explained");
  if (result?.status !== "explained") return;
  assert.equal(result.parties[0]?.holder, "agent_key");
  assert.equal(result.parties[0]?.me_id, null);
  assert.deepEqual(refusalsOf(result), []);
});

test("explanations are deterministic", async () => {
  for (const c of DELEGATION_CASES.slice(0, 6)) {
    const a = setupDelegation(c);
    const b = setupDelegation(c);
    assert.deepEqual(JSON.stringify(await explainDelegation(a.input, a.host)), JSON.stringify(await explainDelegation(b.input, b.host)));
  }
});
