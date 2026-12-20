// The mainnet launch batches: their approval ids, the refusal to send
// anything not approved, and that what the sender builds is exactly the plan.
//
//   cd deploy && pnpm test

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";
import { gunzipSync } from "node:zlib";
import { wasmTypes } from "@cosmjs/cosmwasm";
import { fromUtf8, toBase64, toUtf8 } from "@cosmjs/encoding";
import { Registry } from "@cosmjs/proto-signing";
import { defaultRegistryTypes } from "@cosmjs/stargate";
import { sendOnce } from "../lib/chain.mjs";
import { BATCHES, CONTRACTS, UPGRADE_BATCHES, approvalError, batchId, buildBatches, costs, differenceFromPlan, isPlaceholder, resolvePlaceholders } from "../lib/mainnet-batches.mjs";
import { encodeDeferred, registerAuthzTypes, toCosmos } from "../lib/mainnet-send.mjs";
import { MAINNET } from "../lib/params.mjs";
import { NETWORKS } from "../lib/networks.mjs";
import { addressOf } from "../lib/signing.mjs";

const addr = (name) => addressOf(toUtf8(name));
const wasm = Object.fromEntries(CONTRACTS.map((c) => [c.artifact, Buffer.from(`fake wasm for ${c.name}`)]));
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");

function inputs() {
  return {
    network: { name: "mainnet", chainId: "me-chain", prefix: "me", feeFloor: 10_000n },
    rehearsal: false,
    generation: 1,
    params: MAINNET,
    signers: Object.fromEntries(["deployer", "steward-1", "steward-2", "steward-3", "operator", "agent", "delegate"].map((r) => [r, { address: addr(r) }])),
    artifacts: Object.fromEntries(CONTRACTS.map((c) => [c.name, { sha256: sha(wasm[c.artifact]), bytes: wasm[c.artifact].length }])),
    people: { owner: { address: addr("owner"), did: "2611261685811" }, serviceOwner: { address: addr("service owner"), did: "2611261685812" } },
    treasury: addr("owner"),
    services: [
      { service_id: "tab.explain", tools: [{ tool: "explain.tx", umec: "1000000", uusdt: "50000" }, { tool: "explain.msgs", umec: "1000000", uusdt: "50000" }] },
      { service_id: "tab.watch", tools: [{ tool: "watch.tx", umec: "500000", uusdt: "25000" }] },
      { service_id: "tab.grants", tools: [{ tool: "grants.review", umec: "1000000", uusdt: "50000" }] },
    ],
    delegation: true,
    usdt: { service_id: "tab.explain" },
    exit: { service_id: "tab.watch", denom: "umec", amount: "25000000" },
    amounts: { bondUmec: "25000000", bondUusdt: "2500000", agentCapUmec: "6000000", agentCapUusdt: "300000", authoriseUmec: "3000000", authoriseUusdt: "200000", delegateBudgetUmec: "1500000" },
    dates: { agentExpiry: 1_801_353_600, grantExpiry: "2026-12-20T00:00:00Z", approveBy: 1_797_595_200, payBy: 1_797_681_600 },
    round: {
      region: "pak",
      minKyc: 1,
      title: "Tab launch round",
      purpose: "Thanks to the people who launched Tab on ME Network.",
      payees: [
        { address: addr("owner"), did: "2611261685811", amount: "100000", note: "Launch round: Tab's owner" },
        { address: addr("service owner"), did: "2611261685812", amount: "100000", note: "Launch round: Tab's service owner" },
      ],
    },
    agent: { pubkey: toBase64(new Uint8Array(33).fill(2)), consent: toBase64(new Uint8Array(64).fill(7)), label: "Tab launch agent" },
  };
}

const ids = (x) => Object.fromEntries(Object.entries(buildBatches(x).batches).map(([k, v]) => [k, v.id]));
/** The launch batches; the upgrade batches are built only from an upgrade input (test/upgrade.test.mjs). */
const LAUNCH = BATCHES.filter((b) => !UPGRADE_BATCHES.includes(b));

test("every batch has a 16-hex id that is the same for the same inputs", () => {
  const first = ids(inputs());
  assert.deepEqual(Object.keys(first), LAUNCH);
  for (const id of Object.values(first)) assert.match(id, /^[0-9a-f]{16}$/);
  assert.deepEqual(ids(inputs()), first);
  assert.equal(new Set(Object.values(first)).size, LAUNCH.length, "no two batches share an id");
});

test("an id goes stale when anything it sends changes", () => {
  const base = ids(inputs());
  const changes = {
    // The exit's read-back names the notice the service owner waits.
    "a mainnet parameter": [(x) => (x.params = { ...MAINNET, bond_notice_secs: MAINNET.bond_notice_secs - 1 }), ["deploy", "exit"]],
    "a steward": [(x) => (x.signers["steward-3"] = { address: addr("someone else") }), ["deploy"]],
    "an artifact": [(x) => (x.artifacts["tab-book"] = { sha256: "00".repeat(32), bytes: 10 }), LAUNCH],
    "the commit an artifact was built from": [(x) => (x.artifacts["tab-bond"] = { ...x.artifacts["tab-bond"], built_from: "ab".repeat(20) }), ["deploy"]],
    "the deployer": [(x) => (x.signers.deployer = { address: addr("another deployer") }), LAUNCH],
    "the chain id": [(x) => (x.network = { ...x.network, chainId: "me-chain-2" }), LAUNCH],
    "the treasury": [(x) => (x.treasury = addr("treasury")), ["deploy"]],
    "the Bond": [(x) => (x.amounts.bondUmec = "25000001"), ["services"]],
    "the service owner's DID": [(x) => (x.people.serviceOwner.did = "1"), ["services"]],
    "a price": [(x) => (x.services[1].tools[0].umec = "500001"), ["services", "owner"]],
    "the agent's consent": [(x) => (x.agent.consent = toBase64(new Uint8Array(64).fill(8))), ["owner"]],
    "delegated settlement": [(x) => (x.delegation = false), ["owner"]],
    "a USDT amount": [(x) => (x.amounts.bondUusdt = "2500001"), ["usdt"]],
    "a round date": [(x) => (x.dates.payBy += 1), ["round"]],
    "a payee": [(x) => (x.round.payees[1].amount = "100001"), ["round"]],
    "the Bond taken back": [(x) => (x.exit.amount = "24999999"), ["exit"]],
    "the service whose Bond is taken back": [(x) => (x.exit.service_id = "tab.grants"), ["exit"]],
    "the service owner": [(x) => (x.people.serviceOwner.address = addr("another service owner")), ["services", "exit", "round"]],
    "the operator": [(x) => (x.signers.operator = { address: addr("another operator") }), ["services", "owner", "usdt"]],
    "a steward who proposes": [(x) => (x.signers["steward-1"] = { address: addr("steward x") }), ["deploy", "services", "harden"]],
  };
  for (const [what, [change, stale]] of Object.entries(changes)) {
    const x = inputs();
    change(x);
    const after = ids(x);
    for (const name of LAUNCH) {
      if (stale.includes(name)) assert.notEqual(after[name], base[name], `${what} must change ${name}'s id`);
      else assert.equal(after[name], base[name], `${what} must not change ${name}'s id`);
    }
  }
});

test("nothing is sent without exactly the batch's id, and never a provisional batch", () => {
  const { batches } = buildBatches(inputs());
  const { batch, id } = batches.deploy;
  assert.match(approvalError(batch, undefined), /is not approved: pass --approved-batch/);
  assert.match(approvalError(batch, ""), /is not approved/);
  assert.match(approvalError(batch, "0000000000000000"), /does not name batch deploy/);
  assert.match(approvalError(batch, batches.services.id), /does not name batch deploy/, "another batch's id");
  assert.match(approvalError(batch, id.slice(0, 15)), /does not name/, "a prefix");
  assert.equal(approvalError(batch, id), null);

  const x = inputs();
  delete x.people.serviceOwner;
  delete x.round.payees[1];
  x.round.payees.length = 1;
  const provisional = buildBatches(x).batches;
  assert.match(approvalError(provisional.services.batch, provisional.services.id), /is provisional/);
  assert.match(approvalError(provisional.round.batch, provisional.round.id), /is provisional/);
  assert.match(approvalError(provisional.exit.batch, provisional.exit.id), /is provisional/);
  assert.equal(approvalError(provisional.deploy.batch, provisional.deploy.id), null, "deploy does not need the service owner");
});

test("the exit batch: the service owner requests one service's whole Bond after the owner run, checked before and after", () => {
  const { batches } = buildBatches(inputs());
  assert.ok(BATCHES.indexOf("exit") > BATCHES.indexOf("owner"), "the request comes after the owner run settled with the service");
  const { steps } = batches.exit.batch;
  assert.deepEqual(steps.map((s) => [s.id, s.kind]), [["before the request", "check"], ["request withdrawal", "human"], ["read back exit", "check"]]);
  const request = steps[1];
  assert.equal(request.signer.role, "service owner");
  assert.equal(request.signer.address, addr("service owner"));
  assert.deepEqual(request.msgs[0].msg, { request_withdraw: { service_id: "tab.watch", denom: "umec", amount: "25000000" } });
  assert.deepEqual(request.msgs[0].funds, []);
  assert.match(request.where, /Services, tab\.watch, Bond/);
  assert.deepEqual(costs(batches.exit.batch).moved_by_fate, { leaving: { umec: "25000000" } });
  assert.equal(batches.exit.batch.fee_ceiling_umec, "0", "nothing scripted: the service owner pays their own fee");
  for (const [what, change, error] of [
    ["a service that is not launched", (x) => (x.exit.service_id = "tab.other"), /is not among the services/],
    ["the USDT run's service", (x) => (x.exit.service_id = "tab.explain"), /carries the USDT run/],
  ]) {
    const x = inputs();
    change(x);
    assert.throws(() => buildBatches(x), error, what);
  }
  const x = inputs();
  delete x.exit;
  assert.equal(buildBatches(x).batches.exit, undefined, "no exit batch without an exit");
});

test("estimates are left out of the id; the fee ceiling is in it", () => {
  const { batch, id } = buildBatches(inputs()).batches.deploy;
  const changed = structuredClone(batch);
  changed.steps[1].est.gas += 1;
  assert.equal(batchId(changed), id);
  changed.fee_ceiling_umec = String(BigInt(batch.fee_ceiling_umec) + 1n);
  assert.notEqual(batchId(changed), id);
  assert.ok(BigInt(batch.fee_ceiling_umec) >= BigInt(costs(batch).scripted_fees_umec));
});

test("the deploy batch instantiates mainnet's values at instantiate2 addresses, without the vault", () => {
  const { batches, prepared } = buildBatches(inputs());
  const steps = batches.deploy.batch.steps;
  assert.deepEqual(
    steps.filter((s) => s.id.startsWith("instantiate ")).map((s) => s.msgs[0].contract),
    ["curation", "tab-rounds", "tab-registry", "tab-bond", "tab-book"],
  );
  const msg = (name) => steps.find((s) => s.id === `instantiate ${name}`).msgs[0];
  assert.equal(msg("tab-registry").msg.timelock_secs, 3_600, "1 h timelock at launch");
  assert.equal(msg("tab-registry").msg.migrate_delay_secs, 35 * 86_400);
  assert.deepEqual(msg("tab-registry").msg.tab_contracts, [prepared.addresses["tab-rounds"], prepared.addresses["tab-bond"], prepared.addresses["tab-book"]]);
  assert.equal(msg("tab-bond").msg.notice_secs, MAINNET.bond_notice_secs);
  assert.deepEqual(msg("tab-book").msg.credit.map((c) => [c.denom, c.min_bond]), [["umec", "25000000"], ["uusdt", "2500000"]]);
  assert.equal(msg("curation").admin, "");
  for (const name of ["tab-rounds", "tab-registry", "tab-bond", "tab-book"]) assert.equal(msg(name).admin, prepared.addresses["tab-registry"]);
  assert.deepEqual(msg("curation").msg.voters.map((v) => v.addr), ["steward-1", "steward-2", "steward-3"].map(addr));
  assert.equal(msg("curation").msg.threshold.absolute_count.weight, 2);
  assert.ok(!JSON.stringify(batches).includes("tab-vault"));
  for (const s of steps.filter((v) => v.kind === "tx")) assert.equal(s.signer.role, "deployer");
});

test("scripts sign only with Tab's keys; people's steps are never scripted", () => {
  const { batches } = buildBatches(inputs());
  const tabKeys = new Set(["deployer", "steward-1", "steward-2", "operator", "agent", "delegate"]);
  for (const { batch } of Object.values(batches)) {
    for (const s of batch.steps) {
      if (s.kind === "tx") assert.ok(tabKeys.has(s.signer.role), `${batch.name}/${s.id} is scripted for ${s.signer.role}`);
      if (s.kind === "human") assert.ok(!tabKeys.has(s.signer.role) && s.signer.human, `${batch.name}/${s.id}`);
    }
  }
});

test("a filled plan differs from the plan only where it had placeholders", () => {
  const planned = { a: 1, b: { $ref: "x#y" }, c: [{ $runtime: "z" }] };
  assert.equal(differenceFromPlan(planned, { a: 1, b: 7, c: ["v"] }), null);
  assert.match(differenceFromPlan(planned, { a: 2, b: 7, c: ["v"] }), /\/a/);
  assert.match(differenceFromPlan(planned, { a: 1, b: 7, c: ["v"], d: 0 }), /keys/);
  assert.match(differenceFromPlan(planned, { a: 1, b: { $ref: "x#y" }, c: ["v"] }), /not filled/);
  assert.match(differenceFromPlan(planned, { a: 1, b: 7, c: [] }), /1 items/);
  assert.throws(() => resolvePlaceholders(planned, {}), /x#y is not known yet/);
});

/** Every placeholder filled with a stand-in value of the right kind. */
function fillAll(value) {
  if (isPlaceholder(value)) {
    if (value.$ref?.endsWith("#code_id")) return 42;
    if (value.$runtime?.includes("signature")) return toBase64(new Uint8Array(64).fill(1));
    if (value.$runtime?.includes("proof")) return ["ab".repeat(32)];
    return 7;
  }
  if (Array.isArray(value)) return value.map(fillAll);
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, fillAll(v)]));
  return value;
}

test("the sender signs exactly the planned messages", () => {
  const registry = new Registry([...defaultRegistryTypes, ...wasmTypes]);
  registerAuthzTypes(registry);
  const { batches } = buildBatches(inputs());
  const artifactBytes = (name) => wasm[name];
  let checked = 0;
  for (const { batch } of Object.values(batches)) {
    for (const s of batch.steps.filter((v) => v.kind === "tx" || v.kind === "human")) {
      const msgs = fillAll(s.msgs);
      assert.equal(differenceFromPlan(s.msgs, msgs), null);
      for (const m of msgs) {
        const out = toCosmos(m, s.signer.address, { artifactBytes, registry });
        const v = out.value;
        if (m.type === "execute") {
          assert.equal(out.typeUrl, "/cosmwasm.wasm.v1.MsgExecuteContract");
          // A proposal's inner messages are encoded only now, after their placeholders were filled.
          assert.deepEqual([v.sender, v.contract, JSON.parse(fromUtf8(v.msg)), v.funds], [m.sender ?? s.signer.address, m.address, encodeDeferred(m.msg), m.funds]);
        } else if (m.type === "instantiate2") {
          assert.deepEqual([v.sender, v.admin, v.codeId, v.label, JSON.parse(fromUtf8(v.msg)), fromUtf8(v.salt), v.fixMsg], [s.signer.address, m.admin, 42n, m.label, m.msg, m.salt, false]);
        } else if (m.type === "store") {
          assert.equal(sha(gunzipSync(v.wasmByteCode)), m.sha256);
        } else if (m.type === "multi_send") {
          assert.deepEqual(v.outputs, m.outputs.map((o) => ({ address: o.address, coins: o.coins })));
          const total = m.outputs.reduce((n, o) => n + BigInt(o.coins[0].amount), 0n);
          assert.deepEqual(v.inputs, [{ address: s.signer.address, coins: [{ denom: "umec", amount: total.toString() }] }]);
        } else if (m.type === "send") {
          assert.deepEqual([v.fromAddress, v.toAddress, v.amount], [s.signer.address, m.to, m.amount]);
        } else if (m.type === "authz_exec") {
          const inner = registry.decode(v.msgs[0]);
          assert.deepEqual([v.grantee, inner.sender, inner.contract, JSON.parse(fromUtf8(inner.msg))], [s.signer.address, m.msgs[0].sender, m.msgs[0].address, m.msgs[0].msg]);
        } else if (m.type === "authz_grant") {
          const auth = registry.decode(v.grant.authorization);
          assert.equal(auth.grants[0].contract, m.authorization.grants[0].contract);
          assert.deepEqual(registry.decode(auth.grants[0].filter).keys, ["settle_own", "settle_batch_own"]);
          assert.deepEqual(registry.decode(auth.grants[0].limit).amounts, m.authorization.grants[0].limit.amounts);
        } else if (m.type === "authz_revoke") {
          assert.deepEqual([v.granter, v.grantee, v.msgTypeUrl], [m.granter, m.grantee, m.msg_type_url]);
        } else assert.fail(`no check for ${m.type}`);
        checked += 1;
      }
    }
  }
  assert.ok(checked > 40, `checked ${checked} messages`);
  // A message for someone else's account is never signed.
  assert.throws(() => toCosmos({ type: "send", from: addr("x"), to: addr("y"), amount: [] }, addr("z")), /cannot be signed/);
  assert.throws(() => toCosmos({ type: "store", artifact: "cw3_fixed_multisig.wasm", sha256: "00".repeat(32), bytes: 1 }, addr("z"), { artifactBytes }), /the batch names/);
});

test("a fee above what is left under the batch's ceiling is refused before signing", async () => {
  let signed = false;
  const client = {
    simulate: async () => 1_000_000,
    getSequence: async () => ({ sequence: 1 }),
    signAndBroadcastSync: async () => {
      signed = true;
      return "HASH";
    },
  };
  const price = { numerator: 2n, denominator: 100n };
  await assert.rejects(
    sendOnce({ client, network: NETWORKS.mainnet, price, address: addr("deployer"), messages: [], label: "store", maxFee: 25_999n }),
    /above the 25999 umec left under the batch's fee ceiling; nothing was signed/,
  );
  assert.equal(signed, false);
});

test("costs add up fees, coins each signer needs and where coins go", () => {
  const { batches } = buildBatches(inputs());
  const services = costs(batches.services.batch);
  assert.equal(services.moved_by_fate.bond.umec, "75000000", "three 0.25 MEC Bonds");
  assert.equal(services.needs_by_signer.deployer.umec, (75_000_000n + 200_000n + BigInt(services.fees_by_signer.deployer.umec)).toString());
  const owner = costs(batches.owner.batch);
  // 0.025 MEC settled plus 0.01 MEC through the grant: 0.5% of it to the treasury.
  assert.equal(owner.moved_by_fate.collected.umec, "3482500");
  assert.equal(owner.moved_by_fate["protocol fee"].umec, "17500");
  assert.equal(costs(batches.round.batch).moved_by_fate.payout.umec, "200000");
  assert.equal(costs(batches.usdt.batch).moved_by_fate.bond.uusdt, "2500000");
});
