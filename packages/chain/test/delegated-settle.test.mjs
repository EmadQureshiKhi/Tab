/**
 * A delegate settling under a settlement grant, end to end over the contracts'
 * stand-in: the grant and revoke through `MsgGrant` and `MsgRevoke`, the plan
 * (only the granter's own tabs, only what the budget has left), the
 * `MsgExec` judged as wasmd 0.43 judges it, and `settle_own` refusing anyone
 * else's tab.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import {
  grantSettlement,
  MeKey,
  planDelegatedSettlement,
  planOwnSettlement,
  queryContractExecutionGrants,
  revokeSettlement,
  sendDelegatedSettlement,
  sendOwnSettlement,
  signClaim,
  TabBook,
} from "../dist/index.js";
import { FakeMeChain } from "../dist/testing/index.js";

const MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const DID = "2612129581092";
const value = (result) => {
  assert.ok(result.ok, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
  return result.value;
};

async function world() {
  const chain = new FakeMeChain();
  const operator = value(await MeKey.fromMnemonic(MNEMONIC, { index: 1 }));
  const owner = value(await MeKey.fromMnemonic(MNEMONIC, { index: 2 }));
  const agentKey = value(await MeKey.fromMnemonic(MNEMONIC, { index: 3 }));
  // The delegate is EVM-style, the owner standard: both key styles in one grant.
  const delegate = value(await MeKey.fromMnemonic(MNEMONIC, { index: 4, kind: "ethsecp256k1" }));
  for (const key of [operator, owner, delegate]) chain.fund(key.address, "umec", 10_000_000n);
  chain.setMeId(owner.address, { did: DID, active: true, kycLevel: 2, regionId: "me_earth" });
  for (const serviceId of ["tab.demo.a", "tab.demo.b"]) {
    chain.registerService({ serviceId, owner: operator.address, ownerDid: DID, operator: operator.address, collections: { umec: operator.address }, prices: [{ tool: "t", denom: "umec", unitPrice: 100_000n }] });
  }
  chain.registerOwner({ did: DID, main: owner.address });
  const agent = chain.addAgent({ did: DID, pubkey: agentKey.pubkey, caps: { umec: 5_000_000n } });
  for (const serviceId of ["tab.demo.a", "tab.demo.b"]) chain.authorise(agent, serviceId, "umec", 5_000_000n);
  chain.setLimit(DID, "umec", 2_000_000n);
  const book = new TabBook(chain, chain.book);
  let nonce = 0n;
  const deliver = async (serviceId, units) => {
    nonce += 1n;
    const claim = { chainId: chain.config.network.chainId, book: chain.book, serviceId, agent, denom: "umec", tool: "t", units, unitPrice: 100_000n, issuedAt: BigInt(chain.time), nonce };
    const signature = value(signClaim(claim, agentKey));
    value(await book.recordDeliveries(chain.signer(operator.address), [{ agent, serviceId, denom: "umec", tool: "t", units, expectedUnitPrice: 100_000n, issuedAt: claim.issuedAt, nonce, signature }]));
  };
  return { chain, owner, delegate, book, deliver, reads: { chain, book: chain.book } };
}

test("a delegate settles the owner's tabs with the owner's money, within the budget, and nothing after the revoke", async () => {
  const w = await world();
  const ownerSigning = w.chain.signer(w.owner.address);
  const delegateSigning = w.chain.signer(w.delegate.address);
  value(await grantSettlement(ownerSigning, w.delegate.address, { book: w.chain.book, maxFunds: [{ denom: "umec", amount: 500_000n }], expiration: new Date(Date.now() + 3_600_000) }));
  const [grant] = value(await queryContractExecutionGrants(w.chain, { granter: w.owner.address }));
  assert.equal(grant.grantee, w.delegate.address);

  await w.deliver("tab.demo.a", 2n);
  await w.deliver("tab.demo.b", 1n);
  const plan = value(await planDelegatedSettlement(w.reads, w.owner.address, w.delegate.address, "umec", { nowSeconds: w.chain.time }));
  assert.equal(plan.key, "settle_batch_own");
  assert.equal(plan.total, 300_000n);
  assert.deepEqual(plan.items.map((item) => item.serviceId), ["tab.demo.b", "tab.demo.a"]);

  const before = { owner: w.chain.balance(w.owner.address, "umec"), delegate: w.chain.balance(w.delegate.address, "umec") };
  const settled = value(await sendDelegatedSettlement(delegateSigning, w.book, plan));
  assert.equal(settled.settlements.length, 2);
  assert.equal(w.chain.balance(w.owner.address, "umec"), before.owner - 300_000n, "the owner pays the settlement");
  assert.equal(w.chain.balance(w.delegate.address, "umec"), before.delegate - 10_000n, "the delegate pays only the fee");
  const [left] = value(await queryContractExecutionGrants(w.chain, { granter: w.owner.address, grantee: w.delegate.address }));
  assert.deepEqual(left.grants[0].limit, { kind: "max_funds", amounts: [{ denom: "umec", amount: 200_000n }] });

  // More due than the budget has left: the plan leaves it to the owner, and a direct MsgExec is refused.
  await w.deliver("tab.demo.a", 3n);
  const over = value(await planDelegatedSettlement(w.reads, w.owner.address, w.delegate.address, "umec", { nowSeconds: w.chain.time }));
  assert.equal(over.items.length, 0);
  assert.match(over.reason, /200000 umec left/);
  assert.equal(over.leftOut[0].due, 300_000n);
  const refused = await w.book.settle(delegateSigning, { did: DID, serviceId: "tab.demo.a", denom: "umec", throughSeq: 3 }, 300_000n, { onBehalfOf: w.owner.address });
  assert.equal(refused.error.code, "AUTHZ_REFUSED");
  // A message the filter does not let through.
  const execRefresh = await delegateSigning.send([
    (await import("../dist/index.js")).execContractAs(delegateSigning.registry, w.delegate.address, w.owner.address, w.chain.book, { refresh_limit: { did: DID, denom: "umec" } }, []).value,
  ]);
  assert.equal(execRefresh.error.code, "AUTHZ_REFUSED");

  value(await revokeSettlement(ownerSigning, w.delegate.address));
  assert.deepEqual(value(await queryContractExecutionGrants(w.chain, { granter: w.owner.address, grantee: w.delegate.address })), []);
  const after = value(await planDelegatedSettlement(w.reads, w.owner.address, w.delegate.address, "umec"));
  assert.equal(after.reason, "no grant");
  const gone = await w.book.settle(delegateSigning, { did: DID, serviceId: "tab.demo.a", denom: "umec", throughSeq: 3 }, 300_000n, { onBehalfOf: w.owner.address });
  assert.equal(gone.error.code, "AUTHZ_NOT_FOUND");
  assert.equal((await revokeSettlement(ownerSigning, w.delegate.address)).error.code, "AUTHZ_NOT_FOUND");
});

test("the budget pays only the granter's own tabs, and a legacy grant is not used", async () => {
  const w = await world();
  // A second person with a tab of their own.
  const other = value(await MeKey.fromMnemonic(MNEMONIC, { index: 5 }));
  const otherAgentKey = value(await MeKey.fromMnemonic(MNEMONIC, { index: 6 }));
  const OTHER_DID = "2612129581093";
  w.chain.fund(other.address, "umec", 10_000_000n);
  w.chain.setMeId(other.address, { did: OTHER_DID, active: true, kycLevel: 2, regionId: "me_earth" });
  w.chain.registerOwner({ did: OTHER_DID, main: other.address });
  const otherAgent = w.chain.addAgent({ did: OTHER_DID, pubkey: otherAgentKey.pubkey, caps: { umec: 5_000_000n } });
  w.chain.authorise(otherAgent, "tab.demo.a", "umec", 5_000_000n);
  w.chain.setLimit(OTHER_DID, "umec", 2_000_000n);
  const claim = { chainId: w.chain.config.network.chainId, book: w.chain.book, serviceId: "tab.demo.a", agent: otherAgent, denom: "umec", tool: "t", units: 2n, unitPrice: 100_000n, issuedAt: BigInt(w.chain.time), nonce: 99n };
  const operator = value(await MeKey.fromMnemonic(MNEMONIC, { index: 1 }));
  value(
    await w.book.recordDeliveries(w.chain.signer(operator.address), [
      { agent: otherAgent, serviceId: "tab.demo.a", denom: "umec", tool: "t", units: 2n, expectedUnitPrice: 100_000n, issuedAt: claim.issuedAt, nonce: 99n, signature: value(signClaim(claim, otherAgentKey)) },
    ]),
  );
  value(await grantSettlement(w.chain.signer(w.owner.address), w.delegate.address, { book: w.chain.book, maxFunds: [{ denom: "umec", amount: 500_000n }], expiration: new Date(Date.now() + 3_600_000) }));
  const delegateSigning = w.chain.signer(w.delegate.address);
  const before = w.chain.balance(w.owner.address, "umec");
  // The delegate aims the owner's budget at the other person's tab: settle_own refuses it.
  const aimed = await w.book.settle(delegateSigning, { did: OTHER_DID, serviceId: "tab.demo.a", denom: "umec", throughSeq: 1 }, 200_000n, { onBehalfOf: w.owner.address });
  assert.equal(aimed.ok, false);
  assert.match(aimed.error.message, /is not the sender's own ME ID/);
  const batch = await w.book.settleBatch(delegateSigning, [{ did: OTHER_DID, serviceId: "tab.demo.a", denom: "umec", throughSeq: 1 }], [{ denom: "umec", amount: 200_000n }], { onBehalfOf: w.owner.address });
  assert.match(batch.error.message, /is not the sender's own ME ID/);
  // Plain settle is not in the grant's filter at all.
  const plain = await delegateSigning.send([
    (await import("../dist/index.js")).execContractAs(delegateSigning.registry, w.delegate.address, w.owner.address, w.chain.book, { settle: { did: OTHER_DID, service_id: "tab.demo.a", denom: "umec", through_seq: 1 } }, [{ denom: "umec", amount: 200_000n }]).value,
  ]);
  assert.equal(plain.error.code, "AUTHZ_REFUSED");
  assert.equal(w.chain.balance(w.owner.address, "umec"), before, "nothing left the owner's balance");
  // Anyone may still pay anyone's tab directly, with their own money.
  value(await w.book.settle(w.chain.signer(w.owner.address), { did: OTHER_DID, serviceId: "tab.demo.a", denom: "umec", throughSeq: 1 }, 200_000n));

  // A grant from before tab-book 0.5.0 lets plain settle through: the plan does not use it and says why.
  w.chain.grantSettlement(w.owner.address, w.delegate.address, { amounts: { umec: 5_000_000n }, keys: ["settle", "settle_batch"] });
  await w.deliver("tab.demo.a", 1n);
  const legacy = value(await planDelegatedSettlement(w.reads, w.owner.address, w.delegate.address, "umec", { nowSeconds: w.chain.time }));
  assert.equal(legacy.items.length, 0);
  assert.match(legacy.reason, /pay anyone's tabs; grant again/);
});

test("the plan keeps to one settle_own when the grant lets only settle_own through, and stops at expiry", async () => {
  const w = await world();
  w.chain.grantSettlement(w.owner.address, w.delegate.address, { amounts: { umec: 5_000_000n }, keys: ["settle_own"], callsRemaining: 5n, expiration: w.chain.time + 600 });
  await w.deliver("tab.demo.a", 1n);
  await w.deliver("tab.demo.b", 2n);
  const plan = value(await planDelegatedSettlement(w.reads, w.owner.address, w.delegate.address, "umec", { nowSeconds: w.chain.time }));
  assert.equal(plan.key, "settle_own");
  assert.equal(plan.items.length, 1);
  assert.equal(plan.leftOut.length, 1);
  assert.equal(plan.allowance.callsRemaining, 5n);
  const only = value(await planDelegatedSettlement(w.reads, w.owner.address, w.delegate.address, "umec", { serviceId: "tab.demo.b", nowSeconds: w.chain.time }));
  assert.deepEqual(only.items.map((item) => [item.serviceId, item.due]), [["tab.demo.b", 200_000n]]);
  assert.match(value(await planDelegatedSettlement(w.reads, w.owner.address, w.delegate.address, "umec", { nowSeconds: w.chain.time + 600 })).reason, /expired/);
  assert.match(value(await planDelegatedSettlement(w.reads, w.owner.address, w.delegate.address, "uusdt")).reason, /no budget left in uusdt/);
  assert.equal((await planDelegatedSettlement(w.reads, w.owner.address, w.owner.address, "umec")).ok, false);

  // Nothing due, and a granter who is not an owner.
  const none = await world();
  none.chain.grantSettlement(none.owner.address, none.delegate.address, { amounts: { umec: 5n } });
  assert.match(value(await planDelegatedSettlement(none.reads, none.owner.address, none.delegate.address, "umec")).reason, /nothing is due/);
  none.chain.grantSettlement(none.delegate.address, none.owner.address, { amounts: { umec: 5n } });
  assert.match(value(await planDelegatedSettlement(none.reads, none.delegate.address, none.owner.address, "umec")).reason, /not a registered owner/);
  assert.equal((await sendDelegatedSettlement(none.chain.signer(none.delegate.address), none.book, { items: [], did: null, reason: "x" })).ok, false);
});

test("an owner settles their own due tabs with exactly what is due: one with settle, several with settle_batch", async () => {
  const w = await world();
  const signing = w.chain.signer(w.owner.address);
  const none = value(await planOwnSettlement(w.reads, w.owner.address, "umec"));
  assert.deepEqual([none.did, none.items, none.reason], [DID, [], `nothing is due on ${DID}'s tabs in umec`]);
  assert.equal((await sendOwnSettlement(signing, w.book, none)).ok, false);

  await w.deliver("tab.demo.a", 2n);
  await w.deliver("tab.demo.b", 1n);
  const one = value(await planOwnSettlement(w.reads, w.owner.address, "umec", "tab.demo.a"));
  assert.deepEqual(one.items, [{ serviceId: "tab.demo.a", throughSeq: 1, due: 200_000n }]);
  const before = w.chain.balance(w.owner.address, "umec");
  const paid = value(await sendOwnSettlement(signing, w.book, one));
  assert.equal(paid.settlements.length, 1);
  assert.equal(w.chain.balance(w.owner.address, "umec"), before - 210_000n, "the due and the fee");
  assert.match(value(await planOwnSettlement(w.reads, w.owner.address, "umec", "tab.demo.a")).reason, /nothing is due .* with tab\.demo\.a in umec/);

  await w.deliver("tab.demo.a", 3n);
  const all = value(await planOwnSettlement(w.reads, w.owner.address, "umec"));
  assert.equal(all.total, 400_000n);
  assert.equal(value(await sendOwnSettlement(signing, w.book, all)).settlements.length, 2);

  await w.deliver("tab.demo.b", 1n);
  const mine = value(await planOwnSettlement(w.reads, w.owner.address, "umec"));
  assert.match((await sendOwnSettlement(w.chain.signer(w.delegate.address), w.book, mine)).error.message, /this key is me1/);
  assert.match(value(await planOwnSettlement(w.reads, w.delegate.address, "umec")).reason, /is not a registered owner/);
});
