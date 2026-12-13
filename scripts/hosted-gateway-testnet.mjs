#!/usr/bin/env node
// Proves the hosted gateway meters on chain: agent a1 makes one metered call
// to each of Tab's paid services through the MCP server against the hosted gateway's
// directory, and the gateway's own `record_deliveries` (sent from Cloud Run
// with the services key) is found on chain and checked.
//
//   node scripts/hosted-gateway-testnet.mjs [--gateway <url>] [--wait-secs <n>]
//
// Steps, recorded in deploy/records/testnet-hosted-gateway.json:
//  1. The gateway's /status before, and the operator's latest transaction height.
//  2. Agent a1's authorisations are still live (otherwise stop and say so).
//  3. `tab mcp` over stdio, with no prepay ceiling (nothing is prepaid):
//     `tab_discover`, then one `tab_call` per service on credit.
//  4. The gateway's batch: the operator's first `record_deliveries` after
//     step 1 that records a1's calls, found by searching the chain.
//  5. The gateway's /status after, then owner-a settles the charges in
//     one `settle_batch`, and any other demo owner's lapsed charge is settled
//     by its owner too, so nobody is left delinquent.
// Never runs a local gateway (the hosted one signs with the same key).

import { createRequire } from "node:module";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const GATEWAY = option("--gateway", "https://tab-gateway-636748575515.asia-southeast1.run.app").replace(/\/$/, "");
const WAIT_SECS = Number(option("--wait-secs", "180"));
const DENOM = "umec";

const deployLib = (name) => import(join(REPO, "deploy", "lib", name));
if (!existsSync(join(REPO, "deploy", "node_modules"))) {
  console.error("hosted gateway: run `pnpm install --ignore-workspace` in deploy/ first");
  process.exit(1);
}
const { NETWORKS, RECORDS_DIR } = await deployLib("networks.mjs");
const { rest, sleep } = await deployLib("chain.mjs");
const { Record, Run, signerFromFile, executeMsg, smart, eventsOf, chainSeconds } = await deployLib("kit.mjs");
const network = NETWORKS.testnet;

const die = (message) => {
  console.error(`\nhosted gateway FAILED: ${message}`);
  process.exit(1);
};
const check = (condition, what, detail = "") => {
  if (!condition) die(`${what}${detail ? `: ${detail}` : ""}`);
  console.log(`  ok   ${what}`);
};

const deployment = JSON.parse(readFileSync(join(RECORDS_DIR, "testnet-contracts.json"), "utf8"));
const BOOK = deployment.contracts["tab-book"].address;
const book = (query) => smart(network, BOOK, query);
const OPERATOR = deployment.services.owner;
const agentFile = join(network.keysDir, "e2e", "agent-a1.mnemonic");
if (!existsSync(agentFile)) die("agent a1's key is missing (keys/testnet/e2e/agent-a1.mnemonic)");
const agent = await signerFromFile(network, agentFile);
const owner = await signerFromFile(network, join(network.keysDir, "owner-a.mnemonic"));
/** One call per service, each what the service is for. */
const CALLS = {
  "tab.explain": { tool: "explain.tx", arguments: { hash: "12EB2C28B7F0ED5AEFF2FDE552BC407660EAC6A463E0DE59B01BBA799FB1D49A" } },
  "tab.watch": { tool: "watch.address", arguments: { address: owner.address, limit: 3 } },
  "tab.demo.c": { tool: "meid.lookup", arguments: { address: owner.address } },
  "tab.grants": { tool: "grants.review", arguments: { address: agent.address } },
};

const record = new Record(join(RECORDS_DIR, "testnet-hosted-gateway.json"), { network: "testnet", chain_id: network.chainId });
const run = await new Run(network, record).init();
record.data.gateway = GATEWAY;
const getJson = async (path) => {
  const response = await fetch(`${GATEWAY}${path}`, { signal: AbortSignal.timeout(30_000) });
  return { status: response.status, body: await response.json().catch(() => null) };
};

/** The operator's transactions from `fromHeight` on, oldest first. */
async function operatorTxs(fromHeight) {
  const query = `events=${encodeURIComponent(`message.sender='${OPERATOR}'`)}&order_by=ORDER_BY_DESC&pagination.limit=20`;
  const { body } = await rest(network, `/cosmos/tx/v1beta1/txs?${query}`);
  return (body?.tx_responses ?? []).filter((t) => Number(t.height) >= fromHeight).reverse();
}

if (!record.data.batch) {
  // ---------------------------------------------------------------- 1. before
  console.log(`== the hosted gateway ${GATEWAY}`);
  const before = await getJson("/status");
  check(before.status === 200, "the gateway's /status answers", JSON.stringify(before.body));
  const head = Number((await rest(network, "/cosmos/base/tendermint/v1beta1/blocks/latest")).body.block.header.height);
  record.data.status_before = { ...before.body, chain_height: head, at: new Date().toISOString() };
  record.save();
  console.log(`  status before: ${JSON.stringify(before.body)}`);

  // ---------------------------------------------------------------- 2. authorisations
  const now = await chainSeconds(network);
  const auths = (await book({ authorisations: { agent: agent.address, start_after: null, limit: 30 } })).authorisations;
  for (const serviceId of Object.keys(CALLS)) {
    const auth = auths.find((a) => a.service_id === serviceId && a.denom === DENOM);
    check(auth !== undefined && auth.expiry > now, `a1's authorisation of ${serviceId} is live`, auth ? `expired at ${auth.expiry}; refresh it with tab authorise` : "none");
  }

  // ---------------------------------------------------------------- 3. calls through MCP
  console.log("== one metered call per service through MCP against the hosted directory");
  const sdkRequire = createRequire(join(REPO, "packages/sdk/package.json"));
  const { Client } = await import(sdkRequire.resolve("@modelcontextprotocol/sdk/client/index.js"));
  const { StdioClientTransport } = await import(sdkRequire.resolve("@modelcontextprotocol/sdk/client/stdio.js"));
  const env = { ...process.env };
  delete env.TAB_PREPAY_MAX_BASE_UNITS;
  Object.assign(env, {
    ME_CHAIN_ID: network.chainId,
    TAB_BOOK_ADDRESS: BOOK,
    TAB_REGISTRY_ADDRESS: deployment.contracts["tab-registry"].address,
    TAB_BOND_ADDRESS: deployment.contracts["tab-bond"].address,
    TAB_SERVICE_DIRECTORY: `${GATEWAY}/services`,
    TAB_AGENT_MNEMONIC_FILE: agentFile,
    NEXT_PUBLIC_APP_URL: "https://tab-on-me-app.vercel.app",
  });
  const transport = new StdioClientTransport({ command: process.execPath, args: [join(REPO, "packages/sdk/bin/tab.mjs"), "mcp"], env, stderr: "inherit" });
  const client = new Client({ name: "tab-hosted-check", version: "0.1.0" }, { capabilities: {} });
  await client.connect(transport);
  const invoke = async (name, input) => (await client.callTool({ name, arguments: input })).structuredContent;
  const calls = [];
  try {
    const discovered = await invoke("tab_discover", {});
    for (const serviceId of Object.keys(CALLS)) {
      const service = discovered?.services?.find((s) => s.serviceId === serviceId);
      check(service?.endpoint?.startsWith(GATEWAY), `${serviceId} is served at the hosted gateway`, JSON.stringify(service));
    }
    for (const [serviceId, call] of Object.entries(CALLS)) {
      const output = await invoke("tab_call", { serviceId, ...call });
      check(output?.ok === true && output.charge !== undefined && output.prepay === undefined, `${serviceId} answered on credit`, JSON.stringify(output));
      calls.push({ serviceId, tool: call.tool, charged: output.charge.amountBaseUnits, open: output.tab?.openAmountBaseUnits ?? null });
    }
  } finally {
    await client.close();
  }
  record.data.calls = calls;
  record.save();

  // ---------------------------------------------------------------- 4. the gateway's batch
  console.log("== the gateway's record_deliveries from Cloud Run");
  const until = Date.now() + WAIT_SECS * 1000;
  let batch;
  while (!batch && Date.now() < until) {
    await sleep(10_000);
    // Reading /status also gives the container CPU between requests.
    const mid = await getJson("/status");
    for (const tx of await operatorTxs(head)) {
      const recorded = (tx.events ?? []).filter((e) => e.type === "wasm-tab_delivery_recorded").map((e) => Object.fromEntries(e.attributes.map((a) => [a.key, a.value])));
      if (tx.code === 0 && recorded.some((r) => r.agent === agent.address)) {
        batch = { tx, recorded };
        break;
      }
    }
    if (!batch) console.log(`  waiting for the batch; gateway queued ${mid.body?.queued ?? "?"}`);
  }
  if (!batch) die(`no record_deliveries from ${OPERATOR} with a1's calls within ${WAIT_SECS}s; see the gateway's /status`);
  const mine = batch.recorded.filter((r) => r.agent === agent.address);
  check(mine.length >= 1, `the batch records ${mine.length} of a1's ${Object.keys(CALLS).length} calls (${batch.recorded.length} deliveries in it; the rest follow in the next flush)`);
  record.data.batch = {
    hash: batch.tx.txhash,
    height: Number(batch.tx.height),
    signer: OPERATOR,
    sent_by: "the hosted gateway (Cloud Run)",
    gas_used: Number(batch.tx.gas_used),
    deliveries: batch.recorded.length,
    link: `${network.explorer}/en-US/transactions/${batch.tx.txhash}`,
    at: batch.tx.timestamp,
  };
  record.save();
  console.log(`  record_deliveries ${batch.tx.txhash} at height ${batch.tx.height}, ${batch.recorded.length} deliveries, gas ${batch.tx.gas_used}`);
  const after = await getJson("/status");
  record.data.status_after = { ...after.body, at: new Date().toISOString() };
  record.save();
  console.log(`  status after: ${JSON.stringify(after.body)}`);
  check(after.body?.queued === 0 && (after.body?.unrecorded ?? []).length === 0, "the gateway holds nothing queued or unrecorded");
}

// ---------------------------------------------------------------- 5. settle

/** Settles every open tab of `role` in one settle_batch signed by that owner. */
async function settleOwner(role, label) {
  const signer = await signerFromFile(network, join(network.keysDir, `${role}.mnemonic`));
  const did = (await book({ owner_by_address: { address: signer.address } })).owner.did;
  const tabs = (await book({ tabs: { did, start_after: null, limit: 30 } })).tabs.filter((t) => t.denom === DENOM && t.last_seq > t.settled_seq);
  const items = [];
  let total = 0n;
  for (const tab of tabs) {
    const due = BigInt((await book({ due: { did, service_id: tab.service_id, denom: DENOM, through_seq: tab.last_seq } })).due);
    if (due === 0n) continue;
    items.push({ did, service_id: tab.service_id, denom: DENOM, through_seq: tab.last_seq });
    total += due;
  }
  if (items.length === 0) return;
  const result = await run.send(label, signer, [executeMsg(signer.address, BOOK, { settle_batch: { items } }, [{ denom: DENOM, amount: total.toString() }])]);
  if (result) {
    const cleared = eventsOf(result.events, "wasm-tab_delinquent_cleared").length;
    console.log(`  ${role} settled ${items.length} tab(s), ${total} umec${cleared ? ", which cleared its delinquency" : ""}`);
  }
}
console.log("== settling what the demo owners owe");
await settleOwner("owner-a", "owner-a settles the hosted calls");
await settleOwner("owner-b", "owner-b settles its lapsed charge");
const limitB = await book({ credit_limit: { did: (await book({ owner_by_address: { address: (await signerFromFile(network, join(network.keysDir, "owner-b.mnemonic"))).address } })).owner.did, denom: DENOM } });
check(!limitB.delinquent, "owner-b is no longer delinquent");
record.data.done_at = new Date().toISOString();
record.save();
spawnSync(process.execPath, [join(REPO, "scripts/run-records.mjs")], { cwd: REPO, stdio: "inherit" });
console.log("\nhosted gateway proof recorded");
