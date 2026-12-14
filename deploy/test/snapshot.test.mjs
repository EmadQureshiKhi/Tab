// The pure parts of scripts/snapshot.mjs: paging through a list the way the
// contracts serve it, the canonical file text, the file name, and which
// contracts the records name. Needs no network.
//
//   cd deploy && pnpm test

import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";
import { canonicalize, collectTargets, compareDids, CURSORS, ownerDidsFromKeys, paginate, recordMismatches, serialize, snapshotName } from "../../scripts/snapshot.mjs";

/** A list served like a contract: items after `startAfter`, at most `max` per page whatever is asked. */
function server(items, { max, key = (x) => x, failAt } = {}) {
  const calls = [];
  const fetchPage = async (startAfter) => {
    calls.push(startAfter);
    if (failAt !== undefined && calls.length === failAt) return { error: "HTTP 500: query wasm contract failed" };
    const from = startAfter === undefined ? 0 : items.findIndex((x) => JSON.stringify(key(x)) === JSON.stringify(startAfter)) + 1;
    return { items: items.slice(from, from + max) };
  };
  return { fetchPage, calls };
}

const range = (n) => Array.from({ length: n }, (_, i) => i + 1);

test("paginate reads a list whose server clamps the page below what was asked", async () => {
  const { fetchPage, calls } = server(range(75), { max: 30 });
  const result = await paginate(fetchPage, { cursorOf: (x) => x });
  assert.deepEqual(result.items, range(75));
  assert.equal(result.capped, false);
  assert.equal(result.error, undefined);
  // 30 + 30 + 15, then the empty page that ends it: a short page never ends a list.
  assert.deepEqual(calls, [undefined, 30, 60, 75]);
  assert.equal(result.pages, 4);
});

test("paginate stops on the first empty page of an empty list", async () => {
  const { fetchPage, calls } = server([], { max: 100 });
  const result = await paginate(fetchPage, { cursorOf: (x) => x });
  assert.deepEqual(result, { items: [], pages: 1, capped: false });
  assert.deepEqual(calls, [undefined]);
});

test("paginate follows composite cursors (tabs: denom and service id)", async () => {
  const tabs = ["a", "b", "c", "d", "e"].flatMap((service_id) => ["umec", "uusdt"].map((denom) => ({ service_id, denom })));
  const { fetchPage, calls } = server(tabs, { max: 3, key: CURSORS.tabs });
  const result = await paginate(fetchPage, { cursorOf: CURSORS.tabs });
  assert.deepEqual(result.items, tabs);
  assert.deepEqual(calls[1], { denom: "umec", service_id: "b" });
});

test("paginate marks a list capped at its ceiling", async () => {
  const { fetchPage } = server(range(250), { max: 100 });
  const result = await paginate(fetchPage, { cursorOf: (x) => x, cap: 120 });
  assert.equal(result.capped, true);
  assert.equal(result.items.length, 120);
  assert.deepEqual(result.items.at(-1), 120);
});

test("paginate gives up on a cursor that does not move", async () => {
  const stuck = async () => ({ items: [1, 2, 3] });
  const result = await paginate(stuck, { cursorOf: () => "same" });
  assert.match(result.error, /cursor did not move/);
  assert.deepEqual(result.items, [1, 2, 3, 1, 2, 3]);
});

test("paginate keeps what it read before an error and reports the error", async () => {
  const { fetchPage } = server(range(10), { max: 4, failAt: 2 });
  const result = await paginate(fetchPage, { cursorOf: (x) => x });
  assert.deepEqual(result.items, [1, 2, 3, 4]);
  assert.match(result.error, /query wasm contract failed/);
});

test("serialize is canonical: key order never changes the text, arrays keep their order", () => {
  const a = { z: 1, a: { y: [3, 1, 2], b: null, c: { k: "v", e: "f" } }, m: undefined };
  const b = { a: { c: { e: "f", k: "v" }, b: null, y: [3, 1, 2] }, z: 1 };
  assert.equal(serialize(a), serialize(b));
  assert.equal(serialize(b), '{\n  "a": {\n    "b": null,\n    "c": {\n      "e": "f",\n      "k": "v"\n    },\n    "y": [\n      3,\n      1,\n      2\n    ]\n  },\n  "z": 1\n}\n');
  assert.deepEqual(Object.keys(canonicalize({ b: 1, a: 2 })), ["a", "b"]);
});

test("snapshotName takes the UTC date of the block, not the local one", () => {
  assert.equal(snapshotName("testnet", "2026-12-14T23:59:59.999999999Z"), "testnet-2026-12-14.json");
  assert.equal(snapshotName("mainnet", "2026-12-15T02:30:00+03:00"), "mainnet-2026-12-14.json");
  assert.throws(() => snapshotName("mainnet", "not a time"));
});

test("compareDids orders ME IDs as numbers", () => {
  assert.deepEqual(["2612138641529", "999", "1788228745701", "2612133445921"].sort(compareDids), ["999", "1788228745701", "2612133445921", "2612138641529"]);
});

const dir = mkdtempSync(join(tmpdir(), "tab-snapshot-"));
after(() => rmSync(dir, { recursive: true, force: true }));

test("collectTargets groups the recorded contracts and keeps each address once", () => {
  const write = (file, value) => writeFileSync(join(dir, file), JSON.stringify(value));
  write("testnet-contracts.json", {
    contracts: {
      "tab-book": { address: "me1book", code_id: 167, admin: "me1registry", label: "tab-book" },
      "tab-vault": { address: "me1vault", code_id: 169, admin: "me1registry", label: "tab-vault" },
    },
  });
  write("testnet-vault.json", { contracts: { book: "me1book", vault: "me1vault" } });
  write("testnet-probe.json", { contract: "me1probe", code_id: "136", superseded: [{ code_id: "134", contract: "me1probeold" }] });
  write("testnet-rehearsal-launch.json", { contracts: { "tab-book": "me1rbook" } });
  const targets = collectTargets("testnet", dir);
  assert.deepEqual(Object.keys(targets).sort(), ["probe", "rehearsal", "tab"]);
  assert.deepEqual(Object.keys(targets.tab.contracts), ["tab-book", "tab-vault"]);
  assert.deepEqual(targets.tab.sources, ["testnet-contracts.json"]);
  assert.deepEqual(targets.probe.contracts["tab-probe-code-134"], { address: "me1probeold", recorded: { code_id: 134 } });
  assert.equal(targets.rehearsal.contracts["tab-book"].address, "me1rbook");
  assert.deepEqual(collectTargets("mainnet", dir), {});
});

test("recordMismatches names what the chain says differently", () => {
  const onChain = { code_id: 167, admin: "me1registry", label: "tab-book" };
  assert.deepEqual(recordMismatches("tab/tab-book", { code_id: "167", admin: "me1registry", label: "tab-book" }, onChain), []);
  assert.deepEqual(recordMismatches("tab/tab-book", { code_id: 164 }, onChain), ['tab/tab-book: record says code_id 164, chain says 167']);
});

test("ownerDidsFromKeys reads the owner map's ME IDs out of raw state keys", () => {
  const hex = (namespace, key) => Buffer.from([0, namespace.length]).toString("hex") + Buffer.from(namespace + key).toString("hex");
  const keys = [hex("own", "2612138641529"), hex("oba", "me1owner"), hex("own", "999").toUpperCase(), hex("agt", "me1agent"), "636f6e666967"];
  assert.deepEqual(ownerDidsFromKeys(keys), ["999", "2612138641529"]);
  assert.deepEqual(ownerDidsFromKeys([]), []);
});
