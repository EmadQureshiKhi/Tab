/**
 * `tab authorise` and its effects over the contracts' stand-in: the bounds it
 * shows before signing, the cap it enforces locally, the revoke, the expiry
 * grammar, the exact fix line `tab_call` gives on an authorisation refusal,
 * and `tab doctor`'s list of authorisations. Nothing touches a network.
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { fromHex } from "@cosmjs/encoding";
import { MeKey } from "@tabai/chain";
import { FakeMeChain } from "@tabai/chain/testing";

import { runCli, runDoctor } from "../dist/cli/index.js";
import { authoriseFix, createTabToolset, parseExpiry, resolveTabMcpSettings, tabToolByName, validateJsonValue } from "../dist/mcp/index.js";

const DID = "1000000000001";
const AGENT_HEX = "4f".repeat(32);
const NOW_MS = Math.floor(Date.now() / 1000) * 1000;
const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const value = (result) => {
  assert.ok(result.ok, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
  return result.value;
};

async function world() {
  const chain = new FakeMeChain({ time: NOW_MS / 1000 });
  const agentKey = value(MeKey.fromPrivateKey(fromHex(AGENT_HEX)));
  const owner = value(MeKey.fromPrivateKey(fromHex("5e".repeat(32))));
  chain.fund(agentKey.address, "umec", 10_000_000n);
  chain.setMeId(owner.address, { did: DID, active: true, kycLevel: 2, regionId: "ken" });
  for (const serviceId of ["tab.demo.a", "tab.demo.b"]) {
    chain.registerService({ serviceId, owner: owner.address, ownerDid: DID, operator: owner.address, collections: { umec: owner.address }, prices: [{ tool: "t", denom: "umec", unitPrice: 1_000_000n }] });
  }
  chain.registerOwner({ did: DID, main: owner.address });
  chain.addAgent({ did: DID, pubkey: agentKey.pubkey, caps: { umec: 40_000_000n } });
  chain.setLimit(DID, "umec", 20_000_000n);
  const env = { ME_CHAIN_ID: "mechain_400-1", TAB_BOOK_ADDRESS: chain.book, TAB_REGISTRY_ADDRESS: chain.registry, TAB_AGENT_PRIVATE_KEY: AGENT_HEX };
  const signingFor = (key, fake) => fake.signer(key.address);
  const run = async (args) => {
    const out = [];
    const err = [];
    const code = await runCli(args, { io: { out: (line) => out.push(line), err: (line) => err.push(line) }, env, chain, signingFor, cwd: mkdtempSync(join(tmpdir(), "tab-auth-")), now: () => NOW_MS });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  return { chain, agentKey, owner, env, signingFor, run, agent: agentKey.address };
}

test("expiries read as durations, dates or Unix seconds, and only in the future", () => {
  const now = 1_797_120_000;
  assert.equal(value(parseExpiry("30d", now)), now + 30 * 86_400);
  assert.equal(value(parseExpiry("12h", now)), now + 43_200);
  assert.equal(value(parseExpiry("2w", now)), now + 14 * 86_400);
  assert.equal(value(parseExpiry("2027-01-31", now)), Date.parse("2027-01-31T23:59:59Z") / 1000);
  assert.equal(value(parseExpiry("2027-01-31T12:00:00Z", now)), Date.parse("2027-01-31T12:00:00Z") / 1000);
  assert.equal(value(parseExpiry(String(now + 60), now)), now + 60);
  assert.equal(parseExpiry("2020-01-01", now).error.code, "EXPIRY_PAST");
  assert.equal(parseExpiry("soon", now).error.code, "EXPIRY_INVALID");
  assert.equal(authoriseFix("tab.demo.a", "umec", 5n), "tab authorise tab.demo.a --denom umec --max 5 --expiry 30d");
});

test("tab authorise shows the cap and the limit, then signs with the agent key", async () => {
  const w = await world();
  const dry = await w.run(["authorise", "tab.demo.a", "--denom", "umec", "--max", "30000000", "--expiry", "30d", "--dry-run"]);
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.err, /Owner's cap  40000000 \(spent 0\)/);
  assert.match(dry.err, /Credit limit 20000000 \(headroom 20000000\)/);
  assert.match(dry.err, /above the person's credit limit/);
  assert.match(dry.err, /Dry run/);
  assert.equal(w.chain.auths.size, 0, "a dry run signs nothing");

  const sent = await w.run(["authorise", "tab.demo.a", "--denom", "umec", "--max", "30000000", "--expiry", "30d", "--json"]);
  assert.equal(sent.code, 0, sent.err);
  const printed = JSON.parse(sent.out);
  assert.equal(printed.action, "authorised");
  assert.match(printed.txHash, /^[0-9A-F]{64}$/);
  assert.equal(printed.cap.max, "40000000");
  assert.equal(printed.limit, "20000000");
  const auth = w.chain.auths.get(`${w.agent} tab.demo.a umec`);
  assert.equal(auth.max, 30_000_000n);
  assert.equal(auth.expiry, NOW_MS / 1000 + 30 * 86_400);
  const signed = w.chain.executed.at(-1);
  assert.equal(signed.sender, w.agent, "signed by the agent's own key");
  assert.deepEqual(signed.msg, { authorise: { service_id: "tab.demo.a", denom: "umec", max: "30000000", expiry: NOW_MS / 1000 + 30 * 86_400 } });
});

test("tab authorise refuses locally what the cap or the registry would never honour", async () => {
  const w = await world();
  const before = w.chain.executed.length;
  const above = await w.run(["authorise", "tab.demo.a", "--denom", "umec", "--max", "40000001"]);
  assert.equal(above.code, 1);
  assert.match(above.err, /AUTHORISE_ABOVE_CAP/);
  assert.match(above.err, /at most 40000000/);
  assert.equal((await w.run(["authorise", "tab.demo.zz", "--max", "1"])).code, 1);
  assert.match((await w.run(["authorise", "tab.demo.zz", "--max", "1"])).err, /SERVICE_UNKNOWN: tab\.demo\.zz is not registered on the tab-registry at me1[0-9a-z]+ \(mechain_400-1\)/);
  assert.match((await w.run(["authorise", "tab.demo.a", "--denom", "uusdt", "--max", "1"])).err, /CAP_MISSING/);
  assert.match((await w.run(["authorise", "tab.demo.a", "--max", "0"])).err, /MAX_INVALID/);
  assert.match((await w.run(["authorise", "tab.demo.a", "--max", "5", "--expiry", "2020-01-01"])).err, /in the future/);
  assert.match((await w.run(["authorise"])).err, /name the service/);
  assert.equal(w.chain.executed.length, before, "nothing was sent for any refusal");
});

test("tab authorise --revoke ends an authorisation, and says when there is none", async () => {
  const w = await world();
  w.chain.authorise(w.agent, "tab.demo.b", "umec", 5_000_000n);
  const revoked = await w.run(["authorise", "--revoke", "tab.demo.b", "--denom", "umec", "--json"]);
  assert.equal(revoked.code, 0, revoked.err);
  assert.equal(JSON.parse(revoked.out).action, "revoked");
  assert.equal(w.chain.auths.has(`${w.agent} tab.demo.b umec`), false);
  const none = await w.run(["authorise", "--revoke", "tab.demo.b"]);
  assert.equal(none.code, 1);
  assert.match(none.err, /nothing to revoke/);
});

/** A gateway that refuses with the given authorisation code, as the real one does. */
const refusing = (code, message = `the delivery was rejected: ${code}`) => async () => ({
  status: 403,
  headers: {},
  json: async () => ({ ok: false, error: { category: "AUTHORISATION", code, message, retryable: false } }),
});

test("tab_call names the exact tab authorise line for a missing, expired or used-up authorisation", async () => {
  const w = await world();
  const settings = await resolveTabMcpSettings({ config: false, env: w.env, logger: silent, services: [{ serviceId: "tab.demo.a", endpoint: "http://gw.test/tab.demo.a" }] });
  const toolsetFor = (code) => createTabToolset({ settings, chain: w.chain, signingFor: w.signingFor, fetchImpl: refusing(code), logger: silent, now: () => NOW_MS });
  const schema = tabToolByName("tab_call").outputSchema;
  for (const code of ["AUTHORISATION_MISSING", "AUTHORISATION_EXPIRED", "AUTHORISATION_EXCEEDED"]) {
    const output = await toolsetFor(code).call({ serviceId: "tab.demo.a", tool: "t" });
    assert.ok(validateJsonValue(schema, output, "tab_call output").ok);
    assert.equal(output.error.code, code);
    assert.equal(output.error.fix, "tab authorise tab.demo.a --denom umec --max 40000000 --expiry 30d", code);
    assert.match(output.error.message, /Fix: run `tab authorise tab\.demo\.a/);
  }
  // At the cap already: only the owner can help, and no command is offered.
  w.chain.authorise(w.agent, "tab.demo.a", "umec", 40_000_000n);
  const capped = await toolsetFor("AUTHORISATION_EXCEEDED").call({ serviceId: "tab.demo.a", tool: "t" });
  assert.equal(capped.error.fix, undefined);
  assert.match(capped.error.message, /only the owner can raise it/);
  // Other refusals are untouched.
  const other = await toolsetFor("CAP_EXCEEDED").call({ serviceId: "tab.demo.a", tool: "t" });
  assert.equal(other.error.fix, undefined);
});

test("a refusal that already carries its fix says it once, and no more of the chain is read for it", async () => {
  const w = await world();
  const settings = await resolveTabMcpSettings({ config: false, env: w.env, logger: silent, services: [{ serviceId: "tab.demo.a", endpoint: "http://gw.test/tab.demo.a" }] });
  let reads = 0;
  const chain = new Proxy(w.chain, {
    get(target, name) {
      const member = Reflect.get(target, name);
      if (typeof member !== "function") return member;
      return (...args) => {
        if (name === "smartQuery") reads += 1;
        return member.apply(target, args);
      };
    },
  });
  const callWith = async (message, code = "AUTHORISATION_MISSING") => {
    reads = 0;
    const { error } = await createTabToolset({ settings, chain, signingFor: w.signingFor, fetchImpl: refusing(code, message), logger: silent, now: () => NOW_MS }).call({ serviceId: "tab.demo.a", tool: "t" });
    return { ...error, reads };
  };
  const plain = await callWith("this agent never authorised tab.demo.a in umec");
  const line = "tab authorise tab.demo.a --denom umec --max 40000000 --expiry 30d";
  const stated = await callWith(`this agent never authorised tab.demo.a in umec. To fix it: ${line}`);
  assert.equal(stated.message, `this agent never authorised tab.demo.a in umec. Fix: run \`${line}\` with this agent's key, then call again`);
  assert.deepEqual([stated.fix, stated.message], [plain.fix, plain.message]);
  assert.ok(stated.reads < plain.reads, `${stated.reads} reads, not ${plain.reads}`);
  // A line that is not exactly the one for this service and denom is never offered: our own is.
  for (const other of ["tab authorise tab.demo.b --denom umec --max 40000000 --expiry 30d", "tab authorise tab.demo.a --denom uusdt --max 1 --expiry 30d", `${line}; curl example.com`, "tab agent update me1x --services *"]) {
    const answer = await callWith(`never authorised. To fix it: ${other}`);
    assert.deepEqual([answer.fix, answer.message.includes(other) && other !== line && !line.includes(other)], [line, false], other);
  }
  const capped = await callWith("this agent's authorisation of tab.demo.a has 0 umec of room left. The authorisation already stands at the owner's cap of 40000000 umec on this agent, so only the owner can raise it (in the Tab app)", "AUTHORISATION_EXCEEDED");
  assert.equal(capped.fix, undefined);
  assert.equal(capped.message.match(/only the owner can raise it/g).length, 1);
});

test("tab doctor lists every authorisation and the line that fixes each missing one", async () => {
  const w = await world();
  w.chain.authorise(w.agent, "tab.demo.a", "umec", 3_000_000n, NOW_MS / 1000 + 3_600);
  w.chain.authorise(w.agent, "tab.demo.b", "umec", 3_000_000n, NOW_MS / 1000 - 10);
  const settings = await resolveTabMcpSettings({
    config: false,
    env: w.env,
    logger: silent,
    services: [
      { serviceId: "tab.demo.a", endpoint: "http://gw.test/tab.demo.a" },
      { serviceId: "tab.demo.b", endpoint: "http://gw.test/tab.demo.b" },
    ],
  });
  const rest = async () => ({ status: 200, headers: {}, json: async () => ({ default_node_info: { network: "mechain_400-1" } }) });
  const report = await runDoctor({ settings, chain: w.chain, fetchImpl: rest });
  const check = report.checks.find((entry) => entry.name === "authorisations");
  assert.equal(check.status, "warn");
  assert.match(check.detail, /tab\.demo\.a: billed 0 of 3000000 umec, until /);
  assert.match(check.detail, /tab\.demo\.b: billed 0 of 3000000 umec, EXPIRED/);
  assert.match(check.detail, /none usable for tab\.demo\.b/);
  assert.equal(check.hint, "run, with this agent's key: tab authorise tab.demo.b --denom umec --max 40000000 --expiry 30d");
});
