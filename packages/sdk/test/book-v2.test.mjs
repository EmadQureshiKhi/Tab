/**
 * The command line for what tab-book 0.6.0 adds, over the contracts'
 * stand-in at both book versions: an agent's services list (`agent new
 * --services`, `agent update`, and `authorise` refusing a service the list
 * leaves out) and the cover pool (`cover`, `cover fund`, `cover claim`). The
 * stand-in does not model the cover pool or `update_agent`, so a thin wrapper
 * answers those and records what was sent. Nothing touches a network.
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { fromHex } from "@cosmjs/encoding";
import { MeKey, TabBook, signClaim } from "@tabai/chain";
import { FakeMeChain } from "@tabai/chain/testing";

import { coverEstimate, describeServices, MAX_COVER_READS, parseServices, runCli } from "../dist/cli/index.js";
import { createTabToolset, resolveTabMcpSettings, tabToolByName, validateJsonValue } from "../dist/mcp/index.js";

const DID = "2612129581092";
const AGENT_HEX = "4f".repeat(32);
const OWNER_HEX = "5e".repeat(32);
const OPERATOR_HEX = "6d".repeat(32);
const NOW_MS = Math.floor(Date.now() / 1000) * 1000;
const value = (result) => {
  assert.ok(result.ok, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
  return result.value;
};

/** The stand-in, plus the cover pool and `update_agent` it does not model. */
function coverWorld(fake) {
  const pools = new Map();
  const covered = new Map();
  const sent = [];
  const chain = {
    get config() {
      return fake.config;
    },
    rawQuery: (...args) => fake.rawQuery(...args),
    getBalance: (...args) => fake.getBalance(...args),
    getHeight: (...args) => fake.getHeight(...args),
    getTx: (...args) => fake.getTx(...args),
    searchTxs: (...args) => fake.searchTxs(...args),
    getAccount: (...args) => fake.getAccount(...args),
    async smartQuery(contract, msg) {
      if (contract === fake.book && msg.cover_pool !== undefined) return { ok: true, value: { denom: msg.cover_pool.denom, amount: String(pools.get(msg.cover_pool.denom) ?? 0n) } };
      const answer = await fake.smartQuery(contract, msg);
      if (contract === fake.book && msg.config !== undefined && answer.ok) return { ok: true, value: { ...answer.value, cover_share_bps: 5000 } };
      if (contract === fake.book && msg.tab !== undefined && answer.ok) {
        const key = `${msg.tab.did} ${msg.tab.service_id} ${msg.tab.denom}`;
        return { ok: true, value: { tab: { ...answer.value.tab, covered: String(covered.get(key) ?? 0n) } } };
      }
      return answer;
    },
  };
  const signingFor = (key) => {
    const inner = fake.signer(key.address);
    return {
      address: key.address,
      chain: { config: fake.config },
      async executeContract(contract, msg, funds = [], options) {
        sent.push({ signer: key.address, contract, msg, funds });
        if (msg.update_agent !== undefined) {
          const agent = fake.agents.get(msg.update_agent.agent);
          agent.services = msg.update_agent.services[0] === "*" ? undefined : msg.update_agent.services;
          return { ok: true, value: { hash: "A".repeat(64), events: [] } };
        }
        if (msg.fund_cover !== undefined) {
          const coin = funds[0];
          pools.set(coin.denom, (pools.get(coin.denom) ?? 0n) + BigInt(coin.amount));
          return { ok: true, value: { hash: "B".repeat(64), events: [] } };
        }
        if (msg.claim_cover !== undefined) {
          return { ok: true, value: { hash: "C".repeat(64), events: [{ type: "wasm-tab_cover_paid", attributes: [{ key: "amount", value: "123" }] }] } };
        }
        return inner.executeContract(contract, msg, funds, options);
      },
    };
  };
  return { chain, signingFor, pools, covered, sent };
}

async function world({ bookVersion = "0.6.0", tier = "curated", ownerDid = "2612000000001" } = {}) {
  const fake = new FakeMeChain({ time: NOW_MS / 1000, bookVersion });
  const agentKey = value(MeKey.fromPrivateKey(fromHex(AGENT_HEX)));
  const owner = value(MeKey.fromPrivateKey(fromHex(OWNER_HEX)));
  const operator = value(MeKey.fromPrivateKey(fromHex(OPERATOR_HEX)));
  fake.fund(agentKey.address, "umec", 10_000_000n);
  fake.fund(owner.address, "umec", 10_000_000n);
  fake.fund(operator.address, "umec", 10_000_000n);
  fake.setMeId(owner.address, { did: DID, active: true, kycLevel: 2, regionId: "ken" });
  for (const serviceId of ["tab.demo.a", "tab.demo.b"]) {
    fake.registerService({ serviceId, owner: owner.address, ownerDid, operator: operator.address, collections: { umec: owner.address }, prices: [{ tool: "t", denom: "umec", unitPrice: 1_000_000n }], tier });
  }
  fake.registerOwner({ did: DID, main: owner.address });
  const agent = fake.addAgent({ did: DID, pubkey: agentKey.pubkey, caps: { umec: 40_000_000n } });
  fake.authorise(agent, "tab.demo.a", "umec", 40_000_000n);
  fake.setLimit(DID, "umec", 20_000_000n);
  const cover = coverWorld(fake);
  const env = {
    ME_CHAIN_ID: "mechain_400-1",
    TAB_BOOK_ADDRESS: fake.book,
    TAB_REGISTRY_ADDRESS: fake.registry,
    TAB_AGENT_PRIVATE_KEY: AGENT_HEX,
    TAB_OWNER_PRIVATE_KEY: OWNER_HEX,
    GATEWAY_OPERATOR_PRIVATE_KEY: OPERATOR_HEX,
  };
  const run = async (args, extra = {}) => {
    const out = [];
    const err = [];
    const code = await runCli(args, {
      io: { out: (line) => out.push(line), err: (line) => err.push(line) },
      env,
      chain: cover.chain,
      signingFor: cover.signingFor,
      cwd: mkdtempSync(join(tmpdir(), "tab-v2-")),
      now: () => NOW_MS,
      ...extra,
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  let nonce = 0n;
  /** Records `count` deliveries on tab.demo.a, as the operator would. */
  const deliver = async (count) => {
    const items = [];
    for (let i = 0; i < count; i += 1) {
      nonce += 1n;
      const claim = { chainId: "mechain_400-1", book: fake.book, serviceId: "tab.demo.a", agent, denom: "umec", tool: "t", units: 1n, unitPrice: 1_000_000n, issuedAt: BigInt(fake.time), nonce };
      items.push({ agent, serviceId: "tab.demo.a", denom: "umec", tool: "t", units: 1n, expectedUnitPrice: 1_000_000n, issuedAt: claim.issuedAt, nonce, signature: value(signClaim(claim, agentKey)) });
    }
    const outcome = value(await new TabBook(fake, fake.book).recordDeliveries(fake.signer(operator.address), items));
    assert.equal(outcome.rejected.length, 0, JSON.stringify(outcome.rejected));
  };
  return { fake, cover, agentKey, owner, operator, agent, run, deliver };
}

// ---------------------------------------------------------------- services

test("a services list is 1 to 32 distinct service ids, or * for any", () => {
  assert.deepEqual(value(parseServices("tab.explain, tab.watch")), ["tab.explain", "tab.watch"]);
  assert.deepEqual(value(parseServices("*")), ["*"]);
  for (const bad of ["", ",", "tab.explain,tab.explain", "*,tab.watch", "Not An Id", Array.from({ length: 33 }, (_, i) => `svc.${i}x`).join(",")]) {
    assert.equal(parseServices(bad).ok, false, bad);
  }
  assert.equal(describeServices(null), "any service");
  assert.equal(describeServices(["*"]), "any service");
  assert.equal(describeServices(["a.b.c", "d.e.f"]), "a.b.c, d.e.f");
});

test("agent new carries the services the owner should list, and keeps its three lines", async () => {
  const w = await world();
  const plain = await w.run(["agent", "new", "--owner-did", DID, "--book", w.fake.book, "--out", join(mkdtempSync(join(tmpdir(), "tab-k-")), "k")]);
  assert.equal(plain.code, 0, plain.err);
  const listed = await w.run(["agent", "new", "--owner-did", DID, "--book", w.fake.book, "--services", "tab.explain,tab.watch", "--out", join(mkdtempSync(join(tmpdir(), "tab-k-")), "k")]);
  assert.equal(listed.code, 0, listed.err);
  assert.deepEqual(listed.out.split("\n").map((line) => line.split(/\s+/)[0]), ["address", "pubkey", "consent"]);
  assert.match(listed.err, /limit it to tab\.explain, tab\.watch/);
  assert.match(listed.err, /tab agent update me1[0-9a-z]+ --services tab\.explain,tab\.watch/);
  const json = await w.run(["agent", "new", "--owner-did", DID, "--book", w.fake.book, "--services", "tab.explain", "--json", "--out", join(mkdtempSync(join(tmpdir(), "tab-k-")), "k")]);
  assert.deepEqual(JSON.parse(json.out).services, ["tab.explain"]);
  assert.equal("services" in JSON.parse((await w.run(["agent", "new", "--owner-did", DID, "--book", w.fake.book, "--json", "--out", join(mkdtempSync(join(tmpdir(), "tab-k-")), "k")])).out), false);
  const bad = await w.run(["agent", "new", "--owner-did", DID, "--book", w.fake.book, "--services", "tab.a,tab.a"]);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /listed twice/);
});

test("agent update sets the services with the owner's key, and says what it leaves out", async () => {
  const w = await world();
  const dry = await w.run(["agent", "update", w.agent, "--services", "tab.demo.b,tab.unlisted", "--dry-run"]);
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.err, /Now {8}any service/);
  assert.match(dry.err, /Becomes {4}tab\.demo\.b, tab\.unlisted/);
  assert.match(dry.err, /tab\.unlisted is not registered/);
  assert.match(dry.err, /left out, so they bill nothing from here on: tab\.demo\.a/);
  assert.equal(w.cover.sent.length, 0, "a dry run signs nothing");

  const sent = await w.run(["agent", "update", w.agent, "--services", "tab.demo.b", "--json"]);
  assert.equal(sent.code, 0, sent.err);
  const report = JSON.parse(sent.out);
  assert.equal(report.action, "updated");
  assert.deepEqual(report.leftOut, ["tab.demo.a"]);
  assert.deepEqual(w.cover.sent[0], { signer: w.owner.address, contract: w.fake.book, msg: { update_agent: { agent: w.agent, services: ["tab.demo.b"] } }, funds: [] });

  // * lifts the list again; the owner's key signs, never the agent's.
  const lifted = await w.run(["agent", "update", w.agent, "--services", "*"]);
  assert.equal(lifted.code, 0, lifted.err);
  assert.deepEqual(w.cover.sent.at(-1).msg.update_agent.services, ["*"]);
  assert.equal(w.cover.sent.at(-1).signer, w.owner.address);
  assert.equal((await w.run(["agent", "update", w.agent])).code, 1);
  assert.equal((await w.run(["agent", "update", "nope", "--services", "*"])).code, 1);
});

test("agent update on a tab-book 0.5.0 says it keeps no services list and signs nothing", async () => {
  const w = await world({ bookVersion: "0.5.0" });
  const res = await w.run(["agent", "update", w.agent, "--services", "tab.demo.b"]);
  assert.equal(res.code, 1);
  assert.match(res.err, /runs 0\.5\.0, which keeps no services list for an agent; the list arrives with tab-book 0\.6\.0/);
  assert.equal(w.cover.sent.length, 0);
});

test("authorise refuses a service the owner's list leaves out, naming the owner's command", async () => {
  const w = await world();
  w.fake.agents.get(w.agent).services = ["tab.demo.a"];
  const res = await w.run(["authorise", "tab.demo.b", "--max", "1000000"]);
  assert.equal(res.code, 1);
  assert.match(res.err, /SERVICE_NOT_ALLOWED/);
  assert.match(res.err, new RegExp(`tab agent update ${w.agent} --services tab\\.demo\\.a,tab\\.demo\\.b`));
  assert.equal(w.cover.sent.length, 0, "nothing was signed");
  assert.equal((await w.run(["authorise", "tab.demo.a", "--max", "1000000", "--dry-run"])).code, 0);
});

// ---------------------------------------------------------------- cover

test("cover reads the pool on a 0.6.0 book and says there is none on 0.5.0", async () => {
  const old = await world({ bookVersion: "0.5.0" });
  const none = await old.run(["cover"]);
  assert.equal(none.code, 0);
  assert.match(none.err, /runs 0\.5\.0, which has no cover pool; the pool arrives with tab-book 0\.6\.0/);
  assert.deepEqual(JSON.parse((await old.run(["cover", "--json"])).out), { book: old.fake.book, bookVersion: "0.5.0", coverPool: false, pools: [] });
  assert.equal((await old.run(["cover", "fund", "--amount", "5"])).code, 1);

  const w = await world();
  w.cover.pools.set("umec", 7_000_000n);
  const read = await w.run(["cover"]);
  assert.equal(read.code, 0, read.err);
  assert.match(read.err, /Pool {7}7000000 umec, at most 20000000 on one tab at a time/);
  assert.match(read.err, /5000 bps of that fee stays in the pool/);
  const json = JSON.parse((await w.run(["cover", "--json"])).out);
  assert.deepEqual(json.pools, [{ denom: "umec", amount: "7000000", baseline: "20000000" }]);
  assert.equal(json.bookVersion, "0.6.0");
});

test("cover fund is a dry run unless --broadcast, and then attaches the coin", async () => {
  const w = await world();
  const dry = await w.run(["cover", "fund", "--amount", "2500000"]);
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.err, /Pool {7}0 umec now, 2500000 after/);
  assert.match(dry.err, /Dry run\. Nothing was sent/);
  assert.equal(w.cover.sent.length, 0);
  const sent = await w.run(["cover", "fund", "--amount", "2500000", "--broadcast", "--json"]);
  assert.equal(sent.code, 0, sent.err);
  assert.equal(JSON.parse(sent.out).action, "funded");
  assert.deepEqual(w.cover.sent[0], { signer: w.owner.address, contract: w.fake.book, msg: { fund_cover: {} }, funds: [{ denom: "umec", amount: "2500000" }] });
  assert.equal(w.cover.pools.get("umec"), 2_500_000n);
  assert.match((await w.run(["cover", "fund", "--amount", "1", "--broadcast"], { allowBroadcast: false })).err, /broadcasting is disabled/);
  assert.match((await w.run(["cover", "fund", "--amount", "99999999999"])).err, /less than 99999999999/);
  assert.match((await w.run(["cover", "fund", "--amount", "5", "--denom", "uusdt"])).err, /no credit terms in uusdt/);
  assert.equal((await w.run(["cover", "fund"])).code, 1);
});

test("cover claim works out what the book would pay, and claims it only with --broadcast", async () => {
  const w = await world();
  w.cover.pools.set("umec", 10_000_000n);
  await w.deliver(3);
  // Not marked delinquent: nothing to claim.
  const early = await w.run(["cover", "claim", "--did", DID, "--service", "tab.demo.a"]);
  assert.equal(early.code, 1);
  assert.match(early.err, /not marked delinquent/);
  w.fake.markDelinquent(DID, "tab.demo.a", "umec");
  // Marked, but no delivery is past both its windows yet.
  assert.match((await w.run(["cover", "claim", "--did", DID, "--service", "tab.demo.a"])).err, /past both its settle-by and its dispute window/);

  // An hour on, all three are overdue: min(3 MEC overdue, 20 MEC baseline) - 1 MEC covered, within the 10 MEC pool.
  w.fake.advance(3_600);
  w.cover.covered.set(`${DID} tab.demo.a umec`, 1_000_000n);
  const run = (args, extra) => w.run(["cover", "claim", "--did", DID, "--service", "tab.demo.a", ...args], { now: () => w.fake.time * 1000, ...extra });
  const dry = await run(["--json"]);
  assert.equal(dry.code, 0, dry.err);
  const estimate = JSON.parse(dry.out);
  assert.equal(estimate.action, "dry_run");
  assert.equal(estimate.overdue, "3000000");
  assert.equal(estimate.overdueCount, 3);
  assert.equal(estimate.amount, "2000000");
  assert.equal(w.cover.sent.length, 0);
  // The pool bounds it.
  w.cover.pools.set("umec", 500_000n);
  assert.equal(JSON.parse((await run(["--json"])).out).amount, "500000");
  const claimed = await run(["--broadcast"]);
  assert.equal(claimed.code, 0, claimed.err);
  assert.match(claimed.err, /Claimed 123 umec/);
  assert.deepEqual(w.cover.sent[0], { signer: w.operator.address, contract: w.fake.book, msg: { claim_cover: { did: DID, service_id: "tab.demo.a", denom: "umec" } }, funds: [] });

});

test("cover claim refuses a service that is not curated, and a key that is not the service's", async () => {
  const w = await world({ tier: "permissionless" });
  await w.deliver(1);
  w.fake.markDelinquent(DID, "tab.demo.a", "umec");
  const res = await w.run(["cover", "claim", "--did", DID, "--service", "tab.demo.a"]);
  assert.equal(res.code, 1);
  assert.match(res.err, /COVER_NOT_CURATED: tab\.demo\.a is permissionless; only a curated service may claim cover/);
  const c = await world();
  await c.deliver(1);
  c.fake.markDelinquent(DID, "tab.demo.a", "umec");
  const wrong = await c.run(["cover", "claim", "--did", DID, "--service", "tab.demo.a"], {
    env: { ME_CHAIN_ID: "mechain_400-1", TAB_BOOK_ADDRESS: c.fake.book, TAB_REGISTRY_ADDRESS: c.fake.registry, GATEWAY_OPERATOR_PRIVATE_KEY: AGENT_HEX },
  });
  assert.equal(wrong.code, 1);
  assert.match(wrong.err, /NOT_SERVICE_OPERATOR/);
  assert.match((await c.run(["cover", "claim", "--service", "tab.demo.a"])).err, /--did names the ME ID/);
  assert.match((await c.run(["cover", "nope"])).err, /the subcommands are fund and claim/);
});

test("cover claim refuses a service whose registry owner is the tab's person, and not one whose owner is unknown", async () => {
  const own = await world({ ownerDid: DID });
  own.cover.pools.set("umec", 10_000_000n);
  await own.deliver(1);
  own.fake.markDelinquent(DID, "tab.demo.a", "umec");
  own.fake.advance(3_600);
  const refused = await own.run(["cover", "claim", "--did", DID, "--service", "tab.demo.a", "--broadcast"], { now: () => own.fake.time * 1000 });
  assert.equal(refused.code, 1);
  assert.match(refused.err, /COVER_OWN_SERVICE: tab\.demo\.a is owned by ME ID 2612129581092, whose tab this is; a person's own service never draws cover for their tab/);
  assert.equal(own.cover.sent.length, 0, "nothing was signed");
  // An empty owner ME ID is unknown, and the book does not refuse it.
  const unknown = await world({ ownerDid: "" });
  unknown.cover.pools.set("umec", 10_000_000n);
  await unknown.deliver(1);
  unknown.fake.markDelinquent(DID, "tab.demo.a", "umec");
  unknown.fake.advance(3_600);
  const dry = await unknown.run(["cover", "claim", "--did", DID, "--service", "tab.demo.a", "--json"], { now: () => unknown.fake.time * 1000 });
  assert.equal(dry.code, 0, dry.err);
  assert.equal(JSON.parse(dry.out).amount, "1000000");
});

/**
 * A chain answering one delinquent tab with `count` deliveries after the last
 * settlement, made by `make(seq)`, and recording every `deliveries` page asked.
 */
function windowChain(count, make, { baseline = 20_000_000n, pool = 500_000_000n } = {}) {
  const asked = [];
  const deliveries = Array.from({ length: count }, (_, i) => ({ seq: i + 1, agent: "me1agent", tool: "t", units: 1, unit_price: "1", from_prepaid: "0", at: 0, claim_hash: "", ...make(i + 1) }));
  const chain = {
    async smartQuery(contract, msg) {
      if (msg.tab !== undefined) return { ok: true, value: { tab: { did: DID, service_id: "tab.demo.a", denom: "umec", last_seq: count, settled_seq: 0, financed_seq: 0, open: "0", prepaid: "0", delinquent_seq: 1, covered: "0" } } };
      if (msg.service !== undefined) return { ok: true, value: { service: { service_id: "tab.demo.a", owner: "me1owner", owner_did: "2612000000001", operator: "me1operator", tier: "curated" } } };
      if (msg.cover_pool !== undefined) return { ok: true, value: { denom: "umec", amount: String(pool) } };
      if (msg.deliveries !== undefined) {
        const { start_after: after, limit } = msg.deliveries;
        asked.push(after);
        return { ok: true, value: { deliveries: deliveries.filter((d) => d.seq > after).slice(0, Math.min(limit, 100)) } };
      }
      return { ok: false, error: { category: "VALIDATION", code: "UNEXPECTED", message: JSON.stringify(msg) } };
    },
  };
  const config = { credit: [{ denom: "umec", tier_two: { baseline: String(baseline), ceiling: "200000000" } }] };
  const estimate = () => coverEstimate(chain, { book: "me1book", registry: "me1registry" }, config, { did: DID, serviceId: "tab.demo.a", denom: "umec", signer: "me1operator", nowSeconds: 10_000 });
  return { asked, estimate };
}

test("cover claim counts only the 1,000 oldest unsettled deliveries, as the book reads one claim", async () => {
  assert.equal(MAX_COVER_READS, 1_000);
  // Deliveries 1 to 1,000 are overdue at 1,000 umec each; delivery 1,001 is overdue at 0.5 MEC, past what one claim reads.
  const overdue = (amount) => (seq) => ({ amount: seq === 1_001 ? "50000000" : amount, settle_by: 5_000, dispute_by: 4_900, state: "open" });
  const capped = windowChain(1_001, overdue("1000"));
  const e = (await capped.estimate()).value;
  assert.equal(e.readsCapped, true);
  assert.equal(e.overdueCount, 1_000);
  assert.equal(e.overdue, 1_000_000n, "delivery 1,001 is not counted");
  assert.equal(e.amount, 1_000_000n, "not the 20,000,000 umec baseline a claim reading every delivery would pay");
  assert.ok(capped.asked.every((after) => after < 1_000), `pages asked after ${capped.asked.join(", ")}`);
  // Exactly 1,000 unsettled deliveries: nothing is left out.
  const exact = (await windowChain(1_000, overdue("1000")).estimate()).value;
  assert.equal(exact.readsCapped, false);
  assert.equal(exact.amount, 1_000_000n);
  // The oldest 1,000 already reach the baseline: the cap changes nothing.
  const full = (await windowChain(1_001, overdue("30000")).estimate()).value;
  assert.equal(full.amount, 20_000_000n);
  // A disputed delivery still takes one of the 1,000 reads.
  const disputed = (await windowChain(1_001, (seq) => ({ ...overdue("1000")(seq), state: seq <= 1_000 ? "disputed" : "open" })).estimate()).value;
  assert.equal(disputed.amount, 0n);
  assert.match(disputed.why, /none of the 1000 oldest unsettled deliveries, the most one claim reads, is open and past both its settle-by and its dispute window yet/);
});

test("the help names the new commands", async () => {
  const w = await world();
  const help = await w.run(["help"]);
  assert.match(help.err, /agent update {7}Set the services an agent may use/);
  assert.match(help.err, /cover {14}The cover pool \(tab-book 0\.6\.0 on\)/);
});

// ---------------------------------------------------------------- tab_status at both versions

const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

async function statusOf(w, input) {
  const settings = await resolveTabMcpSettings({
    config: false,
    env: {},
    logger: silent,
    contracts: { book: w.fake.book, registry: w.fake.registry, bond: w.fake.bond },
    agentKey: async () => ({ ok: true, value: w.agentKey }),
  });
  const out = await createTabToolset({ settings, chain: w.fake, logger: silent, now: () => w.fake.time * 1000 }).status(input);
  const valid = validateJsonValue(tabToolByName("tab_status").outputSchema, out, "tab_status output");
  assert.ok(valid.ok, valid.ok ? "" : valid.error.message);
  return out;
}

test("tab_status names the book's version and the agent's services, and checks a call at both versions", async () => {
  const old = await world({ bookVersion: "0.5.0" });
  const before = await statusOf(old, { serviceId: "tab.demo.b", tool: "t" });
  assert.equal(before.bookVersion, "0.5.0");
  assert.equal(before.agentInfo.services, null, "a 0.5.0 book keeps no list");
  assert.equal(before.check.wouldServe, false);
  assert.deepEqual(before.check.reasons.map((r) => r.code), ["AUTHORISATION_MISSING"]);
  assert.equal(before.check.reasons[0].fix, "tab authorise tab.demo.b --denom umec --max 40000000 --expiry 30d");
  assert.equal(before.check.priceBaseUnits, "1000000");
  const fine = await statusOf(old, { serviceId: "tab.demo.a", tool: "t" });
  assert.equal(fine.check.wouldServe, true);
  assert.deepEqual(fine.check.reasons, []);

  const w = await world();
  w.fake.agents.get(w.agent).services = ["tab.demo.a"];
  const after = await statusOf(w, { serviceId: "tab.demo.b" });
  assert.equal(after.bookVersion, "0.6.0");
  assert.deepEqual(after.agentInfo.services, ["tab.demo.a"]);
  assert.deepEqual(after.check.reasons.map((r) => r.code), ["SERVICE_NOT_ALLOWED"]);
  assert.equal(after.check.reasons[0].fix, `tab agent update ${w.agent} --services tab.demo.a,tab.demo.b`);
  assert.equal((await statusOf(w, {})).check, undefined, "no serviceId, no check");
});

test("tab_status check names every reason, with no fix the agent cannot make", async () => {
  const w = await world();
  w.fake.setLimit(DID, "umec", 0n);
  w.fake.freeze(DID);
  const out = await statusOf(w, { serviceId: "tab.unknown", tool: "t" });
  assert.deepEqual(out.check.reasons.map((r) => r.code), ["OWNER_FROZEN", "SERVICE_UNKNOWN", "AUTHORISATION_MISSING", "LIMIT_EXCEEDED"]);
  assert.equal(out.check.reasons[0].fix, undefined);
  assert.equal(out.check.reasons[1].message, `tab.unknown is not registered on the tab-registry at ${w.fake.registry} (mechain_400-1); check the service id, the network, and TAB_REGISTRY_ADDRESS if it is set`);
  // An agent the book does not know still gets its check.
  const stranger = await statusOf(w, { agent: w.owner.address, serviceId: "tab.demo.a" });
  assert.equal(stranger.error.code, "AGENT_NOT_REGISTERED");
  assert.deepEqual(stranger.check.reasons.map((r) => r.code), ["AGENT_UNKNOWN"]);
});

test("tab_status offers no command for an authorisation already at the owner's cap: only the owner can raise it", async () => {
  const w = await world();
  w.fake.authorise(w.agent, "tab.demo.a", "umec", 1n);
  const small = await statusOf(w, { serviceId: "tab.demo.a", tool: "t" });
  assert.deepEqual([small.check.reasons[0].code, small.check.reasons[0].fix], ["AUTHORISATION_EXCEEDED", "tab authorise tab.demo.a --denom umec --max 40000000 --expiry 30d"]);
  w.fake.agents.get(w.agent).caps.get("umec").max = 500_000n;
  w.fake.authorise(w.agent, "tab.demo.a", "umec", 500_000n);
  const { reasons } = (await statusOf(w, { serviceId: "tab.demo.a", tool: "t" })).check;
  const [used] = reasons.filter((reason) => reason.code === "AUTHORISATION_EXCEEDED");
  assert.equal(used.fix, undefined);
  assert.match(used.message, /already stands at the owner's cap of 500000 umec on this agent, so only the owner can raise it/);
});

test("a person out of credit is told to settle only when that would help", async () => {
  const w = await world();
  const reason = async () => (await statusOf(w, { serviceId: "tab.demo.a", tool: "t" })).check.reasons.find(({ code }) => code === "LIMIT_EXCEEDED")?.message;
  w.fake.setLimit(DID, "umec", 0n);
  assert.equal(
    await reason(),
    "the person has 0 umec of headroom and this call costs 1000000; their credit limit is 0: credit is at most the Bonds of the services the person's agents have authorised, so it rises when an agent authorises a service that has posted one, or when this service posts one",
  );
  w.fake.setLimit(DID, "umec", 999_999n);
  assert.match(await reason(), /settling does not help, since the call costs more than their whole limit of 999999$/);
  w.fake.setLimit(DID, "umec", 1_500_000n);
  await w.deliver(1);
  assert.match(await reason(), /has 500000 umec of headroom and this call costs 1000000; settle what is open, then call again$/);
});

test("tab_status reports a split dispute on a 0.6.0 book within its published schema", async () => {
  const w = await world();
  await w.deliver(2);
  w.fake.tabs.get(`${DID} tab.demo.a umec`).deliveries[0].state = "split";
  const out = await statusOf(w, {});
  assert.equal(out.error, undefined, JSON.stringify(out.error));
  assert.deepEqual(out.disputes.map((d) => d.status), ["split"]);
  assert.equal(out.openDisputes, 0, "a split dispute is over");
});

test("tab status prints the services, the book's version and the check", async () => {
  const w = await world();
  w.fake.agents.get(w.agent).services = ["tab.demo.a"];
  const res = await w.run(["status", "--service", "tab.demo.b"]);
  assert.equal(res.code, 0, res.err);
  assert.match(res.err, /Book {3}tab-book 0\.6\.0/);
  assert.match(res.err, /services {5}tab\.demo\.a/);
  assert.match(res.err, /check tab\.demo\.b in mechain_400-1:umec: would be refused/);
  assert.match(res.err, /SERVICE_NOT_ALLOWED: /);
  assert.match(res.err, /fix: tab agent update me1[0-9a-z]+ --services tab\.demo\.a,tab\.demo\.b/);
});

test("tab status says which deliveries of a tab are unsettled, and when every one is settled", async () => {
  const w = await world();
  const tabLine = async () => (await w.run(["status"])).err.split("\n").find((line) => line.includes("tab tab.demo.a:"));
  await w.deliver(1);
  assert.equal(await tabLine(), "    tab tab.demo.a: open 1000000, delivery 1 unsettled");
  await w.deliver(2);
  assert.equal(await tabLine(), "    tab tab.demo.a: open 3000000, deliveries 1 to 3 unsettled");
  const tab = w.fake.tabs.get(`${DID} tab.demo.a umec`);
  tab.settledSeq = tab.lastSeq;
  assert.match(await tabLine(), /^ {4}tab tab\.demo\.a: open \d+, every delivery settled, through 3$/);
});
