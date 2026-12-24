import assert from "node:assert/strict";
import test from "node:test";

import { keccak256, Secp256k1, Secp256k1Signature, sha256 } from "@cosmjs/crypto";
import { fromUtf8 } from "@cosmjs/encoding";
import { decodeTxRaw, makeSignBytes } from "@cosmjs/proto-signing";
import { ME_TESTNET } from "@tabai/shared";

import {
  executeMessage,
  isContractAddress,
  keySigner,
  MeKey,
  MeSigningClient,
  normaliseFunds,
  parseGasPrice,
  plainSendToContract,
  TabProbeContractClient,
  txHashOf,
  walletSigner,
} from "../dist/index.js";

const MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const PROBE = "me1gdp5xs6rgdp5xs6rgdp5xs6rgdp5xs6rgdp5xs6rgdp5xs6rgdps4d4xez";
const GRANTER = "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m";
const price = parseGasPrice("0.020000000000000000umec").value;

const keyOf = async (kind) => {
  const made = await MeKey.fromMnemonic(MNEMONIC, { kind });
  assert.ok(made.ok);
  return made.value;
};

/**
 * A stand-in for MeChainClient: an account, a simulation, a node that answers
 * broadcasts by a script, and a block store found by hash.
 */
function fakeChain({ sequence = 4, gas = 165_270n, gasPrice = price, broadcast = [], simulateError, missingAccount = false } = {}) {
  const sent = [];
  const simulated = [];
  const blocks = new Map();
  const script = [...broadcast];
  const chain = {
    config: { network: ME_TESTNET, rpcUrl: "https://rpc.example", restUrl: "https://rest.example" },
    sent,
    simulated,
    blocks,
    getAccount: async (address) => ({ ok: true, value: missingAccount ? null : { address, pubkey: null, accountNumber: 42, sequence } }),
    simulate: async (bytes) => {
      simulated.push(decodeTxRaw(bytes));
      return simulateError === undefined ? { ok: true, value: gas } : { ok: false, error: simulateError };
    },
    minGasPrice: async () => gasPrice,
    queryContractSmart: async (contract, msg) => ({ contract, msg }),
    comet: {
      broadcastTxSync: async ({ tx }) => {
        sent.push(tx);
        const step = script.shift() ?? "include";
        const hash = txHashOf(tx);
        if (step === "throw") throw new Error("socket hang up");
        if (step === "known") throw new Error('{"code":-32603,"message":"Internal error","data":"tx already exists in cache"}');
        if (step === "throw-include") {
          blocks.set(hash, { code: 0 });
          throw new Error("socket hang up");
        }
        if (typeof step === "object") return { code: step.code, codespace: step.codespace, log: step.log, hash: new Uint8Array() };
        if (step === "fail-in-block") blocks.set(hash, { code: 5, codespace: "wasm", log: "failed to execute message; message index: 0: nope: execute wasm contract failed" });
        else if (step === "include") blocks.set(hash, { code: 0 });
        return { code: 0, hash: new Uint8Array() };
      },
    },
    getTx: async (hash) => {
      const found = blocks.get(hash);
      if (found === undefined) return { ok: true, value: null };
      return {
        ok: true,
        value: { hash, height: 100, code: found.code, codespace: found.codespace ?? "", log: found.log ?? "", gasWanted: 1n, gasUsed: 1n, events: [], tx: new Uint8Array() },
      };
    },
  };
  return chain;
}

const fast = { pollIntervalMs: 1, pollTimeoutMs: 30, sequenceRetryDelayMs: 1 };

for (const kind of ["secp256k1", "ethsecp256k1"]) {
  test(`a ${kind} transaction carries ME's key type, the floor fee, and a signature over the right digest`, async () => {
    const key = await keyOf(kind);
    const chain = fakeChain();
    const client = new MeSigningClient(chain, keySigner(key), fast);
    const hashes = [];
    const result = await client.executeContract(PROBE, { whoami: {} }, [], { onHash: (hash) => hashes.push(hash) });
    assert.ok(result.ok, result.ok ? "" : result.error.message);
    assert.equal(chain.sent.length, 1, "broadcast exactly once");
    assert.equal(result.value.hash, txHashOf(chain.sent[0]));
    assert.deepEqual(hashes, [result.value.hash]);
    assert.equal(result.value.signer, key.address);

    const tx = decodeTxRaw(chain.sent[0]);
    const signer = tx.authInfo.signerInfos[0];
    assert.equal(signer.publicKey.typeUrl, kind === "secp256k1" ? "/cosmos.crypto.secp256k1.PubKey" : "/ethermint.crypto.v1.ethsecp256k1.PubKey");
    assert.equal(signer.sequence, 4n);
    assert.deepEqual(tx.authInfo.fee.amount, [{ denom: "umec", amount: "10000" }]);
    assert.equal(tx.authInfo.fee.gasLimit, 214_851n);
    assert.equal(tx.authInfo.fee.granter, "");
    assert.equal(tx.body.messages[0].typeUrl, "/cosmwasm.wasm.v1.MsgExecuteContract");

    const signBytes = makeSignBytes({
      bodyBytes: txBodyBytes(chain.sent[0]),
      authInfoBytes: txAuthBytes(chain.sent[0]),
      chainId: "mechain_400-1",
      accountNumber: 42n,
    });
    const digest = kind === "secp256k1" ? sha256(signBytes) : keccak256(signBytes);
    assert.ok(Secp256k1.verifySignature(Secp256k1Signature.fromFixedLength(tx.signatures[0]), digest, key.pubkey));

    const simulation = chain.simulated[0];
    assert.equal(simulation.authInfo.signerInfos[0].publicKey.typeUrl, signer.publicKey.typeUrl);
    assert.equal(simulation.signatures[0].length, 0);
  });
}

/** Field 1 and 2 of TxRaw, read back without a protobuf library. */
function rawField(bytes, wanted) {
  let at = 0;
  while (at < bytes.length) {
    const tag = bytes[at++];
    let length = 0;
    let shift = 0;
    for (;;) {
      const b = bytes[at++];
      length |= (b & 0x7f) << shift;
      if ((b & 0x80) === 0) break;
      shift += 7;
    }
    if (tag >>> 3 === wanted) return bytes.slice(at, at + length);
    at += length;
  }
  throw new Error(`no field ${wanted}`);
}
const txBodyBytes = (bytes) => rawField(bytes, 1);
const txAuthBytes = (bytes) => rawField(bytes, 2);

test("a fee granter is carried in simulation and in the signed fee; null opts out of the default", async () => {
  const key = await keyOf("ethsecp256k1");
  const chain = fakeChain();
  const client = new MeSigningClient(chain, keySigner(key), { ...fast, feeGranter: GRANTER });
  assert.ok((await client.executeContract(PROBE, { whoami: {} })).ok);
  assert.equal(decodeTxRaw(chain.sent[0]).authInfo.fee.granter, GRANTER);
  assert.equal(chain.simulated[0].authInfo.fee.granter, GRANTER);
  assert.ok((await client.executeContract(PROBE, { whoami: {} }, [], { feeGranter: null })).ok);
  assert.equal(decodeTxRaw(chain.sent[1]).authInfo.fee.granter, "");
  assert.equal((await client.executeContract(PROBE, { whoami: {} }, [], { feeGranter: "me1nope" })).error.code, "INVALID_INPUT");
});

test("a CheckTx sequence mismatch is retried after reading the sequence again, at most twice", async () => {
  const key = await keyOf("secp256k1");
  const mismatch = { code: 32, codespace: "sdk", log: "account sequence mismatch, expected 5, got 4: incorrect account sequence" };
  const chain = fakeChain({ broadcast: [mismatch, "include"] });
  const result = await new MeSigningClient(chain, keySigner(key), fast).executeContract(PROBE, { whoami: {} });
  assert.ok(result.ok);
  assert.equal(chain.sent.length, 2);

  const stuck = fakeChain({ broadcast: [mismatch, mismatch, mismatch, mismatch] });
  const failed = await new MeSigningClient(stuck, keySigner(key), fast).executeContract(PROBE, { whoami: {} });
  assert.equal(failed.error.code, "SEQUENCE_MISMATCH");
  assert.equal(stuck.sent.length, 3);

  // A wallet signer is never asked to sign again on its own: the person sees one prompt.
  let prompts = 0;
  const inner = key.offlineSigner();
  const wallet = await walletSigner({
    getAccounts: inner.getAccounts,
    signDirect: async (...args) => {
      prompts += 1;
      return inner.signDirect(...args);
    },
  });
  const once = fakeChain({ broadcast: [mismatch, "include"] });
  const walletResult = await new MeSigningClient(once, wallet.value, fast).executeContract(PROBE, { whoami: {} });
  assert.equal(walletResult.error.code, "SEQUENCE_MISMATCH");
  assert.equal(prompts, 1);
  assert.equal(once.sent.length, 1);
});

test("onHash is awaited with the hash and sequence before anything is broadcast, and its failure stops the send", async () => {
  const key = await keyOf("secp256k1");
  const chain = fakeChain({ sequence: 7 });
  const client = new MeSigningClient(chain, keySigner(key), fast);
  const seen = [];
  const result = await client.executeContract(PROBE, { whoami: {} }, [], {
    onHash: async (hash, sequence) => {
      await new Promise((resolve) => setTimeout(resolve, 5));
      seen.push([hash, sequence, chain.sent.length]);
    },
  });
  assert.ok(result.ok);
  assert.deepEqual(seen, [[result.value.hash, 7, 0]], "the record is written before the broadcast");

  for (const onHash of [() => { throw new Error("disk full"); }, async () => { throw new Error("disk full"); }]) {
    const refused = await client.executeContract(PROBE, { whoami: {} }, [], { memo: "another", onHash });
    assert.equal(refused.error.code, "HASH_NOT_RECORDED");
    assert.match(refused.error.message, /nothing was sent.*disk full/);
  }
  assert.equal(chain.sent.length, 1, "neither refused send reached the node");
  assert.ok((await client.executeContract(PROBE, { whoami: {} }, [], { memo: "another" })).ok, "and it does not count as sent");
});

test("atSequence signs at that sequence or not at all, and is never tried again at a later one", async () => {
  const key = await keyOf("secp256k1");
  const chain = fakeChain({ sequence: 9 });
  const client = new MeSigningClient(chain, keySigner(key), fast);
  const moved = await client.executeContract(PROBE, { whoami: {} }, [], { atSequence: 8 });
  assert.equal(moved.error.code, "SEQUENCE_MISMATCH");
  assert.deepEqual(moved.error.details, { stage: "sign", expected: 8, sequence: 9 });
  assert.equal(chain.sent.length, 0);
  assert.equal(chain.simulated.length, 0);

  assert.ok((await client.executeContract(PROBE, { whoami: {} }, [], { atSequence: 9 })).ok);
  assert.equal(decodeTxRaw(chain.sent[0]).authInfo.signerInfos[0].sequence, 9n);

  const mismatch = { code: 32, codespace: "sdk", log: "account sequence mismatch, expected 10, got 9: incorrect account sequence" };
  const busy = fakeChain({ sequence: 9, broadcast: [mismatch, "include"] });
  const held = await new MeSigningClient(busy, keySigner(key), fast).executeContract(PROBE, { whoami: {} }, [], { atSequence: 9 });
  assert.equal(held.error.code, "SEQUENCE_MISMATCH");
  assert.equal(held.error.details.stage, "check");
  assert.equal(busy.sent.length, 1, "the sequence retry would send a second transaction beside the one in the mempool");
});

test("any other CheckTx refusal is returned at once, classified", async () => {
  const key = await keyOf("secp256k1");
  const chain = fakeChain({ broadcast: [{ code: 13, codespace: "sdk", log: "fee must greater than or equal 10000umec: got 9999umec: insufficient fee" }] });
  const result = await new MeSigningClient(chain, keySigner(key), fast).executeContract(PROBE, { whoami: {} });
  assert.equal(result.error.code, "INSUFFICIENT_FEE");
  assert.equal(result.error.details.stage, "check");
  assert.equal(chain.sent.length, 1);
});

test("a broadcast whose outcome is unknown is looked up by hash, never sent again", async () => {
  const key = await keyOf("secp256k1");
  const landed = fakeChain({ broadcast: ["throw-include"] });
  const found = await new MeSigningClient(landed, keySigner(key), fast).executeContract(PROBE, { whoami: {} });
  assert.ok(found.ok);
  assert.equal(landed.sent.length, 1);

  const lost = fakeChain({ broadcast: ["throw"] });
  const timeout = await new MeSigningClient(lost, keySigner(key), fast).executeContract(PROBE, { whoami: {} });
  assert.equal(timeout.error.code, "TX_TIMEOUT");
  assert.equal(timeout.error.details.broadcast, "unknown");
  assert.equal(timeout.error.details.txHash, txHashOf(lost.sent[0]));
  assert.equal(lost.sent.length, 1);
});

test("accepted but never included is a timeout naming the hash", async () => {
  const key = await keyOf("secp256k1");
  const chain = fakeChain({ broadcast: ["accept-only"] });
  const result = await new MeSigningClient(chain, keySigner(key), fast).executeContract(PROBE, { whoami: {} });
  assert.equal(result.error.code, "TX_TIMEOUT");
  assert.equal(result.error.details.broadcast, "accepted");
  assert.equal(result.error.retryable, false);
});

test("a failure in a block is classified with the contract's message", async () => {
  const key = await keyOf("secp256k1");
  const chain = fakeChain({ broadcast: ["fail-in-block"] });
  const result = await new MeSigningClient(chain, keySigner(key), fast).executeContract(PROBE, { whoami: {} });
  assert.equal(result.error.code, "CONTRACT_ERROR");
  assert.equal(result.error.details.contractMessage, "nope");
  assert.equal(result.error.details.stage, "deliver");
});

test("a simulation failure stops before anything is signed or sent", async () => {
  const key = await keyOf("secp256k1");
  const chain = fakeChain({ simulateError: { category: "CHAIN", code: "CONTRACT_ERROR", message: "refused", retryable: false } });
  const result = await new MeSigningClient(chain, keySigner(key), fast).executeContract(PROBE, { nope: {} });
  assert.equal(result.error.code, "CONTRACT_ERROR");
  assert.equal(chain.sent.length, 0);
});

test("a plain bank send to a contract is refused before anything is signed", async () => {
  const key = await keyOf("secp256k1");
  const chain = fakeChain();
  const client = new MeSigningClient(chain, keySigner(key), fast);
  const coins = [{ denom: "umec", amount: "1" }];
  assert.equal(isContractAddress(PROBE), true);
  assert.equal(isContractAddress(GRANTER), false);
  assert.equal(isContractAddress("not an address"), false);
  const toContract = { typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: { fromAddress: client.address, toAddress: PROBE, amount: coins } };
  const multi = {
    typeUrl: "/cosmos.bank.v1beta1.MsgMultiSend",
    value: { inputs: [{ address: client.address, coins }], outputs: [{ address: GRANTER, coins }, { address: PROBE, coins }] },
  };
  for (const message of [toContract, multi]) {
    assert.equal(plainSendToContract([message]), PROBE);
    const refused = await client.send([message]);
    assert.equal(refused.ok, false);
    assert.equal(refused.error.code, "INVALID_INPUT");
    assert.match(refused.error.message, /stranded/);
  }
  assert.equal(chain.simulated.length + chain.sent.length, 0, "nothing was simulated or sent");
  // A send to an account and a contract call with funds are fine.
  assert.equal(plainSendToContract([{ typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: { fromAddress: client.address, toAddress: GRANTER, amount: coins } }]), undefined);
  assert.equal(plainSendToContract([executeMessage(client.address, PROBE, { whoami: {} }, coins)]), undefined);
});

test("submit gives the hash as soon as the node takes the transaction, and says so when the node never answered", async () => {
  const key = await keyOf("secp256k1");
  // "accept": taken into the mempool, in no block yet; submit does not wait for one.
  const chain = fakeChain({ broadcast: ["accept", "throw", { code: 5, codespace: "sdk", log: "insufficient funds" }] });
  const client = new MeSigningClient(chain, keySigner(key), fast);
  const message = executeMessage(client.address, PROBE, { whoami: {} }, []);
  const early = [];
  const taken = await client.submit([message], { onHash: (hash) => early.push(hash) });
  assert.ok(taken.ok);
  assert.equal(taken.value.hash, txHashOf(chain.sent[0]));
  assert.equal(taken.value.unanswered, undefined);
  assert.equal(taken.value.fee.denom, "umec");
  assert.deepEqual(early, [taken.value.hash]);
  const silent = await client.submit([message], { memo: "two" });
  assert.ok(silent.ok);
  assert.equal(silent.value.unanswered, "socket hang up");
  const refused = await client.submit([message], { memo: "three" });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, "INSUFFICIENT_FUNDS");
  assert.equal(chain.sent.length, 3, "each was sent once");
});

test("the same call while the first is on its way is refused as already sent, and never answered as a second send", async () => {
  const key = await keyOf("secp256k1");
  const chain = fakeChain({ broadcast: ["accept", "accept", "accept", "accept"] });
  const client = new MeSigningClient(chain, keySigner(key), { ...fast, pollTimeoutMs: 60_000 });
  const pay = executeMessage(client.address, PROBE, { whoami: {} }, [{ denom: "umec", amount: "5" }]);
  const first = await client.submit([pay]);
  assert.ok(first.ok);
  const hashes = [];
  const second = await client.submit([pay], { onHash: (hash) => hashes.push(hash) });
  assert.equal(second.error.code, "ALREADY_SENT");
  assert.equal(second.error.category, "CONFLICT");
  assert.deepEqual(second.error.details, { txHash: first.value.hash });
  assert.deepEqual(hashes, [], "a transaction that is not sent is not announced");
  assert.equal(chain.sent.length, 1);
  assert.equal((await client.send([pay])).error.code, "ALREADY_SENT");

  // Two at once: one goes out, the other is refused, whatever the order.
  const both = await Promise.all([client.submit([pay], { memo: "b" }), client.submit([pay], { memo: "b" })]);
  assert.deepEqual(both.map((sent) => (sent.ok ? "sent" : sent.error.code)).sort(), ["ALREADY_SENT", "sent"]);
  assert.equal(chain.sent.length, 2);

  // One that is meant twice has a memo of its own; one that names its sequence is the same transaction by intent.
  assert.ok((await client.submit([pay], { memo: "again" })).ok);
  const same = await client.submit([pay], { atSequence: 4 });
  assert.equal(same.value.hash, first.value.hash);
  assert.equal(chain.sent.length, 4);
});

test("a transaction nobody saw in a block may be sent again, as the same transaction", async () => {
  const key = await keyOf("secp256k1");
  // The gateway and the keeper do this: the outcome of the first is unknown, so the same call goes out again.
  for (const lost of ["accept", "throw"]) {
    const chain = fakeChain({ broadcast: [lost, "include"] });
    const client = new MeSigningClient(chain, keySigner(key), fast);
    const timedOut = await client.executeContract(PROBE, { whoami: {} });
    assert.equal(timedOut.error.code, "TX_TIMEOUT");
    const again = await client.executeContract(PROBE, { whoami: {} });
    assert.ok(again.ok, again.ok ? "" : again.error.message);
    assert.equal(again.value.hash, timedOut.error.details.txHash);
    assert.deepEqual(chain.sent[0], chain.sent[1]);
  }
  // One given to the network and never looked for is let go after the same time.
  const chain = fakeChain({ broadcast: ["accept", "known"] });
  const client = new MeSigningClient(chain, keySigner(key), fast);
  const message = executeMessage(client.address, PROBE, { whoami: {} }, []);
  assert.ok((await client.submit([message])).ok);
  await new Promise((resolve) => setTimeout(resolve, fast.pollTimeoutMs + 10));
  const known = await client.submit([message]);
  assert.ok(known.ok);
  assert.equal(known.value.repeat, true, "the node still had it, and says so");
  // A refusal sent nothing, so the same call may follow at once.
  const broke = fakeChain({ broadcast: [{ code: 5, codespace: "sdk", log: "insufficient funds" }, "accept"] });
  const payer = new MeSigningClient(broke, keySigner(key), { ...fast, pollTimeoutMs: 60_000 });
  assert.equal((await payer.submit([message])).error.code, "INSUFFICIENT_FUNDS");
  assert.ok((await payer.submit([message])).ok);
});

test("a fee above the ceiling is refused before anything is signed, whichever of the node's figures makes it", async () => {
  const key = await keyOf("secp256k1");
  let signatures = 0;
  const signer = { ...keySigner(key), signDirect: (...args) => ((signatures += 1), keySigner(key).signDirect(...args)) };
  const run = (chain, options) => new MeSigningClient(chain, signer, fast).executeContract(PROBE, { whoami: {} }, [], options);
  const greedy = () => fakeChain({ gasPrice: parseGasPrice("60000.0umec").value });

  for (const chain of [greedy(), fakeChain({ gas: 700_000_000n })]) {
    const refused = await run(chain);
    assert.equal(refused.error.code, "FEE_TOO_HIGH");
    assert.match(refused.error.message, /nothing was signed/);
    assert.equal(refused.error.details.maxFee, "1000000");
    assert.equal(chain.sent.length, 0);
  }
  assert.equal(signatures, 0);

  // 0.01 MEC to the unit is still paid: 38,461,538 gas with the 30 percent added, at 0.02 umec.
  const atCeiling = fakeChain({ gas: 38_461_538n });
  const paid = await run(atCeiling);
  assert.ok(paid.ok, paid.ok ? "" : paid.error.message);
  assert.equal(paid.value.fee.amount, 1_000_000n);
  assert.equal((await run(fakeChain({ gas: 38_461_577n }))).error.code, "FEE_TOO_HIGH");

  // A caller's own ceiling replaces it, in both directions, and one that is no bigint is refused, not ignored.
  assert.ok((await run(fakeChain({ gas: 100_000_000n }), { maxFee: 2_600_000n })).ok);
  assert.equal((await run(fakeChain({ gas: 100_000_000n }), { maxFee: 2_599_999n })).error.code, "FEE_TOO_HIGH");
  for (const maxFee of [NaN, "lots", 2_600_000]) assert.equal((await run(greedy(), { maxFee })).error.code, "INVALID_INPUT", String(maxFee));
  assert.equal((await run(fakeChain(), { maxFee: 9_999n })).error.code, "FEE_TOO_HIGH");
  // A fixed fee is the caller's own figure: the node has no say in it.
  const fixed = greedy();
  assert.ok((await run(fixed, { fee: { amount: [{ denom: "umec", amount: "5000000" }], gas: "300000" } })).ok);
  assert.deepEqual(decodeTxRaw(fixed.sent[0]).authInfo.fee.amount, [{ denom: "umec", amount: "5000000" }]);
});

test("an unfunded signer is told to fund its account", async () => {
  const key = await keyOf("secp256k1");
  const result = await new MeSigningClient(fakeChain({ missingAccount: true }), keySigner(key), fast).executeContract(PROBE, { whoami: {} });
  assert.equal(result.error.code, "ACCOUNT_NOT_FOUND");
  assert.equal(result.error.category, "NOT_FOUND");
});

test("a fixed fee skips simulation but never the floor", async () => {
  const key = await keyOf("secp256k1");
  const chain = fakeChain();
  const client = new MeSigningClient(chain, keySigner(key), fast);
  const fixed = await client.executeContract(PROBE, { whoami: {} }, [], { fee: { amount: [{ denom: "umec", amount: "12000" }], gas: "300000" } });
  assert.ok(fixed.ok);
  assert.equal(chain.simulated.length, 0);
  assert.equal(decodeTxRaw(chain.sent[0]).authInfo.fee.gasLimit, 300_000n);
  for (const fee of [
    { amount: [{ denom: "umec", amount: "9999" }], gas: "300000" },
    { amount: [{ denom: "uusdt", amount: "20000" }], gas: "300000" },
    { amount: [], gas: "300000" },
    { amount: [{ denom: "umec", amount: "20000" }], gas: "0" },
    // A gas limit beyond any block is a mistake, not a transaction.
    { amount: [{ denom: "umec", amount: "20000" }], gas: "1000000001" },
  ]) {
    assert.equal((await client.executeContract(PROBE, { whoami: {} }, [], { fee })).error.code, "INVALID_INPUT", JSON.stringify(fee));
  }
});

test("funds are checked and sorted; a bad contract address is refused", async () => {
  assert.deepEqual(normaliseFunds([{ denom: "uusdt", amount: 5n }, { denom: "umec", amount: "7" }]).value, [
    { denom: "umec", amount: "7" },
    { denom: "uusdt", amount: "5" },
  ]);
  assert.equal(normaliseFunds([{ denom: "umec", amount: "0" }]).ok, false);
  assert.equal(normaliseFunds([{ denom: "umec", amount: "1" }, { denom: "umec", amount: "2" }]).ok, false);
  assert.equal(normaliseFunds([{ denom: "u", amount: "1" }]).ok, false);
  assert.deepEqual(normaliseFunds(undefined).value, []);
  const client = new MeSigningClient(fakeChain(), keySigner(await keyOf("secp256k1")), fast);
  assert.equal((await client.executeContract("nope", {})).error.code, "INVALID_INPUT");
  assert.equal((await client.executeContract(PROBE, {}, [{ denom: "umec", amount: "-1" }])).error.code, "INVALID_INPUT");
  assert.equal((await client.send([])).error.code, "INVALID_INPUT");
  const message = executeMessage(client.address, PROBE, { whoami: {} }, []);
  assert.equal(fromUtf8(message.value.msg), '{"whoami":{}}');
});

test("the generated clients execute through the pipeline and throw a ChainError on failure", async () => {
  const key = await keyOf("secp256k1");
  const chain = fakeChain({ broadcast: ["include", "fail-in-block"] });
  const client = new MeSigningClient(chain, keySigner(key), fast);
  const probe = new TabProbeContractClient(client, key.address, PROBE);
  const outcome = await probe.whoami();
  assert.equal(outcome.code, 0);
  const body = decodeTxRaw(chain.sent[0]).body.messages[0];
  assert.equal(body.typeUrl, "/cosmwasm.wasm.v1.MsgExecuteContract");
  await assert.rejects(probe.whoami(1.5), (error) => error.name === "ChainError" && error.tabError.code === "CONTRACT_ERROR");
  await assert.rejects(new TabProbeContractClient(client, "me1someoneelse", PROBE).whoami(), (error) => error.tabError.code === "INVALID_INPUT");
  assert.deepEqual(await probe.whois({ address: GRANTER }), { contract: PROBE, msg: { whois: { address: GRANTER } } });
});

test("simulate reports the gas of a message set", async () => {
  const key = await keyOf("ethsecp256k1");
  const chain = fakeChain({ gas: 1234n });
  const client = new MeSigningClient(chain, keySigner(key), fast);
  const gas = await client.simulate([executeMessage(key.address, PROBE, { whoami: {} }, [])], "", GRANTER);
  assert.equal(gas.value, 1234n);
  assert.equal(chain.simulated[0].authInfo.fee.granter, GRANTER);
  assert.equal((await new MeSigningClient(fakeChain({ missingAccount: true }), keySigner(key)).simulate([])).ok, false);
});

/** A wallet that behaves like Keplr's direct signer: base64 signature, its own algo name. */
function walletOf(key, algo, overrides = {}) {
  const inner = key.offlineSigner();
  return {
    getAccounts: async () => [{ algo, address: key.address, pubkey: key.pubkey }],
    signDirect: inner.signDirect,
    ...overrides,
  };
}

test("a wallet signer (Keplr's eth-key-sign) is read by its algo and checked against its address", async () => {
  const evm = await keyOf("ethsecp256k1");
  const signer = await walletSigner(walletOf(evm, "ethsecp256k1"));
  assert.ok(signer.ok);
  assert.equal(signer.value.kind, "ethsecp256k1");
  const chain = fakeChain();
  assert.ok((await new MeSigningClient(chain, signer.value, fast).executeContract(PROBE, { whoami: {} })).ok);
  assert.equal(decodeTxRaw(chain.sent[0]).authInfo.signerInfos[0].publicKey.typeUrl, "/ethermint.crypto.v1.ethsecp256k1.PubKey");

  const wrongStyle = await walletSigner(walletOf(evm, "secp256k1"));
  assert.equal(wrongStyle.ok, false);
  assert.match(wrongStyle.error.message, /address style/);
  assert.equal((await walletSigner(walletOf(evm, "ed25519"))).ok, false);
  assert.equal((await walletSigner(walletOf(evm, "ethsecp256k1"), "me1other")).ok, false);
  assert.equal((await walletSigner({ getAccounts: async () => [] })).ok, false);
  assert.equal((await walletSigner({ getAccounts: async () => { throw new Error("locked"); } })).error.code, "SIGNER_FAILED");

  const rejecting = await walletSigner(walletOf(evm, "eth_secp256k1", { signDirect: async () => { throw new Error("Request rejected"); } }));
  const refused = await new MeSigningClient(fakeChain(), rejecting.value, fast).executeContract(PROBE, { whoami: {} });
  assert.equal(refused.error.code, "SIGNER_FAILED");
  assert.match(refused.error.message, /Request rejected/);

  const short = await walletSigner(
    walletOf(evm, "ethsecp256k1", {
      signDirect: async (_address, doc) => ({ signed: doc, signature: { pub_key: {}, signature: "AAAA" } }),
    }),
  );
  assert.equal((await new MeSigningClient(fakeChain(), short.value, fast).executeContract(PROBE, { whoami: {} })).error.code, "SIGNER_FAILED");
});

test("a fee guard sees the final fee and the sequence before signing, and its refusal stops the send with nothing signed or broadcast", async () => {
  const key = await keyOf("secp256k1");
  const chain = fakeChain({ sequence: 9 });
  const asked = [];
  const refusal = { category: "UNAVAILABLE", code: "FEE_BUDGET_EXHAUSTED", message: "spent", retryable: true };
  let allow = false;
  const client = new MeSigningClient(chain, keySigner(key), {
    ...fast,
    feeGuard: async (fee, sequence) => {
      asked.push({ amount: fee.amount, denom: fee.denom, gasLimit: fee.gasLimit, sequence });
      return allow ? { ok: true, value: undefined } : { ok: false, error: refusal };
    },
  });
  const refused = await client.executeContract(PROBE, { whoami: {} });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.code, "FEE_BUDGET_EXHAUSTED");
  assert.equal(chain.sent.length, 0, "nothing broadcast");
  assert.deepEqual(asked, [{ amount: 10_000n, denom: "umec", gasLimit: 214_851n, sequence: 9 }]);

  allow = true;
  const sent = await client.executeContract(PROBE, { whoami: {} });
  assert.ok(sent.ok);
  assert.equal(chain.sent.length, 1);
  // The fee the guard allowed is the fee the transaction carries.
  assert.deepEqual(decodeTxRaw(chain.sent[0]).authInfo.fee.amount, [{ denom: "umec", amount: String(asked[1].amount) }]);
});
