/**
 * `tab delegate grant|revoke|list` and the delegate's `tab settle --as`, over
 * the contracts' stand-in (which keeps authz grants and judges MsgExec the way
 * wasmd 0.43 does).
 */

import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { fromHex } from "@cosmjs/encoding";
import { MeKey, signClaim, TabBook } from "@tabai/chain";
import { FakeMeChain } from "@tabai/chain/testing";

import { runCli } from "../dist/cli/index.js";

const DID = "2612129581092";
const OWNER_HEX = "5e".repeat(32);
const DELEGATE_HEX = "6d".repeat(32);
const AGENT_HEX = "4f".repeat(32);
const NOW_MS = 1_797_120_000_000;
const value = (result) => {
  assert.ok(result.ok, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
  return result.value;
};

async function world() {
  const chain = new FakeMeChain({ time: NOW_MS / 1000 });
  const owner = value(MeKey.fromPrivateKey(fromHex(OWNER_HEX)));
  const delegate = value(MeKey.fromPrivateKey(fromHex(DELEGATE_HEX), { kind: "ethsecp256k1" }));
  const agentKey = value(MeKey.fromPrivateKey(fromHex(AGENT_HEX)));
  const operator = value(MeKey.fromPrivateKey(fromHex("7a".repeat(32))));
  for (const key of [owner, delegate, operator]) chain.fund(key.address, "umec", 50_000_000n);
  chain.setMeId(owner.address, { did: DID, active: true, kycLevel: 2, regionId: "ken" });
  chain.registerService({ serviceId: "tab.demo.a", owner: operator.address, ownerDid: DID, operator: operator.address, collections: { umec: operator.address }, prices: [{ tool: "t", denom: "umec", unitPrice: 1_000_000n }] });
  chain.registerOwner({ did: DID, main: owner.address });
  const agent = chain.addAgent({ did: DID, pubkey: agentKey.pubkey, caps: { umec: 40_000_000n } });
  chain.authorise(agent, "tab.demo.a", "umec", 40_000_000n);
  chain.setLimit(DID, "umec", 20_000_000n);
  let nonce = 0n;
  const deliver = async (units) => {
    nonce += 1n;
    const claim = { chainId: chain.config.network.chainId, book: chain.book, serviceId: "tab.demo.a", agent, denom: "umec", tool: "t", units, unitPrice: 1_000_000n, issuedAt: BigInt(chain.time), nonce };
    const signature = value(signClaim(claim, agentKey));
    value(await new TabBook(chain, chain.book).recordDeliveries(chain.signer(operator.address), [{ agent, serviceId: "tab.demo.a", denom: "umec", tool: "t", units, expectedUnitPrice: 1_000_000n, issuedAt: claim.issuedAt, nonce, signature }]));
  };
  const env = {
    ME_CHAIN_ID: "mechain_400-1",
    TAB_BOOK_ADDRESS: chain.book,
    TAB_REGISTRY_ADDRESS: chain.registry,
    TAB_AGENT_PRIVATE_KEY: AGENT_HEX,
    TAB_OWNER_PRIVATE_KEY: OWNER_HEX,
    TAB_DELEGATE_PRIVATE_KEY: DELEGATE_HEX,
    TAB_DELEGATE_KEY_STYLE: "evm",
  };
  const run = async (args, extra = {}) => {
    const out = [];
    const err = [];
    const code = await runCli(args, {
      io: { out: (line) => out.push(line), err: (line) => err.push(line) },
      env: { ...env, ...extra },
      chain,
      signingFor: (key, fake) => fake.signer(key.address),
      cwd: mkdtempSync(join(tmpdir(), "tab-delegate-")),
      now: () => NOW_MS,
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  return { chain, owner, delegate, deliver, run };
}

test("a person grants a delegate, the delegate settles their tab from their balance, and the revoke ends it", async () => {
  const w = await world();
  const dry = await w.run(["delegate", "grant", w.delegate.address, "--budget", "3000000", "--expiry", "7d", "--dry-run"]);
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.err, /Budget +3000000 umec in total from your balance/);
  assert.match(dry.err, /refuses settle_own and settle_batch_own for any tab but yours/);
  assert.match(dry.err, /Grant +settle_own and settle_batch_own/);
  assert.equal(w.chain.authzGrants.size, 0, "a dry run signs nothing");

  const granted = await w.run(["delegate", "grant", w.delegate.address, "--budget", "3000000", "--expiry", "7d", "--json"]);
  assert.equal(granted.code, 0, granted.err);
  assert.equal(JSON.parse(granted.out).action, "granted");

  const listed = await w.run(["delegate", "list", "--owner", w.owner.address, "--json"]);
  const grants = JSON.parse(listed.out).grants;
  assert.equal(grants.length, 1);
  assert.equal(grants[0].grantee, w.delegate.address);
  assert.equal(grants[0].allowance.remaining, "3000000");
  assert.match((await w.run(["delegate", "list", "--delegate", w.delegate.address])).err, /-> me1/);
  // A legacy grant (plain settle) is marked in the list, and settle --as does not use it.
  w.chain.grantSettlement(w.owner.address, w.delegate.address, { amounts: { umec: 3_000_000n }, keys: ["settle", "settle_batch"] });
  assert.match((await w.run(["delegate", "list", "--owner", w.owner.address])).err, /legacy: lets the delegate pay anyone's tabs; revoke it and grant again/);
  assert.equal((await w.run(["delegate", "grant", w.delegate.address, "--budget", "3000000", "--expiry", "7d"])).code, 0);
  assert.doesNotMatch((await w.run(["delegate", "list", "--owner", w.owner.address])).err, /legacy/);

  // Nothing due yet.
  const idle = await w.run(["settle", "--as", w.owner.address, "--json"]);
  assert.equal(idle.code, 0, idle.err);
  assert.equal(JSON.parse(idle.out).outcome, "nothing");

  await w.deliver(2n);
  const plan = await w.run(["settle", "--as", w.owner.address]);
  assert.equal(plan.code, 0, plan.err);
  assert.match(plan.err, /Settle +tab\.demo\.a through delivery 1: 2000000 umec/);
  assert.match(plan.err, /Dry run/);

  const ownerBefore = w.chain.balance(w.owner.address, "umec");
  const sent = await w.run(["settle", "--as", w.owner.address, "--broadcast", "--json"]);
  assert.equal(sent.code, 0, sent.err);
  assert.equal(JSON.parse(sent.out).outcome, "settled");
  assert.equal(w.chain.balance(w.owner.address, "umec"), ownerBefore - 2_000_000n, "the owner's balance paid");

  // More due than the budget has left (1,000,000): left to the owner, nothing sent.
  await w.deliver(2n);
  const over = await w.run(["settle", "--as", w.owner.address, "--broadcast"]);
  assert.equal(over.code, 1);
  assert.match(over.err, /less than the smallest due/);

  const revoked = await w.run(["delegate", "revoke", w.delegate.address]);
  assert.equal(revoked.code, 0, revoked.err);
  assert.match(revoked.err, /Revoked/);
  assert.equal(w.chain.authzGrants.size, 0);
  const after = await w.run(["settle", "--as", w.owner.address, "--broadcast"]);
  assert.equal(after.code, 1);
  assert.match(after.err, /no grant/);
  assert.match((await w.run(["delegate", "revoke", w.delegate.address])).err, /nothing to revoke/);
});

test("the delegate commands refuse what they should, before signing", async () => {
  const w = await world();
  assert.match((await w.run(["delegate", "grant", w.owner.address, "--budget", "5"])).err, /cannot grant itself/);
  assert.match((await w.run(["delegate", "grant", w.delegate.address])).err, /--budget must be/);
  assert.match((await w.run(["delegate", "grant", w.delegate.address, "--budget", "5", "--expiry", "2020-01-01"])).err, /in the future/);
  assert.match((await w.run(["delegate", "grant", w.delegate.address, "--budget", "5", "--expiry", "400d"])).err, /at most one year/);
  assert.match((await w.run(["delegate", "grant", w.delegate.address, "--budget", "5", "--keys", "settle_own,revoke_agent"])).err, /settle_own, settle_batch_own or both/);
  assert.match((await w.run(["delegate", "grant", w.delegate.address, "--budget", "5", "--keys", "settle"])).err, /settle_own, settle_batch_own or both/);
  assert.match((await w.run(["delegate", "grant", "nope", "--budget", "5"])).err, /name the delegate's me1 address/);
  assert.match((await w.run(["delegate", "grant", w.delegate.address, "--budget", "5", "--key-style", "other"])).err, /standard or evm/);
  assert.match((await w.run(["delegate", "grant", w.delegate.address, "--budget", "5"], { TAB_OWNER_PRIVATE_KEY: "" })).err, /TAB_OWNER_MNEMONIC_FILE/);
  assert.match((await w.run(["delegate", "list"])).err, /--owner/);
  assert.match((await w.run(["delegate", "teleport"])).err, /grant, revoke or list/);
  assert.match((await w.run(["settle", "--as", "nope"])).err, /--as names/);
  assert.equal((await w.run(["settle", "--as", w.owner.address, "--broadcast"])).code, 1, "no grant yet");
  assert.equal(w.chain.authzGrants.size, 0);
});
