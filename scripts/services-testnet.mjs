#!/usr/bin/env node
// Proves Tab's paid services bill on chain: agent a1 calls every tool of
// every service in apps/services/services.json through the MCP server and a
// local gateway, the gateway's own record_deliveries (signed with the
// services key, the services' operator) lands on chain, and owner-a settles.
//
//   node scripts/services-testnet.mjs [--wait-secs <n>]
//
// Steps, recorded in deploy/records/testnet-services-calls.json:
//  1. Every service is registered, curated and not paused; agent a1 has
//     room under its cap for every call.
//  2. Agent a1 authorises each service it has no live authorisation for
//     (`authorise`, signed by the agent key).
//  3. owner-a is topped up from the services key when it could not pay.
//  4. The services and a gateway run locally on free hand-test ports
//     (44090 to 44099, never the shared defaults); `tab mcp` over stdio with no
//     prepay ceiling: `tab_discover`, then one `tab_call` per tool on credit.
//  5. The gateway's batch: the operator's `record_deliveries` with a1's calls,
//     found on chain; then both servers stop.
//  6. owner-a settles those services' tabs in one `settle_batch`.
// Needs `pnpm build` (services, gateway, sdk) and `pnpm install --ignore-workspace` in deploy/.

import { createRequire } from "node:module";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const WAIT_SECS = Number(option("--wait-secs", "180"));
const DENOM = "umec";

/** Free ports among the hand-test ports (44090 to 44099), which other tools on this machine share. */
async function freePorts(count) {
  const free = [];
  for (let port = 44090; port <= 44099 && free.length < count; port += 1) {
    const open = await new Promise((done) => {
      const server = createServer();
      server.once("error", () => done(false));
      server.listen(port, "127.0.0.1", () => server.close(() => done(true)));
    });
    if (open) free.push(port);
  }
  if (free.length < count) throw new Error(`only ${free.length} of the hand-test ports 44090 to 44099 are free; ${count} are needed`);
  return free;
}

const deployLib = (name) => import(join(REPO, "deploy", "lib", name));
if (!existsSync(join(REPO, "deploy", "node_modules"))) {
  console.error("services: run `pnpm install --ignore-workspace` in deploy/ first");
  process.exit(1);
}
for (const built of ["apps/services/dist/main.js", "apps/gateway/dist/main.js", "packages/sdk/bin/tab.mjs"]) {
  if (!existsSync(join(REPO, built))) {
    console.error(`services: ${built} is missing; run pnpm build first`);
    process.exit(1);
  }
}
const { NETWORKS, RECORDS_DIR } = await deployLib("networks.mjs");
const { rest, sleep } = await deployLib("chain.mjs");
const { Record, Run, signerFromFile, executeMsg, smart, eventsOf, chainSeconds } = await deployLib("kit.mjs");
const network = NETWORKS.testnet;

const die = (message) => {
  console.error(`\nservices FAILED: ${message}`);
  stopAll();
  process.exit(1);
};
const check = (condition, what, detail = "") => {
  if (!condition) die(`${what}${detail ? `: ${detail}` : ""}`);
  console.log(`  ok   ${what}`);
};

const deployment = JSON.parse(readFileSync(join(RECORDS_DIR, "testnet-contracts.json"), "utf8"));
const BOOK = deployment.contracts["tab-book"].address;
const REGISTRY = deployment.contracts["tab-registry"].address;
const book = (query) => smart(network, BOOK, query);
const file = JSON.parse(readFileSync(join(REPO, "apps/services/services.json"), "utf8"));
const servicesKeyFile = join(network.keysDir, "services.mnemonic");
const operator = await signerFromFile(network, servicesKeyFile);
const agentFile = join(network.keysDir, "e2e", "agent-a1.mnemonic");
const agent = await signerFromFile(network, agentFile);
const owner = await signerFromFile(network, join(network.keysDir, "owner-a.mnemonic"));

/** One call per tool, with arguments that exercise what each tool is for. */
const CALLS = [
  { serviceId: "tab.explain", tool: "explain.tx", arguments: { hash: "12EB2C28B7F0ED5AEFF2FDE552BC407660EAC6A463E0DE59B01BBA799FB1D49A" } },
  {
    serviceId: "tab.explain",
    tool: "explain.msgs",
    arguments: {
      signer: owner.address,
      messages: [{ "@type": "/cosmos.bank.v1beta1.MsgSend", from_address: owner.address, to_address: operator.address, amount: [{ denom: DENOM, amount: "1000" }] }],
    },
  },
  { serviceId: "tab.watch", tool: "watch.tx", arguments: { hash: "12EB2C28B7F0ED5AEFF2FDE552BC407660EAC6A463E0DE59B01BBA799FB1D49A" } },
  { serviceId: "tab.watch", tool: "watch.address", arguments: { address: owner.address, limit: 3 } },
  { serviceId: "tab.watch", tool: "watch.bridge", arguments: { network: "mainnet", chain: "bsc", outgoingTxId: "881" } },
  { serviceId: "tab.demo.c", tool: "meid.lookup", arguments: { addresses: [owner.address, agent.address] } },
  { serviceId: "tab.grants", tool: "grants.review", arguments: { address: agent.address } },
];
const priceOf = (call) => BigInt(file.services.find((s) => s.serviceId === call.serviceId).tools.find((t) => t.tool === call.tool).unitPrice);
const total = CALLS.reduce((sum, call) => sum + priceOf(call), 0n);

const record = new Record(join(RECORDS_DIR, "testnet-services-calls.json"), {
  network: "testnet",
  chain_id: network.chainId,
  about: "Agent a1 pays per call for every tool of Tab's paid services through the MCP server and a gateway signing with the services key; owner-a settles. Written by scripts/services-testnet.mjs.",
});
const run = await new Run(network, record).init();
const children = [];
function stopAll() {
  for (const child of children) if (child.exitCode === null) child.kill("SIGTERM");
}
process.on("exit", stopAll);

if (!record.data.record_deliveries) {
  // ---------------------------------------------------------------- 1. preconditions
  console.log("== preconditions");
  for (const s of file.services) {
    const { service } = await smart(network, REGISTRY, { service: { service_id: s.serviceId } });
    check(service.tier === "curated" && !service.paused && service.operator === operator.address, `${s.serviceId} is curated, live and operated by the services key`);
  }
  const { agent: info } = await book({ agent: { agent: agent.address } });
  const cap = info.caps.find((c) => c.denom === DENOM);
  const room = BigInt(cap.max_spend) - BigInt(cap.spent);
  check(!info.revoked && room >= total, `agent a1 has room for ${total} umec of calls under its cap`, `${room} left`);

  // ---------------------------------------------------------------- 2. authorisations
  console.log("== agent a1 authorises each service");
  const now = await chainSeconds(network);
  const auths = (await book({ authorisations: { agent: agent.address, start_after: null, limit: 30 } })).authorisations;
  for (const s of file.services) {
    const live = auths.find((a) => a.service_id === s.serviceId && a.denom === DENOM && a.expiry > now + 3600 && BigInt(a.max) - BigInt(a.spent) >= priceOf(CALLS.find((c) => c.serviceId === s.serviceId)) * 2n);
    if (live) {
      console.log(`  ok   a1 already authorises ${s.serviceId}`);
      continue;
    }
    await run.send(`a1 authorises ${s.serviceId}`, agent, [
      executeMsg(agent.address, BOOK, { authorise: { service_id: s.serviceId, denom: DENOM, max: "50000000", expiry: info.expiry } }),
    ]);
  }

  // ---------------------------------------------------------------- 3. owner-a can pay
  const ownerHas = BigInt((await owner.client.getBalance(owner.address, DENOM)).amount);
  const ownerNeeds = total + 2_000_000n;
  if (ownerHas < ownerNeeds) {
    await run.send("fund owner-a from the services key", operator, [
      {
        typeUrl: "/cosmos.bank.v1beta1.MsgSend",
        value: { fromAddress: operator.address, toAddress: owner.address, amount: [{ denom: DENOM, amount: String(ownerNeeds - ownerHas + 5_000_000n) }] },
      },
    ]);
  }

  // ---------------------------------------------------------------- 4. local services, gateway and MCP
  const [GATEWAY_PORT, ...SERVICE_PORTS] = await freePorts(file.services.length + 1);
  console.log(`== services and gateway on the hand-test ports ${GATEWAY_PORT} and ${SERVICE_PORTS.join(", ")}`);
  const scratch = mkdtempSync(join(tmpdir(), "tab-services-"));
  const localFile = join(scratch, "services.json");
  writeFileSync(localFile, JSON.stringify({ ...file, services: file.services.map((s, i) => ({ ...s, port: SERVICE_PORTS[i] })) }, null, 2));
  const token = randomBytes(24).toString("hex");
  const baseEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
    ME_CHAIN_ID: network.chainId,
    TAB_BOOK_ADDRESS: BOOK,
    TAB_REGISTRY_ADDRESS: REGISTRY,
    TAB_BOND_ADDRESS: deployment.contracts["tab-bond"].address,
    TAB_ROUNDS_ADDRESS: deployment.contracts["tab-rounds"].address,
    GATEWAY_SERVICES_FILE: localFile,
    DEMO_SERVICES_TOKEN: token,
  };
  const start = (name, script, env) => {
    const child = spawn(process.execPath, [join(REPO, script)], { env: { ...baseEnv, ...env }, stdio: ["ignore", "inherit", "pipe"] });
    child.stderr.on("data", (chunk) => process.stderr.write(`[${name}] ${chunk}`));
    children.push(child);
    return child;
  };
  start("services", "apps/services/dist/main.js", { DEMO_SERVICES_HOST: "127.0.0.1" });
  start("gateway", "apps/gateway/dist/main.js", {
    GATEWAY_PORT: String(GATEWAY_PORT),
    GATEWAY_HOST: "127.0.0.1",
    GATEWAY_DATA_DIR: join(scratch, "gateway"),
    GATEWAY_OPERATOR_MNEMONIC_FILE: servicesKeyFile,
    GATEWAY_FLUSH_INTERVAL_MS: "5000",
  });
  const GATEWAY = `http://127.0.0.1:${GATEWAY_PORT}`;
  for (let i = 0; ; i += 1) {
    const ok = await fetch(`${GATEWAY}/health`).then((r) => r.ok, () => false);
    if (ok) break;
    if (i > 60) die("the local gateway did not answer /health");
    await sleep(1_000);
  }
  const head = Number((await rest(network, "/cosmos/base/tendermint/v1beta1/blocks/latest")).body.block.header.height);
  record.data.gateway = { url: GATEWAY, operator: operator.address, started_at_height: head };
  record.save();

  console.log("== one metered call per tool through MCP");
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
  const client = new Client({ name: "tab-services-check", version: "0.1.0" }, { capabilities: {} });
  await client.connect(transport);
  const invoke = async (name, input) => (await client.callTool({ name, arguments: input })).structuredContent;
  const calls = [];
  try {
    const discovered = await invoke("tab_discover", {});
    for (const s of file.services) {
      const found = discovered?.services?.find((d) => d.serviceId === s.serviceId);
      check(found?.endpoint?.startsWith(GATEWAY) && found.tools?.length === s.tools.length, `tab_discover lists ${s.serviceId} with its ${s.tools.length} priced tool(s)`, JSON.stringify(found));
    }
    for (const call of CALLS) {
      const output = await invoke("tab_call", call);
      check(output?.ok === true && output.charge !== undefined && output.prepay === undefined, `${call.serviceId} ${call.tool} answered on credit`, JSON.stringify(output).slice(0, 600));
      const result = output.result?.result ?? output.result;
      calls.push({
        service_id: call.serviceId,
        tool: call.tool,
        arguments: call.arguments,
        charged_umec: output.charge.amountBaseUnits,
        answer: typeof result?.sentence === "string" ? result.sentence : typeof result?.summary === "string" ? result.summary : JSON.stringify(result).slice(0, 300),
      });
      console.log(`       ${calls.at(-1).answer.slice(0, 160)}`);
    }
  } finally {
    await client.close();
  }
  record.data.calls = calls;
  record.save();

  // ---------------------------------------------------------------- 5. the gateway's batch
  console.log("== the gateway's record_deliveries");
  const until = Date.now() + WAIT_SECS * 1000;
  const found = [];
  while (Date.now() < until && found.reduce((n, b) => n + b.mine, 0) < CALLS.length) {
    await sleep(8_000);
    const query = `events=${encodeURIComponent(`message.sender='${operator.address}'`)}&order_by=ORDER_BY_DESC&limit=20&page=1`;
    const { body } = await rest(network, `/cosmos/tx/v1beta1/txs?${query}`);
    for (const tx of (body?.tx_responses ?? []).filter((t) => Number(t.height) >= head && t.code === 0)) {
      if (found.some((b) => b.hash === tx.txhash)) continue;
      const recorded = (tx.events ?? []).filter((e) => e.type === "wasm-tab_delivery_recorded").map((e) => Object.fromEntries(e.attributes.map((a) => [a.key, a.value])));
      const mine = recorded.filter((r) => r.agent === agent.address && file.services.some((s) => s.serviceId === r.service_id));
      if (mine.length > 0) found.push({ hash: tx.txhash, height: Number(tx.height), mine: mine.length, deliveries: recorded.length, gas_used: Number(tx.gas_used), at: tx.timestamp });
    }
  }
  stopAll();
  const recordedCalls = found.reduce((n, b) => n + b.mine, 0);
  check(recordedCalls >= CALLS.length, `record_deliveries recorded a1's ${CALLS.length} calls`, `${recordedCalls} found`);
  record.data.record_deliveries = found.map((b) => ({ ...b, signer: operator.address, sent_by: "the local gateway (services key)", link: `${network.explorer}/en-US/transactions/${b.hash}` }));
  record.save();
  for (const b of found) console.log(`  record_deliveries ${b.hash} at ${b.height}: ${b.mine} of a1's calls, gas ${b.gas_used}`);
}

// ---------------------------------------------------------------- 6. settle
console.log("== owner-a settles");
const did = (await book({ owner_by_address: { address: owner.address } })).owner.did;
const tabs = (await book({ tabs: { did, start_after: null, limit: 30 } })).tabs.filter((t) => t.denom === DENOM && t.last_seq > t.settled_seq && file.services.some((s) => s.serviceId === t.service_id));
const items = [];
let due = 0n;
for (const tab of tabs) {
  const amount = BigInt((await book({ due: { did, service_id: tab.service_id, denom: DENOM, through_seq: tab.last_seq } })).due);
  if (amount === 0n) continue;
  items.push({ did, service_id: tab.service_id, denom: DENOM, through_seq: tab.last_seq });
  due += amount;
}
if (items.length > 0) {
  const result = await run.send("owner-a settles the paid services", owner, [executeMsg(owner.address, BOOK, { settle_batch: { items } }, [{ denom: DENOM, amount: due.toString() }])]);
  if (result) {
    const settled = eventsOf(result.events, "wasm-tab_settled");
    record.data.settled = { tabs: items.map((i) => i.service_id), amount_umec: due.toString(), settled_events: settled.length };
    record.save();
    console.log(`  owner-a settled ${items.length} tab(s), ${due} umec`);
  }
} else console.log("  nothing due with these services");
console.log(`record ${record.file}`);
