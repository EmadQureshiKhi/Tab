#!/usr/bin/env node
/**
 * The demo agent, end to end, through the MCP server as a model would use it.
 *
 *   node scripts/demo-agent.mjs [--authorise <max base units>] [--calls <n>] [--mainnet]
 *
 * It starts `tab mcp` over stdio (this checkout's build of `packages/sdk`),
 * connects an MCP client, and runs the journey in `demo-agent-steps.mjs`:
 * discover Tab's paid services, call each several times on credit, call
 * until a 402 is answered with a prepay, then ask for the owner's settle link.
 * Any unexpected answer stops the run with exit code 1 and the tool's whole
 * answer; success prints a summary and exits 0.
 *
 * It needs the deployed contracts and a running gateway and services:
 *   ME_CHAIN_ID, TAB_BOOK_ADDRESS, TAB_REGISTRY_ADDRESS, TAB_BOND_ADDRESS,
 *   TAB_SERVICE_DIRECTORY (the gateway's /services URL), NEXT_PUBLIC_APP_URL,
 *   TAB_PREPAY_MAX_BASE_UNITS, and the agent's own key under the TAB_AGENT
 *   prefix (TAB_AGENT_MNEMONIC_FILE), optionally TAB_AGENT_FEE_GRANTER.
 * The agent must already be added by its owner with a cap above the person's
 * credit limit. `--authorise` first sends the agent's own `authorise` for each
 * service the journey calls up to that maximum (it needs gas: a balance or a fee grant).
 *
 * It signs with the agent's key on the network ME_CHAIN_ID names. On mainnet
 * (`me-chain`) that is real money, so it refuses unless `--mainnet` is passed.
 * Build first: `pnpm build`. Nothing here prints a key.
 */

import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

import { DEMO_CALLS, runDemoAgent } from "./demo-agent-steps.mjs";

const root = new URL("..", import.meta.url);
const sdkRequire = createRequire(new URL("packages/sdk/package.json", root));
const { Client } = await import(sdkRequire.resolve("@modelcontextprotocol/sdk/client/index.js"));
const { StdioClientTransport } = await import(sdkRequire.resolve("@modelcontextprotocol/sdk/client/stdio.js"));

const args = process.argv.slice(2);
const flag = (name) => {
  const index = args.indexOf(`--${name}`);
  return index === -1 ? undefined : args[index + 1];
};

const die = (message) => {
  process.stderr.write(`demo agent: ${message}\n`);
  process.exit(1);
};

if ((process.env.ME_CHAIN_ID ?? "").trim() === "me-chain" && !args.includes("--mainnet")) {
  die("ME_CHAIN_ID names mainnet (me-chain), where this agent spends real MEC on authorisations and prepayments; pass --mainnet to confirm, or set ME_CHAIN_ID=mechain_400-1 for testnet");
}
for (const name of ["TAB_BOOK_ADDRESS", "TAB_REGISTRY_ADDRESS", "TAB_SERVICE_DIRECTORY", "NEXT_PUBLIC_APP_URL", "TAB_PREPAY_MAX_BASE_UNITS"]) {
  if ((process.env[name] ?? "").trim() === "") die(`${name} is not set`);
}
if (!["TAB_AGENT_MNEMONIC_FILE", "TAB_AGENT_MNEMONIC", "TAB_AGENT_PRIVATE_KEY"].some((name) => (process.env[name] ?? "").trim() !== "")) {
  die("no agent key: set TAB_AGENT_MNEMONIC_FILE to a mode 600 file holding the agent's own mnemonic");
}

const authorise = flag("authorise");
if (authorise !== undefined) {
  if (!/^[1-9][0-9]*$/.test(authorise)) die("--authorise takes a whole number of base units");
  const chain = await import(new URL("packages/chain/dist/node.js", root).href);
  const key = await chain.loadKeyFromEnv(process.env, "TAB_AGENT");
  if (!key.ok) die(key.error.message);
  const config = chain.chainConfigFromEnv(process.env);
  if (!config.ok) die(config.error.message);
  const client = await chain.MeChainClient.connect(config.value);
  if (!client.ok) die(client.error.message);
  const granter = (process.env.TAB_AGENT_FEE_GRANTER ?? "").trim();
  const signing = new chain.MeSigningClient(client.value, chain.keySigner(key.value), granter === "" ? {} : { feeGranter: granter });
  const denom = config.value.network.assets[0].denom;
  const expiry = Math.floor(Date.now() / 1000) + 7 * 86_400;
  for (const serviceId of Object.keys(DEMO_CALLS)) {
    const sent = await signing.executeContract(process.env.TAB_BOOK_ADDRESS.trim(), { authorise: { service_id: serviceId, denom, max: authorise, expiry } });
    if (!sent.ok) die(`authorise ${serviceId} failed: ${sent.error.code}: ${sent.error.message}`);
    process.stderr.write(`demo agent: authorised ${serviceId} up to ${authorise} ${denom} in ${sent.value.hash}\n`);
  }
  client.value.disconnect();
}

const transport = new StdioClientTransport({
  command: process.execPath,
  args: [fileURLToPath(new URL("packages/sdk/bin/tab.mjs", root)), "mcp"],
  env: Object.fromEntries(Object.entries(process.env).filter(([, value]) => value !== undefined)),
  stderr: "inherit",
});
const client = new Client({ name: "tab-demo-agent", version: "0.1.0" }, { capabilities: {} });
await client.connect(transport);

const invoke = async (name, input) => {
  const answer = await client.callTool({ name, arguments: input });
  if (answer.structuredContent === undefined) die(`${name} answered without structured content: ${JSON.stringify(answer.content)}`);
  return answer.structuredContent;
};

let exitCode = 0;
try {
  const calls = flag("calls");
  const record = await runDemoAgent(invoke, {
    log: (line) => process.stderr.write(`demo agent: ${line}\n`),
    callsPerService: calls === undefined ? 3 : Number.parseInt(calls, 10),
    flushWaitMs: 60_000,
  });
  process.stdout.write(
    `${JSON.stringify(
      {
        calls: record.calls.length,
        onCredit: record.calls.filter((call) => call.ok && call.prepaid === null).length,
        prepaid: record.prepaid,
        settleLinks: record.settleLinks,
      },
      null,
      2,
    )}\n`,
  );
} catch (error) {
  process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  exitCode = 1;
} finally {
  await client.close();
}
process.exit(exitCode);
