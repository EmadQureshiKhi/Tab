/**
 * The pure helpers against fixed vectors: the split hash and key addresses
 * from tab-types' `golden/claims.json`, the 23 module accounts read live on
 * testnet, the recorded testnet ME ID answers, canonical bytes, amounts in
 * words, and base64.
 */

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  BLOCKED_MODULE_ACCOUNTS,
  addAgentConsentText,
  amountOf,
  blockedModuleAccount,
  canonicalExecute,
  canonicalJson,
  durationText,
  fromBase64,
  fromHex,
  fundsLine,
  integerWords,
  keyAddress,
  meIdFromRest,
  moduleAccountAddress,
  noteHash,
  parseUint128,
  percentOfBps,
  sha256Hex,
  splitBytesText,
  splitHash,
  tierOf,
  timeText,
  toBase64,
  verifyAddAgentConsent,
} from "../src/index.js";

const here = dirname(fileURLToPath(import.meta.url));
const REPO = join(here, "..", "..", "..");
const claims = JSON.parse(readFileSync(join(REPO, "contracts", "packages", "tab-types", "golden", "claims.json"), "utf8")) as {
  splits: { round_id: string; split_version: string; lines: { address: string; amount: string; note_hash: string }[]; bytes_text: string; hash_hex: string }[];
  addresses: { address: string; public_key_hex: string }[];
};
const didCheck = JSON.parse(readFileSync(join(REPO, "deploy", "records", "testnet-did-check.json"), "utf8")) as {
  subjects: Record<string, string>;
  rest: Record<string, { status: number; body: unknown }>;
};

test("split bytes and hashes match every tab-types golden vector", () => {
  assert.ok(claims.splits.length >= 3);
  for (const vector of claims.splits) {
    const roundId = Number(vector.round_id);
    const version = Number(vector.split_version);
    assert.equal(splitBytesText(roundId, version, vector.lines), vector.bytes_text);
    assert.equal(splitHash(roundId, version, vector.lines), vector.hash_hex);
  }
});

test("note hashes are SHA-256 of the note text, as the golden split notes were made", () => {
  const first = claims.splits[0]?.lines;
  assert.equal(noteHash("task 1: water point repair"), first?.[0]?.note_hash);
  assert.equal(noteHash("task 2: clean-up crew"), first?.[1]?.note_hash);
});

test("key addresses match the tab-types golden addresses", () => {
  for (const { address, public_key_hex } of claims.addresses) {
    const key = fromHex(public_key_hex);
    assert.ok(key !== undefined);
    assert.equal(keyAddress(key), address);
  }
});

/** Module account addresses read from `/cosmos/auth/v1beta1/module_accounts` on testnet (also in tab-types' accounts.rs). */
const LIVE_MODULE_ACCOUNTS: Record<string, string> = {
  bonded_stake_tokens_pool: "me1g920yuxdmqtfxg4w8a0j9sgaazfryr2c4uqhkr",
  bonded_tokens_pool: "me1fl48vsnmsdzcv85q5d2q4z5ajdha8yu3xgyxmq",
  bridge_fee_pool: "me1s3wh7s48j64xzgsfrdf23sqha6cqm50hm6qtmp",
  bsc: "me1ta6s2l5camafmfnmrfva85vy7hqrzk5s077rps",
  distribution: "me1jv65s3grqf6v6jl3dp4t6c9t9rk99cd85vf4tg",
  evm: "me1vqu8rska6swzdmnhf90zuv0xmelej4lq7pgakl",
  evm_vfc_deployer: "me1hmmq6k63kpuy07pzws750gyq8kkrd893a9ft75",
  fee_collector: "me17xpfvakm2amg962yls6f84z3kell8c5lr2wff2",
  fixed_deposit_principal_pool: "me1vjzw3u4zj2jnhwe7j972370w39xye3e3euvx6a",
  gov: "me10d07y265gmmuvt4z0w9aw880jnsr700jf37v5y",
  megroup: "me1d2yxartr6y3jddwcp3358y64kqlqwp9g50mu7f",
  mint: "me1m3h30wlvsf8llruxtpukdvsy0km2kum8mz239h",
  nft: "me1hr93qzcjspaa32px0qqywlh9hf9a8plguttl9s",
  not_bonded_stake_tokens_pool: "me14gcccn42ucahkf32nkug0t284y78hrmxfm0rly",
  not_bonded_tokens_pool: "me1tygms3xhhs3yv487phx3dw4a95jn7t7ljgchd5",
  rollapp: "me1mk7pw34ypusacm29m92zshgxee3yreum3furm6",
  sequencer: "me13khtvp20yphkmc2uc43tmsngswh88al7fa69yd",
  slashing: "me1xxh3p9vvg3xpnd4uw8yzkp7rpnfyvc0hfpp94d",
  stake_tokens_pool: "me1gmpxkchcdgfq995zye5efwzfw86zfa4vcxms9l",
  transfer: "me1yl6hdjhmkf37639730gffanpzndzdpmhavmq45",
  treasury_pool: "me1quarn305vjusjaqxzdm8du09w63gjx3602z5zh",
  tron: "me18m8sq96nvs86tzsx64g4lfss8z9y79ez7scr08",
  wasm: "me1xds4f0m87ajl3a6az6s2enhxrd0wta48r43r3g",
};

test("the 23 blocked module accounts derive to the addresses live on testnet", () => {
  assert.equal(BLOCKED_MODULE_ACCOUNTS.length, 23);
  assert.deepEqual([...BLOCKED_MODULE_ACCOUNTS].sort(), Object.keys(LIVE_MODULE_ACCOUNTS).sort());
  for (const [name, address] of Object.entries(LIVE_MODULE_ACCOUNTS)) {
    assert.equal(moduleAccountAddress(name), address, name);
    assert.equal(blockedModuleAccount(address), name);
    assert.equal(blockedModuleAccount(address.toUpperCase()), name, "case does not matter");
  }
  assert.equal(blockedModuleAccount("me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m"), undefined);
  assert.equal(blockedModuleAccount("me1invalid"), undefined);
});

test("ME ID REST answers recorded on testnet map to found, none and failed", () => {
  const known = didCheck.subjects["known_level_two"] ?? "";
  const found = meIdFromRest(didCheck.rest["known_level_two"]?.status ?? 0, didCheck.rest["known_level_two"]?.body, known);
  assert.ok(found.ok && found.value.found);
  if (found.ok && found.value.found) {
    assert.deepEqual(found.value.record, { did: "2612129581092", address: known, status: "active", kyc_level: 2, region: "me_earth" });
    assert.equal(tierOf(found.value), 2);
    assert.equal(Object.keys(found.value.record).includes("pubkey"), false, "the pubkey is never carried");
  }
  const fresh = meIdFromRest(didCheck.rest["fresh_random"]?.status ?? 0, didCheck.rest["fresh_random"]?.body, didCheck.subjects["fresh_random"] ?? "");
  assert.deepEqual(fresh, { ok: true, value: { found: false } });
  const sub = meIdFromRest(didCheck.rest["sub_account"]?.status ?? 0, didCheck.rest["sub_account"]?.body, didCheck.subjects["sub_account"] ?? "");
  assert.deepEqual(sub, { ok: true, value: { found: false } });
  const invalid = meIdFromRest(didCheck.rest["invalid"]?.status ?? 0, didCheck.rest["invalid"]?.body, "me1invalid");
  assert.equal(invalid.ok, false);
});

test("an ME ID answer that is odd is a failed read, never a guess", () => {
  const address = "me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq";
  const record = (info: Record<string, unknown>) => ({ info: { did: "1", address, status: "DID_STATUS_ACTIVE", kycLevel: "KYC_LEVEL_TWO", regionId: "ken", ...info } });
  for (const [why, status, body] of [
    ["an unknown status", 200, record({ status: "DID_STATUS_SUSPENDED" })],
    ["an unknown level", 200, record({ kycLevel: "KYC_LEVEL_SIX" })],
    ["a numeric level", 200, record({ kycLevel: 2 })],
    ["an empty DID", 200, record({ did: "" })],
    ["a record for another address", 200, record({ address: "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m" })],
    ["no info", 200, {}],
    ["a gateway error", 502, { message: "bad gateway" }],
    ["another chain error", 500, { code: 2, message: "codespace wasm code 5: out of gas" }],
    ["a timeout without a body", 504, null],
  ] as const) {
    const result = meIdFromRest(status, body, address);
    assert.equal(result.ok, false, why);
    if (!result.ok) {
      assert.equal(result.error.code, "ME_ID_UNREADABLE", why);
      assert.equal(result.error.retryable, true, why);
    }
  }
  const inactive = meIdFromRest(200, record({ status: "DID_STATUS_INACTIVE", kycLevel: "KYC_LEVEL_NONE", regionId: undefined }), address);
  assert.ok(inactive.ok && inactive.value.found);
  if (inactive.ok && inactive.value.found) {
    assert.equal(inactive.value.record.status, "inactive");
    assert.equal(inactive.value.record.region, "");
    assert.equal(tierOf(inactive.value), 0);
  }
  const levelOne = meIdFromRest(200, record({ kycLevel: "KYC_LEVEL_ONE" }), address);
  assert.ok(levelOne.ok);
  if (levelOne.ok) assert.equal(tierOf(levelOne.value), 1);
  assert.equal(tierOf({ found: false }), 0);
});

test("canonical JSON sorts keys, drops undefined and refuses what a Tab message never holds", () => {
  assert.deepEqual(canonicalJson({ b: 1, a: [true, null, "x\ny"], c: undefined }), { ok: true, value: '{"a":[true,null,"x\\ny"],"b":1}' });
  assert.deepEqual(canonicalJson({ z: { y: 2, x: 1 } }), { ok: true, value: '{"z":{"x":1,"y":2}}' });
  for (const bad of [{ a: 1.5 }, { a: 2 ** 53 }, { a: Number.NaN }, { a: 1n }, { a: new Date(0) }, { a: () => 1 }]) {
    assert.equal(canonicalJson(bad).ok, false, JSON.stringify(Object.keys(bad)));
  }
  let deep: unknown = 1;
  for (let index = 0; index < 40; index += 1) deep = { d: deep };
  assert.equal(canonicalJson(deep).ok, false);
});

test("funds are written as sorted Cosmos coins and refused when the chain would refuse them", () => {
  assert.deepEqual(fundsLine([{ denom: "uusdt", amount: "5" }, { denom: "umec", amount: "100" }]), { ok: true, value: "100umec,5uusdt" });
  assert.deepEqual(fundsLine([]), { ok: true, value: "" });
  for (const bad of [
    [{ denom: "umec", amount: "0" }],
    [{ denom: "umec", amount: "01" }],
    [{ denom: "umec", amount: "-1" }],
    [{ denom: "umec", amount: "1.5" }],
    [{ denom: "u", amount: "1" }],
    [{ denom: "umec", amount: "1" }, { denom: "umec", amount: "2" }],
    [{ denom: "umec", amount: "340282366920938463463374607431768211456" }],
  ]) {
    assert.equal(fundsLine(bad).ok, false, JSON.stringify(bad));
  }
});

test("the execute bytes bind chain, contract, sender, funds and message, and hash with SHA-256", () => {
  const parts = {
    chainId: "mechain_400-1",
    contract: "me1contract",
    sender: "me1sender",
    funds: [{ denom: "umec", amount: "5000" }],
    msg: { settle: { through_seq: 4, did: "1" } },
  };
  const result = canonicalExecute(parts);
  assert.ok(result.ok);
  if (!result.ok) return;
  const text = 'tab-on-me/execute/v1\nmechain_400-1\nme1contract\nme1sender\n5000umec\n{"settle":{"did":"1","through_seq":4}}';
  assert.equal(result.value.bytes_text, text);
  assert.equal(result.value.message_hash, createHash("sha256").update(text, "utf8").digest("hex"));
  for (const change of [{ chainId: "me-chain" }, { contract: "me1other" }, { sender: "me1someone" }, { funds: [] }, { msg: { settle: { through_seq: 5, did: "1" } } }]) {
    const other = canonicalExecute({ ...parts, ...change });
    assert.ok(other.ok);
    if (other.ok) assert.notEqual(other.value.message_hash, result.value.message_hash, JSON.stringify(change));
  }
  assert.equal(canonicalExecute({ ...parts, sender: "me1 sender" }).ok, false);
  assert.equal(canonicalExecute({ ...parts, chainId: "a\nb" }).ok, false);
});

test("sha256Hex hashes strings as UTF-8", () => {
  for (const text of ["", "abc", "naïve – ✓ 漢字"]) {
    assert.equal(sha256Hex(text), createHash("sha256").update(text, "utf8").digest("hex"));
  }
});

test("Uint128 parsing is exact and canonical", () => {
  assert.equal(parseUint128("0"), 0n);
  assert.equal(parseUint128("340282366920938463463374607431768211455"), 2n ** 128n - 1n);
  for (const bad of ["340282366920938463463374607431768211456", "01", "-1", "1e3", " 1", "", 5]) {
    assert.equal(parseUint128(bad), undefined, String(bad));
  }
});

test("amounts read exactly in MEC, USDT and base units, with words", () => {
  const cases: [string, bigint, string, string][] = [
    ["umec", 150_000_000n, "1.5 MEC", "one point five MEC"],
    ["umec", 100_000_000n, "1 MEC", "one MEC"],
    ["umec", 0n, "0 MEC", "zero MEC"],
    ["umec", 1n, "0.00000001 MEC", "zero point zero zero zero zero zero zero zero one MEC"],
    ["umec", 123_456_789_012_345_678n, "1,234,567,890.12345678 MEC", "one billion two hundred thirty-four million five hundred sixty-seven thousand eight hundred ninety point one two three four five six seven eight MEC"],
    ["uusdt", 20_000_000n, "20 USDT", "twenty USDT"],
    ["uusdt", 500_000n, "0.5 USDT", "zero point five USDT"],
    ["ibc/AB12", 1_000_001n, "1,000,001 base units of ibc/AB12", "one million one base units of ibc/AB12"],
  ];
  for (const [denom, base, display, words] of cases) {
    const amount = amountOf(denom, base);
    assert.equal(amount.display, display);
    assert.equal(amount.words, words);
    assert.equal(amount.base, base.toString());
    assert.equal(amount.known, denom === "umec" || denom === "uusdt");
  }
  assert.equal(integerWords(2n ** 128n - 1n).startsWith("three hundred forty undecillion"), true);
  assert.equal(integerWords(115n), "one hundred fifteen");
  assert.equal(integerWords(1_000_000_000_000n), "one trillion");
});

test("rates, durations and times read plainly", () => {
  assert.equal(percentOfBps(50), "0.5%");
  assert.equal(percentOfBps(2000), "20%");
  assert.equal(percentOfBps(9500), "95%");
  assert.equal(durationText(0), "0 seconds");
  assert.equal(durationText(90), "1 minute 30 seconds");
  assert.equal(durationText(172_800), "2 days");
  assert.equal(durationText(691_200 + 3_601), "8 days 1 hour 1 second");
  assert.equal(timeText(1_794_528_000), "2026-11-13T00:00:00Z");
  assert.match(timeText(2 ** 53 - 1), /beyond any calendar date/);
});

test("base64 decodes only canonical padded input and round-trips", () => {
  for (const bytes of [[], [0], [0, 1], [0, 1, 2], [255, 254, 253, 252]]) {
    const data = Uint8Array.from(bytes);
    assert.deepEqual(fromBase64(toBase64(data)), data);
    assert.equal(toBase64(data), Buffer.from(data).toString("base64"));
  }
  for (const bad of ["A", "AB", "AB=", "AB==A", "A===", "AB*=", "AQ=", "AR=="]) {
    assert.equal(fromBase64(bad), undefined, bad);
  }
  assert.deepEqual(fromHex("0aFF"), Uint8Array.from([10, 255]));
  assert.equal(fromHex("abc"), undefined);
  assert.equal(fromHex("zz"), undefined);
});

test("add-agent consent verifies against every tab-types golden vector, and only for its own chain, book and person", () => {
  const vectors = JSON.parse(readFileSync(join(REPO, "contracts", "packages", "tab-types", "golden", "claims.json"), "utf8")) as {
    add_agent: { chain_id: string; book: string; owner_did: string; bytes_text: string; digest_hex: string; signature_base64: string }[];
    keys: { agent: { public_key_hex: string } };
  };
  assert.ok(vectors.add_agent.length >= 2);
  const key = fromHex(vectors.keys.agent.public_key_hex);
  assert.ok(key !== undefined);
  for (const vector of vectors.add_agent) {
    assert.equal(addAgentConsentText(vector.chain_id, vector.book, vector.owner_did), vector.bytes_text);
    assert.equal(sha256Hex(vector.bytes_text), vector.digest_hex);
    const signature = fromBase64(vector.signature_base64);
    assert.ok(signature !== undefined);
    assert.equal(verifyAddAgentConsent(vector.chain_id, vector.book, vector.owner_did, key, signature), true, vector.chain_id);
    assert.equal(verifyAddAgentConsent(vector.chain_id, vector.book, `${vector.owner_did}0`, key, signature), false, "another person");
    const otherChain = vector.chain_id === "me-chain" ? "mechain_400-1" : "me-chain";
    assert.equal(verifyAddAgentConsent(otherChain, vector.book, vector.owner_did, key, signature), false, "another chain");
    assert.equal(verifyAddAgentConsent(vector.chain_id, `${vector.book}x`, vector.owner_did, key, signature), false, "another book");
    assert.equal(verifyAddAgentConsent(vector.chain_id, vector.book, vector.owner_did, key, signature.slice(0, 63)), false, "a short signature");
  }
  assert.equal(addAgentConsentText("mechain_400-1", "me1book", "4\n2"), undefined);
});
