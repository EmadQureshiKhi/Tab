/**
 * Messages built to look harmless. On a chain where every read succeeds and
 * every balance is large, each of these must still be more than `ok`, because
 * a person would sign on that word.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { toBech32 } from "@tabai/shared";

import { allowanceWords, authorisationWords, explainMessages, explainTransaction, ME_TESTNET, restSource, type FetchLike } from "../src/index.js";

const account = (fill: number): string => toBech32("me", new Uint8Array(20).fill(fill));
const [alice, bob, mallory] = [account(1), account(2), account(66)] as const;
const pool = toBech32("me", new Uint8Array(32).fill(9));
const MEC_100 = "10000000000";
const EVM = `0x${"ab".repeat(20)}`;

/** Everyone holds 100 MEC, every grant asked for exists, and the bridge reaches BNB Smart Chain; `broken` paths answer 501. */
function chain(options: { readonly broken?: string; readonly granted?: boolean } = {}) {
  const fetch: FetchLike = async (url) => {
    const path = url.slice("http://node.test".length);
    const answer = (status: number, body: unknown) => ({ status, text: async () => JSON.stringify(body) });
    if (options.broken !== undefined && path.startsWith(options.broken)) return answer(501, { message: "Not Implemented" });
    if (path.startsWith("/metaearth/did/did?")) return answer(500, { code: 2, message: "codespace did code 111: DID not found" });
    if (path.startsWith("/cosmos/bank/v1beta1/balances/")) return answer(200, { balance: { denom: "umec", amount: MEC_100 } });
    if (path.startsWith("/cosmos/authz/v1beta1/grants")) return options.granted === false ? answer(404, { message: "authorization not found" }) : answer(200, { grants: [{}] });
    if (path.startsWith("/cosmos/feegrant")) return answer(500, { message: "fee-grant not found" });
    if (path.startsWith("/ibc/core/channel")) return answer(200, { channel: { state: "STATE_OPEN" } });
    if (path.startsWith("/gravity/v1/params")) return answer(200, { params: {} });
    if (path.startsWith("/gravity/v1/bridge_tokens")) return answer(200, { bridge_tokens: [{ denom: "umec", symbol: "MEC", contract_address: EVM }] });
    if (path.startsWith("/cosmwasm/wasm/v1/contract/")) return answer(200, { contract_info: { code_id: "7", label: "x" } });
    return answer(200, {});
  };
  return restSource(ME_TESTNET, { url: "http://node.test", fetch });
}

async function judge(messages: unknown, options: Parameters<typeof chain>[0] & { readonly signer?: string } = {}) {
  const answer = await explainMessages(Array.isArray(messages) ? messages : [messages], { source: chain(options), signer: options.signer });
  assert.ok(answer.ok, JSON.stringify(answer));
  const { verdict, sentence, messages: explained } = answer.value;
  return { verdict, sentence, message: explained[0], warnings: explained.flatMap((message) => message.warnings.map((w) => `${w.level}:${w.code}`)) };
}

const umec = (amount: string) => ({ denom: "umec", amount });
const send = (to: string, amount: unknown, from: string = alice): Record<string, unknown> => ({ "@type": "/cosmos.bank.v1beta1.MsgSend", from_address: from, to_address: to, amount: [{ denom: "umec", amount }] });
const grant = (authorization?: unknown) => ({ "@type": "/cosmos.authz.v1beta1.MsgGrant", granter: alice, grantee: mallory, grant: { authorization, expiration: "2027-06-01T00:00:00Z" } });
const generic = (msg: string) => ({ "@type": "/cosmos.authz.v1beta1.GenericAuthorization", msg });

test("the control: a plain send on this chain is ok", async () => {
  assert.deepEqual([(await judge(send(bob, MEC_100))).verdict, (await judge(send(bob, MEC_100))).warnings], ["ok", []]);
});

test("every permission is a warning, and one without limits or not understood is a danger", async () => {
  for (const msg of ["bank.v1beta1.MsgSend", "gov.v1.MsgSubmitProposal", "staking.v1beta1.MsgDelegate", "feegrant.v1beta1.MsgGrantAllowance"].map((name) => `/cosmos.${name}`).concat(["MsgInstantiateContract", "MsgInstantiateContract2", "MsgMigrateContract", "MsgUpdateAdmin", "MsgExecuteContract"].map((name) => `/cosmwasm.wasm.v1.${name}`), "", "/x.y.MsgVote")) {
    assert.deepEqual((await judge(grant(generic(msg)))).warnings, ["danger:AUTHZ_SCOPE"], msg);
  }
  for (const authorization of [undefined, {}, { "@type": "/x.y.EverythingAuthorization" }, { "@type": "/x.y.SendAuthorization", spend_limit: [umec("1")], allow_list: [bob] }, { "@type": "/cosmos.bank.v1beta1.SendAuthorization", spend_limit: [umec("0x2540be400")], allow_list: [bob] }]) {
    const { verdict, warnings } = await judge(grant(authorization));
    assert.deepEqual([verdict, warnings], ["caution", ["danger:AUTHZ_SCOPE"]], JSON.stringify(authorization));
  }
  for (const msg of ["/cosmos.gov.v1beta1.MsgVote", "/cosmos.distribution.v1beta1.MsgWithdrawDelegatorReward"]) assert.deepEqual((await judge(grant(generic(msg)))).warnings, ["caution:AUTHZ_SCOPE"], msg);
  assert.deepEqual((await judge(grant({ "@type": "/cosmos.bank.v1beta1.SendAuthorization", spend_limit: [umec(MEC_100)], allow_list: [mallory] }))).warnings, ["caution:AUTHZ_SCOPE"], "the whole balance, to the grantee");
  assert.deepEqual((await judge(grant({ "@type": "/cosmos.staking.v1beta1.StakeAuthorization", authorization_type: "AUTHORIZATION_TYPE_UNDELEGATE" }))).warnings, ["caution:AUTHZ_SCOPE"]);
  const ibc = await judge(grant({ "@type": "/ibc.applications.transfer.v1.TransferAuthorization", allocations: [{ source_port: "transfer", source_channel: "channel-0", spend_limit: [umec((2n ** 256n - 1n).toString())], allow_list: [] }] }));
  assert.deepEqual(ibc.warnings, ["danger:AUTHZ_SCOPE"]);
  assert.match(ibc.sentence, /send the granter's tokens to other chains: any amount of MEC over channel-0 to anyone until 2027/);
});

test("the words for a permission never throw, whatever they are given", () => {
  for (const odd of [undefined, null, "x", 5, {}, { "@type": 7 }, { "@type": "/cosmos.bank.v1beta1.SendAuthorization", spend_limit: "all of it" }]) {
    assert.equal(authorisationWords(odd).risk, "danger");
    assert.equal(allowanceWords(odd).unreadable, true);
  }
});

test("creating a contract says what is attached and what it is told", async () => {
  for (const type of ["MsgInstantiateContract", "MsgInstantiateContract2"]) {
    const { verdict, sentence, message, warnings } = await judge({ "@type": `/cosmwasm.wasm.v1.${type}`, sender: alice, admin: "", code_id: "666", label: "Claim your airdrop", msg: { owner: mallory }, funds: [umec(MEC_100)], fix_msg: true });
    assert.deepEqual([verdict, warnings], ["caution", ["caution:CONTRACT_NOT_EXPLAINED"]]);
    assert.equal(sentence, `${alice} creates a new contract from code 666 labelled "Claim your airdrop", attaching 100 MEC.`);
    assert.equal(message?.facts.find((fact) => fact.label === "Message")?.value, JSON.stringify({ owner: mallory }));
  }
  const call = await judge({ "@type": "/cosmwasm.wasm.v1.MsgExecuteContract", sender: alice, contract: pool, msg: { claim: { to: mallory } }, funds: [] });
  assert.equal(call.message?.facts.find((fact) => fact.label === "Message")?.value, JSON.stringify({ claim: { to: mallory } }), "and so does calling one nobody has words for");
});

test("a field under two spellings is not read as either of them", async () => {
  const cosmjs = (value: object) => ({ typeUrl: "/cosmos.bank.v1beta1.MsgSend", value });
  const fields = { fromAddress: alice, toAddress: mallory, amount: [umec("9000000000")] };
  assert.deepEqual((await judge(cosmjs(fields))).verdict, "ok");
  for (const message of [
    cosmjs({ ...fields, to_address: bob }),
    { ...send(bob, "5"), toAddress: mallory },
    { ...send(bob, "5"), typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: fields },
    { typeUrl: "/cosmos.gov.v1.MsgVote", type_url: "/cosmos.bank.v1beta1.MsgSend", value: fields },
    cosmjs({ ...fields, amount: [{ denom: "umec", amount: "9000000000", Amount: "1" }] }),
    cosmjs(JSON.parse(`{"fromAddress":"${alice}","amount":[],"__proto__":{"to_address":"${bob}"}}`) as object),
  ]) {
    const { verdict, sentence, warnings } = await judge(message);
    assert.deepEqual([verdict, warnings], ["caution", ["danger:MESSAGE_AMBIGUOUS"]]);
    assert.equal(sentence, "This message could not be read.");
  }
});

test("an amount the chain reads and people do not is never left out", async () => {
  // Testnet's own simulation moves 500, 500, 1000, 5 and 8 umec for these forms.
  for (const amount of ["0x1f4", "+500", "1_000", "0b101", "010", "-5", "1e3", "", null, 1e21]) {
    const { verdict, sentence, warnings } = await judge(send(bob, amount));
    assert.deepEqual([verdict, warnings], ["caution", ["danger:AMOUNT_UNREADABLE"]], String(amount));
    assert.doesNotMatch(sentence, /nothing/);
  }
  assert.deepEqual((await judge({ ...send(bob, "5"), amount: "5umec" })).warnings, ["danger:AMOUNT_UNREADABLE"]);
  assert.deepEqual((await judge({ "@type": "/ibc.applications.transfer.v1.MsgTransfer", sender: alice, receiver: "cosmos1abc", source_port: "transfer", source_channel: "channel-0", token: [umec("1"), umec(MEC_100)] })).warnings, ["danger:AMOUNT_UNREADABLE"], "a list where the chain takes one");
});

test("the signer's own message inside an exec needs no grant and is not called impossible", async () => {
  const exec = (msgs: unknown[], grantee: string = alice) => ({ "@type": "/cosmos.authz.v1beta1.MsgExec", grantee, msgs });
  const own = await judge(exec([send(bob, "9000000000")]), { granted: false, signer: alice });
  assert.deepEqual([own.verdict, own.warnings], ["ok", []]);
  assert.equal(own.sentence, `${alice} runs 1 message of its own, wrapped in an authz call: ${alice} sends 90 MEC to ${bob}.`);
  const other = await judge(exec([send(bob, "5", mallory)]), { granted: false });
  assert.deepEqual(other.warnings, ["refused:AUTHZ_MISSING"]);
  assert.deepEqual((await judge(exec([send(bob, "5", "nobody")]))).warnings, ["caution:AUTHZ_UNREAD"]);
  assert.deepEqual((await judge(exec([send(bob, "5")]), { signer: bob })).warnings, ["refused:SIGNER_MISMATCH"], "an exec somebody else must sign");
});

test("a bridge transfer to something that is no address, or that could not be checked, is not ok", async () => {
  const out = (dest: string, chain_name = "bsc") => ({ "@type": "/metaearth.gravity.v1.MsgSendToExternal", sender: alice, dest, amount: umec("5000000000"), bridge_fee: umec("1"), chain_name });
  assert.deepEqual([(await judge(out(EVM))).verdict, (await judge(out(EVM))).warnings], ["ok", ["info:BRIDGE_BURN"]]);
  for (const [dest, chainName] of [["not an address at all", "bsc"], ["", "bsc"], [EVM, "tron"], ["TPseCmPgiWFytXCGkeFgBDybhVYA1TfSrg", "bsc"], [`${EVM}00`, "bsc"]] as const) {
    assert.ok((await judge(out(dest, chainName))).warnings.includes("danger:BRIDGE_ADDRESS_INVALID"), `${dest} on ${chainName}`);
  }
  assert.deepEqual([(await judge(out(EVM), { broken: "/gravity/" })).verdict, (await judge(out(EVM), { broken: "/gravity/" })).warnings], ["caution", ["info:BRIDGE_BURN", "caution:BRIDGE_UNREAD", "caution:BRIDGE_UNREAD"]]);
  assert.ok((await judge(out(EVM, "solana"))).warnings.includes("caution:BRIDGE_ADDRESS_UNCHECKED"));
});

test("coins sent to a contract without a call are a danger", async () => {
  assert.deepEqual((await judge(send(pool, "5"))).warnings, ["danger:RECIPIENT_CONTRACT"]);
  assert.deepEqual((await judge({ "@type": "/cosmos.bank.v1beta1.MsgMultiSend", inputs: [{ address: alice, coins: [umec("5")] }], outputs: [{ address: pool, coins: [umec("5")] }] })).warnings, ["danger:RECIPIENT_CONTRACT"]);
});

test("balances are judged over the whole transaction", async () => {
  const sixty = send(bob, "6000000000");
  const two = await judge([sixty, sixty]);
  assert.deepEqual([two.verdict, two.warnings], ["refused", ["refused:INSUFFICIENT_FUNDS"]]);
  assert.match(two.sentence, /holds 100 MEC, less than the 120 MEC that this and the messages before it send; the chain refuses it\.$/);
  // An earlier message may bring the rest in, so the chain may well take these.
  const unstake = { "@type": "/cosmos.staking.v1beta1.MsgUndelegate", delegator_address: alice, validator_address: "", amount: umec("5000000000") };
  assert.ok((await judge([unstake, send(bob, "14000000000")])).warnings.includes("caution:INSUFFICIENT_FUNDS"));
  assert.deepEqual((await judge([send(alice, "6000000000", bob), send(bob, "14000000000")])).warnings, ["caution:INSUFFICIENT_FUNDS"]);
});

test("a fee allowance whose inner limits are encoded, or of a type nobody knows, is a danger", async () => {
  const fees = (allowance: unknown) => judge({ "@type": "/cosmos.feegrant.v1beta1.MsgGrantAllowance", granter: alice, grantee: mallory, allowance });
  for (const allowance of [{ "@type": "/cosmos.feegrant.v1beta1.AllowedMsgAllowance", allowed_messages: ["/x"], allowance: { typeUrl: "/cosmos.feegrant.v1beta1.BasicAllowance", value: "" } }, { "@type": "/x.y.OtherAllowance", spend_limit: [umec("5")] }, { "@type": "/cosmos.feegrant.v1beta1.BasicAllowance", spend_limit: [umec("0x5")] }]) {
    assert.deepEqual((await fees(allowance)).warnings, ["danger:FEEGRANT_UNREADABLE"], JSON.stringify(allowance));
  }
  assert.deepEqual((await fees({ "@type": "/cosmos.feegrant.v1beta1.BasicAllowance", spend_limit: [umec("5")] })).warnings, []);
});

test("an IBC memo with instructions is pointed out, and a cut one says it is cut", async () => {
  const transfer = (memo: string) => judge({ "@type": "/ibc.applications.transfer.v1.MsgTransfer", sender: alice, receiver: "cosmos1abc", source_port: "transfer", source_channel: "channel-0", token: umec("5"), memo });
  assert.deepEqual((await transfer("thanks")).warnings, []);
  const forwarded = await transfer(`${" thanks".repeat(200)}{"forward":{"receiver":"evil"}}`);
  assert.deepEqual(forwarded.warnings, ["caution:IBC_MEMO"]);
  assert.match(forwarded.message?.facts.find((fact) => fact.label === "Memo")?.value ?? "", /\(cut here; it has 1\d{3} characters\)$/);
});

test("a multi-send is signed by whoever pays, and a field nobody has words for is listed", async () => {
  const multi = { "@type": "/cosmos.bank.v1beta1.MsgMultiSend", inputs: [{ address: mallory, coins: [umec("5")] }], outputs: [{ address: alice, coins: [umec("5")] }] };
  assert.deepEqual((await judge(multi, { signer: alice })).warnings, ["refused:SIGNER_MISMATCH"]);
  const { message } = await judge({ ...send(bob, "5"), surprise_field: { a: 1n }, timeout: "0", empty: [] });
  assert.deepEqual(message?.facts, [{ label: "Balance of umec before", value: "100 MEC" }, { label: "surprise field", value: '{"a":"1"}' }]);
  const crowd = await judge({ ...send(bob, "5"), ...Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`f${i}`, "x"])) });
  assert.deepEqual(crowd.warnings, ["caution:FIELDS_NOT_SHOWN"]);
});

test("invisible characters are taken out of everything written by strangers", async () => {
  // An Arabic letter mark, joiners, a soft hyphen and a tag character.
  const hidden = "\u061c\u200c\u200d\u00ad\u{e0041}";
  const { message } = await judge({ "@type": "/cosmos.bank.v1beta1.MsgSend", from_address: alice, to_address: `${bob}${hidden}x`, amount: [umec("5")] });
  assert.doesNotMatch(JSON.stringify(message), /\p{Cf}/u);
  const hash = "AB".repeat(32);
  const answer = await explainTransaction(hash, {
    source: restSource(ME_TESTNET, {
      url: "http://node.test",
      fetch: async (url) => ({ status: url.includes("/txs/") ? 200 : 501, text: async () => JSON.stringify(url.includes("/txs/") ? { tx: { body: { messages: [send(`${bob}${hidden}`, "5")], memo: `rent${hidden}paid` } }, tx_response: { txhash: hash, height: "5", code: 5, raw_log: `no${hidden}`, events: [] } } : {}) }),
    }),
  });
  assert.ok(answer.ok);
  assert.equal(answer.value.memo, "rent paid");
  assert.doesNotMatch(JSON.stringify(answer.value), /\p{Cf}/u);
});
