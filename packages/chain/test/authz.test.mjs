// Delegated settlement: the authz messages, the grant read-back and the
// allowance check, against the shapes ME testnet answered
// (deploy/records/testnet-delegated-settlement.json).

import assert from "node:assert/strict";
import test from "node:test";

import { MsgExec, MsgGrant, MsgRevoke } from "cosmjs-types/cosmos/authz/v1beta1/tx";
import { TxBody } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { AcceptedMessageKeysFilter, CombinedLimit, ContractExecutionAuthorization, MaxFundsLimit } from "cosmjs-types/cosmwasm/wasm/v1/authz";
import { MsgExecuteContract } from "cosmjs-types/cosmwasm/wasm/v1/tx";
import { fromUtf8 } from "@cosmjs/encoding";

import {
  AUTHZ_TYPE_URL,
  chainConfig,
  CONTRACT_EXECUTION_TYPE_URL,
  execContractAs,
  execMessage,
  isLegacySettleGrant,
  grantSettlement,
  meRegistry,
  MeKey,
  queryContractExecutionGrants,
  readContractExecutionGrant,
  revokeSettlement,
  revokeSettleGrantMessage,
  settleAllowance,
  settleGrantMessage,
  TabBook,
  TAB_EVENTS,
  tabEventType,
} from "../dist/index.js";

const MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const value = (result) => {
  assert.ok(result.ok, result.ok ? "" : result.error.message);
  return result.value;
};
// A standard owner and an EVM-style delegate from one phrase: both key styles in one grant.
const OWNER = value(await MeKey.fromMnemonic(MNEMONIC)).address;
const DELEGATE = value(await MeKey.fromMnemonic(MNEMONIC, { kind: "ethsecp256k1" })).address;
const BOOK = "me1gfpyysjzgfpyysjzgfpyysjzgfpyysjzgfpyysjzgfpyysjzgfpqslvu0q";
const NOW = new Date("2026-12-04T10:00:00Z");
const DAY = new Date("2026-12-05T10:00:00.500Z");

test("the settlement grant is a ContractExecutionAuthorization on tab-book: settle keys, a budget, an expiry", () => {
  assert.notEqual(OWNER, DELEGATE);
  const registry = meRegistry();
  const message = value(settleGrantMessage(registry, OWNER, DELEGATE, { book: BOOK, maxFunds: [{ denom: "umec", amount: 1_100_000n }], expiration: DAY }, NOW));
  assert.equal(message.typeUrl, AUTHZ_TYPE_URL.grant);
  assert.equal(message.value.granter, OWNER);
  assert.equal(message.value.grantee, DELEGATE);
  assert.equal(message.value.grant.expiration.seconds, BigInt(Date.parse("2026-12-05T10:00:00Z") / 1000));
  assert.equal(message.value.grant.expiration.nanos, 500_000_000);
  const auth = message.value.grant.authorization;
  assert.equal(auth.typeUrl, AUTHZ_TYPE_URL.contractExecution);
  const decoded = ContractExecutionAuthorization.decode(auth.value);
  assert.equal(decoded.grants.length, 1);
  assert.equal(decoded.grants[0].contract, BOOK);
  assert.equal(decoded.grants[0].limit.typeUrl, AUTHZ_TYPE_URL.maxFunds);
  assert.deepEqual(MaxFundsLimit.decode(decoded.grants[0].limit.value).amounts, [{ denom: "umec", amount: "1100000" }]);
  assert.equal(decoded.grants[0].filter.typeUrl, AUTHZ_TYPE_URL.acceptedKeys);
  assert.deepEqual(AcceptedMessageKeysFilter.decode(decoded.grants[0].filter.value).keys, ["settle_own", "settle_batch_own"]);
  // The whole body encodes, and decodes back to the same grant.
  const body = registry.encodeTxBody({ messages: [message], memo: "" });
  const back = TxBody.decode(body).messages[0];
  assert.equal(back.typeUrl, AUTHZ_TYPE_URL.grant);
  assert.equal(MsgGrant.decode(back.value).grantee, DELEGATE);

  const counted = value(
    settleGrantMessage(registry, OWNER, DELEGATE, { book: BOOK, maxFunds: [{ denom: "umec", amount: "5" }], maxCalls: 3, keys: ["settle_own"], expiration: DAY }, NOW),
  );
  const combined = ContractExecutionAuthorization.decode(counted.value.grant.authorization.value).grants[0];
  assert.equal(combined.limit.typeUrl, AUTHZ_TYPE_URL.combined);
  const limit = CombinedLimit.decode(combined.limit.value);
  assert.equal(limit.callsRemaining, 3n);
  assert.deepEqual(limit.amounts, [{ denom: "umec", amount: "5" }]);
  assert.deepEqual(AcceptedMessageKeysFilter.decode(combined.filter.value).keys, ["settle_own"]);
});

test("a settlement grant that could be wider than meant is refused before signing", () => {
  const registry = meRegistry();
  const terms = { book: BOOK, maxFunds: [{ denom: "umec", amount: 1n }], expiration: DAY };
  const refused = (granter, grantee, t) => assert.equal(settleGrantMessage(registry, granter, grantee, t, NOW).ok, false, JSON.stringify(t, (_k, v) => (typeof v === "bigint" ? `${v}` : v)));
  refused(OWNER, OWNER, terms);
  refused("nope", DELEGATE, terms);
  refused(OWNER, DELEGATE, { ...terms, book: "nope" });
  refused(OWNER, DELEGATE, { ...terms, maxFunds: [] });
  refused(OWNER, DELEGATE, { ...terms, maxFunds: [{ denom: "umec", amount: 0n }] });
  refused(OWNER, DELEGATE, { ...terms, maxFunds: [{ denom: "umec", amount: 1n }, { denom: "umec", amount: 2n }] });
  refused(OWNER, DELEGATE, { ...terms, expiration: new Date("x") });
  refused(OWNER, DELEGATE, { ...terms, expiration: new Date("2026-12-04T09:00:00Z") });
  refused(OWNER, DELEGATE, { ...terms, expiration: new Date("2028-01-01T00:00:00Z") });
  refused(OWNER, DELEGATE, { ...terms, keys: [] });
  refused(OWNER, DELEGATE, { ...terms, keys: ["settle_own", "settle_own"] });
  // Plain settle and settle_batch would let the delegate pay anyone's tabs.
  refused(OWNER, DELEGATE, { ...terms, keys: ["settle"] });
  refused(OWNER, DELEGATE, { ...terms, keys: ["settle_own", "settle_batch"] });
  refused(OWNER, DELEGATE, { ...terms, keys: ["revoke_agent"] });
  refused(OWNER, DELEGATE, { ...terms, maxCalls: 0 });
});

test("the revoke names contract executions, and MsgExec wraps the settle with the owner as sender", () => {
  const registry = meRegistry();
  const revoke = value(revokeSettleGrantMessage(OWNER, DELEGATE));
  assert.equal(revoke.typeUrl, AUTHZ_TYPE_URL.revoke);
  assert.deepEqual(MsgRevoke.fromPartial(revoke.value), { granter: OWNER, grantee: DELEGATE, msgTypeUrl: CONTRACT_EXECUTION_TYPE_URL });
  assert.equal(revokeSettleGrantMessage(OWNER, "nope").ok, false);

  const settle = { settle: { did: "7", service_id: "tab.demo.a", denom: "umec", through_seq: 3 } };
  const exec = value(execContractAs(registry, DELEGATE, OWNER, BOOK, settle, [{ denom: "umec", amount: 1_000_000n }]));
  assert.equal(exec.typeUrl, AUTHZ_TYPE_URL.exec);
  const decoded = MsgExec.decode(MsgExec.encode(exec.value).finish());
  assert.equal(decoded.grantee, DELEGATE);
  assert.equal(decoded.msgs[0].typeUrl, CONTRACT_EXECUTION_TYPE_URL);
  const inner = MsgExecuteContract.decode(decoded.msgs[0].value);
  assert.equal(inner.sender, OWNER);
  assert.equal(inner.contract, BOOK);
  assert.deepEqual(JSON.parse(fromUtf8(inner.msg)), settle);
  assert.deepEqual(inner.funds, [{ denom: "umec", amount: "1000000" }]);
  registry.encodeTxBody({ messages: [exec], memo: "" });

  assert.equal(execContractAs(registry, OWNER, OWNER, BOOK, settle, []).ok, false, "an owner never execs as itself");
  assert.equal(execContractAs(registry, DELEGATE, OWNER, BOOK, settle, [{ denom: "umec", amount: "0" }]).ok, false);
  assert.equal(execMessage(registry, DELEGATE, []).ok, false);
  assert.equal(execMessage(registry, "nope", []).ok, false);
});

/**
 * The REST answer testnet gave for a testnet owner's grant to the delegate
 * (granter endpoint), budget partly spent. Granted before tab-book 0.5.0, so its
 * filter names plain `settle` and `settle_batch`: a legacy grant.
 */
const liveGrant = {
  granter: OWNER,
  grantee: DELEGATE,
  authorization: {
    "@type": "/cosmwasm.wasm.v1.ContractExecutionAuthorization",
    grants: [
      {
        contract: BOOK,
        limit: { "@type": "/cosmwasm.wasm.v1.MaxFundsLimit", amounts: [{ denom: "umec", amount: "100000" }] },
        filter: { "@type": "/cosmwasm.wasm.v1.AcceptedMessageKeysFilter", keys: ["settle", "settle_batch"] },
      },
    ],
  },
  expiration: "2026-12-05T10:58:51.080Z",
};

const chainWith = (answers) => {
  const seen = [];
  const fetch = async (url) => {
    seen.push(url);
    const answer = answers.shift() ?? { status: 500, body: { message: "no more answers" } };
    return { status: answer.status, text: async () => JSON.stringify(answer.body) };
  };
  return { config: value(chainConfig("testnet", { fetch })), seen };
};

test("grants read back typed, other authorizations are skipped, pages are followed", async () => {
  const send = { granter: OWNER, grantee: DELEGATE, authorization: { "@type": "/cosmos.bank.v1beta1.SendAuthorization", spend_limit: [] }, expiration: null };
  const chain = chainWith([
    { status: 200, body: { grants: [send, liveGrant], pagination: { next_key: "abc=" } } },
    { status: 200, body: { grants: [], pagination: { next_key: null } } },
  ]);
  const grants = value(await queryContractExecutionGrants(chain, { granter: OWNER }));
  assert.equal(grants.length, 1);
  assert.equal(grants[0].granter, OWNER);
  assert.equal(grants[0].expiration.toISOString(), "2026-12-05T10:58:51.080Z");
  assert.deepEqual(grants[0].grants[0].limit, { kind: "max_funds", amounts: [{ denom: "umec", amount: 100_000n }] });
  assert.match(chain.seen[0], /\/cosmos\/authz\/v1beta1\/grants\/granter\/me1[0-9a-z]+\?pagination\.limit=100$/);
  assert.match(chain.seen[1], /pagination\.key=abc%3D/);

  // The pair endpoint leaves granter and grantee out of each entry.
  const pair = chainWith([{ status: 200, body: { grants: [{ authorization: liveGrant.authorization, expiration: liveGrant.expiration }], pagination: {} } }]);
  const byPair = value(await queryContractExecutionGrants(pair, { granter: OWNER, grantee: DELEGATE }));
  assert.equal(byPair[0].grantee, DELEGATE);
  assert.match(pair.seen[0], /msg_type_url=%2Fcosmwasm\.wasm\.v1\.MsgExecuteContract/);
  // None for the pair: the node answers "authorization not found".
  const none = chainWith([{ status: 404, body: { code: 5, message: "authorization not found for /cosmwasm.wasm.v1.MsgExecuteContract type" } }]);
  assert.deepEqual(value(await queryContractExecutionGrants(none, { granter: OWNER, grantee: DELEGATE })), []);

  assert.equal((await queryContractExecutionGrants(chainWith([]), {})).error.code, "INVALID_INPUT");
  assert.equal((await queryContractExecutionGrants(chainWith([]), { grantee: "nope" })).error.code, "INVALID_INPUT");
  assert.equal((await queryContractExecutionGrants(chainWith([{ status: 500, body: { message: "boom" } }]), { grantee: DELEGATE })).error.code, "MALFORMED_RESPONSE");
  const broken = { ...liveGrant, authorization: { ...liveGrant.authorization, grants: [{ contract: BOOK, limit: { "@type": AUTHZ_TYPE_URL.maxFunds, amounts: [{ denom: "umec", amount: "1.5" }] }, filter: liveGrant.authorization.grants[0].filter }] } };
  assert.equal((await queryContractExecutionGrants(chainWith([{ status: 200, body: { grants: [broken] } }]), { grantee: DELEGATE })).error.code, "MALFORMED_RESPONSE");
});

test("settleAllowance judges a settle the way wasmd 0.43 does", () => {
  const legacy = value(readContractExecutionGrant(liveGrant));
  const grant = { ...legacy, grants: [{ ...legacy.grants[0], filter: { kind: "keys", keys: ["settle_own", "settle_batch_own"] } }] };
  assert.deepEqual(
    { ...settleAllowance(grant, BOOK, "umec"), expiration: null },
    { covered: true, remaining: 100_000n, callsRemaining: null, expiration: null, reason: null },
  );
  assert.equal(settleAllowance(grant, BOOK, "umec", "settle_batch_own").covered, true);
  assert.equal(settleAllowance(grant, BOOK, "uusdt").covered, false);
  assert.equal(settleAllowance(grant, "me1other", "umec").reason, "the grant does not cover this tab-book");
  assert.equal(settleAllowance(undefined, BOOK, "umec").reason, "no grant");
  const keyed = (keys) => ({ ...grant, grants: [{ ...grant.grants[0], filter: { kind: "keys", keys } }] });
  assert.equal(settleAllowance(keyed(["settle_own"]), BOOK, "umec", "settle_batch_own").covered, false);
  // A legacy grant lets plain settle through, so its budget could pay anyone's tab: Tab marks it and does not use it.
  assert.equal(isLegacySettleGrant(legacy, BOOK), true);
  assert.equal(isLegacySettleGrant(grant, BOOK), false);
  assert.equal(isLegacySettleGrant(keyed(["settle_own", "settle_batch"]), BOOK), true);
  assert.equal(isLegacySettleGrant({ ...grant, grants: [{ ...grant.grants[0], filter: { kind: "allow_all" } }] }, BOOK), true);
  assert.equal(isLegacySettleGrant(legacy, "me1other"), false);
  assert.equal(isLegacySettleGrant(undefined, BOOK), false);
  assert.equal(settleAllowance(legacy, BOOK, "umec").covered, false);
  assert.match(settleAllowance(legacy, BOOK, "umec").reason, /pay anyone's tabs; grant again for settle_own and settle_batch_own/);
  const limited = (limit) => ({ ...grant, grants: [{ ...grant.grants[0], limit }] });
  assert.equal(settleAllowance(limited({ kind: "max_calls", remaining: 5n }), BOOK, "umec").covered, false);
  assert.equal(settleAllowance(limited({ kind: "combined", callsRemaining: 0n, amounts: [{ denom: "umec", amount: 9n }] }), BOOK, "umec").reason, "no calls left");
  assert.equal(settleAllowance(limited({ kind: "combined", callsRemaining: 2n, amounts: [{ denom: "umec", amount: 9n }] }), BOOK, "umec").callsRemaining, 2n);
  assert.equal(settleAllowance(limited({ kind: "unknown", typeUrl: "/x" }), BOOK, "umec").covered, false);
  assert.equal(value(readContractExecutionGrant({ authorization: { "@type": "/cosmos.authz.v1beta1.GenericAuthorization" } })), null);
});

function signingStub(address = OWNER) {
  const sent = [];
  return {
    sent,
    address,
    registry: meRegistry(),
    send: async (messages, options) => {
      sent.push({ messages, options });
      return { ok: true, value: { hash: "H", events: [settledEvent] } };
    },
    executeContract: async () => assert.fail("a delegate never sends a plain execute for the owner"),
  };
}

const settledEvent = {
  type: tabEventType("settled"),
  attributes: [
    { key: "_contract_address", value: BOOK },
    ...TAB_EVENTS.settled.attributes.map((key) => ({ key, value: key === "payer" ? OWNER : key === "on_time" ? "true" : key === "did" || key === "service_id" || key === "denom" ? "x" : "1" })),
    { key: "authz_msg_index", value: "0" },
  ],
};

test("grantSettlement and revokeSettlement sign one message each, never sponsored", async () => {
  const signing = signingStub();
  assert.ok((await grantSettlement(signing, DELEGATE, { book: BOOK, maxFunds: [{ denom: "umec", amount: 5n }], expiration: new Date(Date.now() + 3_600_000) })).ok);
  assert.equal(signing.sent[0].messages[0].typeUrl, AUTHZ_TYPE_URL.grant);
  assert.equal(signing.sent[0].options.feeGranter, null);
  assert.ok((await revokeSettlement(signing, DELEGATE)).ok);
  assert.equal(signing.sent[1].messages[0].typeUrl, AUTHZ_TYPE_URL.revoke);
  assert.equal((await grantSettlement(signing, OWNER, { book: BOOK, maxFunds: [{ denom: "umec", amount: 5n }], expiration: new Date(Date.now() + 3_600_000) })).ok, false);
});

test("TabBook settles on behalf of the owner through MsgExec and reads the settled event", async () => {
  const book = value(TabBook.at({}, BOOK));
  const delegate = signingStub(DELEGATE);
  const outcome = value(await book.settle(delegate, { did: "7", serviceId: "tab.demo.a", denom: "umec", throughSeq: 3 }, 1_000_000n, { onBehalfOf: OWNER, memo: "m" }));
  assert.equal(outcome.settlements.length, 1);
  assert.equal(outcome.settlements[0].payer, OWNER);
  const [message] = delegate.sent[0].messages;
  assert.equal(message.typeUrl, AUTHZ_TYPE_URL.exec);
  assert.equal(delegate.sent[0].options.memo, "m");
  assert.equal(delegate.sent[0].options.onBehalfOf, undefined, "onBehalfOf is not a send option");
  const inner = MsgExecuteContract.decode(message.value.msgs[0].value);
  assert.equal(inner.sender, OWNER);
  assert.deepEqual(JSON.parse(fromUtf8(inner.msg)), { settle_own: { did: "7", service_id: "tab.demo.a", denom: "umec", through_seq: 3 } });

  const batch = signingStub(DELEGATE);
  value(await book.settleBatch(batch, [{ did: "7", serviceId: "tab.demo.a", denom: "umec", throughSeq: 3 }], [{ denom: "umec", amount: 9n }], { onBehalfOf: OWNER }));
  assert.deepEqual(Object.keys(JSON.parse(fromUtf8(MsgExecuteContract.decode(batch.sent[0].messages[0].value.msgs[0].value).msg))), ["settle_batch_own"]);
  assert.equal((await book.settle(signingStub(OWNER), { did: "7", serviceId: "tab.demo.a", denom: "umec", throughSeq: 3 }, 1n, { onBehalfOf: OWNER })).ok, false);
});
