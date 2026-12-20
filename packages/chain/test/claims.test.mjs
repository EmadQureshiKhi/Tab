import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { fromBase64, fromHex, toBase64, toHex } from "@cosmjs/encoding";

import {
  agentAddressFromPubkey,
  claimBytes,
  claimDigest,
  claimHashHex,
  MeKey,
  requestHash,
  signClaim,
  splitBytes,
  splitHash,
  verifyClaim,
} from "../dist/index.js";

const golden = JSON.parse(
  readFileSync(new URL("../../../contracts/packages/tab-types/golden/claims.json", import.meta.url), "utf8"),
);

/** The golden claim in this package's types. */
const claimOf = (c) => ({
  chainId: c.chain_id,
  book: c.book,
  serviceId: c.service_id,
  agent: c.agent,
  denom: c.denom,
  tool: c.tool,
  units: BigInt(c.units),
  unitPrice: BigInt(c.unit_price),
  issuedAt: BigInt(c.issued_at),
  nonce: BigInt(c.nonce),
  ...(c.request_hash === undefined ? {} : { requestHash: fromHex(c.request_hash) }),
});

const keyBySeed = new Map(
  Object.values(golden.keys).map((key) => {
    const made = MeKey.fromPrivateKey(fromHex(key.private_key_hex));
    assert.ok(made.ok);
    return [key.seed, { key: made.value, golden: key }];
  }),
);

const value = (result) => {
  assert.ok(result.ok, result.ok ? "" : result.error.message);
  return result.value;
};

test("the golden file is the one this suite was written against", () => {
  assert.equal(golden.schema, "tab-types claim vectors v1");
  assert.equal(golden.claims.length, 5);
  assert.equal(golden.splits.length, 3);
});

for (const vector of golden.claims) {
  test(`claim vector: ${vector.name}`, () => {
    const claim = claimOf(vector.claim);
    const bytes = value(claimBytes(claim));
    assert.equal(toHex(bytes), vector.bytes_hex);
    assert.equal(new TextDecoder().decode(bytes), vector.bytes_text);
    assert.equal(toHex(value(claimDigest(claim))), vector.digest_hex);
    assert.equal(value(claimHashHex(claim)), vector.digest_hex);

    const { key, golden: goldenKey } = keyBySeed.get(vector.signer_seed);
    assert.equal(toHex(key.pubkey), goldenKey.public_key_hex);
    const signature = value(signClaim(claim, key));
    assert.equal(toHex(signature), vector.signature_hex);
    assert.equal(toBase64(signature), vector.signature_base64);
    assert.equal(value(verifyClaim(claim, key.pubkey, fromBase64(vector.signature_base64))), true);
  });
}

for (const vector of golden.request_claims) {
  test(`request-bound claim vector: ${vector.name}`, () => {
    const hash = value(requestHash({ method: vector.request.method, path: vector.request.path, body: fromHex(vector.request.body_hex) }));
    assert.equal(toHex(hash), vector.request.hash_hex);
    assert.equal(vector.claim.request_hash, vector.request.hash_hex);
    const claim = claimOf(vector.claim);
    const bytes = value(claimBytes(claim));
    assert.equal(toHex(bytes), vector.bytes_hex);
    assert.ok(new TextDecoder().decode(bytes).startsWith("tab-on-me/claim/v2\n"));
    assert.equal(toHex(value(claimDigest(claim))), vector.digest_hex);
    const { key } = keyBySeed.get(vector.signer_seed);
    const signature = value(signClaim(claim, key));
    assert.equal(toHex(signature), vector.signature_hex);
    assert.equal(value(verifyClaim(claim, key.pubkey, signature)), true);
    // Without the hash it is another claim, and the signature does not hold.
    const { requestHash: _dropped, ...unbound } = claim;
    assert.equal(value(verifyClaim(unbound, key.pubkey, signature)), false);
  });
}

test("a request hash is upper-cased method, path as sent and raw body", () => {
  const body = new TextEncoder().encode("x");
  const a = value(requestHash({ method: "post", path: "/a?b=1", body }));
  assert.equal(toHex(a), toHex(value(requestHash({ method: "POST", path: "/a?b=1", body }))));
  assert.notEqual(toHex(a), toHex(value(requestHash({ method: "POST", path: "/a?b=2", body }))));
  assert.notEqual(toHex(a), toHex(value(requestHash({ method: "POST", path: "/a?b=1", body: new Uint8Array() }))));
  assert.equal(requestHash({ method: "POST", path: "a", body }).ok, false);
  assert.equal(requestHash({ method: "POST", path: "/a\nb", body }).ok, false);
  assert.equal(requestHash({ method: "PO ST", path: "/a", body }).ok, false);
  const claim = claimOf(golden.claims[0].claim);
  assert.equal(claimBytes({ ...claim, requestHash: new Uint8Array(31) }).ok, false);
});

test("golden keys derive their golden addresses, by the book's rule", () => {
  for (const { key, golden: goldenKey } of keyBySeed.values()) {
    assert.equal(key.address, goldenKey.address);
    assert.equal(value(agentAddressFromPubkey(fromHex(goldenKey.public_key_hex))), goldenKey.address);
  }
  for (const entry of golden.addresses) {
    assert.equal(value(agentAddressFromPubkey(fromHex(entry.public_key_hex))), entry.address);
  }
});

for (const vector of golden.splits) {
  test(`split vector: round ${vector.round_id} version ${vector.split_version}`, () => {
    const split = {
      roundId: BigInt(vector.round_id),
      splitVersion: BigInt(vector.split_version),
      lines: vector.lines.map((line) => ({ address: line.address, amount: BigInt(line.amount), noteHash: line.note_hash })),
    };
    assert.equal(new TextDecoder().decode(value(splitBytes(split))), vector.bytes_text);
    assert.equal(value(splitHash(split)), vector.hash_hex);
  });
}

const base = claimOf(golden.claims[0].claim);
const agentKey = keyBySeed.get(golden.claims[0].signer_seed).key;

test("verifyClaim refuses another claim, another key and a malformed signature", () => {
  const signature = value(signClaim(base, agentKey));
  assert.equal(value(verifyClaim({ ...base, nonce: base.nonce + 1n }, agentKey.pubkey, signature)), false);
  const delegate = keyBySeed.get("tab-on-me golden delegate key v1").key;
  assert.equal(value(verifyClaim(base, delegate.pubkey, signature)), false);
  const zeroes = new Uint8Array(64);
  assert.equal(value(verifyClaim(base, agentKey.pubkey, zeroes)), false);
  assert.equal(verifyClaim(base, agentKey.pubkey, signature.slice(0, 63)).ok, false);
  assert.equal(verifyClaim(base, agentKey.pubkey.slice(1), signature).ok, false);
});

test("verifyClaim accepts a high-S signature, as the chain's verifier does", () => {
  const n = 0xfffffffffffffffffffffffffffffffebaaedce6af48a03bbfd25e8cd0364141n;
  const signature = value(signClaim(base, agentKey));
  const s = BigInt(`0x${toHex(signature.slice(32))}`);
  const highS = fromHex((n - s).toString(16).padStart(64, "0"));
  const flipped = Uint8Array.from([...signature.slice(0, 32), ...highS]);
  assert.notDeepEqual(flipped, signature);
  assert.equal(value(verifyClaim(base, agentKey.pubkey, flipped)), true);
});

test("signatures are low-S", () => {
  const half = 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n;
  for (let nonce = 1n; nonce <= 20n; nonce += 1n) {
    const signature = value(signClaim({ ...base, nonce }, agentKey));
    assert.ok(BigInt(`0x${toHex(signature.slice(32))}`) <= half);
  }
});

test("claim fields with a line break, empty text or out-of-range numbers are refused", () => {
  for (const change of [
    { tool: "verify\nmore" },
    { serviceId: "tab\r.demo" },
    { agent: "" },
    { units: -1n },
    { units: 2n ** 64n },
    { issuedAt: 2n ** 64n },
    { nonce: 2n ** 64n },
    { unitPrice: 2n ** 128n },
    { units: 1 },
  ]) {
    const result = claimBytes({ ...base, ...change });
    assert.equal(result.ok, false, JSON.stringify(change, (_, v) => (typeof v === "bigint" ? `${v}n` : v)));
    assert.equal(result.error.category, "VALIDATION");
    assert.equal(claimDigest({ ...base, ...change }).ok, false);
    assert.equal(claimHashHex({ ...base, ...change }).ok, false);
    assert.equal(signClaim({ ...base, ...change }, agentKey).ok, false);
    assert.equal(verifyClaim({ ...base, ...change }, agentKey.pubkey, new Uint8Array(64)).ok, false);
  }
});

test("an EVM-style key cannot sign a claim", () => {
  const evm = value(MeKey.fromPrivateKey(fromHex(golden.keys.agent.private_key_hex), { kind: "ethsecp256k1" }));
  const refused = signClaim(base, evm);
  assert.equal(refused.ok, false);
  assert.match(refused.error.message, /standard secp256k1/);
});

test("agent addresses need a 33-byte compressed key", () => {
  assert.equal(agentAddressFromPubkey(new Uint8Array(33).fill(4)).ok, false);
  assert.equal(agentAddressFromPubkey(new Uint8Array(65).fill(4)).ok, false);
  assert.equal(agentAddressFromPubkey(fromHex(golden.keys.agent.public_key_hex), "other").value.startsWith("other1"), true);
});

test("splits refuse bad addresses, amounts, note hashes and ids", () => {
  const split = {
    roundId: 1n,
    splitVersion: 1n,
    lines: [{ address: golden.splits[0].lines[0].address, amount: 1n, noteHash: "ab".repeat(32) }],
  };
  assert.ok(splitBytes(split).ok);
  assert.equal(splitBytes({ ...split, roundId: -1n }).ok, false);
  assert.equal(splitBytes({ ...split, splitVersion: 2n ** 64n }).ok, false);
  assert.equal(splitBytes({ ...split, lines: [{ ...split.lines[0], address: "me1nope" }] }).ok, false);
  assert.equal(splitBytes({ ...split, lines: [{ ...split.lines[0], amount: 2n ** 128n }] }).ok, false);
  assert.equal(splitBytes({ ...split, lines: [{ ...split.lines[0], noteHash: "AB".repeat(32) }] }).ok, false);
  assert.equal(splitHash({ ...split, roundId: -1n }).ok, false);
});
