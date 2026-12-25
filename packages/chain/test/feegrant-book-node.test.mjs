import assert from "node:assert/strict";
import { mkdtemp, chmod, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { toBase64 } from "@cosmjs/encoding";
import { AllowedMsgAllowance, BasicAllowance } from "cosmjs-types/cosmos/feegrant/v1beta1/feegrant";
import { ME_TESTNET } from "@tabai/shared";

import {
  chainConfig,
  EXECUTE_CONTRACT_TYPE_URL,
  grantAllowanceMessage,
  grantFeeAllowance,
  isNotFound,
  jsonU64,
  meRegistry,
  queryFeeAllowance,
  registryPrice,
  revokeAllowanceMessage,
  revokeFeeAllowance,
  settleBy,
  TabBook,
  TAB_EVENTS,
  tabEventType,
} from "../dist/index.js";
import { createMnemonicFile, keySourceFromEnv, loadKey, loadKeyFromEnv, readMnemonicFile } from "../dist/node.js";

const GRANTER = "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m";
const GRANTEE = "me17g0wymwdaemlrf8648ynp909sex2034ha3fqfd";
const BOOK = "me1tflrngnw4p7846nqgrksmuzn58gmjj69t8jyys4xng47ljglxk3ql7w59h";
const MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const value = (result) => {
  assert.ok(result.ok, result.ok ? "" : result.error.message);
  return result.value;
};

// ---------------------------------------------------------------- fee grants

test("the grant is AllowedMsgAllowance over BasicAllowance, for contract executions only", () => {
  const registry = meRegistry();
  const expiration = new Date("2026-12-06T00:00:00.250Z");
  const message = value(grantAllowanceMessage(registry, GRANTER, GRANTEE, { spendLimit: 5_000_000n, denom: "umec", expiration }));
  assert.equal(message.typeUrl, "/cosmos.feegrant.v1beta1.MsgGrantAllowance");
  assert.equal(message.value.granter, GRANTER);
  assert.equal(message.value.allowance.typeUrl, "/cosmos.feegrant.v1beta1.AllowedMsgAllowance");
  const allowed = AllowedMsgAllowance.decode(message.value.allowance.value);
  assert.deepEqual(allowed.allowedMessages, [EXECUTE_CONTRACT_TYPE_URL]);
  assert.equal(allowed.allowance.typeUrl, "/cosmos.feegrant.v1beta1.BasicAllowance");
  const basic = BasicAllowance.decode(allowed.allowance.value);
  assert.deepEqual(basic.spendLimit, [{ denom: "umec", amount: "5000000" }]);
  assert.equal(basic.expiration.seconds, BigInt(Date.parse("2026-12-06T00:00:00Z") / 1000));
  assert.equal(basic.expiration.nanos, 250_000_000);
  registry.encodeTxBody({ messages: [message], memo: "" });

  const open = value(grantAllowanceMessage(registry, GRANTER, GRANTEE, { spendLimit: 1n, denom: "umec", allowedMessages: ["/a", "/b"] }));
  const openAllowed = AllowedMsgAllowance.decode(open.value.allowance.value);
  assert.deepEqual(openAllowed.allowedMessages, ["/a", "/b"]);
  assert.equal(BasicAllowance.decode(openAllowed.allowance.value).expiration, undefined);
});

test("bad grants are refused before anything is signed", () => {
  const registry = meRegistry();
  const terms = { spendLimit: 1n, denom: "umec" };
  assert.equal(grantAllowanceMessage(registry, "nope", GRANTEE, terms).ok, false);
  assert.equal(grantAllowanceMessage(registry, GRANTER, GRANTER, terms).ok, false);
  assert.equal(grantAllowanceMessage(registry, GRANTER, GRANTEE, { ...terms, spendLimit: 0n }).ok, false);
  assert.equal(grantAllowanceMessage(registry, GRANTER, GRANTEE, { ...terms, expiration: new Date("x") }).ok, false);
  assert.equal(grantAllowanceMessage(registry, GRANTER, GRANTEE, { ...terms, allowedMessages: [] }).ok, false);
  assert.equal(revokeAllowanceMessage(GRANTER, "nope").ok, false);
  assert.equal(value(revokeAllowanceMessage(GRANTER, GRANTEE)).typeUrl, "/cosmos.feegrant.v1beta1.MsgRevokeAllowance");
});

/** The REST answers recorded live on testnet for a grant and for none. */
const liveAllowance = {
  allowance: {
    granter: GRANTER,
    grantee: GRANTEE,
    allowance: {
      "@type": "/cosmos.feegrant.v1beta1.AllowedMsgAllowance",
      allowance: { "@type": "/cosmos.feegrant.v1beta1.BasicAllowance", spend_limit: [{ denom: "umec", amount: "30000" }], expiration: "2026-12-04T02:17:26.909Z" },
      allowed_messages: [EXECUTE_CONTRACT_TYPE_URL],
    },
  },
};
const noAllowance = { code: 13, message: "fee-grant not found: not found", details: [] };

function chainWith(answer) {
  const fetch = async () => ({ status: answer.status, text: async () => JSON.stringify(answer.body) });
  return { config: value(chainConfig("testnet", { fetch })) };
}

test("queryFeeAllowance reads a grant, none, and refuses what it cannot read", async () => {
  const found = value(await queryFeeAllowance(chainWith({ status: 200, body: liveAllowance }), GRANTER, GRANTEE));
  assert.deepEqual(found.spendLimit, [{ denom: "umec", amount: 30_000n }]);
  assert.deepEqual(found.allowedMessages, [EXECUTE_CONTRACT_TYPE_URL]);
  assert.equal(found.expiration.toISOString(), "2026-12-04T02:17:26.909Z");
  assert.equal(value(await queryFeeAllowance(chainWith({ status: 500, body: noAllowance }), GRANTER, GRANTEE)), null);
  const basicOnly = { allowance: { allowance: { "@type": "/cosmos.feegrant.v1beta1.BasicAllowance", spend_limit: [], expiration: null } } };
  const plain = value(await queryFeeAllowance(chainWith({ status: 200, body: basicOnly }), GRANTER, GRANTEE));
  assert.equal(plain.allowedMessages, null);
  assert.equal(plain.expiration, null);
  for (const body of [
    { allowance: { allowance: { "@type": "/cosmos.feegrant.v1beta1.PeriodicAllowance" } } },
    { allowance: { allowance: { "@type": "/cosmos.feegrant.v1beta1.AllowedMsgAllowance" } } },
    { allowance: { allowance: { "@type": "/cosmos.feegrant.v1beta1.BasicAllowance", spend_limit: [{ denom: "umec", amount: "1.5" }] } } },
    { allowance: { allowance: { "@type": "/cosmos.feegrant.v1beta1.BasicAllowance", expiration: "soon" } } },
  ]) {
    assert.equal((await queryFeeAllowance(chainWith({ status: 200, body }), GRANTER, GRANTEE)).error.code, "MALFORMED_RESPONSE");
  }
  assert.equal((await queryFeeAllowance(chainWith({ status: 500, body: { message: "other" } }), GRANTER, GRANTEE)).ok, false);
  assert.equal((await queryFeeAllowance(chainWith({ status: 200, body: {} }), "nope", GRANTEE)).error.code, "INVALID_INPUT");
});

/** A signing client stand-in that records what it was asked to send. */
function signingStub(chain, outcome = { ok: true, value: { hash: "H", events: [] } }) {
  const sent = [];
  return {
    sent,
    address: GRANTER,
    chain,
    registry: meRegistry(),
    send: async (messages, options) => {
      sent.push({ messages, options });
      return outcome;
    },
    executeContract: async (contract, msg, funds, options) => {
      sent.push({ contract, msg, funds, options });
      return typeof outcome === "function" ? outcome(msg) : outcome;
    },
  };
}

test("grant with replace revokes an existing allowance in the same transaction; the ops wallet pays its own fee", async () => {
  const existing = signingStub(chainWith({ status: 200, body: liveAllowance }));
  assert.ok((await grantFeeAllowance(existing, GRANTEE, { spendLimit: 5n, denom: "umec" }, { replace: true })).ok);
  assert.deepEqual(existing.sent[0].messages.map((m) => m.typeUrl), [
    "/cosmos.feegrant.v1beta1.MsgRevokeAllowance",
    "/cosmos.feegrant.v1beta1.MsgGrantAllowance",
  ]);
  assert.equal(existing.sent[0].options.feeGranter, null);

  const none = signingStub(chainWith({ status: 500, body: noAllowance }));
  assert.ok((await grantFeeAllowance(none, GRANTEE, { spendLimit: 5n, denom: "umec" }, { replace: true })).ok);
  assert.equal(none.sent[0].messages.length, 1);
  const plain = signingStub(chainWith({ status: 500, body: noAllowance }));
  assert.ok((await grantFeeAllowance(plain, GRANTEE, { spendLimit: 5n, denom: "umec" })).ok);
  assert.equal((await grantFeeAllowance(plain, GRANTEE, { spendLimit: 0n, denom: "umec" })).ok, false);
  const unreadable = signingStub(chainWith({ status: 500, body: { message: "boom" } }));
  assert.equal((await grantFeeAllowance(unreadable, GRANTEE, { spendLimit: 5n, denom: "umec" }, { replace: true })).ok, false);

  const revoker = signingStub(chainWith({ status: 200, body: liveAllowance }));
  assert.ok((await revokeFeeAllowance(revoker, GRANTEE)).ok);
  assert.equal(revoker.sent[0].messages[0].typeUrl, "/cosmos.feegrant.v1beta1.MsgRevokeAllowance");
  assert.equal((await revokeFeeAllowance(revoker, "nope")).ok, false);
});

// ---------------------------------------------------------------- tab-book

const event = (name, values) => ({
  type: tabEventType(name),
  attributes: [{ key: "_contract_address", value: BOOK }, ...TAB_EVENTS[name].attributes.map((key) => ({ key, value: values[key] ?? "none" }))],
});

test("record_deliveries goes out in the contract's shape and comes back typed", async () => {
  const recorded = event("delivery_recorded", {
    index: "0", did: "7", agent: "me1a", service_id: "tab.demo.a", denom: "umec", seq: "3", tool: "verify",
    units: "1", unit_price: "100000", amount: "100000", from_prepaid: "0", nonce: "5", claim_hash: "ab".repeat(32),
  });
  const rejected = event("delivery_rejected", { index: "1", code: "20", reason: "limit_exceeded", agent: "me1b", service_id: "tab.demo.a" });
  const signing = signingStub(null, { ok: true, value: { hash: "H", events: [recorded, rejected] } });
  const book = value(TabBook.at({}, BOOK));
  const signature = new Uint8Array(64).fill(1);
  const item = { agent: "me1a", serviceId: "tab.demo.a", denom: "umec", tool: "verify", units: 1, expectedUnitPrice: 100_000n, issuedAt: 1_796_342_400n, nonce: 5n, signature };
  const outcome = value(await book.recordDeliveries(signing, [item, { ...item, agent: "me1b", delegatePubkey: new Uint8Array(33).fill(2) }]));
  assert.equal(outcome.recorded[0].seq, 3n);
  assert.equal(outcome.rejected[0].reason, "limit_exceeded");
  const wire = signing.sent[0].msg.record_deliveries.items;
  assert.deepEqual(wire[0], {
    agent: "me1a", service_id: "tab.demo.a", denom: "umec", tool: "verify", units: 1, expected_unit_price: "100000",
    issued_at: 1796342400, nonce: 5, delegate_pubkey: null, signature: toBase64(signature),
  });
  assert.equal(wire[1].delegate_pubkey, toBase64(new Uint8Array(33).fill(2)));
  assert.equal(signing.sent[0].contract, BOOK);

  for (const bad of [
    { ...item, units: 2n ** 53n },
    { ...item, nonce: -1n },
    { ...item, issuedAt: 1.5 },
    { ...item, signature: new Uint8Array(63) },
    { ...item, delegatePubkey: new Uint8Array(32) },
  ]) {
    assert.equal((await book.recordDeliveries(signing, [bad])).error.code, "INVALID_INPUT");
  }
  assert.equal((await book.recordDeliveries(signing, [])).ok, false);
  assert.equal((await book.recordDeliveries(signing, Array(51).fill(item))).ok, false);
  const broken = signingStub(null, { ok: true, value: { hash: "H", events: [event("delivery_recorded", { index: "x" })] } });
  assert.equal((await book.recordDeliveries(broken, [item])).error.code, "MALFORMED_RESPONSE");
  const failed = signingStub(null, { ok: false, error: { code: "CONTRACT_ERROR" } });
  assert.equal((await book.recordDeliveries(failed, [item])).error.code, "CONTRACT_ERROR");
});

test("settle, settle_batch and prepay send funds and read their events", async () => {
  const settledEvent = event("settled", {
    did: "7", service_id: "tab.demo.a", denom: "umec", from_seq: "1", through_seq: "3", due: "300", to_service: "299",
    fee: "1", to_vault: "0", to_prepaid: "0", on_time: "true", payer: "me1p",
  });
  const prepaidEvent = event("prepaid", { ref: "ref-1", payer: "me1p", service_id: "tab.demo.a", denom: "umec", amount: "500", fee: "2" });
  const signing = signingStub(null, (msg) => ({ ok: true, value: { hash: "H", events: "prepay" in msg ? [prepaidEvent] : [settledEvent] } }));
  const book = new TabBook({}, BOOK);
  const settled = value(await book.settle(signing, { did: "7", serviceId: "tab.demo.a", denom: "umec", throughSeq: 3 }, 300n));
  assert.equal(settled.settlements[0].throughSeq, 3n);
  assert.deepEqual(signing.sent[0].funds, [{ denom: "umec", amount: 300n }]);
  assert.deepEqual(signing.sent[0].msg, { settle: { did: "7", service_id: "tab.demo.a", denom: "umec", through_seq: 3 } });
  assert.equal((await book.settle(signing, { did: "7", serviceId: "s", denom: "umec", throughSeq: 1 }, 0n)).ok, false);
  assert.equal((await book.settle(signing, { did: "7", serviceId: "s", denom: "umec", throughSeq: -1 }, 1n)).ok, false);

  const batch = value(await book.settleBatch(signing, [{ did: "7", serviceId: "tab.demo.a", denom: "umec", throughSeq: 3n }], [{ denom: "umec", amount: 300n }]));
  assert.equal(batch.settlements.length, 1);
  assert.equal((await book.settleBatch(signing, [], [])).ok, false);
  assert.equal((await book.settleBatch(signing, [{ did: "7", serviceId: "s", denom: "umec", throughSeq: 2n ** 60n }], [])).ok, false);

  const paid = value(await book.prepay(signing, "tab.demo.a", "ref-1", { denom: "umec", amount: 500n }));
  assert.equal(paid.prepaid.amount, 500n);
  assert.deepEqual(signing.sent.at(-1).msg, { prepay: { service_id: "tab.demo.a", ref: "ref-1" } });
  assert.equal((await book.prepay(signing, "tab.demo.a", "other-ref", { denom: "umec", amount: 500n })).error.code, "MALFORMED_RESPONSE");
  assert.equal((await book.prepay(signing, "tab.demo.a", "ref-1", { denom: "umec", amount: 0n })).ok, false);
  const garbled = signingStub(null, { ok: true, value: { hash: "H", events: [event("prepaid", { ref: "ref-1", amount: "x" }), event("settled", { on_time: "maybe" })] } });
  assert.equal((await book.prepay(garbled, "tab.demo.a", "ref-1", { denom: "umec", amount: 1n })).error.code, "MALFORMED_RESPONSE");
  assert.equal((await book.settle(garbled, { did: "7", serviceId: "s", denom: "umec", throughSeq: 1 }, 1n)).error.code, "MALFORMED_RESPONSE");
  const failing = signingStub(null, { ok: false, error: { code: "INSUFFICIENT_FUNDS" } });
  assert.equal((await book.prepay(failing, "s", "r", { denom: "umec", amount: 1n })).error.code, "INSUFFICIENT_FUNDS");
  assert.equal((await book.settle(failing, { did: "7", serviceId: "s", denom: "umec", throughSeq: 1 }, 1n)).error.code, "INSUFFICIENT_FUNDS");
});

const notFound = (what) => ({ ok: false, error: { code: "CONTRACT_ERROR", details: { contractMessage: `${what} not found` } } });

test("book reads: the book's not-found reads as none, every other failure passes through", async () => {
  const replies = new Map([
    ["agent", { ok: true, value: { agent: { did: "7", address: "me1a" } } }],
    ["tab", notFound("tab_types::book::TabInfo")],
    ["nonce", { ok: true, value: { nonce: 41 } }],
    ["headroom", { ok: true, value: { headroom: "5" } }],
    ["due", { ok: true, value: { due: "9" } }],
    ["config", { ok: true, value: { protocol_fee_bps: 50 } }],
  ]);
  const queries = [];
  const chain = {
    smartQuery: async (contract, msg) => {
      queries.push(msg);
      return replies.get(Object.keys(msg)[0]);
    },
  };
  const book = value(TabBook.at(chain, BOOK));
  assert.equal(value(await book.agent(GRANTEE)).did, "7");
  assert.equal(value(await book.tab("7", "tab.demo.a", "umec")), null);
  assert.equal(value(await book.nonce("me1a", "tab.demo.a")), 41n);
  assert.equal(value(await book.headroom("7", "umec")).headroom, "5");
  assert.equal(value(await book.due("7", "tab.demo.a", "umec", 3n)).due, "9");
  assert.equal((await book.due("7", "tab.demo.a", "umec", -3n)).ok, false);
  assert.equal(value(await book.config()).protocol_fee_bps, 50);
  assert.deepEqual(queries[0], { agent: { agent: GRANTEE } });
  assert.equal((await book.agent("nope")).ok, false);

  replies.set("agent", notFound("agent"));
  assert.equal(value(await book.agent(GRANTEE)), null);
  for (const failure of [
    { code: "CONTRACT_ERROR", details: { contractMessage: "Error parsing into type QueryMsg: unknown variant `agent`" } },
    { code: "CONTRACT_ERROR" },
    { code: "CONTRACT_NOT_FOUND", details: {} },
    { code: "QUERY_FAILED" },
  ]) {
    replies.set("agent", { ok: false, error: failure });
    assert.equal((await book.agent(GRANTEE)).error.code, failure.code, "never read as no agent");
    replies.set("tab", { ok: false, error: failure });
    assert.equal((await book.tab("7", "s", "umec")).error.code, failure.code, "never read as no tab");
  }
  replies.set("agent", { ok: false, error: { code: "READ_FAILED" } });
  assert.equal((await book.agent(GRANTEE)).error.code, "READ_FAILED");
  replies.set("tab", { ok: false, error: { code: "READ_FAILED" } });
  assert.equal((await book.tab("7", "s", "umec")).error.code, "READ_FAILED");
  replies.set("tab", { ok: true, value: { tab: { last_seq: 3 } } });
  assert.equal(value(await book.tab("7", "s", "umec")).last_seq, 3);
  replies.set("nonce", { ok: false, error: { code: "READ_FAILED" } });
  assert.equal((await book.nonce("me1a", "s")).ok, false);
  assert.equal(TabBook.at(chain, "nope").ok, false);
});

test("book reads: tab-book's own not-found texts read as none", async () => {
  // The exact texts tab-book's queries answer (contracts/contracts/tab-book/src/queries.rs), as the node wraps them.
  const texts = {
    agent: `Generic error: ${GRANTEE} is not an agent`,
    tab: "Generic error: no tab for 1000000000002 with tab.demo.a in umec",
  };
  const chain = {
    smartQuery: async (contract, msg) => {
      const kind = Object.keys(msg)[0];
      return { ok: false, error: { code: "CONTRACT_ERROR", details: { contractMessage: texts[kind] } } };
    },
  };
  const book = value(TabBook.at(chain, BOOK));
  assert.equal(value(await book.agent(GRANTEE)), null);
  assert.equal(value(await book.tab("1000000000002", "tab.demo.a", "umec")), null);
  for (const contractMessage of [
    "Generic error: me1abc is not a registered owner",
    "Generic error: no owner is registered for DID 1000000000002",
    "Generic error: no dispute on delivery 4",
    "Generic error: no tab for 7 with tab.demo.a in umec",
    "unknown service tab.nope",
  ]) {
    assert.equal(isNotFound({ code: "CONTRACT_ERROR", details: { contractMessage } }), true, contractMessage);
  }
  for (const contractMessage of ["Generic error: the tab is not open", "Generic error: no tab for this request because of something else", "Generic error: invalid did"]) {
    assert.equal(isNotFound({ code: "CONTRACT_ERROR", details: { contractMessage } }), false, contractMessage);
  }
});

test("the registry price of a tool: listed, not listed, and refused", async () => {
  const REGISTRY = "me1az3rkg3xum0s27d9kt59cf88sws85kw05jmu4v33vk4tfc7ak7ssamuwyj";
  const asked = [];
  const chain = (reply) => ({
    smartQuery: async (contract, msg) => {
      asked.push({ contract, msg });
      return reply;
    },
  });
  const listed = chain({ ok: true, value: { service_id: "tab.demo.a", tool: "verify", denom: "umec", unit_price: "100000" } });
  assert.equal(value(await registryPrice(listed, REGISTRY, "tab.demo.a", "verify", "umec")), 100_000n);
  assert.deepEqual(asked[0], { contract: REGISTRY, msg: { price: { service_id: "tab.demo.a", tool: "verify", denom: "umec" } } });
  assert.equal(value(await registryPrice(chain({ ok: true, value: { unit_price: null } }), REGISTRY, "s", "t", "umec")), null);
  assert.equal(value(await registryPrice(chain({ ok: true, value: {} }), REGISTRY, "s", "t", "umec")), null);
  assert.equal((await registryPrice(chain({ ok: true, value: { unit_price: "1.5" } }), REGISTRY, "s", "t", "umec")).ok, false);
  assert.equal((await registryPrice(chain({ ok: false, error: { code: "QUERY_FAILED" } }), REGISTRY, "s", "t", "umec")).error.code, "QUERY_FAILED");
  assert.equal((await registryPrice(listed, "nope", "s", "t", "umec")).ok, false);
});

test("JSON u64 fields stop at 2^53 - 1", () => {
  assert.equal(value(jsonU64(2n ** 53n - 1n, "x")), Number.MAX_SAFE_INTEGER);
  assert.equal(jsonU64(2n ** 53n, "x").ok, false);
  assert.equal(jsonU64(-1, "x").ok, false);
  assert.equal(jsonU64(0.5, "x").ok, false);
  assert.equal(value(jsonU64(7, "x")), 7);
});

// ---------------------------------------------------------------- keys from files and the environment

test("mnemonic files: created 0600, never overwritten, refused when others can read them", async () => {
  const dir = await mkdtemp(join(tmpdir(), "tab-chain-keys-"));
  try {
    const path = join(dir, "agent.mnemonic");
    const made = value(await createMnemonicFile(path, { kind: "ethsecp256k1", words: 12 }));
    assert.equal(made.kind, "ethsecp256k1");
    assert.equal((await stat(path)).mode & 0o777, 0o600);
    assert.equal((await readFile(path, "utf8")).trim().split(" ").length, 12);
    const named = value(await createMnemonicFile((address) => join(dir, `${address}.mnemonic`)));
    assert.equal(value(await loadKey({ mnemonicFile: join(dir, `${named.address}.mnemonic`) })).address, named.address, "a file named after its key's address");
    assert.equal((await createMnemonicFile(path)).ok, false, "never overwrites");
    const loaded = value(await loadKey({ mnemonicFile: path }, { kind: "ethsecp256k1" }));
    assert.equal(loaded.address, made.address);
    assert.equal(value(await loadKey({ mnemonicFile: path }, { index: 1 })).kind, "secp256k1");

    const loose = join(dir, "loose.mnemonic");
    await writeFile(loose, `${MNEMONIC}\n`, { mode: 0o644 });
    await chmod(loose, 0o644);
    const refused = await readMnemonicFile(loose);
    assert.equal(refused.ok, false);
    assert.match(refused.error.message, /chmod 600/);
    assert.ok(!refused.error.message.includes("abandon"));

    const junk = join(dir, "junk.mnemonic");
    await writeFile(junk, "secret words that are not a mnemonic at all ok\n", { mode: 0o600 });
    const bad = await readMnemonicFile(junk);
    assert.equal(bad.ok, false);
    assert.ok(!bad.error.message.includes("secret"));
    assert.equal((await readMnemonicFile(join(dir, "missing"))).ok, false);
    assert.equal((await createMnemonicFile(join(dir, "no", "such", "dir", "x"))).ok, false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("keys from the environment: one source per prefix", async () => {
  assert.equal(value(keySourceFromEnv({}, "KEEPER")), undefined);
  assert.deepEqual(value(keySourceFromEnv({ KEEPER_MNEMONIC_FILE: " /k " }, "KEEPER")), { mnemonicFile: "/k" });
  assert.equal(keySourceFromEnv({ KEEPER_MNEMONIC: MNEMONIC, KEEPER_PRIVATE_KEY: "00" }, "KEEPER").ok, false);
  const fromMnemonic = value(await loadKeyFromEnv({ TAB_AGENT_MNEMONIC: MNEMONIC }, "TAB_AGENT"));
  const fromHexKey = value(await loadKeyFromEnv({ KEEPER_PRIVATE_KEY: `0x${"01".repeat(32)}` }, "KEEPER"));
  assert.equal(fromMnemonic.kind, "secp256k1");
  assert.match(fromHexKey.address, /^me1/);
  const missing = await loadKeyFromEnv({}, "KEEPER");
  assert.match(missing.error.message, /KEEPER_MNEMONIC_FILE/);
  assert.equal((await loadKeyFromEnv({ KEEPER_PRIVATE_KEY: "xyz" }, "KEEPER")).ok, false);
  assert.equal((await loadKeyFromEnv({ KEEPER_MNEMONIC: "too short" }, "KEEPER")).ok, false);
  assert.equal((await loadKeyFromEnv({ KEEPER_MNEMONIC: MNEMONIC, KEEPER_PRIVATE_KEY: "01" }, "KEEPER")).ok, false);
  assert.equal(ME_TESTNET.chainId, "mechain_400-1");
});

test("what has to be settled by when: the earliest date of what is unpaid, open and not paid up front", () => {
  const one = (settle_by, more = {}) => ({ state: "open", settled: false, amount: "300", from_prepaid: "0", settle_by, ...more });
  assert.equal(settleBy([]), undefined);
  // A service's window can be shortened, so a later delivery may be due first.
  assert.equal(settleBy([one(500), one(400), one(900)]), 400);
  assert.equal(settleBy([one(100, { settled: true }), one(200, { state: "disputed" }), one(300, { from_prepaid: "300" }), one(400, { from_prepaid: "299" })]), 400);
  assert.equal(settleBy([one(200, { state: "refunded" })]), undefined);
});
