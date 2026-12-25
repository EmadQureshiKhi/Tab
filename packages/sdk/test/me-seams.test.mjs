/**
 * The seams filled for ME Network: claim signer and verifier, the TabBookClient,
 * createMeStrategy, and the prepay payer and verifier, over stand-ins for the
 * book and the signing client (no network).
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { bookCapabilities, claimBytes, REJECT_CODES, TAB_EVENTS, tabEventType, verifyClaim } from "@tabai/chain";

import {
  classifyDeliveryRejection,
  createMeClaimSigner,
  createMeClaimVerifier,
  createMePrepayPayer,
  createMePrepayVerifier,
  createMeStrategy,
  createMeTabBookClient,
  bookTakesRequestHashes,
  claimFromHeaders,
  decodeRejection,
  DELIVERY_REJECTIONS,
  dispositionOf,
  memoryRefLedger,
  ME_TESTNET,
  MeKey,
  newPrepayRef,
  PREPAY_REF_PATTERN,
  registryClaimTerms,
  requestHashOf,
  rejectionNameOf,
  REJECT_CODE_NUMBERS,
  tabPostPaid,
  timeNonces,
  validatePaymentStrategy,
} from "../dist/index.js";
import { meAddress, txHash } from "./helpers.mjs";

const MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const BOOK = meAddress(9, 32);
const SERVICE = "tab.demo.a";
const MEC = { chainId: "mechain_400-1", denom: "umec", decimals: 8, symbol: "MEC" };

const value = (result) => {
  assert.ok(result.ok, result.ok ? "" : result.error.message);
  return result.value;
};
const key = async (index = 0, kind = "secp256k1") => value(await MeKey.fromMnemonic(MNEMONIC, { index, kind }));

// ---------------------------------------------------------------- the rejection table

test("the rejection table names exactly the book's 24 reject codes", () => {
  assert.deepEqual(Object.keys(DELIVERY_REJECTIONS).sort(), REJECT_CODES.map((row) => row.reason).sort());
  for (const row of REJECT_CODES) {
    assert.equal(REJECT_CODE_NUMBERS[row.reason], row.code);
    assert.equal(rejectionNameOf(row.code), row.reason);
  }
  assert.equal(rejectionNameOf(23), "service_paused");
  assert.equal(rejectionNameOf(24), "owner_me_id_unreadable");
  assert.equal(rejectionNameOf(25), undefined);
  // An unreadable ME ID is the chain's problem this time: delivered, and recorded again later.
  const unreadable = classifyDeliveryRejection({ code: 24 });
  assert.equal(unreadable.code, "ME_ID_UNREADABLE");
  assert.equal(unreadable.retryable, true);
  assert.equal(dispositionOf(unreadable), "deliver-anyway");
  assert.equal(DELIVERY_REJECTIONS["not_service_operator"], undefined);
  assert.equal(DELIVERY_REJECTIONS["amount_out_of_range"], undefined);
});

test("a rejection reads from the book's event shape and from a bare code number", () => {
  assert.deepEqual(decodeRejection({ reason: "limit_exceeded", code: 20, values: { headroom: 5n } }), {
    name: "limit_exceeded",
    values: { headroom: 5n },
  });
  assert.deepEqual(decodeRejection({ code: 15 }), { name: "signature_invalid" });
  assert.equal(decodeRejection({ code: 99 }), undefined);
  assert.equal(classifyDeliveryRejection({ code: 8 }).code, "SERVICE_UNKNOWN");
  assert.equal(dispositionOf(classifyDeliveryRejection({ code: 8 })), "deliver-anyway");
});

// ---------------------------------------------------------------- claims

const request = (agent, overrides = {}) => ({
  agent,
  serviceId: SERVICE,
  tool: "verify",
  denom: "umec",
  units: 3,
  unitPrice: 100_000n,
  method: "POST",
  url: "https://svc.example/verify",
  ...overrides,
});

test("the claim signer produces the four headers over the book's claim bytes", async () => {
  const agent = await key();
  let clock = 1_797_120_000_123;
  const signer = createMeClaimSigner({ key: agent, chainId: "mechain_400-1", book: BOOK, now: () => clock });
  const headers = value(await signer(request(agent.address)));
  assert.equal(headers["Tab-Claim-Issued-At"], "1797120000");
  assert.equal(headers["Tab-Claim-Nonce"], "1797120000123");
  assert.equal(headers["Tab-Claim-Delegate"], undefined);
  const claim = {
    chainId: "mechain_400-1",
    book: BOOK,
    serviceId: SERVICE,
    agent: agent.address,
    denom: "umec",
    tool: "verify",
    units: 3n,
    unitPrice: 100_000n,
    issuedAt: 1_797_120_000n,
    nonce: 1_797_120_000_123n,
  };
  assert.ok(claimBytes(claim).ok);
  assert.equal(value(verifyClaim(claim, agent.pubkey, Buffer.from(headers["Tab-Claim-Signature"], "base64"))), true);

  // Same millisecond: the nonce still rises.
  const again = value(await signer(request(agent.address)));
  assert.equal(again["Tab-Claim-Nonce"], "1797120000124");
  clock += 5;
  assert.equal(value(await signer(request(agent.address)))["Tab-Claim-Nonce"], "1797120000128");
});

test("the claim signer refuses what it cannot sign faithfully", async () => {
  const agent = await key();
  const signer = createMeClaimSigner({ key: agent, chainId: "mechain_400-1", book: BOOK });
  assert.equal((await signer(request(meAddress(3)))).error.code, "CLAIM_SIGNER_AGENT_MISMATCH");
  assert.equal((await signer(request(agent.address, { denom: undefined }))).error.code, "CLAIM_TERMS_UNKNOWN");
  assert.equal((await signer(request(agent.address, { unitPrice: undefined }))).error.code, "CLAIM_TERMS_UNKNOWN");
  assert.equal((await signer(request(agent.address, { units: 0 }))).error.code, "CLAIM_INVALID");
  assert.equal((await signer(request(agent.address, { serviceId: "X" }))).error.code, "CLAIM_INVALID");
  const evm = await key(0, "ethsecp256k1");
  assert.equal((await createMeClaimSigner({ key: evm, chainId: "mechain_400-1", book: BOOK })(request(evm.address))).ok, false);
});

test("tab_call's request (no unit price, maybe no denom) is signed at the registry's price", async () => {
  const agent = await key();
  const REGISTRY = meAddress(11, 32);
  let reads = 0;
  let clock = 1_797_120_000_000;
  const chain = {
    smartQuery: async (contract, msg) => {
      reads += 1;
      assert.equal(contract, REGISTRY);
      const { tool, denom } = msg.price;
      return { ok: true, value: { service_id: SERVICE, tool, denom, unit_price: tool === "verify" ? "100000" : null } };
    },
  };
  const terms = registryClaimTerms({ chain, registry: REGISTRY, defaultDenom: "umec", now: () => clock });
  const signer = createMeClaimSigner({ key: agent, chainId: "mechain_400-1", book: BOOK, terms, now: () => clock });
  const headers = value(await signer({ agent: agent.address, serviceId: SERVICE, tool: "verify", units: 1, method: "POST", url: "https://svc.example/meter/verify" }));
  const claim = {
    chainId: "mechain_400-1",
    book: BOOK,
    serviceId: SERVICE,
    agent: agent.address,
    denom: "umec",
    tool: "verify",
    units: 1n,
    unitPrice: 100_000n,
    issuedAt: BigInt(headers["Tab-Claim-Issued-At"]),
    nonce: BigInt(headers["Tab-Claim-Nonce"]),
  };
  assert.equal(value(verifyClaim(claim, agent.pubkey, Buffer.from(headers["Tab-Claim-Signature"], "base64"))), true);
  value(await signer({ agent: agent.address, serviceId: SERVICE, tool: "verify", denom: "umec", units: 1, method: "POST", url: "u" }));
  assert.equal(reads, 1, "the price is reused within its time to live");
  clock += 31_000;
  value(await signer({ agent: agent.address, serviceId: SERVICE, tool: "verify", units: 1, method: "POST", url: "u" }));
  assert.equal(reads, 2);
  const unpriced = await signer({ agent: agent.address, serviceId: SERVICE, tool: "other", units: 1, method: "POST", url: "u" });
  assert.equal(unpriced.error.code, "PRICE_UNKNOWN");
  const down = registryClaimTerms({ chain: { smartQuery: async () => ({ ok: false, error: { code: "QUERY_FAILED" } }) }, registry: REGISTRY, defaultDenom: "umec" });
  assert.equal((await createMeClaimSigner({ key: agent, chainId: "mechain_400-1", book: BOOK, terms: down })(request(agent.address, { unitPrice: undefined }))).error.code, "QUERY_FAILED");
});

test("nonces seed from the book once and never pass 2^53 - 1", async () => {
  let reads = 0;
  const book = { nonce: async () => { reads += 1; return { ok: true, value: 9_000_000_000_000n }; } };
  const nonces = timeNonces({ book, now: () => 1_000 });
  assert.equal(value(await nonces.next("me1a", SERVICE)), 9_000_000_000_001n);
  assert.equal(value(await nonces.next("me1a", SERVICE)), 9_000_000_000_002n);
  assert.equal(reads, 1);
  const failing = timeNonces({ book: { nonce: async () => ({ ok: false, error: { code: "READ_FAILED" } }) } });
  assert.equal((await failing.next("me1a", SERVICE)).error.code, "READ_FAILED");
  const exhausted = timeNonces({ now: () => Number.MAX_SAFE_INTEGER });
  assert.ok((await exhausted.next("me1a", SERVICE)).ok);
  assert.equal((await exhausted.next("me1a", SERVICE)).error.code, "NONCE_EXHAUSTED");
});

test("a signer that binds claims signs the v2 claim over the request and sends its hash", async () => {
  const agent = await key();
  const now = () => 1_797_120_000_000;
  const body = '{"text":"hello"}';
  const bound = request(agent.address, { url: "https://svc.example/v1/meter/verify?x=1", body });
  const headers = value(await createMeClaimSigner({ key: agent, chainId: "mechain_400-1", book: BOOK, now, bindRequests: true })(bound));
  const hash = value(requestHashOf("POST", "https://svc.example/v1/meter/verify?x=1", body));
  assert.equal(headers["Tab-Claim-Request-Hash"], Buffer.from(hash).toString("hex"));
  // The hash covers the path and query, not the host, and the exact body bytes.
  assert.deepEqual(value(requestHashOf("post", "http://other.host/v1/meter/verify?x=1", new TextEncoder().encode(body))), hash);
  assert.notDeepEqual(value(requestHashOf("POST", "https://svc.example/v1/meter/verify?x=2", body)), hash);
  assert.notDeepEqual(value(requestHashOf("POST", "https://svc.example/v1/meter/verify?x=1", "{}")), hash);
  assert.equal(requestHashOf("POST", "/relative", body).ok, false);

  const info = { address: agent.address, did: "7", pubkey: Buffer.from(agent.pubkey).toString("base64"), revoked: false, expiry: 1_900_000_000 };
  const verifier = createMeClaimVerifier({ book: verifierBook(info), chainId: "mechain_400-1", nowSeconds: () => 1_797_120_000 });
  const read = claimFromHeaders(new Headers(headers));
  assert.equal(read.requestHash, headers["Tab-Claim-Request-Hash"]);
  const claim = { ...read, agent: agent.address, serviceId: SERVICE, denom: "umec", tool: "verify", units: 3, unitPrice: 100_000n };
  assert.deepEqual(value(await verifier.verify(claim)), { signer: "agent" });
  // Dropped or swapped, the hash no longer matches what was signed.
  const { requestHash: _dropped, ...unbound } = claim;
  assert.equal((await verifier.verify(unbound)).error.code, "CLAIM_SIGNATURE_INVALID");
  assert.equal((await verifier.verify({ ...claim, requestHash: "00".repeat(32) })).error.code, "CLAIM_SIGNATURE_INVALID");
  assert.equal((await verifier.verify({ ...claim, requestHash: "XY" })).error.code, "CLAIM_ENCODING_INVALID");
  assert.equal(claimFromHeaders(new Headers({ ...headers, "Tab-Claim-Request-Hash": "abc" })), undefined);

  // Without binding there is no hash header, and a check that says no binds nothing.
  const plain = value(await createMeClaimSigner({ key: agent, chainId: "mechain_400-1", book: BOOK, now })(bound));
  assert.equal(plain["Tab-Claim-Request-Hash"], undefined);
  const declined = value(await createMeClaimSigner({ key: agent, chainId: "mechain_400-1", book: BOOK, now, bindRequests: async () => ({ ok: true, value: false }) })(bound));
  assert.equal(declined["Tab-Claim-Request-Hash"], undefined);
  // A check that fails (the book's version unreadable) leaves the claim unbound rather than failing the call.
  let asked = 0;
  const unreadable = createMeClaimSigner({
    key: agent,
    chainId: "mechain_400-1",
    book: BOOK,
    now,
    bindRequests: async () => {
      asked += 1;
      return { ok: false, error: { category: "UPSTREAM", code: "QUERY_FAILED", message: "down", retryable: true } };
    },
  });
  const fallback = value(await unreadable(bound));
  assert.equal(fallback["Tab-Claim-Request-Hash"], undefined);
  assert.ok(fallback["Tab-Claim-Signature"]);
  value(await unreadable(bound));
  assert.equal(asked, 2, "asked again on the next claim");
});

test("a claim's price, the book's version and the last nonce are read at once", async () => {
  const agent = await key();
  const waiting = [];
  const held = (name, answer) => () => new Promise((resolve) => waiting.push([name, () => resolve({ ok: true, value: answer })]));
  const signer = createMeClaimSigner({
    key: agent,
    chainId: "mechain_400-1",
    book: BOOK,
    terms: { terms: held("price", { denom: "umec", unitPrice: 100_000n }) },
    bindRequests: held("version", true),
    nonces: { next: held("nonce", 7n) },
  });
  const signed = signer(request(agent.address, { denom: undefined, unitPrice: undefined }));
  await Promise.resolve();
  assert.deepEqual(waiting.map(([name]) => name).sort(), ["nonce", "price", "version"]);
  for (const [, answer] of waiting) answer();
  const headers = value(await signed);
  assert.equal(headers["Tab-Claim-Nonce"], "7");
  assert.match(headers["Tab-Claim-Request-Hash"], /^[0-9a-f]{64}$/);
});

test("bookTakesRequestHashes reads the book's version once and says yes only from 0.6.0", async () => {
  let reads = 0;
  const chainAt = (version) => ({
    rawQuery: async () => {
      reads += 1;
      return { ok: true, value: new TextEncoder().encode(JSON.stringify({ contract: "tab-book", version })) };
    },
  });
  const next = bookTakesRequestHashes(chainAt("0.6.0"), BOOK);
  assert.equal(value(await next()), true);
  assert.equal(value(await next()), true);
  assert.equal(reads, 1);
  assert.equal(value(await bookTakesRequestHashes(chainAt("0.5.0"), BOOK)()), false);
  assert.equal(value(await bookTakesRequestHashes({}, BOOK)()), false);
  const down = bookTakesRequestHashes({ rawQuery: async () => ({ ok: false, error: { category: "UPSTREAM", code: "QUERY_FAILED", message: "down", retryable: true } }) }, BOOK);
  assert.equal((await down()).ok, false);
});

/** A book stand-in for the claim verifier. */
function verifierBook(agentInfo, delegates = []) {
  return {
    address: BOOK,
    agent: async () => ({ ok: true, value: agentInfo }),
    delegates: async () => ({ ok: true, value: { agent: agentInfo?.address, delegates } }),
  };
}

test("the claim verifier accepts the agent's and a live delegate's signature, and nothing else", async () => {
  const agent = await key();
  const delegateKey = await key(1);
  const now = () => 1_797_120_000_000;
  const info = { address: agent.address, did: "7", pubkey: Buffer.from(agent.pubkey).toString("base64"), revoked: false, expiry: 1_900_000_000 };
  const verifier = createMeClaimVerifier({ book: verifierBook(info, [{ pubkey: Buffer.from(delegateKey.pubkey).toString("base64"), expiry: 1_900_000_000 }]), chainId: "mechain_400-1", nowSeconds: () => 1_797_120_000 });

  const own = value(await createMeClaimSigner({ key: agent, chainId: "mechain_400-1", book: BOOK, now })(request(agent.address)));
  const claim = (headers, overrides = {}) => ({
    agent: agent.address,
    serviceId: SERVICE,
    denom: "umec",
    tool: "verify",
    units: 3,
    unitPrice: 100_000n,
    issuedAt: BigInt(headers["Tab-Claim-Issued-At"]),
    nonce: BigInt(headers["Tab-Claim-Nonce"]),
    signature: headers["Tab-Claim-Signature"],
    ...(headers["Tab-Claim-Delegate"] === undefined ? {} : { delegatePubkey: headers["Tab-Claim-Delegate"] }),
    ...overrides,
  });
  assert.deepEqual(value(await verifier.verify(claim(own))), { signer: "agent" });
  assert.equal((await verifier.verify(claim(own, { units: 4 }))).error.code, "CLAIM_SIGNATURE_INVALID");
  assert.equal((await verifier.verify(claim(own, { signature: "AAAA" }))).error.code, "CLAIM_ENCODING_INVALID");

  const delegated = value(
    await createMeClaimSigner({ key: delegateKey, agent: agent.address, chainId: "mechain_400-1", book: BOOK, now })(request(agent.address)),
  );
  assert.equal(delegated["Tab-Claim-Delegate"], Buffer.from(delegateKey.pubkey).toString("base64"));
  assert.deepEqual(value(await verifier.verify(claim(delegated))), { signer: "delegate" });

  const stranger = await key(2);
  const strangers = value(
    await createMeClaimSigner({ key: stranger, agent: agent.address, chainId: "mechain_400-1", book: BOOK, now })(request(agent.address)),
  );
  assert.equal((await verifier.verify(claim(strangers))).error.code, "DELEGATE_UNKNOWN_OR_EXPIRED");

  const expired = createMeClaimVerifier({ book: verifierBook({ ...info, expiry: 1 }), chainId: "mechain_400-1", nowSeconds: () => 10 });
  assert.equal((await expired.verify(claim(own))).error.code, "AGENT_EXPIRED");
  const revoked = createMeClaimVerifier({ book: verifierBook({ ...info, revoked: true }), chainId: "mechain_400-1" });
  assert.equal((await revoked.verify(claim(own))).error.code, "AGENT_REVOKED");
  const unknown = createMeClaimVerifier({ book: verifierBook(null), chainId: "mechain_400-1" });
  assert.equal((await unknown.verify(claim(own))).error.code, "AGENT_UNKNOWN");
  assert.equal((await unknown.verify(claim(own, { agent: "nope" }))).error.code, "AGENT_UNKNOWN");
  const wrongChain = createMeClaimVerifier({ book: verifierBook(info), chainId: "me-chain", nowSeconds: () => 1_797_120_000 });
  assert.equal((await wrongChain.verify(claim(own))).error.code, "CLAIM_SIGNATURE_INVALID");
});

// ---------------------------------------------------------------- TabBookClient

const delivery = (agent) => ({
  agent,
  serviceId: SERVICE,
  asset: MEC,
  tool: "verify",
  units: 3,
  expectedUnitPrice: 100_000n,
  claim: { issuedAt: 1_797_120_000n, nonce: 5n, signature: Buffer.alloc(64, 1).toString("base64") },
});

/** A book stand-in; `version` is what its cw2 record says (absent: it cannot say). */
function tabBook({ outcome, agent = { did: "7" }, open = "300000", headroom = "1250000", version }) {
  const sent = [];
  const versionReads = { count: 0 };
  return {
    sent,
    versionReads,
    ...(version === undefined
      ? {}
      : {
          capabilities: async () => {
            versionReads.count += 1;
            return typeof version === "string" ? { ok: true, value: bookCapabilities(version) } : version;
          },
        }),
    recordDeliveries: async (_signing, items) => {
      sent.push(items);
      return outcome;
    },
    agent: async () => ({ ok: true, value: agent }),
    tab: async () => ({ ok: true, value: open === null ? null : { open } }),
    headroom: async () => ({ ok: true, value: { headroom } }),
  };
}

test("a recorded delivery becomes a receipt with the open amount and headroom after", async () => {
  const recorded = { did: "7", serviceId: SERVICE, denom: "umec", seq: 1n, amount: 300_000n, fromPrepaid: 0n };
  const book = tabBook({ outcome: { ok: true, value: { tx: { hash: txHash(1) }, recorded: [recorded], rejected: [] } }, version: "0.6.0" });
  const client = createMeTabBookClient({ signing: {}, book, now: () => 42 });
  const receipt = value(await client.recordDelivery(delivery(meAddress(1))));
  assert.deepEqual(receipt, { charged: 300_000n, seq: 1n, openAfter: 300_000n, headroomAfter: 1_250_000n, txHash: txHash(1), recordedAt: 42 });
  assert.equal(book.sent[0][0].signature.length, 64);
  assert.equal(book.sent[0][0].expectedUnitPrice, 100_000n);
  assert.equal("requestHash" in book.sent[0][0], false, "a plain claim is recorded without a hash");
  // A claim bound to its request is recorded with its hash, so the book checks the signature the agent made.
  const hash = "ab".repeat(32);
  value(await client.recordDelivery({ ...delivery(meAddress(1)), claim: { ...delivery(meAddress(1)).claim, requestHash: hash } }));
  assert.equal(Buffer.from(book.sent[1][0].requestHash).toString("hex"), hash);
});

test("a bound claim is sent only to a book whose version takes it; an older one refuses it to the agent", async () => {
  const recorded = { did: "7", serviceId: SERVICE, denom: "umec", amount: 300_000n, fromPrepaid: 0n };
  const outcome = { ok: true, value: { tx: { hash: txHash(1) }, recorded: [recorded], rejected: [] } };
  const bound = { ...delivery(meAddress(1)), claim: { ...delivery(meAddress(1)).claim, requestHash: "cd".repeat(32) } };

  // tab-book 0.5.0 fails the whole message on the unknown field: refused before anything is sent, never delivered free.
  const old = tabBook({ outcome, version: "0.5.0" });
  const client = createMeTabBookClient({ signing: {}, book: old, now: () => 42 });
  const refused = await client.recordDelivery(bound);
  assert.equal(refused.error.code, "REQUEST_HASH_UNSUPPORTED");
  assert.equal(refused.error.details.bookVersion, "0.5.0");
  assert.equal(dispositionOf(refused.error), "refuse-request");
  assert.equal(old.sent.length, 0, "nothing was sent to the book");
  // A plain claim goes through on the same book, and the version read is reused.
  value(await client.recordDelivery(delivery(meAddress(1))));
  assert.equal(old.sent.length, 1);
  assert.equal(old.versionReads.count, 1, "a plain claim needs no version read");
  value(await client.recordDelivery(delivery(meAddress(1))));
  assert.equal((await client.recordDelivery(bound)).error.code, "REQUEST_HASH_UNSUPPORTED");
  assert.equal(old.versionReads.count, 1, "the version read is cached");

  // A stand-in that cannot say its version is taken as one before 0.6.0.
  const silent = tabBook({ outcome });
  assert.equal((await createMeTabBookClient({ signing: {}, book: silent }).recordDelivery(bound)).error.code, "REQUEST_HASH_UNSUPPORTED");
  assert.equal(silent.sent.length, 0);

  // A version that cannot be read right now: refused retryably, never sent on a guess; a plain claim still goes.
  const unreadable = tabBook({ outcome, version: { ok: false, error: { category: "UPSTREAM", code: "QUERY_FAILED", message: "down", retryable: true } } });
  const unsure = createMeTabBookClient({ signing: {}, book: unreadable });
  const held = await unsure.recordDelivery(bound);
  assert.equal(held.error.code, "BOOK_VERSION_UNREADABLE");
  assert.equal(held.error.retryable, true);
  assert.equal(dispositionOf(held.error), "refuse-request");
  assert.equal(unreadable.sent.length, 0);
  value(await unsure.recordDelivery(delivery(meAddress(1))));
  assert.equal(unreadable.sent.length, 1);
  assert.equal("requestHash" in unreadable.sent[0][0], false);

  // The plugin serves the refusal to the agent, which signs a plain claim next.
  const plugin = tabPostPaid({ serviceId: SERVICE, asset: MEC, priceOf: () => ({ tool: "verify", units: 3, unitPrice: 100_000n }), tabBook: client });
  const outcomeOf = await plugin.meter(
    { method: "POST", url: "https://svc.example/verify", headers: new Headers({ "Tab-Agent": meAddress(1), "Tab-Claim-Issued-At": "1797120000", "Tab-Claim-Nonce": "6", "Tab-Claim-Signature": Buffer.alloc(64, 1).toString("base64"), "Tab-Claim-Request-Hash": "cd".repeat(32) }) },
    { status: 200 },
  );
  assert.equal(outcomeOf.kind, "refused");
  assert.equal(outcomeOf.body.error.code, "REQUEST_HASH_UNSUPPORTED");
  assert.equal(outcomeOf.status, 400);
});

test("a recorded delivery whose figures cannot be read back invents none: deliver-anyway with the hash", async () => {
  const recorded = { did: "7", serviceId: SERVICE, denom: "umec", amount: 300_000n, fromPrepaid: 0n, seq: 9n };
  const outcome = { ok: true, value: { tx: { hash: txHash(1) }, recorded: [recorded], rejected: [] } };
  const unread = tabBook({ outcome });
  unread.headroom = async () => ({ ok: false, error: { code: "READ_FAILED" } });
  const result = await createMeTabBookClient({ signing: {}, book: unread }).recordDelivery(delivery(meAddress(1)));
  assert.equal(result.error.code, "DELIVERY_RECORDED_FIGURES_UNREAD");
  assert.equal(result.error.details.txHash, txHash(1));
  assert.equal(result.error.details.charged, "300000");
  assert.equal(dispositionOf(result.error), "deliver-anyway");
  const noTab = await createMeTabBookClient({ signing: {}, book: tabBook({ outcome, open: null }) }).recordDelivery(delivery(meAddress(1)));
  assert.equal(noTab.error.code, "DELIVERY_RECORDED_FIGURES_UNREAD");
});

test("a rejected delivery becomes the mapped refusal, with requested and headroom for limit_exceeded", async () => {
  const rejected = (reason, code) => ({ ok: true, value: { tx: { hash: txHash(2) }, recorded: [], rejected: [{ reason, code }] } });
  const limit = await createMeTabBookClient({ signing: {}, book: tabBook({ outcome: rejected("limit_exceeded", 20) }) }).recordDelivery(delivery(meAddress(1)));
  assert.equal(limit.error.code, "LIMIT_EXCEEDED");
  assert.equal(limit.error.details.requested, "300000");
  assert.equal(limit.error.details.headroom, "1250000");
  assert.equal(dispositionOf(limit.error), "refuse-request");
  const price = await createMeTabBookClient({ signing: {}, book: tabBook({ outcome: rejected("price_changed_mid_call", 10) }) }).recordDelivery(delivery(meAddress(1)));
  assert.equal(price.error.code, "PRICE_CHANGED_MID_CALL");
  assert.equal(dispositionOf(price.error), "deliver-anyway");
});

test("a failed transaction is the Service's problem: deliver-anyway, with the chain's code", async () => {
  const failed = { ok: false, error: { category: "CHAIN", code: "CONTRACT_ERROR", message: "Unauthorized", retryable: false, details: { stage: "simulate" } } };
  const result = await createMeTabBookClient({ signing: {}, book: tabBook({ outcome: failed }) }).recordDelivery(delivery(meAddress(1)));
  assert.equal(result.error.code, "CONTRACT_ERROR");
  assert.equal(dispositionOf(result.error), "deliver-anyway");
  const empty = { ok: true, value: { tx: { hash: txHash(3) }, recorded: [], rejected: [] } };
  assert.equal((await createMeTabBookClient({ signing: {}, book: tabBook({ outcome: empty }) }).recordDelivery(delivery(meAddress(1)))).error.code, "DELIVERY_OUTCOME_MISSING");
  const badSignature = { ...delivery(meAddress(1)), claim: { ...delivery(meAddress(1)).claim, signature: "AAAA" } };
  assert.equal((await createMeTabBookClient({ signing: {}, book: tabBook({ outcome: empty }) }).recordDelivery(badSignature)).error.code, "CLAIM_SIGNATURE_INVALID");
});

test("openAmountOf reads the tab, zero when there is none, a refusal when the agent is unknown", async () => {
  const client = (options) => createMeTabBookClient({ signing: {}, book: tabBook({ outcome: null, ...options }) });
  assert.equal(value(await client({ open: "750" }).openAmountOf(delivery(meAddress(1)))), 750n);
  assert.equal(value(await client({ open: null }).openAmountOf(delivery(meAddress(1)))), 0n);
  assert.equal((await client({ agent: null }).openAmountOf(delivery(meAddress(1)))).error.code, "AGENT_UNKNOWN");
});

// ---------------------------------------------------------------- createMeStrategy

const signingStub = (address = meAddress(4)) => ({ address, chain: { config: { network: ME_TESTNET } } });

function strategyBook({ tab = { last_seq: 4, settled_seq: 1 }, due = "300", agent = { did: "7" }, settleOutcome } = {}) {
  const calls = [];
  return {
    calls,
    address: BOOK,
    agent: async () => ({ ok: true, value: agent }),
    tab: async () => ({ ok: true, value: tab }),
    due: async (...args) => {
      calls.push(["due", ...args]);
      return { ok: true, value: { due } };
    },
    settle: async (_signing, item, amount) => {
      calls.push(["settle", item, amount]);
      return settleOutcome ?? { ok: true, value: { tx: { hash: txHash(5) }, settlements: [{ serviceId: SERVICE, denom: "umec", did: "7", throughSeq: 4n }] } };
    },
    settleBatch: async (_signing, items, funds) => {
      calls.push(["settleBatch", items, funds]);
      return { ok: true, value: { tx: { hash: txHash(6) }, settlements: items.map((item) => ({ ...item, throughSeq: BigInt(item.throughSeq) })) } };
    },
  };
}

const charge = (amount) => ({ agent: meAddress(1), serviceId: SERVICE, asset: MEC, amount });

test("createMeStrategy is a valid strategy for ME testnet's denoms", () => {
  const strategy = createMeStrategy({ signing: signingStub(), book: strategyBook() });
  assert.ok(validatePaymentStrategy(strategy).ok);
  assert.deepEqual(strategy.chainIds, ["mechain_400-1"]);
  assert.equal(strategy.supports(MEC), true);
  assert.equal(strategy.supports({ ...MEC, denom: "uusdt" }), false, "testnet has no stablecoin");
  assert.equal(strategy.supports({ ...MEC, chainId: "me-chain" }), false);
});

test("quote reads the due through the last delivery; settle pays it, or more", async () => {
  const book = strategyBook();
  const strategy = createMeStrategy({ signing: signingStub(), book, now: () => 7 });
  const quote = value(await strategy.quote(charge(1n)));
  assert.equal(quote.amount, 300n);
  assert.match(quote.feeNote, /#4/);
  assert.deepEqual(book.calls[0], ["due", "7", SERVICE, "umec", 4]);

  const receipt = value(await strategy.settle(charge(300n)));
  assert.equal(receipt.txHash, txHash(5));
  assert.equal(receipt.settledThroughSeq, 4n);
  assert.equal(receipt.amount, 300n);
  assert.equal(receipt.payer, meAddress(4));
  assert.equal(receipt.submittedAt, 7);
  assert.deepEqual(book.calls.at(-1), ["settle", { did: "7", serviceId: SERVICE, denom: "umec", throughSeq: 4 }, 300n]);

  // The book takes exactly the due: less or more is refused before signing.
  const calls = book.calls.length;
  for (const offered of [299n, 301n, 500n]) {
    const refused = await strategy.settle(charge(offered));
    assert.equal(refused.error.code, "AMOUNT_NOT_DUE");
    assert.equal(refused.error.details.due, "300");
  }
  assert.equal(book.calls.filter((c) => c[0] === "settle").length, book.calls.slice(0, calls).filter((c) => c[0] === "settle").length, "nothing was sent");
});

test("the strategy refuses what the book would: nothing open, an unknown agent, another denom", async () => {
  assert.equal((await createMeStrategy({ signing: signingStub(), book: strategyBook({ tab: null }) }).settle(charge(1n))).error.code, "NOTHING_DUE");
  assert.equal((await createMeStrategy({ signing: signingStub(), book: strategyBook({ tab: { last_seq: 3, settled_seq: 3 } }) }).quote(charge(1n))).error.code, "NOTHING_DUE");
  assert.equal((await createMeStrategy({ signing: signingStub(), book: strategyBook({ agent: null }) }).settle(charge(1n))).error.code, "AGENT_UNKNOWN");
  const strategy = createMeStrategy({ signing: signingStub(), book: strategyBook() });
  assert.equal((await strategy.settle({ ...charge(1n), asset: { ...MEC, denom: "uusdt" } })).error.code, "ASSET_NOT_SUPPORTED");
  assert.equal((await strategy.settle(charge(0n))).error.code, "AMOUNT_NOT_POSITIVE");
  const failing = createMeStrategy({ signing: signingStub(), book: strategyBook({ settleOutcome: { ok: false, error: { code: "INSUFFICIENT_FUNDS" } } }) });
  assert.equal((await failing.settle(charge(300n))).error.code, "INSUFFICIENT_FUNDS");
});

test("settleBatch pays each denom's exact total due in one transaction", async () => {
  const book = strategyBook();
  const strategy = createMeStrategy({ signing: signingStub(), book });
  const receipts = value(await strategy.settleBatch([charge(300n), { ...charge(300n), serviceId: "tab.demo.b" }]));
  assert.deepEqual(receipts.map((r) => r.batchIndex), [0, 1]);
  assert.equal(receipts[1].settledThroughSeq, 4n);
  const [, items, funds] = book.calls.find((call) => call[0] === "settleBatch");
  assert.equal(items.length, 2);
  assert.deepEqual(funds, [{ denom: "umec", amount: 600n }]);
  assert.equal((await strategy.settleBatch([charge(301n)])).error.code, "BATCH_AMOUNT_NOT_DUE");
  assert.equal((await strategy.settleBatch([])).error.code, "BATCH_INVALID");
  assert.equal((await strategy.settleBatch([charge(0n)])).error.code, "AMOUNT_NOT_POSITIVE");
});

// ---------------------------------------------------------------- prepay

const offer = (overrides = {}) => ({
  scheme: "exact",
  network: "cosmos:mechain_400-1",
  asset: "umec",
  amount: "300000",
  payTo: BOOK,
  maxTimeoutSeconds: 300,
  extra: { service_id: SERVICE, ref: "x402:0123456789abcdef" },
  ...overrides,
});

test("the payer pays only its book, on its network, up to its ceiling", async () => {
  const paid = [];
  const book = {
    address: BOOK,
    prepay: async (_signing, serviceId, ref, coin) => {
      paid.push({ serviceId, ref, coin });
      return { ok: true, value: { tx: { hash: txHash(7) } } };
    },
  };
  const payer = createMePrepayPayer({ signing: signingStub(), book, maxAmount: { umec: 500_000n } });
  assert.deepEqual(value(await payer(offer())), { x402Version: 2, network: "cosmos:mechain_400-1", txHash: txHash(7), ref: "x402:0123456789abcdef" });
  assert.deepEqual(paid[0], { serviceId: SERVICE, ref: "x402:0123456789abcdef", coin: { denom: "umec", amount: 300_000n } });

  assert.equal((await payer(offer({ payTo: meAddress(8, 32) }))).error.code, "PREPAY_OFFER_REFUSED");
  assert.equal((await payer(offer({ network: "cosmos:me-chain" }))).error.code, "PREPAY_OFFER_REFUSED");
  assert.equal((await payer(offer({ amount: "500001" }))).error.code, "PREPAY_ABOVE_CEILING");
  assert.equal((await payer(offer({ asset: "uusdt" }))).error.code, "PREPAY_ABOVE_CEILING");
  assert.equal((await payer(offer({ scheme: "upto" }))).ok, false);
  assert.equal(paid.length, 1);
  const failing = createMePrepayPayer({ signing: signingStub(), book: { address: BOOK, prepay: async () => ({ ok: false, error: { code: "INSUFFICIENT_FUNDS" } }) }, maxAmount: { umec: 1_000_000n } });
  assert.equal((await failing(offer())).error.code, "INSUFFICIENT_FUNDS");
});

/** A `wasm-tab_prepaid` event as the book emits it. */
const prepaidEvent = (contract, values) => ({
  type: tabEventType("prepaid"),
  attributes: [{ key: "_contract_address", value: contract }, ...TAB_EVENTS.prepaid.attributes.map((k) => ({ key: k, value: values[k] ?? "none" }))],
});

function verifierChain({ tx, others = [] }) {
  return {
    config: { network: ME_TESTNET },
    getTx: async () => ({ ok: true, value: tx }),
    searchTxs: async () => ({ ok: true, value: others }),
  };
}

const goodEvent = { ref: "x402:0123456789abcdef", payer: meAddress(1), service_id: SERVICE, denom: "umec", amount: "300000", fee: "1500" };
const proof = { x402Version: 2, network: "cosmos:mechain_400-1", txHash: txHash(7), ref: "x402:0123456789abcdef" };
const landed = (events, code = 0, hash = txHash(7), height = 100) => ({ hash, code, height, events });

test("the verifier accepts one good prepaid event from the book, once", async () => {
  const self = landed([prepaidEvent(BOOK, goodEvent)]);
  const verifier = createMePrepayVerifier({ chain: verifierChain({ tx: self, others: [self] }), book: BOOK });
  assert.deepEqual(value(await verifier.verify(proof, offer())), { payer: meAddress(1) });
  assert.equal((await verifier.verify(proof, offer())).error.code, "PREPAY_REF_SPENT");
});

test("single use counts only the book's own events, and the earliest genuine payment owns the ref", async () => {
  const self = landed([prepaidEvent(BOOK, goodEvent)]);
  const verify = (others) => createMePrepayVerifier({ chain: verifierChain({ tx: self, others }), book: BOOK }).verify(proof, offer());
  // A foreign contract emitting tab_prepaid with the same ref, even earlier, cannot block a real payment.
  const forged = landed([prepaidEvent(meAddress(8, 32), goodEvent)], 0, txHash(3), 90);
  assert.ok((await verify([forged, self])).ok);
  // A failed transaction with a real event does not count either.
  assert.ok((await verify([landed([prepaidEvent(BOOK, goodEvent)], 5, txHash(4), 95), self])).ok);
  // A later genuine payment (a second payment of the same ref) does not take it from this one.
  assert.ok((await verify([self, landed([prepaidEvent(BOOK, goodEvent)], 0, txHash(5), 120)])).ok);
  // An earlier genuine payment does.
  const earlier = landed([prepaidEvent(BOOK, goodEvent)], 0, txHash(2), 80);
  assert.equal((await verify([earlier, self])).error.code, "PREPAY_REF_SPENT");
  // A hit whose events cannot be read is not counted.
  assert.ok((await verify([landed([prepaidEvent(BOOK, { ...goodEvent, amount: "x" })], 0, txHash(6), 70), self])).ok);
});

test("the verifier refuses forged, short, mismatched, failed, missing and reused payments", async () => {
  const check = async (chain, p = proof, o = offer()) => (await createMePrepayVerifier({ chain, book: BOOK }).verify(p, o)).error?.code;
  assert.equal(await check(verifierChain({ tx: landed([prepaidEvent(meAddress(8, 32), goodEvent)]) })), "PREPAY_EVENT_MISSING");
  assert.equal(await check(verifierChain({ tx: landed([prepaidEvent(BOOK, goodEvent), prepaidEvent(BOOK, goodEvent)]) })), "PREPAY_EVENT_MISSING");
  assert.equal(await check(verifierChain({ tx: landed([prepaidEvent(BOOK, { ...goodEvent, amount: "299999" })]) })), "PREPAY_AMOUNT_SHORT");
  assert.equal(await check(verifierChain({ tx: landed([prepaidEvent(BOOK, { ...goodEvent, service_id: "tab.demo.b" })]) })), "PREPAY_EVENT_MISMATCH");
  assert.equal(await check(verifierChain({ tx: landed([prepaidEvent(BOOK, { ...goodEvent, amount: "x" })]) })), "PREPAY_EVENT_UNREADABLE");
  assert.equal(await check(verifierChain({ tx: landed([prepaidEvent(BOOK, goodEvent)], 5) })), "PREPAY_TX_FAILED");
  assert.equal(await check(verifierChain({ tx: null })), "PREPAY_TX_NOT_FOUND");
  assert.equal(
    await check(verifierChain({ tx: landed([prepaidEvent(BOOK, goodEvent)]), others: [landed([prepaidEvent(BOOK, goodEvent)], 0, txHash(3), 50)] })),
    "PREPAY_REF_SPENT",
  );
  const ok = verifierChain({ tx: landed([prepaidEvent(BOOK, goodEvent)]) });
  assert.equal(await check(ok, { ...proof, ref: "x402:other" }), "PREPAY_REF_MISMATCH");
  assert.equal(await check(ok, { ...proof, network: "cosmos:me-chain" }), "PREPAY_NETWORK_MISMATCH");
  assert.equal(await check(ok, proof, offer({ payTo: meAddress(8, 32) })), "PREPAY_OFFER_INVALID");
  assert.equal(await check(ok, { ...proof, txHash: "nope" }), "X402_PAYMENT_SIGNATURE_INVALID");
  assert.equal(await check(ok, proof, offer({ amount: "0" })), "X402_REQUIREMENTS_INVALID");
  const readFails = { ...ok, getTx: async () => ({ ok: false, error: { code: "READ_FAILED" } }) };
  assert.equal(await check(readFails), "READ_FAILED");
  const searchFails = { ...ok, searchTxs: async () => ({ ok: false, error: { code: "READ_FAILED" } }) };
  assert.equal(await check(searchFails), "READ_FAILED");
});

test("refs are minted in the book's grammar and a ledger accepts each once", async () => {
  const ref = newPrepayRef();
  assert.match(ref, PREPAY_REF_PATTERN);
  assert.notEqual(newPrepayRef(), ref);
  const ledger = memoryRefLedger();
  assert.equal(await ledger.claim(ref, txHash(1)), true);
  assert.equal(await ledger.claim(ref, txHash(2)), false);
});
