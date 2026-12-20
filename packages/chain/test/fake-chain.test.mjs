/**
 * The contracts' stand-in, driven through the real clients: `TabBook`,
 * `registryPrice` and the event readers run over it unchanged, and
 * `record_deliveries` applies the reject codes in their order.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { MeKey, TabBook, bookCapabilities, contractVersion, readMeId, registryPrice, requestHash, signClaim, versionAtLeast } from "../dist/index.js";
import { FakeMeChain } from "../dist/testing/index.js";

const MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const value = (result) => {
  assert.ok(result.ok, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
  return result.value;
};

async function world(options = {}) {
  const chain = new FakeMeChain(options);
  const operator = value(await MeKey.fromMnemonic(MNEMONIC, { index: 1 }));
  const owner = value(await MeKey.fromMnemonic(MNEMONIC, { index: 2 }));
  const agentKey = value(await MeKey.fromMnemonic(MNEMONIC, { index: 3 }));
  chain.fund(operator.address, "umec", 10_000_000n);
  chain.fund(agentKey.address, "umec", 10_000_000n);
  chain.setMeId(owner.address, { did: "1000000000001", active: true, kycLevel: 2, regionId: "me_earth" });
  chain.registerService({
    serviceId: "tab.demo.a",
    owner: owner.address,
    ownerDid: "1000000000001",
    operator: operator.address,
    collections: { umec: owner.address },
    prices: [{ tool: "quote.generate", denom: "umec", unitPrice: 100_000n }],
  });
  chain.registerOwner({ did: "1000000000001", main: owner.address });
  const agent = chain.addAgent({ did: "1000000000001", pubkey: agentKey.pubkey, caps: { umec: 5_000_000n } });
  assert.equal(agent, agentKey.address);
  chain.authorise(agent, "tab.demo.a", "umec", 5_000_000n);
  chain.setLimit("1000000000001", "umec", 1_000_000n);
  const book = new TabBook(chain, chain.book);
  return { chain, operator, owner, agentKey, agent, book };
}

function item(chain, agentKey, overrides = {}) {
  const claim = {
    chainId: chain.config.network.chainId,
    book: chain.book,
    serviceId: "tab.demo.a",
    agent: agentKey.address,
    denom: "umec",
    tool: "quote.generate",
    units: 1n,
    unitPrice: 100_000n,
    issuedAt: BigInt(chain.time),
    nonce: 1n,
    ...overrides,
  };
  const signature = value(signClaim(claim, agentKey));
  return {
    ...(claim.requestHash === undefined ? {} : { requestHash: claim.requestHash }),
    agent: claim.agent,
    serviceId: claim.serviceId,
    denom: claim.denom,
    tool: claim.tool,
    units: claim.units,
    expectedUnitPrice: claim.unitPrice,
    issuedAt: claim.issuedAt,
    nonce: claim.nonce,
    signature,
  };
}

test("a valid claim is recorded, the tab and headroom move, and the nonce is kept", async () => {
  const { chain, operator, agentKey, book } = await world();
  const outcome = value(await book.recordDeliveries(chain.signer(operator.address), [item(chain, agentKey)]));
  assert.equal(outcome.rejected.length, 0);
  assert.equal(outcome.recorded.length, 1);
  assert.equal(outcome.recorded[0].amount, 100_000n);
  assert.equal(value(await book.tab("1000000000001", "tab.demo.a", "umec")).open, "100000");
  assert.equal(value(await book.headroom("1000000000001", "umec")).headroom, "900000");
  assert.equal(value(await book.nonce(agentKey.address, "tab.demo.a")), 1n);
  assert.equal(value(await registryPrice(chain, chain.registry, "tab.demo.a", "quote.generate", "umec")), 100_000n);
});

test("record_deliveries rejects item by item, in code order, and applies the rest", async () => {
  const { chain, operator, agentKey, book } = await world();
  const signing = chain.signer(operator.address);
  value(await book.recordDeliveries(signing, [item(chain, agentKey, { nonce: 5n })]));
  const forged = item(chain, agentKey, { nonce: 9n });
  forged.signature = new Uint8Array(64).fill(7);
  const outcome = value(
    await book.recordDeliveries(signing, [
      item(chain, agentKey, { nonce: 5n }), // replayed nonce
      item(chain, agentKey, { nonce: 6n, issuedAt: BigInt(chain.time - 301) }), // stale
      item(chain, agentKey, { nonce: 7n, issuedAt: BigInt(chain.time + 61) }), // from the future
      forged,
      item(chain, agentKey, { nonce: 10n, unitPrice: 90_000n }), // signed at another price
      item(chain, agentKey, { nonce: 11n, units: 20n }), // over the limit
      item(chain, agentKey, { nonce: 12n }),
    ]),
  );
  assert.deepEqual(
    outcome.rejected.map((r) => [r.index, r.reason]),
    [
      [0, "nonce_not_increasing"],
      [1, "claim_stale"],
      [2, "claim_from_future"],
      [3, "signature_invalid"],
      [4, "price_changed_mid_call"],
      [5, "limit_exceeded"],
    ],
  );
  assert.deepEqual(outcome.recorded.map((r) => r.index), [6]);
});

test("a revoked agent, a frozen owner and a missing authorisation are refused by code", async () => {
  const { chain, operator, agentKey, book, agent } = await world();
  const signing = chain.signer(operator.address);
  chain.auths.clear();
  assert.equal(value(await book.recordDeliveries(signing, [item(chain, agentKey, { nonce: 1n })])).rejected[0].reason, "authorisation_missing");
  chain.freeze("1000000000001");
  assert.equal(value(await book.recordDeliveries(signing, [item(chain, agentKey, { nonce: 2n })])).rejected[0].reason, "owner_frozen");
  chain.revokeAgent(agent);
  assert.equal(value(await book.recordDeliveries(signing, [item(chain, agentKey, { nonce: 3n })])).rejected[0].reason, "agent_revoked");
});

test("only the operator may record, and a failed ME ID read aborts the whole message", async () => {
  const { chain, owner, operator, agentKey, book } = await world();
  chain.fund(owner.address, "umec", 1_000_000n);
  const wrong = await book.recordDeliveries(chain.signer(owner.address), [item(chain, agentKey)]);
  assert.equal(wrong.ok, false);
  assert.match(wrong.error.message, /not the operator/);
  chain.setMeId(owner.address, "fail");
  const outage = await book.recordDeliveries(chain.signer(operator.address), [item(chain, agentKey)]);
  assert.equal(outage.ok, false);
});

test("settle pays the due, prepay emits tab_prepaid, and both read back through the book", async () => {
  const { chain, operator, owner, agentKey, book } = await world();
  value(await book.recordDeliveries(chain.signer(operator.address), [item(chain, agentKey, { nonce: 1n }), item(chain, agentKey, { nonce: 2n })]));
  const due = value(await book.due("1000000000001", "tab.demo.a", "umec", 2));
  assert.equal(due.due, "200000");
  const short = await book.settle(chain.signer(agentKey.address), { did: "1000000000001", serviceId: "tab.demo.a", denom: "umec", throughSeq: 2 }, 100_000n);
  assert.equal(short.ok, false);
  const settled = value(await book.settle(chain.signer(agentKey.address), { did: "1000000000001", serviceId: "tab.demo.a", denom: "umec", throughSeq: 2 }, 200_000n));
  assert.equal(settled.settlements[0].throughSeq, 2n);
  assert.equal(chain.balance(owner.address, "umec"), 199_000n);
  const paid = value(await book.prepay(chain.signer(agentKey.address), "tab.demo.a", "x402:abc", { denom: "umec", amount: 100_000n }));
  assert.equal(paid.prepaid.ref, "x402:abc");
  const found = value(await chain.searchTxs("wasm-tab_prepaid.ref='x402:abc'"));
  assert.equal(found.length, 1);
  assert.equal(value(await chain.getTx(paid.tx.hash)).hash, paid.tx.hash);
});

test("the ME ID REST read answers found, not found and failure as the chain does", async () => {
  const { chain, owner } = await world();
  const found = value(await readMeId(chain.config, owner.address));
  assert.equal(found.found, true);
  assert.equal(found.id.kycLevel, 2);
  const stranger = value(await MeKey.fromMnemonic(MNEMONIC, { index: 9 }));
  assert.deepEqual(value(await readMeId(chain.config, stranger.address)), { found: false });
  chain.setMeId(stranger.address, "fail");
  assert.equal((await readMeId(chain.config, stranger.address)).ok, false);
});

test("a book's capabilities follow its cw2 version, never the network", async () => {
  const old = await world();
  assert.deepEqual(value(await contractVersion(old.chain, old.chain.book)), { contract: "tab-book", version: "0.5.0" });
  assert.equal(value(await old.book.capabilities()).requestHashes, false);
  const next = await world({ bookVersion: "0.6.0" });
  const caps = value(await next.book.capabilities());
  assert.deepEqual(caps, bookCapabilities("0.6.0"));
  assert.ok(caps.requestHashes && caps.creditByOwner && caps.agentServices && caps.stopMoments && caps.unreadableMeIdPerItem);
  assert.equal(value(await contractVersion(next.chain, next.agent)), null);
  assert.ok(versionAtLeast("0.10.0", [0, 6, 0]));
  assert.ok(!versionAtLeast("0.5.9", [0, 6, 0]));
  assert.ok(!versionAtLeast("0.6", [0, 6, 0]));
  assert.ok(versionAtLeast("1.0.0", [0, 6, 0]));
});

test("a claim bound to its request is recorded by a 0.6.0 book and refused whole by a 0.5.0 one", async () => {
  const hash = value(requestHash({ method: "POST", path: "/v1/call", body: new TextEncoder().encode("{}") }));
  const next = await world({ bookVersion: "0.6.0" });
  const outcome = value(await next.book.recordDeliveries(next.chain.signer(next.operator.address), [item(next.chain, next.agentKey, { requestHash: hash })]));
  assert.equal(outcome.recorded.length, 1);
  assert.ok(outcome.tx.events.some((e) => e.type === "wasm-tab_delivery_request"));
  // The hash is part of what was signed: another one fails the signature.
  const signed = item(next.chain, next.agentKey, { requestHash: hash, nonce: 2n });
  const swapped = { ...signed, requestHash: new Uint8Array(32) };
  assert.equal(value(await next.book.recordDeliveries(next.chain.signer(next.operator.address), [swapped])).rejected[0].reason, "signature_invalid");
  const old = await world();
  const refused = await old.book.recordDeliveries(old.chain.signer(old.operator.address), [item(old.chain, old.agentKey, { requestHash: hash })]);
  assert.equal(refused.ok, false);
  assert.match(refused.error.message, /unknown field `request_hash`/);
  assert.equal((await old.book.recordDeliveries(old.chain.signer(old.operator.address), [{ ...item(old.chain, old.agentKey), requestHash: new Uint8Array(31) }])).ok, false);
});

test("from 0.6.0 an unreadable ME ID refuses only that person's items", async () => {
  const { chain, owner, operator, agentKey, book } = await world({ bookVersion: "0.6.0" });
  chain.setMeId(owner.address, "fail");
  const outcome = value(await book.recordDeliveries(chain.signer(operator.address), [item(chain, agentKey)]));
  assert.deepEqual(
    outcome.rejected.map((r) => [r.code, r.reason]),
    [[24, "owner_me_id_unreadable"]],
  );
});

