import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { fromBase64, toBase64 } from "@cosmjs/encoding";
import { AuthInfo } from "cosmjs-types/cosmos/tx/v1beta1/tx";

import { checkSignedExecute, executeMessage, meRegistry, readSignedTx, sameJson, signedPartsFromTxRaw } from "../dist/index.js";

// A real ME Pass answer (public on ME Network Mainnet as the fixture's hash).
const fixture = JSON.parse(readFileSync(new URL("./fixtures/mepass-signed.json", import.meta.url), "utf8"));
const txnData = JSON.parse(fixture.txnData);
const parts = {
  bodyBytes: fromBase64(txnData.body_bytes),
  authInfoBytes: fromBase64(txnData.auth_info_bytes),
  signatures: txnData.signatures.map((signature) => fromBase64(signature)),
};
const request = { sender: fixture.sender, contract: fixture.contract, msg: { whoami: {} }, funds: [] };

const value = (result) => {
  assert.ok(result.ok, result.ok ? "" : result.error.message);
  return result.value;
};

const bodyWith = (messages, memo = "") => meRegistry().encodeTxBody({ messages, memo });

test("the three parts ME Pass answers with assemble into the TxRaw that landed on Mainnet, hash and all", () => {
  const read = value(readSignedTx(parts));
  assert.equal(read.hash, fixture.hash);
  assert.equal(toBase64(read.txBytes), fixture.txRaw);
  assert.deepEqual(read.messages, [
    {
      typeUrl: "/cosmwasm.wasm.v1.MsgExecuteContract",
      sender: fixture.sender,
      contract: fixture.contract,
      // ME Pass reformats the msg it signs.
      msgText: '{\n  "whoami" : {\n\n  }\n}',
      msg: { whoami: {} },
      funds: [],
    },
  ]);
  assert.deepEqual(read.fee, { amount: [{ denom: "umec", amount: "10273" }], gasLimit: "500000", payer: "", granter: "" });
  assert.deepEqual(read.signer, { typeUrl: "/ethermint.crypto.v1.ethsecp256k1.PubKey", kind: "ethsecp256k1", address: fixture.sender, sequence: "2", signMode: "direct" });
  assert.equal(read.memo, "");
  assert.deepEqual(read.otherMessages, []);
  assert.deepEqual(read.extensionOptions, []);
});

test("a TxRaw given as bytes splits into the same three parts", () => {
  const split = value(signedPartsFromTxRaw(fromBase64(fixture.txRaw)));
  assert.equal(value(readSignedTx(split)).hash, fixture.hash);
  assert.equal(signedPartsFromTxRaw(new Uint8Array([0xff, 0xff, 0xff])).ok, false);
});

test("checkSignedExecute accepts exactly the call that was asked for, whatever the msg's whitespace or key order", () => {
  assert.equal(value(checkSignedExecute(parts, request)).hash, fixture.hash);
  assert.ok(sameJson({ a: 1, b: [1, { c: "x" }] }, { b: [1, { c: "x" }], a: 1 }));
  assert.ok(!sameJson({ a: 1 }, { a: 1, b: undefined }));
  assert.ok(!sameJson([1, 2], [2, 1]));
  assert.ok(!sameJson({ a: "1" }, { a: 1 }));
  assert.ok(!sameJson(null, {}));
});

test("checkSignedExecute refuses any difference from the call asked for, naming each one", () => {
  const refused = (result, ...words) => {
    assert.equal(result.ok, false);
    for (const word of words) assert.match(result.error.message, word);
    assert.equal(result.error.details.hash.length, 64);
  };
  refused(checkSignedExecute(parts, { ...request, contract: "me1yg603fzc5cfhw5qhudzfzqddlux6qx2eckmvfjr80fkzn8t2cjcssjep5z" }), /the contract is me1tqww/);
  refused(checkSignedExecute(parts, { ...request, sender: "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m" }), /the sender is me1gvtx/, /signing key belongs to me1gvtx/);
  refused(checkSignedExecute(parts, { ...request, msg: { whoami: { extra: 1 } } }), /the message is \{"whoami":\{\}\}, not/);
  // A message that cannot be written as JSON is a mismatch, never a throw.
  refused(checkSignedExecute(parts, { ...request, msg: { whoami: { amount: 1n } } }), /cannot be written as JSON/);
  refused(checkSignedExecute(parts, { ...request, funds: [{ denom: "umec", amount: "1" }] }), /the funds are none, not 1 umec/);
  refused(checkSignedExecute({ ...parts, signatures: [] }, request), /0 signatures/);
  refused(checkSignedExecute({ ...parts, signatures: [...parts.signatures, parts.signatures[0]] }, request), /2 signatures/);
  refused(checkSignedExecute({ ...parts, signatures: [parts.signatures[0].slice(0, 63)] }, request), /63 bytes, not 64/);

  // A body with a second call, or with a message that is not a contract call.
  const call = executeMessage(fixture.sender, fixture.contract, { whoami: {} }, []);
  refused(checkSignedExecute({ ...parts, bodyBytes: bodyWith([call, call]) }, request), /2 contract calls, not 1/);
  const send = { typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: { fromAddress: fixture.sender, toAddress: fixture.contract, amount: [{ denom: "umec", amount: "5" }] } };
  refused(checkSignedExecute({ ...parts, bodyBytes: bodyWith([call, send]) }, request), /messages that were not asked for \(\/cosmos\.bank\.v1beta1\.MsgSend\)/);
  // The same call re-made by Tab, compact JSON: accepted (only the signature would no longer verify on chain).
  assert.equal(checkSignedExecute({ ...parts, bodyBytes: bodyWith([call]) }, request).ok, true);
  // Not a body at all.
  assert.equal(checkSignedExecute({ ...parts, bodyBytes: new Uint8Array([0xff, 0x01]) }, request).ok, false);
});

test("funds compare by denom and amount, in any order", () => {
  const funds = [
    { denom: "umec", amount: "10" },
    { denom: "uusdt", amount: "3" },
  ];
  const call = executeMessage(fixture.sender, fixture.contract, { settle: {} }, funds);
  const body = bodyWith([call]);
  assert.equal(checkSignedExecute({ ...parts, bodyBytes: body }, { ...request, msg: { settle: {} }, funds: [funds[1], funds[0]] }).ok, true);
  assert.equal(checkSignedExecute({ ...parts, bodyBytes: body }, { ...request, msg: { settle: {} }, funds: [{ denom: "umec", amount: 10n }, { denom: "uusdt", amount: "3" }] }).ok, true);
  assert.equal(checkSignedExecute({ ...parts, bodyBytes: body }, { ...request, msg: { settle: {} }, funds: [funds[0]] }).ok, false);
});

test("checkSignedExecute refuses a fee far above what a contract call costs, or in another coin", () => {
  const { authInfoBytes } = parts;
  const withFee = (amount, denom = "umec") => {
    const info = AuthInfo.decode(authInfoBytes);
    info.fee.amount = [{ denom, amount }];
    return { ...parts, authInfoBytes: AuthInfo.encode(info).finish() };
  };
  assert.ok(checkSignedExecute(withFee("1000000"), request).ok, "0.01 MEC is the most");
  for (const [signed, why] of [[withFee("1000001"), /its fee is 1000001 umec, above/], [withFee("5", "uusdt"), /its fee is paid in uusdt/]]) {
    const refused = checkSignedExecute(signed, request);
    assert.equal(refused.ok, false);
    assert.match(refused.error.message, why);
  }
});

test("checkSignedExecute refuses a fee charged to someone else; a memo and a fee granter are the wallet's to choose and are reported", () => {
  const other = "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m";
  const withInfo = (edit) => {
    const info = AuthInfo.decode(parts.authInfoBytes);
    edit(info.fee);
    return { ...parts, authInfoBytes: AuthInfo.encode(info).finish() };
  };
  const charged = checkSignedExecute(withInfo((fee) => (fee.payer = other)), request);
  assert.equal(charged.ok, false);
  assert.match(charged.error.message, /its fee is charged to me1exwqf/);
  assert.equal(value(checkSignedExecute(withInfo((fee) => (fee.payer = request.sender)), request)).fee.payer, request.sender);
  assert.equal(value(checkSignedExecute(withInfo((fee) => (fee.granter = other)), request)).fee.granter, other);
  const noted = { ...parts, bodyBytes: bodyWith([executeMessage(request.sender, request.contract, request.msg, [])], "from a wallet") };
  assert.equal(value(checkSignedExecute(noted, request)).memo, "from a wallet");
});
