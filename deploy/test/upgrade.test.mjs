// Contract version 2's upgrade tooling: the migrate messages and their
// placeholder refusal (lib/params.mjs), the schema check (lib/json-schema.mjs),
// the read-back and record rules (lib/upgrades.mjs), and the mainnet upgrade
// batches (lib/mainnet-batches.mjs): their ids, targets, order and checks.
//
//   cd deploy && pnpm test

import assert from "node:assert/strict";
import { test } from "node:test";
import { fromBase64, fromUtf8, toBase64, toUtf8 } from "@cosmjs/encoding";
import { schemaErrors } from "../lib/json-schema.mjs";
import { BATCHES, CONTRACTS, UPGRADE_BATCHES, approvalError, buildBatches, costs, differenceFromPlan, isPlaceholder, resolvePlaceholders, upgradePlan } from "../lib/mainnet-batches.mjs";
import { encodeDeferred, jsonLater, toCosmos } from "../lib/mainnet-send.mjs";
import { MAINNET, TODO, V2_CONFIG_FIELDS, V2_MIGRATE, V2_ORDER, V2_RELEASE, contractRef, resolveContracts, unfilled, v2Migrate } from "../lib/params.mjs";
import {
  APPLY_GRACE_SECS,
  compareVersions,
  configKept,
  crateVersion,
  failedChecks,
  inApplyOrder,
  launchArtifacts,
  migrateSchema,
  migrationChecks,
  queuedAsPlanned,
  recordApplied,
  recordCancelled,
  recordQueued,
  v2Migrations,
} from "../lib/upgrades.mjs";
import { addressOf } from "../lib/signing.mjs";

const addr = (name) => addressOf(toUtf8(name));
const hex = (c) => c.repeat(64);

// ---------------------------------------------------------------- the messages

test("the v2 messages carry the known values on each network", () => {
  assert.equal(V2_MIGRATE.mainnet["tab-registry"].min_timelock_secs, 86_400);
  assert.equal(V2_MIGRATE.testnet["tab-registry"].min_timelock_secs, 60);
  assert.equal(V2_MIGRATE.mainnet["tab-bond"].credit_grace_secs, 259_200);
  assert.equal(V2_MIGRATE.testnet["tab-bond"].credit_grace_secs, 300);
  for (const network of ["mainnet", "testnet"]) assert.deepEqual(V2_MIGRATE[network]["tab-book"].treasury, contractRef("curation"), `${network}: the set's own curation`);
  assert.ok(!("tab-vault" in V2_MIGRATE.mainnet), "mainnet has no vault");
  // Mainnet's grace and least timelock fit under its 48 h timelock and 35-day migrate delay.
  assert.ok(V2_MIGRATE.mainnet["tab-registry"].min_timelock_secs <= MAINNET.registry_timelock_secs);
  assert.ok(V2_MIGRATE.mainnet["tab-bond"].credit_grace_secs < MAINNET.registry_migrate_delay_secs);
});

test("every contract with a v2 message has an apply order, the registry last", () => {
  assert.equal(V2_ORDER.at(-1), "tab-registry");
  for (const network of ["mainnet", "testnet"]) {
    for (const name of Object.keys(V2_MIGRATE[network])) {
      assert.ok(V2_ORDER.includes(name), `${network} ${name}`);
      assert.ok(Array.isArray(V2_CONFIG_FIELDS[name]), `${name} names its config fields`);
    }
  }
  assert.deepEqual(inApplyOrder(["tab-registry", "tab-rounds", "tab-book", "tab-bond"]), ["tab-book", "tab-bond", "tab-rounds", "tab-registry"]);
  assert.deepEqual(inApplyOrder(["tab-registry", "tab-vault", "tab-book"]), ["tab-book", "tab-vault", "tab-registry"]);
  assert.throws(() => inApplyOrder(["tab-probe"]), /no apply order for tab-probe/);
});

test("an unfilled placeholder is refused, wherever it is, and named with its path", () => {
  assert.deepEqual(unfilled({ a: 1, b: [{ c: { [TODO]: "the c field" } }] }), [{ path: "/b/0/c", what: "the c field" }]);
  assert.deepEqual(unfilled({ [TODO]: "more fields", x: 1 }), [{ path: "/", what: "more fields" }]);
  assert.deepEqual(unfilled({ a: [1, "b", null], c: { d: true } }), []);
  // Today's table is filled: every message fits its contract's migrate schema.
  for (const network of ["mainnet", "testnet"]) {
    for (const name of Object.keys(V2_MIGRATE[network])) {
      assert.deepEqual(unfilled(V2_MIGRATE[network][name]), [], `${network} ${name}`);
      const { problems } = v2Migrate(network, name, { curation: addr("curation") }, { schema: migrateSchema(name) });
      assert.deepEqual(problems, [], `${network} ${name}`);
    }
  }
});

test("a message resolves the set's own addresses and names the config fields the read-back expects", () => {
  const curation = addr("rehearsal curation");
  const book = v2Migrate("mainnet", "tab-book", { curation });
  assert.equal(book.msg.treasury, curation);
  assert.deepEqual(book.config, { treasury: curation, cover_share_bps: 5_000, lost_dispute_cooldown_secs: 2_592_000 });
  assert.deepEqual(v2Migrate("testnet", "tab-book", { curation }).config, { treasury: curation, cover_share_bps: 5_000, lost_dispute_cooldown_secs: 600 });
  assert.deepEqual(v2Migrate("mainnet", "tab-registry", { curation }).config, { min_timelock_secs: 86_400 });
  assert.deepEqual(v2Migrate("testnet", "tab-bond", { curation }).config, { credit_grace_secs: 300 });
  assert.deepEqual(resolveContracts({ a: [contractRef("x")], b: { c: contractRef("y") } }, { x: "me1x", y: "me1y" }), { a: ["me1x"], b: { c: "me1y" } });
  // A set without the address is a problem, never an exception, so a plan still prints.
  const missing = v2Migrate("mainnet", "tab-book", {});
  assert.equal(missing.msg, null);
  assert.ok(missing.problems.some((p) => /the set has no curation address/.test(p)));
  assert.match(v2Migrate("mainnet", "tab-vault", {}).problems[0], /no v2 migrate message on mainnet/);
});

test("a filled message is checked against the contract's migrate schema", () => {
  const schema = {
    type: "object",
    required: ["treasury"],
    properties: { treasury: { type: "string" }, grace_secs: { type: ["integer", "null"], format: "uint64", minimum: 0 } },
    additionalProperties: false,
  };
  const filled = (msg) => {
    const saved = V2_MIGRATE.testnet["tab-rounds"];
    V2_MIGRATE.testnet["tab-rounds"] = msg;
    try {
      return v2Migrate("testnet", "tab-rounds", { curation: "me1c" }, { schema }).problems;
    } finally {
      V2_MIGRATE.testnet["tab-rounds"] = saved;
    }
  };
  assert.deepEqual(filled({ treasury: contractRef("curation"), grace_secs: 5 }), []);
  assert.deepEqual(filled({ treasury: "me1t", grace_secs: null }), []);
  assert.match(filled({ treasury: "me1t", grace: 5 }).join(), /unknown field grace \(fields: treasury, grace_secs\)/);
  assert.match(filled({}).join(), /missing the required field treasury/);
  assert.match(filled({ treasury: 7 }).join(), /\/treasury: 7 is not string/);
  assert.match(filled({ treasury: "me1t", grace_secs: -1 }).join(), /is below 0/);
  assert.match(filled({ treasury: "me1t", grace_secs: 1.5 }).join(), /is not integer or null/);
  // A placeholder is reported alone: the schema is checked once the message is filled.
  assert.deepEqual(filled({ [TODO]: "fill me" }), ["tab-rounds /: fill me"]);
  // No schema found is itself a problem.
  assert.match(v2Migrate("testnet", "tab-vault", {}, { schema: null }).problems[0], /no migrate schema/);
});

test("the schema check reads the shapes cosmwasm-schema writes", () => {
  const schema = {
    type: "object",
    required: ["kind"],
    properties: {
      kind: { $ref: "#/definitions/Kind" },
      limit: { anyOf: [{ $ref: "#/definitions/Uint128" }, { type: "null" }] },
      list: { type: "array", items: { type: "integer", format: "uint32" }, maxItems: 2 },
    },
    additionalProperties: false,
    definitions: {
      Uint128: { type: "string" },
      Kind: { oneOf: [{ type: "string", enum: ["plain"] }, { type: "object", required: ["custom"], properties: { custom: { type: "object", properties: {}, additionalProperties: false } }, additionalProperties: false }] },
    },
  };
  assert.deepEqual(schemaErrors({ kind: "plain", limit: "10", list: [1, 2] }, schema), []);
  assert.deepEqual(schemaErrors({ kind: { custom: {} }, limit: null }, schema), []);
  assert.equal(schemaErrors({ kind: "other" }, schema).length, 1);
  assert.equal(schemaErrors({ kind: "plain", limit: 10 }, schema).length, 1, "a Uint128 is a string");
  assert.equal(schemaErrors({ kind: "plain", list: [1, 2, 3] }, schema).length, 1);
  assert.equal(schemaErrors({ kind: "plain", list: [4_294_967_296] }, schema).length, 1, "above uint32");
  assert.match(schemaErrors({ kind: "plain" }, { $ref: "#/definitions/Missing" }).join(), /does not define/);
  // Today's migrate schemas, as generated: every field optional, nothing else taken.
  assert.deepEqual(schemaErrors({}, migrateSchema("tab-book")), []);
  assert.deepEqual(schemaErrors({ treasury: "me1t", cover_share_bps: 5000, lost_dispute_cooldown_secs: 600 }, migrateSchema("tab-book")), []);
  assert.match(schemaErrors({ grace: 1 }, migrateSchema("tab-book")).join(), /unknown field grace/);
  assert.deepEqual(schemaErrors({ min_timelock_secs: 1 }, migrateSchema("tab-registry")), []);
  assert.match(schemaErrors({ treasury: "me1t" }, migrateSchema("tab-rounds")).join(), /unknown field treasury \(it takes no fields\)/);
  assert.equal(migrateSchema("no-such-contract"), null);
});

test("crate versions come from Cargo.toml, a workspace version included", () => {
  assert.match(crateVersion("tab-book"), /^\d+\.\d+\.\d+$/);
  assert.match(crateVersion("tab-vault"), /^\d+\.\d+\.\d+$/, "the vault inherits the workspace version");
  assert.equal(compareVersions("0.6.0", "0.5.0"), 1);
  assert.equal(compareVersions("0.5.0", "0.5.0"), 0);
  assert.equal(compareVersions("0.10.0", "0.9.9"), 1);
  assert.equal(compareVersions("0.4.0", "0.5.0"), -1);
  const planned = v2Migrations("mainnet", ["tab-registry", "tab-book"], { curation: addr("c") });
  assert.deepEqual(planned.map((m) => m.name), ["tab-book", "tab-registry"]);
  for (const m of planned) {
    assert.equal(m.version, crateVersion(m.name));
    // Today's messages are filled and fit today's schemas.
    assert.deepEqual(m.problems, [], m.name);
  }
  assert.deepEqual(planned.map((m) => m.version), ["0.6.0", "0.3.0"]);
});

// ---------------------------------------------------------------- the read-back

const plannedBook = { code_id: 21, admin: addr("registry"), msg: { treasury: addr("curation") }, version: "0.6.0", config: { treasury: addr("curation") } };
const goodReadback = () => ({
  planned: plannedBook,
  info: { code_id: "21", admin: addr("registry") },
  history: [{ operation: "CONTRACT_CODE_HISTORY_OPERATION_TYPE_INIT", code_id: "13", msg: {} }, { operation: "CONTRACT_CODE_HISTORY_OPERATION_TYPE_MIGRATE", code_id: "21", msg: { treasury: addr("curation") } }],
  cw2Before: { contract: "tab-book", version: "0.5.0" },
  cw2After: { contract: "tab-book", version: "0.6.0" },
  configBefore: { treasury: addr("owner"), credit: [{ denom: "umec", min_bond: "25000000" }], ramp_secs: 2_592_000 },
  configAfter: { treasury: addr("curation"), credit: [{ denom: "umec", min_bond: "25000000", extra: 1 }], ramp_secs: 2_592_000, new_field: "x" },
});

test("an applied migration reads back only when every check holds", () => {
  const ok = migrationChecks(goodReadback());
  assert.deepEqual(failedChecks(ok), [], JSON.stringify(ok));
  const broken = {
    code_id: (r) => (r.info.code_id = "13"),
    admin_unchanged: (r) => (r.info.admin = addr("someone")),
    last_history_entry_is_this_migration: (r) => (r.history.at(-1).msg = { treasury: addr("owner") }),
    cw2_name_unchanged: (r) => (r.cw2After.contract = "tab-other"),
    cw2_version: (r) => (r.cw2After.version = "0.5.0"),
    config_kept: (r) => (r.configAfter.ramp_secs = 1),
    config_set: (r) => (r.configAfter.treasury = addr("owner")),
  };
  for (const [check, change] of Object.entries(broken)) {
    const r = goodReadback();
    change(r);
    assert.deepEqual(failedChecks(migrationChecks(r)), [check], check);
  }
  // A nested field dropped is not kept; the history message's key order does not matter.
  const r = goodReadback();
  r.configAfter.credit = [{ denom: "umec" }];
  assert.deepEqual(failedChecks(migrationChecks(r)), ["config_kept"]);
  assert.equal(configKept({ a: 1, b: { c: 2 } }, { a: 1, b: { c: 2, d: 3 } }), true);
  assert.equal(configKept({ a: 1, b: 2 }, { a: 9, b: 2 }, ["a"]), true);
  assert.equal(configKept({ a: 1, b: 2 }, { a: 9, b: 2 }), false);
  assert.equal(configKept({ a: 1 }, null), false);
});

test("a queued change reads back as planned only with its contract, code, message, delay and window", () => {
  const delay = 3_024_000;
  const change = { target: { config: {} }, contract: addr("book"), new_code_id: 21, msg: { b: 2, a: 1 }, queued_at: 1_000, eta: 1_000 + delay, expires_at: 1_000 + delay + APPLY_GRACE_SECS };
  const planned = { contract: addr("book"), code_id: 21, msg: { a: 1, b: 2 } };
  assert.deepEqual(failedChecks(queuedAsPlanned(change, planned, delay)), []);
  assert.deepEqual(failedChecks(queuedAsPlanned({ ...change, eta: change.eta - 1 }, planned, delay)), ["waits_the_migrate_delay", "apply_window"]);
  assert.deepEqual(failedChecks(queuedAsPlanned({ ...change, new_code_id: 22 }, planned, delay)), ["to_code"]);
  assert.deepEqual(failedChecks(queuedAsPlanned({ ...change, msg: {} }, planned, delay)), ["with_message"]);
  assert.deepEqual(failedChecks(queuedAsPlanned({ ...change, target: { service: { service_id: "x" } } }, planned, delay)), ["target_config"]);
  assert.equal(failedChecks(queuedAsPlanned(null, planned, delay)).length, 7, "a change no longer queued fails every check");
});

// ---------------------------------------------------------------- records

/** A <network>-contracts.json in the shape mainnet.mjs and deploy.mjs write. */
function deployment() {
  return {
    network: "mainnet",
    codes: { "tab-book": { artifact: "tab_book.wasm", sha256: hex("a"), built_from: "1".repeat(40), bytes: 796_204, code_id: 13 } },
    contracts: { "tab-book": { address: addr("book"), code_id: 13, instantiated_code_id: 13, instantiated_sha256: hex("a"), admin: addr("registry") } },
    parameters: { instantiate: { "tab-book": { treasury: addr("owner") } }, applied: { "tab-registry": { timelock_secs: 172_800 } } },
    txs: {},
  };
}

test("queued, applied and cancelled migrations land in the deployment record", () => {
  const doc = deployment();
  const queued = { name: "tab-book", code_id: 21, artifact: "tab_book.wasm", sha256: hex("b"), built_from: "2".repeat(40), bytes: 810_000, change_id: 7, eta: 5, expires_at: 6, msg: { treasury: addr("curation") }, reason: "v2", at: "t0" };
  recordQueued(doc, [queued]);
  assert.equal(doc.queued_upgrades["tab-book"].sha256, hex("b"));
  assert.equal(doc.codes["tab-book"].code_id, 13, "the live code stays until the migration applies");
  // No queued entry carries a `hash`, so run-records lists no transaction for it.
  assert.ok(!JSON.stringify(doc.queued_upgrades).includes('"hash"'));

  recordApplied(doc, { name: "tab-book", code: { artifact: "tab_book.wasm", sha256: hex("b"), built_from: "2".repeat(40), bytes: 810_000, code_id: 21 }, reason: "v2", config: { treasury: addr("curation") }, at: "t1" });
  assert.equal(doc.codes["tab-book"].code_id, 21);
  assert.equal(doc.contracts["tab-book"].code_id, 21);
  assert.equal(doc.contracts["tab-book"].instantiated_code_id, 13);
  assert.deepEqual(doc.superseded_codes, [{ contract: "tab-book", code_id: 13, artifact: "tab_book.wasm", sha256: hex("a"), built_from: "1".repeat(40), bytes: 796_204, replaced_by_code_id: 21, reason: "v2", superseded_at: "t1" }]);
  assert.deepEqual(doc.parameters.applied, { "tab-registry": { timelock_secs: 172_800 }, "tab-book": { treasury: addr("curation") } });
  assert.equal(doc.queued_upgrades, undefined);
  // The launch code is still known, from the superseded list, so the launch batches keep their ids.
  assert.deepEqual(launchArtifacts(doc), { "tab-book": { sha256: hex("a"), bytes: 796_204, built_from: "1".repeat(40) } });

  const other = recordQueued(deployment(), [queued]);
  recordCancelled(other, ["tab-book"], { at: "t2", reason: "review" });
  assert.equal(other.queued_upgrades, undefined);
  assert.equal(other.codes["tab-book"].code_id, 13);
  assert.equal(other.cancelled_upgrades[0].change_id, 7);
  assert.equal(other.cancelled_upgrades[0].cancel_reason, "review");
});

test("the launch artifacts are read from the deployment, never from contracts/artifacts", () => {
  assert.deepEqual(launchArtifacts(deployment()), { "tab-book": { sha256: hex("a"), bytes: 796_204, built_from: "1".repeat(40) } });
  const doc = deployment();
  delete doc.codes["tab-book"].bytes;
  assert.throws(() => launchArtifacts(doc), /keeps no bytes for its launch code/);
});

// ---------------------------------------------------------------- the mainnet upgrade batches

const sha = { "tab-book": hex("1"), "tab-bond": hex("2"), "tab-rounds": hex("3"), "tab-registry": hex("4") };
const deployed = Object.fromEntries(["curation", "tab-rounds", "tab-registry", "tab-bond", "tab-book"].map((n) => [n, addr(`deployed ${n}`)]));

function upgradeInputs() {
  const order = ["tab-book", "tab-bond", "tab-rounds", "tab-registry"];
  const from = { "tab-book": 13, "tab-bond": 12, "tab-rounds": 10, "tab-registry": 11 };
  return {
    release: V2_RELEASE,
    addresses: deployed,
    migrate_delay_secs: MAINNET.registry_migrate_delay_secs,
    contracts: order.map((name) => ({
      name,
      artifact: `${name.replace("-", "_")}.wasm`,
      sha256: sha[name],
      bytes: 400_000,
      built_from: "f".repeat(40),
      from_code_id: from[name],
      msg: name === "tab-book" ? { treasury: deployed.curation } : name === "tab-registry" ? { min_timelock_secs: 86_400 } : {},
      version: { "tab-book": "0.6.0", "tab-bond": "0.4.0", "tab-rounds": "0.4.0", "tab-registry": "0.3.0" }[name],
      config: name === "tab-book" ? { treasury: deployed.curation } : {},
    })),
    problems: [],
  };
}

function inputs() {
  const launchSha = (c) => hex(String(CONTRACTS.indexOf(c) + 5));
  return {
    network: { name: "mainnet", chainId: "me-chain", prefix: "me", feeFloor: 10_000n },
    rehearsal: false,
    generation: 1,
    params: MAINNET,
    signers: Object.fromEntries(["deployer", "steward-1", "steward-2", "steward-3", "operator", "agent", "delegate"].map((r) => [r, { address: addr(r) }])),
    artifacts: Object.fromEntries(CONTRACTS.map((c) => [c.name, { sha256: launchSha(c), bytes: 1000 }])),
    people: { owner: { address: addr("owner"), did: "1" }, serviceOwner: { address: addr("service owner"), did: "2" } },
    treasury: addr("owner"),
    services: [{ service_id: "tab.explain", tools: [{ tool: "explain.tx", umec: "1000000", uusdt: "100000" }] }, { service_id: "tab.watch", tools: [{ tool: "watch.tx", umec: "500000", uusdt: "50000" }] }],
    delegation: false,
    usdt: null,
    exit: null,
    amounts: { bondUmec: "25000000", bondUusdt: "2500000", agentCapUmec: "6000000", agentCapUusdt: "500000", authoriseUmec: "3000000", authoriseUusdt: "300000", delegateBudgetUmec: "1500000" },
    dates: { agentExpiry: 1_801_353_600, grantExpiry: "2026-12-20T00:00:00Z", approveBy: 1_797_595_200, payBy: 1_797_681_600 },
    round: { region: "pak", minKyc: 1, title: "t", purpose: "p", payees: [{ address: addr("owner"), did: "1", amount: "100000", note: "n" }] },
    agent: { pubkey: toBase64(new Uint8Array(33).fill(2)), consent: toBase64(new Uint8Array(64).fill(7)), label: "a" },
    upgrade: upgradeInputs(),
  };
}

const ids = (x) => Object.fromEntries(Object.entries(buildBatches(x).batches).map(([k, v]) => [k, v.id]));
const decode = (b64) => JSON.parse(fromUtf8(fromBase64(b64)));
const ex = "curation execute upgrade v2";

test("the upgrade batches are built only from an upgrade input, and adding one moves no launch id", () => {
  const x = inputs();
  const with$ = ids(x);
  assert.deepEqual(Object.keys(with$), BATCHES.filter((b) => b !== "usdt" && b !== "exit"));
  for (const id of UPGRADE_BATCHES.map((b) => with$[b])) assert.match(id, /^[0-9a-f]{16}$/);
  assert.deepEqual(ids(inputs()), with$, "the same inputs give the same ids");
  delete x.upgrade;
  const without = ids(x);
  for (const b of UPGRADE_BATCHES) assert.equal(without[b], undefined);
  for (const [b, id] of Object.entries(without)) assert.equal(with$[b], id, `${b} keeps its id`);
});

test("the upgrade batches target the deployed addresses, whatever the artifacts predict", () => {
  const { batches, prepared } = buildBatches(inputs());
  assert.notEqual(prepared.addresses["tab-book"], deployed["tab-book"], "the test's artifacts predict other addresses");
  for (const b of UPGRADE_BATCHES) {
    const { batch } = batches[b];
    assert.deepEqual(batch.contracts, deployed);
    const text = JSON.stringify(batch);
    for (const name of ["tab-book", "tab-bond", "tab-rounds", "tab-registry"]) assert.ok(!text.includes(prepared.addresses[name]), `${b} never names the predicted ${name}`);
  }
  // A new upgrade artifact changes the ids of the batches that move code, never their targets, and never cancel's.
  const x = inputs();
  x.upgrade.contracts[0].sha256 = hex("9");
  const after = buildBatches(x).batches;
  for (const b of UPGRADE_BATCHES) {
    if (b === "upgrade-cancel") assert.equal(after[b].id, batches[b].id, "cancel moves no code: a rebuild leaves it as approved");
    else assert.notEqual(after[b].id, batches[b].id, `${b}: a new tab-book artifact`);
    assert.deepEqual(after[b].batch.contracts, deployed);
  }
});

test("an upgrade id goes stale when anything it moves or checks changes", () => {
  const base = ids(inputs());
  const changes = {
    "a migrate message": [(x) => (x.upgrade.contracts[1].msg = { credit_grace_secs: 1 }), ["upgrade", "upgrade-apply"]],
    "a version": [(x) => (x.upgrade.contracts[2].version = "0.4.1"), ["upgrade", "upgrade-apply"]],
    "a config field": [(x) => (x.upgrade.contracts[0].config = {}), ["upgrade", "upgrade-apply"]],
    "the code moved from": [(x) => (x.upgrade.contracts[3].from_code_id = 99), ["upgrade", "upgrade-apply"]],
    "an artifact's size": [(x) => (x.upgrade.contracts[0].bytes += 1), ["upgrade"]],
    "a deployed address": [(x) => (x.upgrade.addresses = { ...deployed, "tab-bond": addr("elsewhere") }), UPGRADE_BATCHES],
    "the release": [(x) => (x.upgrade.release = "v3"), UPGRADE_BATCHES],
    "a steward": [(x) => (x.signers["steward-2"] = { address: addr("steward y") }), ["deploy", "services", "harden", "upgrade", "upgrade-cancel"]],
    "the deployer": [(x) => (x.signers.deployer = { address: addr("another deployer") }), [...BATCHES.filter((b) => !UPGRADE_BATCHES.includes(b) && b !== "usdt" && b !== "exit"), "upgrade", "upgrade-apply"]],
    "a launch artifact": [(x) => (x.artifacts["tab-book"] = { sha256: hex("0"), bytes: 10 }), BATCHES.filter((b) => !UPGRADE_BATCHES.includes(b) && b !== "usdt" && b !== "exit")],
  };
  for (const [what, [change, stale]] of Object.entries(changes)) {
    const x = inputs();
    change(x);
    const after = ids(x);
    for (const [name, id] of Object.entries(base)) {
      if (stale.includes(name)) assert.notEqual(after[name], id, `${what} must change ${name}'s id`);
      else assert.equal(after[name], id, `${what} must not change ${name}'s id`);
    }
  }
});

test("a problem keeps the batches that move code provisional, never cancel", () => {
  const x = inputs();
  x.upgrade.problems = ["tab-book /: the rest of tab-book 0.6.0's MigrateMsg"];
  const { batches } = buildBatches(x);
  for (const b of ["upgrade", "upgrade-apply"]) {
    const { batch, id } = batches[b];
    assert.match(approvalError(batch, id), /is provisional \(tab-book \/: the rest/);
  }
  assert.equal(approvalError(batches["upgrade-cancel"].batch, batches["upgrade-cancel"].id), null, "review can always cancel");
  assert.equal(approvalError(batches.deploy.batch, batches.deploy.id), null, "the launch batches do not depend on it");
  const clean = buildBatches(inputs()).batches;
  for (const b of UPGRADE_BATCHES) assert.equal(approvalError(clean[b].batch, clean[b].id), null);
});

test("once queued, apply is built from the plan the upgrade batch recorded, whatever the tree holds", () => {
  const before = buildBatches(inputs()).batches;
  const recorded = before.upgrade.batch.upgrade;
  assert.deepEqual(recorded, upgradePlan(inputs().upgrade));
  // During the wait the tree moves on: another build, a message edited, a problem.
  const x = inputs();
  x.upgrade.queued = structuredClone(recorded);
  x.upgrade.contracts[0].sha256 = hex("9");
  x.upgrade.contracts[1].msg = { credit_grace_secs: 1 };
  x.upgrade.problems = ["tab_book.wasm is listed in no committed deploy/checksums.txt yet"];
  const after = buildBatches(x).batches;
  assert.equal(after["upgrade-apply"].id, before["upgrade-apply"].id, "the id approved before queueing still names the apply");
  assert.equal(approvalError(after["upgrade-apply"].batch, after["upgrade-apply"].id), null);
  assert.deepEqual(after["upgrade-apply"].batch.upgrade, recorded);
  assert.equal(after["upgrade-cancel"].id, before["upgrade-cancel"].id);
  assert.notEqual(after.upgrade.id, before.upgrade.id, "the upgrade batch itself follows the tree");
  assert.match(approvalError(after.upgrade.batch, after.upgrade.id), /is provisional/);
});

test("the upgrade batch stores, checks, queues every migration in one proposal in apply order, and reads it back", () => {
  const { batch } = buildBatches(inputs()).batches.upgrade;
  assert.deepEqual(
    batch.steps.map((s) => [s.id, s.kind]),
    [
      ["fund stewards v2", "tx"],
      ["store tab-book v2", "tx"],
      ["store tab-bond v2", "tx"],
      ["store tab-rounds v2", "tx"],
      ["store tab-registry v2", "tx"],
      ["before queueing v2", "check"],
      ["curation propose upgrade v2", "tx"],
      ["curation vote upgrade v2", "tx"],
      [ex, "tx"],
      ["read back queued v2", "check"],
    ],
  );
  assert.ok(!batch.steps.some((s) => s.kind === "wait"), "nothing waits the 35-day delay in a run");
  for (const s of batch.steps.filter((v) => v.id.startsWith("store "))) {
    const m = s.msgs[0];
    const name = s.id.split(" ")[1];
    assert.deepEqual([m.type, m.sha256, m.bytes, s.signer.role, s.outputs], ["store", sha[name], 400_000, "deployer", ["code_id"]]);
  }
  const propose = batch.steps.find((s) => s.id === "curation propose upgrade v2");
  assert.equal(propose.signer.role, "steward-1");
  assert.equal(batch.steps.find((s) => s.id === "curation vote upgrade v2").signer.role, "steward-2");
  assert.deepEqual(batch.steps.find((s) => s.id === ex).outputs, ["change_id", "eta"]);
  const inner = propose.msgs[0].msg.propose.msgs;
  assert.deepEqual(inner.map((m) => m.wasm.execute.contract_addr), Array(4).fill(deployed["tab-registry"]));
  const queued = inner.map((m) => m.wasm.execute.msg.$b64json.queue_change);
  assert.deepEqual(queued.map((q) => q.change.migrate.contract), ["tab-book", "tab-bond", "tab-rounds", "tab-registry"].map((n) => deployed[n]), "the registry last");
  assert.deepEqual(queued.map((q) => q.change.migrate.new_code_id), ["tab-book", "tab-bond", "tab-rounds", "tab-registry"].map((n) => ({ $ref: `store ${n} v2#code_id` })));
  for (const q of queued) assert.deepEqual(q.target, { config: {} });

  // Filled and encoded only when sent: the proposal's messages, and each migrate message, as base64 JSON.
  const filled = resolvePlaceholders(propose.msgs, { "store tab-book v2#code_id": 21, "store tab-bond v2#code_id": 22, "store tab-rounds v2#code_id": 23, "store tab-registry v2#code_id": 24 });
  assert.equal(differenceFromPlan(propose.msgs, filled), null);
  const sent = JSON.parse(fromUtf8(toCosmos(filled[0], addr("steward-1")).value.msg));
  const first = decode(sent.propose.msgs[0].wasm.execute.msg).queue_change.change.migrate;
  assert.deepEqual([first.contract, first.new_code_id, decode(first.msg)], [deployed["tab-book"], 21, { treasury: deployed.curation }]);
  assert.deepEqual(decode(decode(sent.propose.msgs[3].wasm.execute.msg).queue_change.change.migrate.msg), { min_timelock_secs: 86_400 });

  // The stewards are topped up in the batch itself.
  assert.deepEqual(costs(batch).moved_by_fate, { kept: { umec: "200000" } });
  assert.ok(BigInt(batch.fee_ceiling_umec) >= BigInt(costs(batch).scripted_fees_umec));
});

test("the apply batch checks first, applies every change in one transaction in queue order, then reads back", () => {
  const { batch } = buildBatches(inputs()).batches["upgrade-apply"];
  assert.deepEqual(batch.steps.map((s) => [s.id, s.kind]), [["before applying v2", "check"], ["apply v2", "tx"], ["read back v2", "check"]]);
  const apply = batch.steps[1];
  assert.equal(apply.signer.role, "deployer");
  assert.deepEqual(
    apply.msgs.map((m) => [m.address, m.msg]),
    [0, 1, 2, 3].map((i) => [deployed["tab-registry"], { apply_change: { change_id: { $ref: `${ex}#change_id[${i}]` } } }]),
  );
  assert.equal(costs(batch).fees_by_signer.deployer.umec, apply.est.fee_umec);
  assert.deepEqual(batch.upgrade.contracts.map((c) => [c.name, c.address, c.version]), [
    ["tab-book", deployed["tab-book"], "0.6.0"],
    ["tab-bond", deployed["tab-bond"], "0.4.0"],
    ["tab-rounds", deployed["tab-rounds"], "0.4.0"],
    ["tab-registry", deployed["tab-registry"], "0.3.0"],
  ]);
  assert.match(batch.steps[2].what, /tab-book 0\.6\.0, tab-bond 0\.4\.0, tab-rounds 0\.4\.0, tab-registry 0\.3\.0/);
});

test("the cancel batch drops exactly the changes the upgrade batch queued, through curation, at once", () => {
  const { batch } = buildBatches(inputs()).batches["upgrade-cancel"];
  assert.deepEqual(
    batch.steps.map((s) => [s.id, s.kind]),
    [
      ["before cancelling v2", "check"],
      ["curation propose cancel v2", "tx"],
      ["curation vote cancel v2", "tx"],
      ["curation execute cancel v2", "tx"],
      ["read back cancelled v2", "check"],
    ],
  );
  const propose = batch.steps[1];
  const inner = propose.msgs[0].msg.propose.msgs.map((m) => m.wasm.execute.msg.$b64json);
  assert.deepEqual(inner, [0, 1, 2, 3].map((i) => ({ cancel_change: { change_id: { $ref: `${ex}#change_id[${i}]` } } })));
  assert.equal(batch.steps[3].outputs, undefined, "a cancellation queues nothing, so no change id is read from it");
  const refs = Object.fromEntries([0, 1, 2, 3].map((i) => [`${ex}#change_id[${i}]`, 30 + i]));
  refs["curation propose cancel v2#proposal_id"] = 9;
  const sent = JSON.parse(fromUtf8(toCosmos(resolvePlaceholders(propose.msgs, refs)[0], addr("steward-1")).value.msg));
  assert.deepEqual(sent.propose.msgs.map((m) => decode(m.wasm.execute.msg)), [30, 31, 32, 33].map((id) => ({ cancel_change: { change_id: id } })));
  assert.throws(() => resolvePlaceholders(propose.msgs, {}), /curation execute upgrade v2#change_id\[0\] is not known yet/, "nothing to cancel before the upgrade batch ran");
});

test("deferred JSON is encoded innermost first and is never mistaken for a placeholder", () => {
  const value = { a: jsonLater({ b: jsonLater({ c: 1 }) }), d: [jsonLater("x")] };
  assert.equal(isPlaceholder(value.a), false);
  const out = encodeDeferred(value);
  assert.deepEqual(decode(decode(out.a).b), { c: 1 });
  assert.deepEqual(decode(out.d[0]), "x");
  assert.deepEqual(encodeDeferred({ plain: { $b64json: 1, other: 2 } }), { plain: { $b64json: 1, other: 2 } }, "only a lone key is deferred");
});
