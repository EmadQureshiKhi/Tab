// scripts/v2-testnet.mjs's plan: every message it sends is built and checked
// against the version 2 schemas offline (`--dry`), its refusals follow the
// contracts' own words, and its record is one run-records and verify read.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { AGENTS, NARROWED, SERVICES, checkPlan, checked, deliveryItem, messageErrors, standInContext, stepOf, steps } from "../../scripts/lib/v2-testnet-plan.mjs";
import { collectTransactions, render } from "../../scripts/run-records.mjs";

const REPO = join(import.meta.dirname, "..", "..");
const source = (path) => readFileSync(join(REPO, path), "utf8");

test("every message of the version 2 run fits its contract's version 2 schema", () => {
  const { rows, failures } = checkPlan();
  assert.deepEqual(
    failures.map((f) => `${f.step.id}: ${f.errors.join("; ")}`),
    [],
  );
  assert.ok(rows.length >= 80, `${rows.length} messages`);
  const kinds = new Set(rows.map((r) => Object.keys(r.msg)[0]));
  for (const kind of ["fund_cover", "claim_cover", "update_agent", "record_deliveries", "resolve_expired", "request_withdraw", "cancel_withdraw", "fund", "seal_tree", "claim", "close_round", "queue_change", "freeze", "unfreeze"]) {
    assert.ok(kinds.has(kind), `the plan sends ${kind}`);
  }
});

test("the schemas are not a formality: what version 2 dropped or a message missing a field is refused", () => {
  assert.notDeepEqual(messageErrors("book", { return_credit: { did: "1", service_id: "tab.watch", denom: "umec" } }), []);
  const item = deliveryItem({ agent: "me1agent", serviceId: "tab.watch", tool: "watch.tx", units: 1, unitPrice: 500_000n, issuedAt: 1, nonce: 2, signature: "c2ln" });
  assert.deepEqual(messageErrors("book", { record_deliveries: { items: [item] } }), []);
  const { signature, ...unsigned } = item;
  assert.ok(signature);
  assert.notDeepEqual(messageErrors("book", { record_deliveries: { items: [unsigned] } }), []);
  assert.throws(() => checked("rounds", { seal_tree: { round_id: 1, root: "aa", line_count: 1, total: "1", tree_version: 2, top_hash: "bb", extra: 1 } }), /breaks the schema/);
  assert.notDeepEqual(messageErrors("registry", { queue_change: { target: { config: {} }, change: { set_timelock: {} } } }), []);
});

test("a claim carries request_hash only when it is bound to its request", () => {
  const base = { agent: "me1agent", serviceId: "tab.watch", tool: "watch.tx", units: 1, unitPrice: 500_000n, issuedAt: 1, nonce: 2, signature: "c2ln" };
  assert.equal("request_hash" in deliveryItem(base), false);
  assert.equal(deliveryItem({ ...base, requestHash: "ab".repeat(32) }).request_hash, "ab".repeat(32));
});

test("the plan's steps are unique, and each refusal it expects is in the words of the contract that refuses", () => {
  const list = steps(standInContext());
  const ids = list.map((s) => s.id);
  assert.equal(new Set(ids).size, ids.length, "step ids are unique, so no record label is used twice");
  for (const s of list) assert.ok(["tx", "refused", "anyone", "inner", "gateway", "simulated"].includes(s.kind), `${s.id}: ${s.kind}`);
  const words = {
    "tab-book": source("contracts/contracts/tab-book/src/error.rs"),
    "tab-registry": source("contracts/contracts/tab-registry/src/error.rs") + source("contracts/packages/tab-types/src/book_terms.rs"),
  };
  for (const s of list.filter((x) => x.refusal)) {
    const text = s.contract === "book" ? words["tab-book"] : words["tab-registry"];
    const stem = s.refusal.replace(/ \d+$/, "");
    assert.ok(text.includes(stem), `${s.id}: "${stem}" is how the contract refuses it`);
  }
  assert.match(source("contracts/packages/tab-types/src/book_terms.rs"), /MAX_PROTOCOL_FEE_BPS: u16 = 500;/);
  assert.equal(stepOf(list, "update_agent v2-a services").build().msg.update_agent.services.join(","), NARROWED.join(","));
  assert.ok(!NARROWED.includes(SERVICES.explain.id), "the narrowed list leaves out the service whose delivery must be refused");
  assert.deepEqual(Object.keys(AGENTS).sort(), ["v2-a", "v2-b", "v2-g", "v2-r"]);
  assert.throws(() => stepOf(list, "a step that is not in the plan"), /no step/);
});

test("--dry needs no key, no build and no chain, and passes", () => {
  const result = spawnSync(process.execPath, [join(REPO, "scripts/v2-testnet.mjs"), "--dry"], { encoding: "utf8", env: { PATH: process.env.PATH, TAB_KEYS_DIR: join(tmpdir(), "no-keys-here") } });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /messages checked against contracts\/schema, 0 failing/);
  assert.match(result.stdout, /nothing read from the chain, no key used, nothing sent/);
});

test("run-records and verify read the run's record, refusals included", () => {
  const dir = mkdtempSync(join(tmpdir(), "tab-v2-record-"));
  const hash = (n) => String(n).repeat(64).slice(0, 64).toUpperCase();
  writeFileSync(
    join(dir, "testnet-v2.json"),
    JSON.stringify({
      network: "testnet",
      chain_id: "mechain_400-1",
      txs: {
        "fund_cover": { hash: hash(1), height: 10, link: "x" },
        "open_dispute refused in the cooldown": { hash: hash(2), height: 11, expect_failure: true, refusal: "disputes would reach" },
        "record_deliveries by the gateway": { hash: hash(3), height: 12, request_hash_bound: "ab".repeat(32) },
      },
      by_other: { "resolve_expired split": { hash: hash(4), height: 13 } },
      refusals: { "queue set_book_terms above the fee cap": { simulated: true, error: "protocol_fee_bps must be at most 500" } },
      round: { tree: { root: "cd".repeat(32), split: "ef".repeat(32) } },
    }),
  );
  const txs = collectTransactions(dir);
  assert.deepEqual(
    txs.map((t) => [t.label, t.expectFailure]),
    [
      ["fund_cover", false],
      ["open_dispute refused in the cooldown", true],
      ["record_deliveries by the gateway", false],
      ["by_other resolve_expired split", false],
    ],
  );
  assert.match(render(txs), /open_dispute refused in the cooldown \(testnet-v2\), refused by design/);
});
