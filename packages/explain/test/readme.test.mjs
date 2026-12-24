/** Every example in the README runs as written, against a stand-in for the node. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { EXPLAINED_KINDS } from "../dist/index.js";

const readme = readFileSync(new URL("../README.md", import.meta.url), "utf8");
const examples = [...readme.matchAll(/^```js\n([\s\S]*?)^```$/gm)].map((match) => match[1]);
const built = new URL("../dist/index.js", import.meta.url).href;

/** Runs one example and returns what it printed. */
async function run(example, answers) {
  const { fetch } = globalThis;
  const { log } = console;
  const printed = [];
  globalThis.fetch = async (url) => {
    const { pathname, search } = new URL(url);
    const noMeId = [500, { code: 2, message: "codespace did code 111: DID not found" }];
    const [status, body] = answers[pathname + search] ?? (pathname === "/metaearth/did/did" ? noMeId : [501, { message: "not known here" }]);
    return new Response(JSON.stringify(body), { status });
  };
  console.log = (line) => printed.push(line);
  try {
    const code = `${example.replaceAll('"@trytabai/explain"', JSON.stringify(built))}\n//# ${Math.random()}`;
    await import(`data:text/javascript;base64,${Buffer.from(code).toString("base64")}`);
  } finally {
    globalThis.fetch = fetch;
    console.log = log;
  }
  return printed;
}

const SENDER = "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m";
const balance = (amount) => ({ [`/cosmos/bank/v1beta1/balances/${SENDER}/by_denom?denom=umec`]: [200, { balance: { denom: "umec", amount } }] });

test("the README has the four examples this file runs", () => assert.equal(examples.length, 4));

test("before signing", async () => {
  const sentence = `${SENDER} sends 0.05 MEC to me1gvtxss79kgcu0spdq3elhlpsvjxy39l98szmsa.`;
  assert.deepEqual(await run(examples[0], balance("9000000")), ["ok", sentence]);
  const [verdict, , reason] = await run(examples[0], balance("1"));
  assert.equal(verdict, "refused");
  assert.match(reason, /holds 0\.00000001 MEC, less than the 0\.05 MEC/);
  assert.equal((await run(examples[0], {}))[0], "caution", "a node that cannot answer is never ok");
});

test("after the fact", async () => {
  const hash = /explainTransaction\("([0-9A-F]{64})"/.exec(examples[1])[1];
  assert.deepEqual(await run(examples[1], { [`/cosmos/tx/v1beta1/txs/${hash}`]: [404, { code: 5, message: `tx not found: ${hash}` }] }), ["TX_NOT_FOUND"]);
});

test("your own contract", async () => {
  assert.deepEqual(await run(examples[2], {}), ["You join savings circle 7 and pay in for this month."]);
});

test("Tab's contracts, under the names the README gives", async () => {
  assert.match((await run(examples[3], {}))[0], /^You freeze every agent of your ME ID/);
  assert.match((await run(examples[3].replace('"tab-book":', "book:"), {}))[0], /^tab has no contract called "book"; the names are "tab-book"/);
  for (const name of EXPLAINED_KINDS) assert.ok(readme.includes(`\`"${name}"\``), name);
});
