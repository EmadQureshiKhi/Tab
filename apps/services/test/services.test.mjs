/**
 * Tab's paid services, called directly (no port). Chain answers come from
 * fixtures recorded read-only from testnet and mainnet (`test/fixtures`), or
 * from hand-written answers, or from the chain's stand-in for ME ID reads.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { chainConfig, MeKey } from "@tabai/chain";
import { FakeMeChain } from "@tabai/chain/testing";
import { allowanceWords, authorisationWords, EXPLAINED_TYPES, moduleAccountAddress } from "@trytabai/explain";

import { GATEWAY_TOKEN_HEADER } from "../dist/app.js";
import { deploymentsFor, recordedDeployment } from "../dist/deployments.js";
import { networkReads, REST_TIMEOUT_MS, RPC_TIMEOUT_MS } from "../dist/reads.js";
import { listedServices, serviceApps, serviceTools } from "../dist/services.js";
import { summarise, summaryClientFromEnv, SUMMARY_TIMEOUT_MS } from "../dist/summary.js";
import { mempoolHash } from "../dist/watch.js";

const MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const TESTNET_DEPLOYMENT = {
  "tab-book": "me1mmcu5h7zfg9e7ptzqh8hfvaphr95etlr07cfqjt8jattjpklfpts8wfccq",
  "tab-registry": "me1ux0xwdm4sfalv4437dvwezjjtrpsfftz8c2fpu8cjenjxq6yk3tqvzp0e0",
  "tab-bond": "me165mtzdh6j3p43dutrj24qhre6hyfaskctyal8n5zut652hfkudvq2n9n8j",
  "tab-rounds": "me1jpgttdy94c097zw7t6wvweagldueuajfall2x8dq08dcww4fkefs8494dw",
};
const NOW = Date.parse("2026-12-14T12:00:00Z");

/** A fetch that answers from `answers` (keyed by path and query) and records what was asked. */
function replay(answers) {
  const asked = [];
  const fetch = async (url) => {
    const key = url.replace(/^https?:\/\/[^/]+/, "");
    asked.push(key);
    // A tx_search is answered by the first entry whose "tx_search:<text>" key the decoded query contains.
    const search = key.startsWith("/tx_search?") ? decodeURIComponent(new URL(`http://x${key}`).searchParams.get("query") ?? "") : undefined;
    const searched = search === undefined ? undefined : Object.entries(answers).find(([name]) => name.startsWith("tx_search:") && search.includes(name.slice(10)))?.[1];
    const answer = answers[key] ?? searched ?? (search === undefined ? undefined : { status: 200, body: { jsonrpc: "2.0", id: -1, result: { txs: [], total_count: "0" } } });
    const status = answer?.status ?? 500;
    const body = answer?.body ?? { code: 2, message: `not recorded: ${key}` };
    return { status, text: async () => JSON.stringify(body) };
  };
  return { fetch, asked };
}

function toolsOver(answers, extra = {}) {
  const { fetch, asked } = replay(answers);
  const testnet = chainConfig("testnet", { fetch }).value;
  const mainnet = chainConfig("mainnet", { fetch }).value;
  const tools = serviceTools({ networks: networkReads(testnet, { mainnet, fetch }), deployments: { "mechain_400-1": TESTNET_DEPLOYMENT }, now: () => NOW, ...extra });
  return { tools, asked };
}

const fixture = (name) => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url), "utf8"));

async function callFixture(name, service, tool) {
  const recorded = fixture(name);
  const { tools } = toolsOver(recorded.answers);
  const answer = await tools[service][tool](recorded.request);
  assert.equal(answer.ok, true, JSON.stringify(answer.error));
  return answer.value;
}

const post = (app, tool, body, headers = {}) =>
  app.request(`http://svc.test/${tool}`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: typeof body === "string" ? body : JSON.stringify(body) });

test("the services file lists the four services, each tool priced there has a handler and every handler is priced", () => {
  const listed = listedServices();
  assert.equal(listed.ok, true);
  assert.deepEqual(
    listed.value.map((s) => [s.serviceId, s.port]),
    [
      ["tab.explain", 44011],
      ["tab.watch", 44012],
      ["tab.demo.c", 44013],
      ["tab.grants", 44015],
    ],
  );
  const file = JSON.parse(readFileSync(new URL("../services.json", import.meta.url), "utf8"));
  const { tools } = toolsOver({});
  for (const service of file.services) {
    assert.deepEqual(service.tools.map((t) => t.tool).sort(), Object.keys(tools[service.serviceId]).sort(), service.serviceId);
    assert.ok(!service.serviceId.startsWith("me."), "no id may look like an official Meta Earth service");
    for (const tool of service.tools) assert.match(tool.unitPrice, /^[1-9]\d*$/);
  }
});

test("explain.tx explains a mainnet bridge transfer: the burn, the fee split and the receiver on the other chain", async () => {
  const value = await callFixture("explain-tx-bridge-mainnet", "tab.explain", "explain.tx");
  assert.equal(value.status, "succeeded");
  assert.equal(value.network, "me-chain");
  const [message] = value.messages;
  assert.equal(message.kind, "bridge_out");
  assert.match(message.sentence, /bridges 10\.382165 USDT out of ME Network to 0x0A61BEd9c506EBf7fEA2e157113bf5ac3d67b200 on BNB Smart Chain, paying 0\.017834 USDT/);
  assert.deepEqual(
    value.fee.split.map((s) => s.role),
    ["the chain developers' share", "the region's share", "the global DAO fee pool"],
  );
  assert.ok(value.transfers.some((t) => t.amount === "10.399999 USDT"));
  const receiver = value.people.find((p) => p.address === "0x0A61BEd9c506EBf7fEA2e157113bf5ac3d67b200");
  assert.equal(receiver.meId.status, "not_a_person");
  assert.equal(value.aiSummary, null);
});

test("explain.tx explains a settlement with Tab's own sign sheet", async () => {
  const value = await callFixture("explain-tx-settle", "tab.explain", "explain.tx");
  const [message] = value.messages;
  assert.equal(message.kind, "contract_call");
  assert.equal(message.tab.status, "explained");
  assert.equal(message.tab.message, "settle");
  // A transaction already in a block is described, not judged against today's state.
  assert.deepEqual(message.warnings, []);
  assert.deepEqual(message.tab.warnings, []);
  // And it names who paid: whoever asks need not be the one who signed.
  assert.match(value.sentence, /^This transaction succeeded at block 5823275: me1u5m687jhwtzn7aul2frcayh9nesxnunpxe6ame pays 0\.01 MEC toward the tab/);
  // The whole fee is accounted for, the contract creator's part included, and every transfer has its sender.
  assert.deepEqual(value.fee.split.map((s) => s.amount), ["0.00001639 MEC", "0.00003278 MEC", "0.00006557 MEC", "0.00004917 MEC"]);
  assert.deepEqual([value.fee.amount, value.fee.unaccounted], ["0.00016391 MEC", null]);
  assert.ok(value.transfers.every((t) => t.from?.startsWith("me1")));
});

test("explain.tx on a hash that is not in a block is a typed not-found", async () => {
  const { tools } = toolsOver({ [`/cosmos/tx/v1beta1/txs/${"B".repeat(64)}`]: { status: 404, body: { code: 5, message: "tx not found" } } });
  const answer = await tools["tab.explain"]["explain.tx"]({ hash: "b".repeat(64) });
  assert.equal(answer.ok, false);
  assert.equal(answer.error.code, "TX_NOT_FOUND");
  assert.equal((await tools["tab.explain"]["explain.tx"]({ hash: "nope" })).error.code, "HASH_INVALID");
  assert.equal((await tools["tab.explain"]["explain.tx"]({ hash: "b".repeat(64), network: "devnet" })).error.code, "NETWORK_UNKNOWN");
});

test("explain.msgs predicts refusals: too little balance, a module account recipient, a closed proposal and a missing grant", async () => {
  const sender = (await MeKey.fromMnemonic(MNEMONIC, { index: 1 })).value.address;
  const friend = (await MeKey.fromMnemonic(MNEMONIC, { index: 2 })).value.address;
  const distribution = moduleAccountAddress("distribution");
  const did = (address, info) =>
    info === undefined
      ? { status: 500, body: { code: 2, message: "codespace did code 111: DID not found" } }
      : { status: 200, body: { info: { did: "2612000000001", address, status: "DID_STATUS_ACTIVE", kycLevel: "KYC_LEVEL_TWO", regionId: "ken", sub_account: "" } } };
  const answers = {
    [`/cosmos/bank/v1beta1/balances/${sender}/by_denom?denom=umec`]: { status: 200, body: { balance: { denom: "umec", amount: "100000" } } },
    [`/metaearth/did/did?address=${sender}`]: did(sender, true),
    [`/metaearth/did/did?address=${friend}`]: did(friend),
    [`/cosmos/authz/v1beta1/grants?granter=${friend}&grantee=${sender}&msg_type_url=%2Fcosmos.bank.v1beta1.MsgSend`]: {
      status: 500,
      body: { code: 2, message: "codespace authz code 2: authorization not found: authorization not found for /cosmos.bank.v1beta1.MsgSend type" },
    },
    "/cosmos/gov/v1/proposals/9": { status: 200, body: { proposal: { status: "PROPOSAL_STATUS_PASSED", title: "Upgrade" } } },
  };
  const { tools } = toolsOver(answers);
  const answer = await tools["tab.explain"]["explain.msgs"]({
    signer: sender,
    messages: [
      { "@type": "/cosmos.bank.v1beta1.MsgSend", from_address: sender, to_address: friend, amount: [{ denom: "umec", amount: "5000000" }] },
      { typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: { fromAddress: sender, toAddress: distribution, amount: [{ denom: "umec", amount: "1" }] } },
      { "@type": "/cosmos.gov.v1.MsgVote", proposal_id: "9", voter: sender, option: "VOTE_OPTION_YES" },
      { "@type": "/cosmos.authz.v1beta1.MsgExec", grantee: sender, msgs: [{ "@type": "/cosmos.bank.v1beta1.MsgSend", from_address: friend, to_address: sender, amount: [{ denom: "umec", amount: "7" }] }] },
      { "@type": "/some.unknown.v1.MsgThing", sender, value: "x" },
    ],
  });
  assert.equal(answer.ok, true);
  const value = answer.value;
  assert.equal(value.verdict, "refused");
  const codes = value.messages.map((m) => m.warnings.map((w) => w.code));
  assert.ok(codes[0].includes("INSUFFICIENT_FUNDS"));
  assert.ok(codes[1].includes("RECIPIENT_MODULE_ACCOUNT"));
  assert.ok(codes[2].includes("PROPOSAL_CLOSED"));
  assert.ok(codes[3].includes("AUTHZ_MISSING"));
  assert.deepEqual(codes[4], ["TYPE_NOT_EXPLAINED"]);
  assert.equal(value.messages[0].parties.find((p) => p.address === friend).meId.status, "none");
  assert.equal(value.messages[0].parties.find((p) => p.address === sender).meId.kycLevel, 2);
  assert.equal(value.refusals.length, 4);
});

test("explain.msgs refuses a body without messages, through the service's own HTTP surface", async () => {
  const listed = listedServices().value;
  const chain = new FakeMeChain();
  const apps = Object.fromEntries(serviceApps({ networks: networkReads(chain.config) }, listed).map((s) => [s.serviceId, s.app]));
  const response = await post(apps["tab.explain"], "explain.msgs", { nothing: true });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, "MESSAGES_MISSING");
});

test("authorisations and fee allowances are worded with their risk", () => {
  assert.equal(authorisationWords({ "@type": "/cosmos.authz.v1beta1.GenericAuthorization", msg: "/cosmos.bank.v1beta1.MsgSend" }).risk, "danger");
  assert.equal(authorisationWords({ "@type": "/cosmos.authz.v1beta1.GenericAuthorization", msg: "/cosmos.gov.v1.MsgVote" }).risk, "caution");
  const send = authorisationWords({ "@type": "/cosmos.bank.v1beta1.SendAuthorization", spend_limit: [{ denom: "umec", amount: "100000000" }], allow_list: [] });
  assert.match(send.words, /send up to 1 MEC of the granter's funds to anyone/);
  const fee = allowanceWords({ "@type": "/cosmos.feegrant.v1beta1.AllowedMsgAllowance", allowance: { "@type": "/cosmos.feegrant.v1beta1.BasicAllowance", spend_limit: [], expiration: null }, allowed_messages: ["/cosmwasm.wasm.v1.MsgExecuteContract"] });
  assert.equal(fee.unlimited, true);
  assert.match(fee.words, /only for \/cosmwasm\.wasm\.v1\.MsgExecuteContract$/);
  assert.ok(EXPLAINED_TYPES.includes("/metaearth.gravity.v1.MsgSendToExternal"));
});

test("watch.bridge follows a mainnet transfer out: sent, batched and executed on BNB Smart Chain", async () => {
  const value = await callFixture("watch-bridge-out", "tab.watch", "watch.bridge");
  assert.equal(value.status, "completed");
  assert.equal(value.stage, "executed");
  assert.equal(value.send.hash, "2ECC273D00E0DD01F8024A52E2B4186F698419C5D629CCFBC1F163DBCC1EC4FD");
  assert.equal(value.send.amount, "10.382165 USDT");
  assert.equal(value.batch.nonce, "871");
  assert.equal(value.execution.externalBlockHeight, "139232303");
  assert.equal(value.execution.height, 16545429);
});

test("watch.bridge lists deposits into ME Network for a receiver, minted from the relayers' attested claim", async () => {
  const value = await callFixture("watch-bridge-in", "tab.watch", "watch.bridge");
  assert.equal(value.direction, "inbound");
  const deposit = value.deposits.find((d) => d.eventNonce === "1100");
  assert.equal(deposit.status, "completed");
  assert.equal(deposit.amount, "5.95 USDT");
  assert.equal(deposit.mintedOnMe, "5.95 USDT");
  assert.ok(value.deposits.every((d) => d.chain === "bsc"));
});

test("watch.bridge reads the pending stages: waiting in the pool, then batched with its timeout (hand-written answers; never observed live)", async () => {
  const waiting = toolsOver({ "/gravity/v1/unbatched_txs?chain_name=bsc": { status: 200, body: { txs: [{ id: "900", sender: "me1x", dest_address: "0x1" }], pagination: {} } } });
  const pooled = (await waiting.tools["tab.watch"]["watch.bridge"]({ chain: "bsc", outgoingTxId: "900" })).value;
  assert.equal(pooled.status, "pending");
  assert.equal(pooled.stage, "waiting_for_batch");
  const batchEvent = { type: "outgoing_batch", attributes: [{ key: "module", value: "bsc" }, { key: "batch_nonce", value: "880" }, { key: "outgoing_tx_ids", value: "899,900" }, { key: "outgoing_batch_timeout", value: "140100000" }, { key: "token_contract", value: "0xT" }] };
  const batched = toolsOver({
    "/gravity/v1/unbatched_txs?chain_name=bsc": { status: 200, body: { txs: [], pagination: {} } },
    "tx_search:outgoing_batch.outgoing_tx_ids": { status: 200, body: { jsonrpc: "2.0", id: -1, result: { txs: [{ hash: "ab".repeat(32), height: "100", tx_result: { events: [batchEvent] } }], total_count: "1" } } },
    "/gravity/v1/outgoing_tx_batches?chain_name=bsc": { status: 200, body: { batches: [{ batch_nonce: "880" }], pagination: {} } },
  });
  const inBatch = (await batched.tools["tab.watch"]["watch.bridge"]({ chain: "bsc", outgoingTxId: "900" })).value;
  assert.equal(inBatch.stage, "batched");
  assert.equal(inBatch.batch.nonce, "880");
  assert.equal(inBatch.batch.timeoutExternalHeight, "140100000");
  const lost = toolsOver({ "/gravity/v1/unbatched_txs?chain_name=bsc": { status: 200, body: { txs: [], pagination: {} } } });
  assert.equal((await lost.tools["tab.watch"]["watch.bridge"]({ chain: "bsc", outgoingTxId: "900" })).value.status, "not_found");
});

test("watch.bridge names what it needs and refuses an unknown chain", async () => {
  const { tools } = toolsOver({});
  assert.equal((await tools["tab.watch"]["watch.bridge"]({})).error.code, "BRIDGE_QUERY_MISSING");
  assert.equal((await tools["tab.watch"]["watch.bridge"]({ chain: "eth", outgoingTxId: "1" })).error.code, "BRIDGE_CHAIN_UNKNOWN");
  assert.equal((await tools["tab.watch"]["watch.bridge"]({ outgoingTxId: "1" })).error.code, "BRIDGE_CHAIN_MISSING");
});

test("watch.tx: in a block, in the mempool, or not found", async () => {
  const missing = await callFixture("watch-tx-missing", "tab.watch", "watch.tx");
  assert.equal(missing.status, "not_found");
  const bytes = Buffer.from("a pending transaction").toString("base64");
  const hash = mempoolHash(bytes);
  const { tools } = toolsOver({
    [`/cosmos/tx/v1beta1/txs/${hash}`]: { status: 404, body: { code: 5, message: "tx not found" } },
    "/unconfirmed_txs?limit=100": { status: 200, body: { jsonrpc: "2.0", id: -1, result: { txs: [bytes] } } },
  });
  const pending = await tools["tab.watch"]["watch.tx"]({ hash });
  assert.equal(pending.value.status, "pending");
});

test("watch.tx never says completed without the result of that very transaction", async () => {
  const hash = "C".repeat(64);
  const full = { height: "100", txhash: hash, code: 0, events: [] };
  for (const [change, response] of [
    ["nothing", full],
    ["no result code", { ...full, code: undefined }],
    ["no block", { ...full, height: undefined }],
    ["another transaction", { ...full, txhash: "D".repeat(64) }],
  ]) {
    const { tools } = toolsOver({ [`/cosmos/tx/v1beta1/txs/${hash}`]: { status: 200, body: { tx: { body: { messages: [] } }, tx_response: response } } });
    const answer = await tools["tab.watch"]["watch.tx"]({ hash });
    assert.equal(answer.ok ? answer.value.status : answer.error.code, change === "nothing" ? "completed" : "CHAIN_READ_FAILED", change);
  }
});

test("grants.review lists a Tab agent key's authorisations of services", async () => {
  const recorded = fixture("grants-agent");
  const { tools } = toolsOver(recorded.answers);
  const value = (await tools["tab.grants"]["grants.review"](recorded.request)).value;
  assert.equal(value.complete, true);
  assert.equal(value.tab.agentKey, true);
  const tab = value.grants.filter((g) => g.kind === "tab_authorisation");
  assert.equal(tab.length, 3);
  assert.match(tab[0].sentence, /^Tab service tab\.demo\.a may bill this agent up to 1 MEC in all/);
  assert.equal(value.tab.services, null, "a tab-book 0.5.0 agent has no services list");
  assert.equal((await tools["tab.grants"]["grants.review"]({ address: "nope" })).error.code, "ADDRESS_INVALID");
});

test("grants.review says an authorisation of a service the owner left out bills nothing (tab-book 0.6.0)", async () => {
  const recorded = fixture("grants-agent");
  const answers = structuredClone(recorded.answers);
  for (const [path, answer] of Object.entries(answers)) {
    if (path.includes("/smart/") && answer.body?.data?.agent !== undefined) answer.body.data.agent = { ...answer.body.data.agent, revoked_at: null, services: ["tab.demo.a"] };
  }
  const { tools } = toolsOver(answers);
  const value = (await tools["tab.grants"]["grants.review"](recorded.request)).value;
  assert.deepEqual(value.tab.services, ["tab.demo.a"]);
  const tab = value.grants.filter((g) => g.kind === "tab_authorisation");
  assert.match(tab[0].sentence, /^Tab service tab\.demo\.a may bill this agent/);
  assert.match(tab[1].sentence, /^Tab service tab\.demo\.b was authorised up to .* but the agent's owner left it out of the services this agent may use, so it bills nothing\.$/);
  assert.equal(tab[1].note, "Only the agent's owner can let it bill again, by adding it to the agent's services.");
});

test("the AI summary is optional, and dropped when it states a number the explanation does not", async () => {
  assert.equal((await summarise(undefined, "x")).status, "unavailable");
  const client = (paragraph, stop = "end_turn") => ({ beta: { messages: { create: async () => ({ stop_reason: stop, model: "claude-opus-5-5", content: [{ type: "text", text: paragraph }] }) } } });
  const corpus = "me1abc sends 5 MEC to me1def.";
  assert.equal((await summarise(client("Someone sends 5 MEC to another account."), corpus)).status, "accepted");
  const dropped = await summarise(client("Someone sends 50 MEC."), corpus);
  assert.equal(dropped.status, "dropped");
  assert.equal((await summarise(client("x", "refusal"), corpus)).status, "dropped");
});

test("meid.lookup reads the chain: verified human with level and region, no ME ID, a failed read, and several at once", async () => {
  const chain = new FakeMeChain();
  const listed = listedServices().value;
  const app = Object.fromEntries(serviceApps({ networks: networkReads(chain.config) }, listed).map((s) => [s.serviceId, s.app]))["tab.demo.c"];
  const person = (await MeKey.fromMnemonic(MNEMONIC, { index: 5 })).value;
  const stranger = (await MeKey.fromMnemonic(MNEMONIC, { index: 6 })).value;
  chain.setMeId(person.address, { did: "2612129581092", active: true, kycLevel: 2, regionId: "ken" });
  const found = (await (await post(app, "meid.lookup", { address: person.address })).json()).result;
  assert.equal(found.verifiedHuman, true);
  assert.equal(found.kycLevel, 2);
  assert.equal(found.region, "ken");
  assert.equal(found.tabTier, 2);
  assert.equal(found.summary, "Verified human, KYC level 2, region ken.");
  assert.equal(JSON.stringify(found).includes("2612129581092"), false, "the ME ID number is not repeated");
  const many = (await (await post(app, "meid.lookup", { addresses: [person.address, stranger.address, person.address] })).json()).result;
  assert.equal(many.results.length, 2);
  assert.equal(many.verifiedHumans, 1);
  assert.equal(many.sentence, "1 of 2 addresses are verified humans.");
  const none = (await (await post(app, "meid.lookup", { address: stranger.address })).json()).result;
  assert.equal(none.hasMeId, false);
  chain.setMeId(stranger.address, "fail");
  const failed = await post(app, "meid.lookup", { address: stranger.address });
  assert.equal(failed.status, 502);
  assert.equal((await failed.json()).error.retryable, true);
  // One failed read fails the batch: an unread address is never counted as "not verified".
  const partly = await post(app, "meid.lookup", { addresses: [person.address, stranger.address] });
  assert.equal(partly.status, 502);
  const partlyBody = await partly.json();
  assert.equal(partlyBody.error.code, "MEID_READ_FAILED");
  assert.match(partlyBody.error.message, /^1 of 2 ME ID reads failed/);
  assert.equal((await (await post(app, "meid.lookup", { address: "cosmos1abc" })).json()).error.code, "ADDRESS_INVALID");
  assert.equal((await (await post(app, "meid.lookup", { addresses: [] })).json()).error.code, "ADDRESSES_INVALID");
});

test("with a token set, only the gateway may call; bodies are checked", async () => {
  const chain = new FakeMeChain();
  const listed = listedServices().value;
  const app = Object.fromEntries(serviceApps({ networks: networkReads(chain.config) }, listed, "s3cret-token").map((s) => [s.serviceId, s.app]))["tab.watch"];
  const body = { hash: "nope" };
  assert.equal((await post(app, "watch.tx", body)).status, 403);
  assert.equal((await post(app, "watch.tx", body, { [GATEWAY_TOKEN_HEADER]: "wrong" })).status, 403);
  assert.equal((await (await post(app, "watch.tx", body, { [GATEWAY_TOKEN_HEADER]: "s3cret-token" })).json()).error.code, "HASH_INVALID");
  assert.equal((await (await post(app, "watch.tx", "nope", { [GATEWAY_TOKEN_HEADER]: "s3cret-token" })).json()).error.code, "BODY_NOT_JSON");
  assert.equal((await (await post(app, "watch.tx", [1], { [GATEWAY_TOKEN_HEADER]: "s3cret-token" })).json()).error.code, "BODY_NOT_OBJECT");
  assert.equal((await post(app, "other", {}, { [GATEWAY_TOKEN_HEADER]: "s3cret-token" })).status, 404);
});

test("each read's own deadline sits inside the gateway's 20 s upstream deadline, and the model is asked once", () => {
  assert.ok(REST_TIMEOUT_MS * 2 < 20_000, "two REST attempts");
  assert.ok(RPC_TIMEOUT_MS < 20_000);
  assert.ok(SUMMARY_TIMEOUT_MS < 20_000);
  const client = summaryClientFromEnv("test-key");
  assert.equal(client.maxRetries, 0, "no SDK retry: one paid call asks the model once");
  assert.equal(summaryClientFromEnv("  "), undefined);
});

test("both networks' Tab contracts come from the deploy records, with the home network's environment laid over them", () => {
  const testnet = recordedDeployment({ key: "testnet", chainId: "mechain_400-1" });
  const mainnet = recordedDeployment({ key: "mainnet", chainId: "me-chain" });
  assert.equal(testnet["tab-book"], TESTNET_DEPLOYMENT["tab-book"]);
  assert.match(mainnet["tab-book"], /^me1/);
  assert.notEqual(mainnet["tab-book"], testnet["tab-book"]);
  const override = "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m";
  const both = deploymentsFor({ key: "testnet", chainId: "mechain_400-1" }, { "tab-book": override });
  assert.equal(both["mechain_400-1"]["tab-book"], override, "the environment wins on the home network");
  assert.equal(both["mechain_400-1"]["tab-registry"], TESTNET_DEPLOYMENT["tab-registry"]);
  assert.equal(both["me-chain"]["tab-book"], mainnet["tab-book"], "the other network keeps its record");
  assert.deepEqual(recordedDeployment({ key: "nowhere", chainId: "x" }), {});
});

test("grants.review asks the other network's own tab-book, and names a failed agent read instead of assuming no agent", async () => {
  const address = "me15mq92jfqa2d0gp578aed2wpjrdpnw006q4cl7n";
  const mainnetBook = recordedDeployment({ key: "mainnet", chainId: "me-chain" })["tab-book"];
  const empty = (field) => ({ status: 200, body: { [field]: [], pagination: { next_key: null } } });
  const answers = {
    [`/cosmos/authz/v1beta1/grants/granter/${address}?pagination.limit=100`]: empty("grants"),
    [`/cosmos/authz/v1beta1/grants/grantee/${address}?pagination.limit=100`]: empty("grants"),
    [`/cosmos/feegrant/v1beta1/issued/${address}?pagination.limit=100`]: empty("allowances"),
    [`/cosmos/feegrant/v1beta1/allowances/${address}?pagination.limit=100`]: empty("allowances"),
  };
  const deployments = { "mechain_400-1": TESTNET_DEPLOYMENT, "me-chain": { "tab-book": mainnetBook } };
  // The agent query is not recorded, so the node answers 500: a read that did not happen, never "not an agent".
  const failing = toolsOver(answers, { deployments });
  const unread = (await failing.tools["tab.grants"]["grants.review"]({ address, network: "mainnet" })).value;
  assert.ok(failing.asked.some((path) => path.includes(`/contract/${mainnetBook}/smart/`)), "the mainnet book was asked");
  assert.equal(unread.tab, null);
  assert.equal(unread.complete, false);
  assert.equal(unread.unread.length, 1);
  // The book's own answer for an address that is no agent is a complete answer with no Tab line.
  const agentQuery = Buffer.from(JSON.stringify({ agent: { agent: address } })).toString("base64");
  const none = toolsOver(
    {
      ...answers,
      [`/cosmwasm/wasm/v1/contract/${mainnetBook}/smart/${encodeURIComponent(agentQuery)}`]: {
        status: 500,
        body: { code: 2, message: `rpc error: code = Unknown desc = query wasm contract failed: Generic error: ${address} is not an agent` },
      },
    },
    { deployments },
  );
  const complete = (await none.tools["tab.grants"]["grants.review"]({ address, network: "mainnet" })).value;
  assert.equal(complete.tab, null);
  assert.equal(complete.complete, true);
  assert.deepEqual(complete.unread, []);
});

test("a node failure on a transaction read is a failed read, never a transaction that was not found", async () => {
  const hash = "C".repeat(64);
  const { tools } = toolsOver({ [`/cosmos/tx/v1beta1/txs/${hash}`]: { status: 500, body: { code: 2, message: "codespace sdk code 2: tx parse error" } } });
  const watched = await tools["tab.watch"]["watch.tx"]({ hash });
  assert.equal(watched.ok, false);
  assert.equal(watched.error.code, "CHAIN_READ_FAILED");
  assert.equal(watched.error.category, "UPSTREAM");
  const explained = await tools["tab.explain"]["explain.tx"]({ hash });
  assert.equal(explained.error.code, "CHAIN_READ_FAILED");
  const bridged = await tools["tab.watch"]["watch.bridge"]({ hash });
  assert.equal(bridged.error.code, "CHAIN_READ_FAILED");
});
