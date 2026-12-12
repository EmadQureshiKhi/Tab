/**
 * The AI paragraph may repeat the explanation's numbers but never introduce
 * or alter one: every digit-bearing token must be copied verbatim, and number
 * words too.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { AI_SUMMARY_LABEL, checkAiSummary, explain, explanationText, type Explanation } from "../src/index.js";
import { CASES, setup } from "./cases.js";

async function explained(name: string): Promise<Explanation> {
  const c = CASES.find((item) => item.name === name);
  assert.ok(c !== undefined, name);
  const { input, host } = setup(c);
  return explain(input, host);
}

test("a paragraph that only repeats the explanation's numbers is accepted and labelled", async () => {
  const explanation = await explained("book settle through 6, sponsored gas");
  const paragraph =
    "You are settling your tab with tab.demo.a for deliveries 3 to 6. You attach 0.011 MEC, exactly what is due; the 0.5% protocol fee is paid by the service, and someone else covers the gas.";
  const result = checkAiSummary(paragraph, explanation);
  assert.deepEqual(result, { status: "accepted", label: AI_SUMMARY_LABEL, text: paragraph });
});

test("addresses, hashes and dates copied verbatim are allowed", async () => {
  const explanation = await explained("rounds approve_split");
  assert.equal(explanation.status, "explained");
  if (explanation.status !== "explained") return;
  const hash = explanation.facts.find((fact) => fact.label === "Split hash you approve")?.value ?? "";
  const payee = explanation.recipients[0]?.address ?? "";
  const result = checkAiSummary(`You approve the split with hash ${hash}, which pays ${payee} among others.`, explanation);
  assert.equal(result.status, "accepted");
});

test("a paragraph that supplies or alters a number is dropped", async () => {
  const explanation = await explained("book settle through 6, sponsored gas");
  for (const [paragraph, token] of [
    ["You pay 0.021 MEC.", "0.021"],
    ["You pay 0.02MEC in total.", "0.02MEC"],
    ["The fee is 1% of the payment.", "1%"],
    ["Deliveries 3 to 7 are settled.", "7"],
    ["You pay ٣ MEC.", "٣"],
    ["You pay ½ MEC.", "½"],
    ["Leaf ② is paid.", "②"],
    ["Expect a refund by 2027-01-01.", "2027-01-01"],
  ] as const) {
    const result = checkAiSummary(paragraph, explanation);
    assert.equal(result.status, "dropped", paragraph);
    if (result.status === "dropped") assert.match(result.reason, new RegExp(token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")), paragraph);
  }
});

test("number words the explanation does not use are dropped", async () => {
  const explanation = await explained("book settle through 6, sponsored gas");
  const result = checkAiSummary("Roughly half of what you send goes to the service.", explanation);
  assert.equal(result.status, "dropped");
  if (result.status === "dropped") assert.match(result.reason, /"half"/);
  const words = checkAiSummary("You attach zero point zero one one MEC.", explanation);
  assert.equal(words.status, "accepted", "number words copied from the explanation's amount words are fine");
});

test("only one non-empty paragraph of bounded length is accepted", async () => {
  const explanation = await explained("book settle exactly what is due");
  assert.equal(checkAiSummary("   ", explanation).status, "dropped");
  assert.equal(checkAiSummary("First part.\n\nSecond part.", explanation).status, "dropped");
  assert.equal(checkAiSummary("word ".repeat(400), explanation).status, "dropped");
  const wrapped = checkAiSummary("You settle\nyour tab.", explanation);
  assert.deepEqual(wrapped, { status: "accepted", label: AI_SUMMARY_LABEL, text: "You settle your tab." });
});

test("there is nothing to summarise for a message Tab cannot explain", async () => {
  const explanation = await explained("cannot: unknown message");
  assert.equal(checkAiSummary("This withdraws everything.", explanation).status, "dropped");
  assert.match(explanationText(explanation), /Do not sign it blindly/);
});
