import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { inspect } from "node:util";

import { keccak256, Secp256k1, Secp256k1Signature, sha256 } from "@cosmjs/crypto";
import { fromBase64, fromHex, toBase64 } from "@cosmjs/encoding";
import { DirectEthSecp256k1HdWallet, DirectSecp256k1HdWallet, makeSignBytes, makeSignDoc } from "@cosmjs/proto-signing";
import { stringToPath } from "@cosmjs/crypto";
import { QueryAccountResponse } from "cosmjs-types/cosmos/auth/v1beta1/query";
import { BinaryWriter } from "cosmjs-types/binary";

import {
  accountKeyKind,
  addressOf,
  checkMnemonic,
  decodeAccountPubkey,
  generateMnemonic,
  isCompressedPubkey,
  keyKindOfAccount,
  meAccountParser,
  meHdPath,
  MeKey,
  pubkeyAny,
  PUBKEY_TYPE_URL,
} from "../dist/index.js";

// The BIP-39 reference mnemonic; public, never funded.
const MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const accounts = JSON.parse(readFileSync(new URL("./fixtures/accounts.json", import.meta.url), "utf8")).accounts;

const value = (result) => {
  assert.ok(result.ok, result.ok ? "" : result.error.message);
  return result.value;
};

test("both key styles derive at m/44'/118'/0'/0/i and match cosmjs's own wallets on that path", async () => {
  for (const index of [0, 1, 7]) {
    const path = stringToPath(meHdPath(index));
    const standard = value(await MeKey.fromMnemonic(MNEMONIC, { index }));
    // Taken for one of the two, a word of somebody's own would give an address that is not theirs.
    for (const kind of ["standard", "evm", ""]) assert.match((await MeKey.fromMnemonic(MNEMONIC, { index, kind })).error.message, /"secp256k1" \(the standard style\) or "ethsecp256k1"/);
    assert.equal(MeKey.fromPrivateKey(new Uint8Array(32).fill(7), { kind: "standard" }).ok, false);
    const evm = value(await MeKey.fromMnemonic(MNEMONIC, { index, kind: "ethsecp256k1" }));
    const [cosmos] = await (await DirectSecp256k1HdWallet.fromMnemonic(MNEMONIC, { prefix: "me", hdPaths: [path] })).getAccounts();
    const [eth] = await (await DirectEthSecp256k1HdWallet.fromMnemonic(MNEMONIC, { prefix: "me", hdPaths: [path] })).getAccounts();
    assert.equal(standard.address, cosmos.address);
    assert.equal(evm.address, eth.address);
    assert.deepEqual(standard.pubkey, cosmos.pubkey);
    assert.deepEqual(evm.pubkey, standard.pubkey, "one key, two address styles");
    assert.notEqual(standard.address, evm.address);
  }
});

test("addressOf agrees with the live EVM-style and standard accounts", () => {
  for (const account of accounts) {
    const kind = account.pubkey_type === "os/PubKeyEthSecp256k1" ? "ethsecp256k1" : "secp256k1";
    assert.equal(value(addressOf(kind, fromBase64(account.pubkey_base64))), account.address);
  }
  assert.equal(addressOf("secp256k1", new Uint8Array(32)).ok, false);
  assert.equal(isCompressedPubkey(new Uint8Array(33).fill(2)), true);
  assert.equal(isCompressedPubkey(new Uint8Array(33).fill(4)), false);
});

test("a key never shows its secret when serialised or inspected", async () => {
  const key = value(await MeKey.fromMnemonic(MNEMONIC));
  for (const text of [JSON.stringify(key), String(key), inspect(key, { showHidden: true, depth: 5 }), `${key}`]) {
    assert.ok(!text.includes("abandon"));
    assert.ok(text.includes(key.address));
  }
  assert.deepEqual(Object.keys(key).sort(), ["address", "kind", "pubkey"]);
  const signer = key.offlineSigner();
  assert.ok(!JSON.stringify(signer).includes("abandon"));
});

test("mnemonic checks never echo the words", async () => {
  const bad = checkMnemonic("zebra zebra zebra zebra zebra zebra zebra zebra zebra zebra zebra zebra");
  assert.equal(bad.ok, false);
  assert.ok(!bad.error.message.includes("zebra"));
  assert.equal(checkMnemonic("one two three").ok, false);
  assert.equal(value(checkMnemonic(`  ${MNEMONIC.toUpperCase()}  `)), MNEMONIC);
  const fresh = await generateMnemonic();
  assert.equal(fresh.split(" ").length, 24);
  assert.ok(checkMnemonic(fresh).ok);
  assert.equal((await generateMnemonic(12)).split(" ").length, 12);
});

test("fromMnemonic and fromPrivateKey refuse bad input", async () => {
  assert.equal((await MeKey.fromMnemonic(MNEMONIC, { index: -1 })).ok, false);
  assert.equal((await MeKey.fromMnemonic(MNEMONIC, { index: 2 ** 31 })).ok, false);
  assert.equal((await MeKey.fromMnemonic("not a mnemonic")).ok, false);
  assert.equal(MeKey.fromPrivateKey(new Uint8Array(31)).ok, false);
  assert.equal(MeKey.fromPrivateKey(new Uint8Array(32)).ok, false, "zero is not a valid scalar");
  assert.throws(() => value(MeKey.fromPrivateKey(new Uint8Array(32).fill(1))).signDigest(new Uint8Array(31)), RangeError);
});

test("the offline signer signs SHA-256 (standard) or Keccak-256 (EVM style) of the sign bytes", async () => {
  for (const kind of ["secp256k1", "ethsecp256k1"]) {
    const key = value(await MeKey.fromMnemonic(MNEMONIC, { kind }));
    const signer = key.offlineSigner();
    const [account] = await signer.getAccounts();
    assert.equal(account.address, key.address);
    assert.equal(keyKindOfAccount(account), kind);
    const doc = makeSignDoc(new Uint8Array([1, 2, 3]), new Uint8Array([4, 5]), "mechain_400-1", 7);
    const response = await signer.signDirect(key.address, doc);
    const signature = fromBase64(response.signature.signature);
    assert.equal(signature.length, 64);
    const digest = kind === "secp256k1" ? sha256(makeSignBytes(doc)) : keccak256(makeSignBytes(doc));
    assert.ok(await Secp256k1.verifySignature(Secp256k1Signature.fromFixedLength(signature), digest, key.pubkey));
    await assert.rejects(signer.signDirect("me1someoneelse", doc));
  }
});

test("keyKindOfAccount reads both spellings of the EVM style and refuses others", () => {
  assert.equal(keyKindOfAccount({ algo: "secp256k1" }), "secp256k1");
  assert.equal(keyKindOfAccount({ algo: "eth_secp256k1" }), "ethsecp256k1");
  assert.equal(keyKindOfAccount({ algo: "ethsecp256k1" }), "ethsecp256k1");
  assert.equal(keyKindOfAccount({ algo: "ed25519" }), undefined);
});

test("pubkeyAny writes the type URL ME accepts for each key style", async () => {
  const key = value(await MeKey.fromMnemonic(MNEMONIC));
  const standard = pubkeyAny("secp256k1", key.pubkey);
  const evm = pubkeyAny("ethsecp256k1", key.pubkey);
  assert.equal(standard.typeUrl, "/cosmos.crypto.secp256k1.PubKey");
  assert.equal(evm.typeUrl, "/ethermint.crypto.v1.ethsecp256k1.PubKey");
  assert.deepEqual(standard.value, Uint8Array.from([0x0a, 33, ...key.pubkey]));
  assert.deepEqual(evm.value, standard.value);
  assert.throws(() => pubkeyAny("secp256k1", new Uint8Array(65)), RangeError);
  assert.equal(PUBKEY_TYPE_URL.ethsecp256k1, evm.typeUrl);
});

test("the account parser reads live EVM-style and standard accounts", () => {
  for (const fixture of accounts) {
    const response = QueryAccountResponse.decode(fromBase64(fixture.response_base64));
    const account = meAccountParser(response.account);
    assert.equal(account.address, fixture.address);
    assert.equal(account.accountNumber, fixture.account_number);
    assert.equal(account.sequence, fixture.sequence);
    assert.equal(account.pubkey.type, fixture.pubkey_type);
    assert.equal(account.pubkey.value, fixture.pubkey_base64);
    assert.equal(accountKeyKind(account), fixture.pubkey_type === "os/PubKeyEthSecp256k1" ? "ethsecp256k1" : "secp256k1");
  }
});

/** A BaseAccount message, written field by field. */
function baseAccountBytes({ address, pubkey, accountNumber, sequence }) {
  const writer = new BinaryWriter().uint32(10).string(address);
  if (pubkey !== undefined) {
    writer.uint32(18).fork().uint32(10).string(pubkey.typeUrl).uint32(18).bytes(pubkey.value).ldelim();
  }
  return writer.uint32(24).uint64(accountNumber).uint32(32).uint64(sequence).finish();
}

test("the account parser reads wrapped accounts and an account with no key yet", () => {
  const evmKey = fromBase64(accounts[0].pubkey_base64);
  const base = baseAccountBytes({ address: accounts[0].address, pubkey: pubkeyAny("ethsecp256k1", evmKey), accountNumber: 5n, sequence: 9n });
  const wrapped = (field, inner) => new BinaryWriter().uint32((field << 3) | 2).bytes(inner).finish();

  const eth = meAccountParser({ typeUrl: "/ethermint.types.v1.EthAccount", value: wrapped(1, base) });
  assert.equal(eth.pubkey.type, "os/PubKeyEthSecp256k1");
  assert.equal(eth.sequence, 9);

  const module = meAccountParser({ typeUrl: "/cosmos.auth.v1beta1.ModuleAccount", value: wrapped(1, base) });
  assert.equal(module.accountNumber, 5);

  const vesting = wrapped(1, base);
  for (const typeUrl of [
    "/cosmos.vesting.v1beta1.ContinuousVestingAccount",
    "/cosmos.vesting.v1beta1.DelayedVestingAccount",
    "/cosmos.vesting.v1beta1.PeriodicVestingAccount",
    "/cosmos.vesting.v1beta1.PermanentLockedAccount",
  ]) {
    assert.equal(meAccountParser({ typeUrl, value: wrapped(1, vesting) }).address, accounts[0].address, typeUrl);
  }
  assert.equal(meAccountParser({ typeUrl: "/cosmos.vesting.v1beta1.BaseVestingAccount", value: vesting }).sequence, 9);

  const keyless = meAccountParser({
    typeUrl: "/cosmos.auth.v1beta1.BaseAccount",
    value: baseAccountBytes({ address: accounts[0].address, accountNumber: 1n, sequence: 0n }),
  });
  assert.equal(keyless.pubkey, null);
  assert.equal(accountKeyKind(keyless), undefined);

  assert.throws(() => meAccountParser({ typeUrl: "/some.other.Account", value: new Uint8Array() }), /not one ME uses/);
  assert.throws(() => meAccountParser({ typeUrl: "/cosmos.auth.v1beta1.ModuleAccount", value: new Uint8Array() }), /no base account/);
  assert.throws(() => meAccountParser({ typeUrl: "/ethermint.types.v1.EthAccount", value: new Uint8Array() }), /no base account/);
  const huge = baseAccountBytes({ address: accounts[0].address, accountNumber: 2n ** 60n, sequence: 0n });
  assert.throws(() => meAccountParser({ typeUrl: "/cosmos.auth.v1beta1.BaseAccount", value: huge }), /2\^53/);
});

test("decodeAccountPubkey reads every key type ME accounts carry", () => {
  const key = fromHex("0279be667ef9dcbbac55a06295ce870b07029bfcdb2dce28d959f2815b16f81798");
  assert.equal(decodeAccountPubkey(undefined), null);
  assert.equal(decodeAccountPubkey({ typeUrl: "", value: new Uint8Array() }), null);
  assert.equal(decodeAccountPubkey(pubkeyAny("secp256k1", key)).type, "tendermint/PubKeySecp256k1");
  assert.equal(decodeAccountPubkey({ typeUrl: "/cosmos.evm.crypto.v1.ethsecp256k1.PubKey", value: pubkeyAny("secp256k1", key).value }).type, "os/PubKeyEthSecp256k1");
  const ed = { typeUrl: "/cosmos.crypto.ed25519.PubKey", value: Uint8Array.from([0x0a, 32, ...new Uint8Array(32).fill(7)]) };
  assert.equal(decodeAccountPubkey(ed).type, "tendermint/PubKeyEd25519");
  assert.equal(toBase64(fromBase64(decodeAccountPubkey(ed).value)).length, 44);
  assert.throws(() => decodeAccountPubkey({ typeUrl: PUBKEY_TYPE_URL.secp256k1, value: new Uint8Array() }), /no key field/);
  assert.throws(() => decodeAccountPubkey({ typeUrl: "/unknown.PubKey", value: new Uint8Array() }));
  // An unknown field before the key is skipped.
  const extra = Uint8Array.from([0x10, 0x01, 0x0a, 33, ...key]);
  assert.equal(decodeAccountPubkey({ typeUrl: PUBKEY_TYPE_URL.secp256k1, value: extra }).value, toBase64(key));
});
