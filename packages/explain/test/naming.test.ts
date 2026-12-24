/**
 * Tab's sign sheets say "you" to the person about to sign. For a transaction
 * already in a block the same sheets name the address that sent it. The
 * golden sheets go through it one by one: none may still say "you", and
 * `golden/named.json` holds the sentences to read after a change.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { namedLabel, namedSentence, namedSheet } from "../src/chain/naming.js";
import type { Explanation } from "../src/index.js";
import { namedSentences } from "./named.js";

const read = <T>(name: string): T => JSON.parse(readFileSync(new URL(`golden/${name}.json`, import.meta.url), "utf8")) as T;
const { cases } = read<{ cases: Record<string, Explanation> }>("explanations");
const WHO = "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m";

test("every sheet can be told to anybody: no sentence, role, amount or fact says you", () => {
  for (const [name, sheet] of Object.entries(cases)) {
    if (sheet.status !== "explained") continue;
    const { canonical: _, ...told } = namedSheet(sheet, null);
    assert.doesNotMatch(JSON.stringify(told), /\byou(?:r|rs|rself)?\b/i, name);
    // What curation, the registry and the contracts do among themselves opens with their own names.
    if (!/^(?:Curation|The registry|Tab Vault|tab-book) /.test(told.sentence)) assert.ok(told.sentence.includes(sheet.sender), name);
    assert.deepEqual(told.warnings, []);
  }
});

test("the sentences are the ones in golden/named.json", () => assert.deepEqual(namedSentences(cases), read("named")));

test("the verbs follow the address, and everything after it says they", () => {
  for (const [said, told] of [
    ["You pay 0.1 MEC to settle delivery 1.", `${WHO} pays 0.1 MEC to settle delivery 1.`],
    ["You apply queued change 4.", `${WHO} applies queued change 4.`],
    ["You fix the split of round 2 so approvers can approve it.", `${WHO} fixes the split of round 2 so approvers can approve it.`],
    ["You close round 3 and return what is left to its refund address.", `${WHO} closes round 3 and returns what is left to its refund address.`],
    ["As guardian, you freeze every agent of ME ID 7: until the owner unfreezes.", `As guardian, ${WHO} freezes every agent of ME ID 7: until the owner unfreezes.`],
    ["You remove your guardian; nobody but you can freeze your agents any more.", `${WHO} removes their guardian; nobody but them can freeze their agents any more.`],
  ] as const) {
    assert.equal(namedSentence(said, WHO), told);
  }
  assert.deepEqual(["You pay", "You place in escrow", "You (the signer)", "You (an approver)", "You", "Your shares at the write-down", "Recipient"].map(namedLabel), ["Pays", "Places in escrow", "The signer", "An approver", "The sender", "Their shares at the write-down", "Recipient"]);
});

test("a title, a label and an id stay as somebody wrote them", () => {
  assert.equal(namedSentence('You cancel round 7 "Thank \\"you\\" and return your tools" and return its whole pool.', WHO), `${WHO} cancels round 7 "Thank \\"you\\" and return your tools" and returns its whole pool.`);
  assert.equal(namedSentence("You prepay you.example for a call by your-bot.", WHO), `${WHO} prepays you.example for a call by your-bot.`);
});
