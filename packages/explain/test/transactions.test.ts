/**
 * Whole transactions and unsigned messages, against a chain made of canned
 * REST answers. What matters most is what happens at the edges: a message
 * that cannot be read, a node that is down, text written by a stranger, and a
 * message built to cause thousands of reads.
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { utf8Bytes } from "../src/bytes.js";
import { boundedSource, MAX_READS } from "../src/chain/source.js";
import {
  explainMessages,
  explainTransaction,
  HEIGHT_HEADER,
  ME_TESTNET,
  moduleAccountAddress,
  restSource,
  smartQuery,
  type ChainSource,
  type ContractExplainer,
  type FetchLike,
} from "../src/index.js";
import { TAB_DEPLOYMENTS, toBech32 } from "@tabai/shared";

import { assertListed, isListed } from "./listed-reads.js";

const account = (fill: number): string => toBech32("me", new Uint8Array(20).fill(fill));
const contractAt = (fill: number): string => toBech32("me", new Uint8Array(32).fill(fill));
const [alice, bob, carol] = [account(1), account(2), account(3)] as const;
const pool = contractAt(9);

/** Every path any test here asked for. */
const everAsked = new Set<string>();

type Answer = { readonly status?: number; readonly body: unknown };

/** What ME Network answers for an address with no ME ID. */
const NO_ME_ID: Answer = { status: 500, body: { code: 2, message: "codespace did code 111: DID not found" } };

/** A chain that knows `answers` by path, has no other ME ID, and says 501 to anything else. */
function chain(answers: Readonly<Record<string, Answer>> = {}): { source: ChainSource; asked: string[] } {
  const asked: string[] = [];
  const fetch: FetchLike = async (url) => {
    const path = url.slice("http://node.test".length);
    asked.push(path);
    everAsked.add(path);
    const answer = answers[path] ?? (path.startsWith("/metaearth/did/did?") ? NO_ME_ID : { status: 501, body: { message: "not known here" } });
    return { status: answer.status ?? 200, text: async () => JSON.stringify(answer.body) };
  };
  return { source: restSource(ME_TESTNET, { url: "http://node.test/", fetch }), asked };
}

const balance = (address: string, amount: string): Record<string, Answer> => ({ [`/cosmos/bank/v1beta1/balances/${address}/by_denom?denom=umec`]: { body: { balance: { denom: "umec", amount } } } });
const send = (from: string, to: string, amount = "5000000"): Record<string, unknown> => ({ "@type": "/cosmos.bank.v1beta1.MsgSend", from_address: from, to_address: to, amount: [{ denom: "umec", amount }] });
const meId = (address: string): Record<string, Answer> => ({
  [`/metaearth/did/did?address=${address}`]: { body: { info: { did: "2612000000001", address, status: "DID_STATUS_ACTIVE", kycLevel: "KYC_LEVEL_TWO", regionId: "ken", sub_account: "" } } },
});
const noMeId = (address: string): Record<string, Answer> => ({ [`/metaearth/did/did?address=${address}`]: NO_ME_ID });

async function only(message: unknown, options: Partial<Parameters<typeof explainMessages>[1]> = {}) {
  const answer = await explainMessages([message], { source: chain().source, ...options });
  assert.ok(answer.ok, JSON.stringify(answer));
  const [explained] = answer.value.messages;
  assert.ok(explained !== undefined);
  return { ...answer.value, message: explained, codes: explained.warnings.map((w) => w.code) };
}

test("a send that would work: one sentence, both people, and the verdict ok", async () => {
  const { source } = chain({ ...balance(alice, "9000000"), ...meId(bob), ...noMeId(alice) });
  const { verdict, sentence, people } = await only(send(alice, bob), { source, signer: alice });
  assert.equal(verdict, "ok");
  assert.equal(sentence, `${alice} sends 0.05 MEC to ${bob}.`);
  assert.deepEqual(people.map((p) => p.meId), [{ status: "none" }, { status: "active", did: "2612000000001", kycLevel: 2, region: "ken" }]);
});

test("refusals: too little balance, a module account, and somebody else's message", async () => {
  assert.deepEqual((await only(send(alice, bob), { source: chain(balance(alice, "1")).source })).codes, ["INSUFFICIENT_FUNDS"]);
  assert.ok((await only(send(alice, moduleAccountAddress("gov")))).codes.includes("RECIPIENT_MODULE_ACCOUNT"));
  const other = await only(send(alice, bob), { source: chain(balance(alice, "9000000")).source, signer: carol });
  assert.equal(other.verdict, "refused");
  assert.deepEqual(other.codes, ["SIGNER_MISMATCH"]);
});

test("a node that is down makes a caution, never an ok and never a refusal", async () => {
  const source = restSource(ME_TESTNET, { url: "http://node.test", fetch: () => Promise.reject(new Error("connect refused")) });
  const { verdict, codes, people } = await only(send(alice, bob), { source });
  assert.equal(verdict, "caution");
  assert.deepEqual(codes, ["BALANCE_UNREAD", "ME_ID_UNREAD"]);
  assert.ok(people.every((p) => p.meId?.status === "unread"));
  // The same for a node that answers, but with an error of its own.
  assert.deepEqual((await only(send(alice, bob))).codes, ["BALANCE_UNREAD"]);
  // Everything else is in order, and still an ME ID nobody could read is said.
  const silent = await only(send(alice, bob), { source: chain({ ...balance(alice, "9000000"), [`/metaearth/did/did?address=${bob}`]: { status: 501, body: { message: "busy" } } }).source });
  assert.deepEqual([silent.verdict, silent.codes, silent.message.warnings[0]?.message], ["caution", ["ME_ID_UNREAD"], `The ME ID of ${bob} could not be read.`]);
});

test("a permission taken back is checked on chain: there, not there, or not readable", async () => {
  const authz = { "@type": "/cosmos.authz.v1beta1.MsgRevoke", granter: alice, grantee: bob, msg_type_url: "/cosmos.bank.v1beta1.MsgSend" };
  const fees = { "@type": "/cosmos.feegrant.v1beta1.MsgRevokeAllowance", granter: alice, grantee: bob };
  const paths = { authz: `/cosmos/authz/v1beta1/grants?granter=${alice}&grantee=${bob}&msg_type_url=${encodeURIComponent("/cosmos.bank.v1beta1.MsgSend")}`, fees: `/cosmos/feegrant/v1beta1/allowance/${alice}/${bob}` };
  for (const [message, path, code] of [[authz, paths.authz, "AUTHZ"], [fees, paths.fees, "FEEGRANT"]] as const) {
    const judged = async (answers: Record<string, Answer>) => {
      const { verdict, codes } = await only(message, { source: chain(answers).source });
      return [verdict, codes];
    };
    assert.deepEqual(await judged({ [path]: { body: {} } }), ["ok", []]);
    assert.deepEqual(await judged({ [path]: { status: 404, body: { message: "authorization not found" } } }), ["refused", [`${code}_NOT_FOUND`]]);
    assert.deepEqual(await judged({}), ["caution", [`${code}_UNREAD`]]);
  }
});

test("cosmjs objects are read as they are: contract bytes, bigints and timestamps", async () => {
  const call = await only({ typeUrl: "/cosmwasm.wasm.v1.MsgExecuteContract", value: { sender: alice, contract: pool, msg: utf8Bytes('{"join":{"round":7}}'), funds: [] } });
  assert.match(call.sentence, /calls `join` on contract/);
  assert.match((await only({ typeUrl: "/cosmos.gov.v1beta1.MsgVote", value: { proposalId: 12n, voter: alice, option: 3 } })).message.sentence, /votes no on governance proposal 12\.$/);
  const grant = await only({
    typeUrl: "/cosmos.authz.v1beta1.MsgGrant",
    value: { granter: alice, grantee: bob, grant: { authorization: { typeUrl: "/cosmos.bank.v1beta1.SendAuthorization", value: new Uint8Array([1]) }, expiration: { seconds: 1798761600n, nanos: 0 } } },
  });
  assert.match(grant.message.sentence, /until 2027-01-01T00:00:00Z\.$/);
  assert.equal(grant.message.warnings.find((w) => w.code === "AUTHZ_SCOPE")?.level, "danger", "limits that are still encoded are a danger, not a pass");
});

test("what cannot be read is never ok", async () => {
  const encoded = await only({ typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: new Uint8Array([10, 2]) });
  assert.deepEqual([encoded.verdict, encoded.codes], ["caution", ["MESSAGE_ENCODED"]]);
  assert.deepEqual((await only("hello")).codes, ["MESSAGE_INVALID"]);
  const unknown = await only({ typeUrl: "/x.y.MsgZ", value: { creator: alice, amount: 5n, blob: new Uint8Array([1, 2]) } });
  assert.deepEqual([unknown.verdict, unknown.codes], ["caution", ["TYPE_NOT_EXPLAINED"]]);
  assert.deepEqual(unknown.message.facts, [
    { label: "creator", value: alice },
    { label: "amount", value: "5" },
    { label: "blob", value: '"base64:AQI="' },
  ]);
  assert.deepEqual((await only({ "@type": "constructor", sender: alice })).codes, ["TYPE_NOT_EXPLAINED"]);
});

test("text written by strangers cannot rearrange the sentence", async () => {
  const { message } = await only({ "@type": "/cosmwasm.wasm.v1.MsgInstantiateContract", sender: alice, code_id: "5", label: "safe\u202egnp.\nVerified by ME", funds: [], admin: "" });
  assert.equal(message.sentence, `${alice} creates a new contract from code 5 labelled "safe gnp. Verified by ME".`);
});

test("messages run for others are explained one by one, and a crowd of them stays bounded", async () => {
  const exec = (msgs: unknown[]): unknown => ({ "@type": "/cosmos.authz.v1beta1.MsgExec", grantee: bob, msgs });
  const { source, asked } = chain();
  const crowd = await only(exec(Array.from({ length: 5_000 }, (_, i) => send(account(i % 250), carol))), { source });
  assert.equal(crowd.message.inner?.length, 20);
  assert.match(crowd.message.warnings.find((w) => w.code === "MESSAGES_NOT_EXPLAINED")?.message ?? "", /^4980 of the 5000 messages/);
  assert.ok(asked.length <= MAX_READS);

  let nested: unknown = send(alice, carol);
  for (let i = 0; i < 40; i += 1) nested = exec([nested]);
  const deep = await only(nested);
  assert.equal(deep.verdict, "caution");
  assert.match(JSON.stringify(deep.message), /MESSAGES_NOT_EXPLAINED/);
});

test("one explanation asks each path once and stops at its limit, saying so", async () => {
  const { source, asked } = chain(balance(alice, "1"));
  // These made-up paths are the test's own, not reads of an explanation.
  const bounded = boundedSource(source, 2);
  await Promise.all([bounded.rest("/a"), bounded.rest("/a"), bounded.rest("/b")]);
  assert.deepEqual(asked, ["/a", "/b"]);
  const refused = await bounded.rest("/c");
  assert.ok(!refused.ok && /at most 2 chain reads/.test(refused.error.message));
});

test("a host gives its own contract words, and may ask the contract", async () => {
  const query = `/cosmwasm/wasm/v1/contract/${pool}/smart/${encodeURIComponent(btoa('{"round":{"id":7}}'))}`;
  const savings: ContractExplainer = {
    name: "Savings circle",
    async explain({ name, msg, query: ask }) {
      if (name !== "join") return undefined;
      const { round } = msg["join"] as { round: number };
      const answer = await ask({ round: { id: round } });
      return { sentence: `You join circle ${round}${answer.ok ? `, "${(answer.value as { title: string }).title}"` : ""}.`, recipients: [{ role: "Next to be paid", address: bob, amount: { denom: "umec", amount: "100000000" } }] };
    },
  };
  const options = { source: chain({ [query]: { body: { data: { title: "January" } } } }).source, contracts: { [pool]: savings } };
  const join = await only({ "@type": "/cosmwasm.wasm.v1.MsgExecuteContract", sender: alice, contract: pool, msg: { join: { round: 7 } }, funds: [] }, options);
  assert.equal(join.sentence, 'You join circle 7, "January".');
  assert.equal(join.verdict, "ok");
  assert.deepEqual(join.message.parties.map((p) => [p.role, p.amount]), [["Caller", null], ["Next to be paid", "1 MEC"]]);
  // A message it has no words for falls back to the plain, cautious description.
  assert.ok((await only({ "@type": "/cosmwasm.wasm.v1.MsgExecuteContract", sender: alice, contract: pool, msg: { drain: {} }, funds: [] }, options)).codes.includes("CONTRACT_NOT_EXPLAINED"));
  const broken: ContractExplainer = { name: "Broken", explain: () => { throw new Error("oops"); } };
  const failed = await only({ "@type": "/cosmwasm.wasm.v1.MsgExecuteContract", sender: alice, contract: pool, msg: { join: {} }, funds: [] }, { contracts: { [pool]: broken } });
  assert.deepEqual([failed.verdict, failed.codes], ["caution", ["EXPLAINER_FAILED"]]);
});

const HASH = "AB".repeat(32);
const txAt = (body: unknown, status = 200): Record<string, Answer> => ({ [`/cosmos/tx/v1beta1/txs/${HASH}`]: { status, body } });
type Events = readonly (readonly [type: string, attributes: Readonly<Record<string, string>>])[];
const ONE_SEND: Events = [["transfer", { sender: alice, recipient: bob, amount: "5000000umec" }]];
const landed = (code: number, messages: unknown[], events: Events = ONE_SEND): unknown => ({
  tx: { body: { messages, memo: "rent" }, auth_info: { fee: { amount: [{ denom: "umec", amount: "10000" }], payer: "", granter: carol } } },
  tx_response: {
    txhash: HASH, height: "6019510", code, gas_wanted: "200000", gas_used: "91000", timestamp: "2026-12-24T15:00:00Z", raw_log: code === 0 ? "" : "insufficient funds",
    events: events.map(([type, attributes]) => ({ type, attributes: Object.entries(attributes).map(([key, value]) => ({ key, value })) })),
  },
});

test("a transaction by hash: what ran, who was paid, the fee and its sponsor", async () => {
  const answer = await explainTransaction(`0x${HASH.toLowerCase()}`, { source: chain({ ...txAt(landed(0, [send(alice, bob)])), ...meId(bob) }).source });
  assert.ok(answer.ok);
  const { value } = answer;
  assert.equal(value.sentence, `This transaction succeeded at block 6019510: ${alice} sends 0.05 MEC to ${bob}.`);
  assert.deepEqual(value.transfers, [{ from: alice, to: bob, amount: "0.05 MEC" }]);
  assert.equal(value.memo, "rent");
  assert.equal(value.link, `https://www.explorer-testnet.me/en-US/transactions/${HASH}`);
  assert.deepEqual(value.messages[0]?.warnings, [], "a transaction in a block is described, not judged");
});

/** The answer for one send whose events are these. */
async function told(events: Events, code = 0) {
  const answer = await explainTransaction(HASH, { source: chain(txAt(landed(code, [send(alice, bob)], events))).source });
  assert.ok(answer.ok);
  return answer.value;
}

test("the fee: everyone it went to, under any role, and in words what the chain does not account for", async () => {
  const whole = { sender: carol, dev_operator: account(11), dev_operator_amount: "1000umec", kyc_region_owner: account(12), kyc_region_owner_amount: "2000umec", contract_creator: account(13), contract_creator_amount: "4000umec", global_dao_fee_pool: account(14), global_dao_fee_pool_amount: "3000umec" };
  const { fee } = await told([["fee_to_receivers", whole]]);
  assert.deepEqual([fee.amount, fee.payer, fee.granter, fee.unaccounted], ["0.0001 MEC", carol, carol, null]);
  assert.deepEqual(fee.split.map((s) => [s.to, s.role, s.amount]), [
    [account(11), "the chain developers' share", "0.00001 MEC"],
    [account(12), "the region's share", "0.00002 MEC"],
    [account(13), "the contract creator's share", "0.00004 MEC"],
    [account(14), "the global DAO fee pool", "0.00003 MEC"],
  ]);

  // A role the chain adds later is listed under its own name, never dropped.
  const later = await told([["fee_to_receivers", { sender: alice, block_proposer_owner: bob, block_proposer_owner_amount: "9000umec", street_lights: carol, street_lights_amount: "1000umec" }]]);
  assert.deepEqual([later.fee.split.map((s) => s.role), later.fee.unaccounted], [["the block proposer's share", "street lights (the chain's name for this share)"], null]);

  const { contract_creator: _, contract_creator_amount: __, ...short } = whole;
  assert.match((await told([["fee_to_receivers", short]])).fee.unaccounted ?? "", /^The shares add up to 0\.00006 MEC, not to the fee of 0\.0001 MEC/);

  const free = await told(ONE_SEND);
  assert.deepEqual([free.fee.amount, free.fee.payer, free.fee.split], ["0.0001 MEC", null, []]);
  assert.match(free.fee.unaccounted ?? "", /^The chain's events show nobody receiving this fee of 0\.0001 MEC\./);
  assert.match((await told([["fee_to_receivers", whole]], 5)).sentence, /took effect; only the fee was charged\.$/);
  assert.match((await told([], 5)).sentence, /none of its messages took effect\.$/);
});

test("transfers: the sender from the chain's own events, and no sender where they do not say", async () => {
  const many: Events = [
    ["coin_spent", { spender: alice, amount: "700umec" }],
    ["transfer", { recipient: bob, amount: "300umec" }],
    ["transfer", { recipient: carol, amount: "400umec" }],
    ["coin_spent", { spender: bob, amount: "5umec" }],
    ["transfer", { sender: bob, recipient: carol, amount: "5umec" }],
  ];
  assert.deepEqual((await told(many)).transfers.map((t) => [t.from, t.to]), [[alice, bob], [alice, carol], [bob, carol]]);
  // Two payers before one list of payments: who paid whom is not said, so it is left out.
  const mixed = await told([["coin_spent", { spender: alice, amount: "700umec" }], ["coin_spent", { spender: carol, amount: "300umec" }], ["transfer", { recipient: bob, amount: "1000umec" }]]);
  assert.deepEqual(mixed.transfers, [{ to: bob, amount: "0.00001 MEC" }]);
});

test("a call to Tab that is in a block names who made it; before signing it speaks to them", async () => {
  const call = { "@type": "/cosmwasm.wasm.v1.MsgExecuteContract", sender: alice, contract: pool, msg: { settle: { did: "2612000000001", service_id: "a.b", denom: "umec", through_seq: 2 } }, funds: [{ denom: "umec", amount: "200000" }] };
  const tab = { "tab-book": pool };
  const fee: Events = [["fee_to_receivers", { sender: carol, global_dao_fee_pool: bob, global_dao_fee_pool_amount: "10000umec" }]];
  const past = await explainTransaction(HASH, { source: chain(txAt(landed(0, [call], fee))).source, tab });
  assert.ok(past.ok);
  assert.equal(past.value.sentence, `This transaction succeeded at block 6019510: ${alice} pays 0.002 MEC toward the tab of ME ID 2612000000001 with a.b, through delivery 2.`);
  assert.doesNotMatch(JSON.stringify({ ...past.value, messages: past.value.messages.map(({ tab: sheet, ...rest }) => [rest, sheet?.status === "explained" && { ...sheet, canonical: null }]) }), /\byour?\b/i);
  const sheet = past.value.messages[0]?.tab;
  assert.deepEqual(sheet?.status === "explained" && sheet.fee, { payer: carol, sponsored: true, sentence: `The network fee was paid by ${carol}.` });
  assert.match((await only(call, { tab })).sentence, /^You pay 0\.002 MEC toward the tab/);
});

test("a call in a block is told from the chain as the block before left it, and one that follows another from its own fields", async () => {
  const names: Record<string, string> = { "6019509": "before", "6019510": "after", latest: "today" };
  const asked: string[] = [];
  const source = restSource(ME_TESTNET, {
    url: "http://node.test",
    fetch: async (url, { headers }) => {
      const path = url.slice("http://node.test".length);
      const height = headers[HEIGHT_HEADER] ?? "latest";
      if (path.includes("/smart/")) asked.push(height);
      const body = path.includes("/txs/") ? tx : path.includes("/smart/") ? { data: names[height] } : { message: "not known here" };
      return { status: path.includes("/metaearth/") ? 501 : 200, text: async () => JSON.stringify(body) };
    },
  });
  const circle: ContractExplainer = {
    name: "Savings circle",
    explain: async ({ query }) => {
      const state = await query({ state: {} });
      return { sentence: state.ok ? `Sees ${String(state.value)}.` : state.error.message };
    },
  };
  const join = { "@type": "/cosmwasm.wasm.v1.MsgExecuteContract", sender: alice, contract: pool, msg: { join: {} }, funds: [] };
  const exec = { "@type": "/cosmos.authz.v1beta1.MsgExec", grantee: alice, msgs: [join, join] };
  let tx: unknown;
  const sentences = async (code: number, messages: unknown[]) => {
    tx = landed(code, messages);
    const answer = await explainTransaction(HASH, { source, contracts: { [pool]: circle } });
    assert.ok(answer.ok);
    return answer.value.messages.flatMap((message) => message.inner ?? [message]).map((message) => message.sentence);
  };
  const unknown = "not read: an earlier message of the same transaction may have changed it";
  assert.deepEqual(await sentences(0, [join]), ["Sees before."]);
  assert.deepEqual(await sentences(5, [join, join]), ["Sees before.", unknown]);
  assert.deepEqual(await sentences(0, [exec]), ["Sees before.", unknown]);
  assert.deepEqual([...new Set(asked)], ["6019509"]);

  // Before signing there is no block yet: every message is judged on the latest state.
  const unsigned = await explainMessages([join, join], { source, contracts: { [pool]: circle } });
  assert.ok(unsigned.ok);
  assert.deepEqual(unsigned.value.messages.map((message) => message.sentence), ["Sees today.", "Sees today."]);
});

test("`tab` under a name that is not a contract, or with no address, is refused before anything is read", async () => {
  const { source, asked } = chain();
  const refused = async (tab: unknown) => {
    const options = { source, tab: tab as Record<string, string> };
    const [before, after] = [await explainMessages([send(alice, bob)], options), await explainTransaction(HASH, options)];
    assert.ok(!before.ok && !after.ok);
    assert.deepEqual(before.error, after.error);
    assert.equal(before.error.code, "TAB_INVALID");
    return before.error.message;
  };
  assert.equal(await refused({ book: pool }), 'tab has no contract called "book"; the names are "tab-book", "tab-registry", "tab-bond", "tab-rounds", "tab-vault"');
  assert.equal(await refused({ "tab-book": "me1..." }), `tab["tab-book"] must be the contract's me1 address`);
  assert.match(await refused(pool), /^tab must be an object/);
  assert.deepEqual(asked, []);
});

test("a failed transaction says nothing took effect; an absent one and a failed read are told apart", async () => {
  const failed = await explainTransaction(HASH, { source: chain(txAt(landed(5, [send(alice, bob)]))).source });
  assert.ok(failed.ok && failed.value.status === "failed" && /none of its messages took effect/.test(failed.value.sentence) && failed.value.error === "insufficient funds");
  const code = async (answers: Record<string, Answer>, hash = HASH) => {
    const answer = await explainTransaction(hash, { source: chain(answers).source });
    return answer.ok ? "ok" : answer.error.code;
  };
  assert.equal(await code(txAt({ code: 5, message: "tx not found" }, 404)), "TX_NOT_FOUND");
  assert.equal(await code({}), "CHAIN_READ_FAILED");
  assert.equal(await code(txAt({ surprise: true })), "CHAIN_READ_FAILED");
  const blockless = landed(0, [send(alice, bob)]) as { tx_response: object };
  assert.equal(await code(txAt({ ...blockless, tx_response: { ...blockless.tx_response, height: "0" } })), "CHAIN_READ_FAILED");
  // An answer with no result, or about another transaction, is never a success.
  const altered = (change: Record<string, unknown>) => {
    const body = landed(0, [send(alice, bob)]) as { tx_response: Record<string, unknown> };
    return code(txAt({ ...body, tx_response: { ...body.tx_response, ...change } }));
  };
  assert.equal(await altered({ txhash: HASH.toLowerCase() }), "ok");
  for (const change of [{ code: undefined }, { code: null }, { code: "0" }, { txhash: undefined }, { txhash: "CD".repeat(32) }]) assert.equal(await altered(change), "CHAIN_READ_FAILED", JSON.stringify(change));
  assert.equal(await code({}, "nope"), "HASH_INVALID");
});

test("the input is checked before anything is read", async () => {
  const { source, asked } = chain();
  const code = async (messages: unknown[], signer?: string) => {
    const answer = await explainMessages(messages, { source, signer });
    return answer.ok ? "ok" : answer.error.code;
  };
  assert.equal(await code([]), "MESSAGES_MISSING");
  assert.equal(await code(Array.from({ length: 21 }, () => send(alice, bob))), "TOO_MANY_MESSAGES");
  assert.equal(await code([send(alice, bob)], "me1nope"), "SIGNER_INVALID");
  assert.deepEqual(asked, []);
});

test("a query whose base64 would have a slash in it is asked for in the URL-safe form, the only one the node has a route for", async () => {
  const { source, asked } = chain();
  await smartQuery(source, pool, { a: "???" });
  await smartQuery(source, pool, { ab: "~~~" });
  assert.deepEqual(asked.map((path) => decodeURIComponent(path.split("/").at(-1) ?? "")), ["eyJhIjoiPz8_In0=", "eyJhYiI6In5-fiJ9"]);
});

test("Tab's own contracts are known without being named, and `tab: {}` knows none", async () => {
  const freeze = { "@type": "/cosmwasm.wasm.v1.MsgExecuteContract", sender: alice, contract: TAB_DEPLOYMENTS["mechain_400-1"].book, msg: { freeze: {} }, funds: [] };
  const known = await explainMessages([freeze], { source: chain().source });
  assert.ok(known.ok && known.value.messages[0]?.tab !== undefined, "it gets the sign sheet");
  const unknown = await explainMessages([freeze], { source: chain().source, tab: {} });
  assert.ok(unknown.ok && unknown.value.messages[0]?.tab === undefined);
});

test("every read made in these tests is on the list a proxy is given, and the list lets nothing else by", () => {
  assertListed(new Set([...everAsked].filter((path) => path.split("/").length > 2)), 15);
  for (const other of ["/cosmos/tx/v1beta1/txs", "/cosmos/tx/v1beta1/simulate", "/cosmos/bank/v1beta1/supply", `/cosmos/bank/v1beta1/balances/${alice}`, `/metaearth/did/did?address=${alice}&x=1`, `/cosmwasm/wasm/v1/contract/${pool}/state`, `/cosmwasm/wasm/v1/contract/${pool}/raw/YWJj`, `/x/cosmwasm/wasm/v1/contract/${pool}`]) {
    assert.equal(isListed(other), false, other);
  }
});
