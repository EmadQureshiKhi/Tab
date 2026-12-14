#!/usr/bin/env node
// Escalated disputes and curation rulings on testnet, once each way.
//
//   node scripts/escalation-testnet.mjs [--gateway <url>] [--wait-secs <n>]
//
// Steps, recorded in deploy/records/testnet-escalation.json:
//  1. Agent a1 makes one metered call to tab.demo.a and one to tab.demo.b
//     through the MCP server against the hosted gateway, and the gateway's own
//     `record_deliveries` (sent from Cloud Run with the services key) is found
//     on chain.
//  2. owner-a opens a dispute on each of the two deliveries, escrowing exactly
//     the part not paid from prepaid credit; the services key contests both;
//     owner-a escalates both to curation.
//  3. Curation rules each one through its 2 of 3 multisig: steward 1 proposes
//     `rule_dispute` (its vote counts), steward 2 votes yes, steward 1
//     executes. The tab.demo.a dispute is ruled for the owner (refund), the
//     tab.demo.b dispute for the service (release).
// Every step runs back to back: the response, escalation and ruling windows
// are deadlines, not waits. A rerun continues from the record.

import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const GATEWAY = option("--gateway", "https://tab-gateway-636748575515.asia-southeast1.run.app").replace(/\/$/, "");
const WAIT_SECS = Number(option("--wait-secs", "150"));
const DENOM = "umec";

const deployLib = (name) => import(join(REPO, "deploy", "lib", name));
if (!existsSync(join(REPO, "deploy", "node_modules"))) {
  console.error("escalation: run `pnpm install --ignore-workspace` in deploy/ first");
  process.exit(1);
}
const { NETWORKS, RECORDS_DIR } = await deployLib("networks.mjs");
const { rest, sleep } = await deployLib("chain.mjs");
const { Record, Run, signerFromFile, executeMsg, wasmExecuteCosmosMsg, smart, eventsOf, chainSeconds } = await deployLib("kit.mjs");
const network = NETWORKS.testnet;

const die = (message) => {
  console.error(`\nescalation FAILED: ${message}`);
  process.exit(1);
};
const check = (condition, what, detail = "") => {
  if (!condition) die(`${what}${detail ? `: ${detail}` : ""}`);
  console.log(`  ok   ${what}`);
};

const deployment = JSON.parse(readFileSync(join(RECORDS_DIR, "testnet-contracts.json"), "utf8"));
const BOOK = deployment.contracts["tab-book"].address;
const REGISTRY = deployment.contracts["tab-registry"].address;
const CURATION = deployment.contracts.curation.address;
const book = (query) => smart(network, BOOK, query);
const key = (role) => join(network.keysDir, `${role}.mnemonic`);
const agentFile = join(network.keysDir, "e2e", "agent-a1.mnemonic");
if (!existsSync(agentFile)) die("agent a1's key is missing (keys/testnet/e2e/agent-a1.mnemonic)");

const agent = await signerFromFile(network, agentFile);
const owner = await signerFromFile(network, key("owner-a"));
const service = await signerFromFile(network, key("services"));
const steward1 = await signerFromFile(network, key("steward-1"));
const steward2 = await signerFromFile(network, key("steward-2"));

const registryConfig = await smart(network, REGISTRY, { config: {} });
check(registryConfig.curation === CURATION, "the registry names the curation multisig as curation");
const threshold = await smart(network, CURATION, { threshold: {} });
check(threshold.absolute_count?.weight === 2 && threshold.absolute_count?.total_weight === 3, "curation is 2 of 3", JSON.stringify(threshold));
const voters = (await smart(network, CURATION, { list_voters: {} })).voters.map((v) => v.addr);
check(voters.includes(steward1.address) && voters.includes(steward2.address), "stewards 1 and 2 are curation voters");
const did = (await book({ owner_by_address: { address: owner.address } })).owner.did;
const bookConfig = await book({ config: {} });

const record = new Record(join(RECORDS_DIR, "testnet-escalation.json"), { network: "testnet", chain_id: network.chainId });
const run = await new Run(network, record).init();
record.data.what = "Escalated disputes on real deliveries of two demo services, ruled by curation through its 2 of 3 multisig: one for the owner (refund), one for the service (release)";
record.data.book = BOOK;
record.data.curation = CURATION;
record.data.owner = { role: "owner-a", address: owner.address, did };
record.data.windows = {
  response_window_secs: bookConfig.response_window_secs,
  escalation_window_secs: bookConfig.escalation_window_secs,
  ruling_window_secs: bookConfig.ruling_window_secs,
};
record.save();

/**
 * `run.send`, retried when another process used the same key first (account
 * sequence mismatch). A transaction that failed on chain stays in the record
 * under `failed` with `expect_failure`, so `verify` checks it as refused.
 */
async function send(label, signer, messages) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await run.send(label, signer, messages);
    } catch (err) {
      const pending = record.data.pending[label];
      if (pending && /failed on chain/.test(err.message)) {
        record.data.failed ??= {};
        record.data.failed[`${label} attempt ${attempt}`] = { hash: pending, expect_failure: true, error: err.message.slice(0, 300) };
        delete record.data.pending[label];
        record.save();
      }
      if (attempt < 6 && /account sequence mismatch|incorrect account sequence/i.test(err.message)) {
        console.log(`  ${label}: sequence mismatch, retrying (${attempt})`);
        await sleep(3_000);
        continue;
      }
      throw err;
    }
  }
}

const getJson = async (path) => {
  const response = await fetch(`${GATEWAY}${path}`, { signal: AbortSignal.timeout(30_000) });
  return { status: response.status, body: await response.json().catch(() => null) };
};

/** The operator's transactions from `fromHeight` on, oldest first. */
async function operatorTxs(operator, fromHeight) {
  const query = `events=${encodeURIComponent(`message.sender='${operator}'`)}&order_by=ORDER_BY_DESC&pagination.limit=20`;
  const { body } = await rest(network, `/cosmos/tx/v1beta1/txs?${query}`);
  return (body?.tx_responses ?? []).filter((t) => Number(t.height) >= fromHeight).reverse();
}

/**
 * The bank transfers the book's ruling made: those after the
 * `tab_dispute_ruled` event (the fee split transfers come before the message).
 */
function paidAfterRuling(events) {
  const at = events.findIndex((e) => e.type === "wasm-tab_dispute_ruled");
  return eventsOf(events.slice(at + 1), "transfer").map(({ recipient, amount }) => ({ recipient, amount }));
}

const CASES = [
  { name: "for the owner", serviceId: "tab.demo.a", tool: "quote.generate", arguments: { topic: "escalation" }, forOwner: true },
  { name: "for the service", serviceId: "tab.demo.b", tool: "text.stats", arguments: { text: "One call that will be disputed, escalated and ruled by curation." }, forOwner: false },
];

// ---------------------------------------------------------------- 1. deliveries
if (!record.data.batch) {
  console.log(`== two metered calls through the hosted gateway ${GATEWAY}`);
  const before = await getJson("/status");
  check(before.status === 200, "the gateway's /status answers", JSON.stringify(before.body));
  check(before.body.operator === service.address, "the gateway's operator is the services key");
  const head = Number((await rest(network, "/cosmos/base/tendermint/v1beta1/blocks/latest")).body.block.header.height);
  const now = await chainSeconds(network);
  const auths = (await book({ authorisations: { agent: agent.address, start_after: null, limit: 30 } })).authorisations;
  for (const c of CASES) {
    const auth = auths.find((a) => a.service_id === c.serviceId && a.denom === DENOM);
    check(auth !== undefined && auth.expiry > now, `a1's authorisation of ${c.serviceId} is live`);
  }

  const sdkRequire = createRequire(join(REPO, "packages/sdk/package.json"));
  const { Client } = await import(sdkRequire.resolve("@modelcontextprotocol/sdk/client/index.js"));
  const { StdioClientTransport } = await import(sdkRequire.resolve("@modelcontextprotocol/sdk/client/stdio.js"));
  const env = { ...process.env };
  delete env.TAB_PREPAY_MAX_BASE_UNITS;
  Object.assign(env, {
    ME_CHAIN_ID: network.chainId,
    TAB_BOOK_ADDRESS: BOOK,
    TAB_REGISTRY_ADDRESS: REGISTRY,
    TAB_BOND_ADDRESS: deployment.contracts["tab-bond"].address,
    TAB_SERVICE_DIRECTORY: `${GATEWAY}/services`,
    TAB_AGENT_MNEMONIC_FILE: agentFile,
    NEXT_PUBLIC_APP_URL: "https://tab-on-me-app.vercel.app",
  });
  const transport = new StdioClientTransport({ command: process.execPath, args: [join(REPO, "packages/sdk/bin/tab.mjs"), "mcp"], env, stderr: "inherit" });
  const client = new Client({ name: "tab-escalation", version: "0.1.0" }, { capabilities: {} });
  await client.connect(transport);
  const calls = [];
  try {
    for (const c of CASES) {
      const output = (await client.callTool({ name: "tab_call", arguments: { serviceId: c.serviceId, tool: c.tool, arguments: c.arguments } })).structuredContent;
      check(output?.ok === true && output.charge !== undefined && output.prepay === undefined, `${c.serviceId} answered on credit`, JSON.stringify(output));
      calls.push({ serviceId: c.serviceId, tool: c.tool, charged: output.charge.amountBaseUnits });
    }
  } finally {
    await client.close();
  }
  record.data.calls = calls;
  record.save();

  console.log("== the gateway's record_deliveries from Cloud Run");
  const until = Date.now() + WAIT_SECS * 1000;
  let batch;
  while (!batch && Date.now() < until) {
    await sleep(5_000);
    await getJson("/status");
    for (const tx of await operatorTxs(service.address, head)) {
      const recorded = (tx.events ?? [])
        .filter((e) => e.type === "wasm-tab_delivery_recorded")
        .map((e) => Object.fromEntries(e.attributes.map((a) => [a.key, a.value])));
      const mine = CASES.map((c) => recorded.find((r) => r.agent === agent.address && r.service_id === c.serviceId && r.did === did));
      if (tx.code === 0 && mine.every(Boolean)) {
        batch = { tx, mine };
        break;
      }
    }
    if (!batch) console.log("  waiting for the batch");
  }
  if (!batch) die(`no record_deliveries with a1's two calls within ${WAIT_SECS}s`);
  record.data.batch = {
    hash: batch.tx.txhash,
    height: Number(batch.tx.height),
    signer: service.address,
    sent_by: "the hosted gateway (Cloud Run)",
    gas_used: Number(batch.tx.gas_used),
    link: `${network.explorer}/en-US/transactions/${batch.tx.txhash}`,
    at: batch.tx.timestamp,
  };
  record.data.cases = Object.fromEntries(
    CASES.map((c, i) => [c.serviceId, { ruling: c.name, for_owner: c.forOwner, seq: Number(batch.mine[i].seq), amount: batch.mine[i].amount, from_prepaid: batch.mine[i].from_prepaid, tool: c.tool }]),
  );
  record.save();
  console.log(`  record_deliveries ${batch.tx.txhash} at height ${batch.tx.height}`);
}

// ---------------------------------------------------------------- 2. dispute, contest, escalate
const target = (serviceId) => ({ did, service_id: serviceId, denom: DENOM, seq: record.data.cases[serviceId].seq });
const dispute = async (serviceId) => (await book({ dispute: target(serviceId) })).dispute;

console.log("== owner-a disputes both deliveries");
for (const c of CASES) {
  const label = `open_dispute ${c.serviceId}`;
  if (run.done(label)) continue;
  const t = target(c.serviceId);
  const delivery = (await book({ deliveries: { did, service_id: c.serviceId, denom: DENOM, start_after: t.seq - 1, limit: 1 } })).deliveries[0];
  check(delivery && Number(delivery.seq) === t.seq, `delivery ${t.seq} of ${c.serviceId} is on the tab`, JSON.stringify(delivery));
  const escrow = BigInt(delivery.amount) - BigInt(delivery.from_prepaid);
  record.data.cases[c.serviceId].escrow = escrow.toString();
  record.data.cases[c.serviceId].dispute_by = delivery.dispute_by;
  const funds = escrow > 0n ? [{ denom: DENOM, amount: escrow.toString() }] : [];
  const result = await send(label, owner, [executeMsg(owner.address, BOOK, { open_dispute: { ...t, reason_hash: "aa".repeat(32) } }, funds)]);
  check(eventsOf(result.events, "wasm-tab_dispute_opened").length === 1, `owner-a disputed ${c.serviceId} seq ${t.seq}, ${escrow} umec in escrow`);
}

console.log("== the service contests both");
for (const c of CASES) {
  const label = `contest_dispute ${c.serviceId}`;
  if (run.done(label)) continue;
  const result = await send(label, service, [executeMsg(service.address, BOOK, { contest_dispute: { ...target(c.serviceId), reason_hash: "bb".repeat(32) } })]);
  check(eventsOf(result.events, "wasm-tab_dispute_contested").length === 1, `the services key contested ${c.serviceId}`);
}

console.log("== owner-a escalates both to curation");
for (const c of CASES) {
  const label = `escalate_dispute ${c.serviceId}`;
  if (run.done(label)) continue;
  const result = await send(label, owner, [executeMsg(owner.address, BOOK, { escalate_dispute: target(c.serviceId) })]);
  const [event] = eventsOf(result.events, "wasm-tab_dispute_escalated");
  check(event !== undefined, `owner-a escalated ${c.serviceId}; curation must rule by ${event?.deadline}`);
  record.data.cases[c.serviceId].ruling_deadline = Number(event.deadline);
  record.save();
}

// ---------------------------------------------------------------- 3. curation rules
for (const c of CASES) {
  const entry = record.data.cases[c.serviceId];
  console.log(`== curation rules ${c.name} on ${c.serviceId}`);
  const msg = wasmExecuteCosmosMsg(BOOK, { rule_dispute: { ...target(c.serviceId), for_owner: c.forOwner } });
  if (entry.proposal_id === undefined) {
    const result = await send(`curation propose rule ${c.serviceId}`, steward1, [
      executeMsg(steward1.address, CURATION, {
        propose: {
          title: `Rule dispute ${c.serviceId} seq ${entry.seq} ${c.name}`,
          description: `owner-a disputed delivery ${entry.seq} of ${c.serviceId}, the service contested and owner-a escalated; curation rules ${c.name}.`,
          msgs: [msg],
          latest: null,
        },
      }),
    ]);
    entry.proposal_id = Number(eventsOf(result.events, "wasm").map((a) => a.proposal_id).find(Boolean));
    check(entry.proposal_id > 0, `steward 1 proposed rule_dispute as proposal ${entry.proposal_id}`);
    record.save();
  }
  let proposal = await smart(network, CURATION, { proposal: { proposal_id: entry.proposal_id } });
  if (proposal.status === "open") {
    await send(`curation vote rule ${c.serviceId}`, steward2, [executeMsg(steward2.address, CURATION, { vote: { proposal_id: entry.proposal_id, vote: "yes" } })]);
    proposal = await smart(network, CURATION, { proposal: { proposal_id: entry.proposal_id } });
  }
  check(proposal.status === "passed" || proposal.status === "executed", `proposal ${entry.proposal_id} passed with 2 of 3`, proposal.status);
  if (proposal.status === "passed") {
    const result = await send(`curation execute rule ${c.serviceId}`, steward1, [executeMsg(steward1.address, CURATION, { execute: { proposal_id: entry.proposal_id } })]);
    const [ruled] = eventsOf(result.events, "wasm-tab_dispute_ruled");
    check(ruled !== undefined && ruled.for_owner === String(c.forOwner), `tab-book applied curation's ruling ${c.name}`, JSON.stringify(ruled));
    entry.ruled = ruled;
    entry.book_transfers = paidAfterRuling(result.events);
    record.save();
  }
  const after = await dispute(c.serviceId);
  entry.dispute_after = after;
  record.save();
  console.log(`  dispute after: ${JSON.stringify(after)}`);
  const expectedTo = c.forOwner ? owner.address : null;
  if (expectedTo) check(entry.ruled.to === expectedTo, "the refund went to owner-a");
  else check(entry.ruled.to !== owner.address, `the release went to the service's collection address ${entry.ruled.to}`);
}

record.data.done_at = new Date().toISOString();
record.save();
spawnSync(process.execPath, [join(REPO, "scripts/run-records.mjs")], { cwd: REPO, stdio: "inherit" });
console.log("\nescalation and curation rulings recorded");
