/**
 * `connect` is idempotent and writes no key.
 *
 * Both claims are load-bearing. Idempotent, because the file being edited is one
 * the MCP client also writes, and a command that rewrote it on every run would
 * churn somebody's editor configuration. No key, because the alternative is a
 * signing key sitting in a JSON file that a desktop application rewrites, syncs
 * and quotes in its own logs.
 *
 * Every test runs against a temporary directory and an explicit environment, so
 * nothing here can read or write a real client config on the machine running it.
 */

import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import {
  MCP_CLIENT_IDS,
  TAB_SERVER_KEY,
  assertNoSecret,
  buildTabStanza,
  detectMcpClients,
  mergeTabStanza,
  parseFlags,
  runCli,
  runConnect,
  runDoctor,
  unifiedDiff,
} from "../dist/cli/index.js";
import { ME_MAINNET, ME_TESTNET } from "@tabai/shared";
import { FakeMeChain } from "@tabai/chain/testing";
import { meAddress } from "./helpers.mjs";

/** No test reaches a real chain: doctor and connect read this stand-in. */
const chain = new FakeMeChain();

const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

const AGENT = meAddress(1);
const KEY_SHAPED = "11".repeat(32);

const settings = (overrides = {}) => ({
  rpcUrl: "http://127.0.0.1:1",
  contracts: {},
  appUrl: undefined,
  serviceDirectory: undefined,
  agentKey: undefined,
  feeGranter: undefined,
  prepayMax: undefined,
  agent: AGENT,
  ownerDid: undefined,
  indexerUrl: undefined,
  network: ME_TESTNET,
  restUrl: "http://rest.test",
  services: [],
  strategyId: undefined,
  claimSigner: undefined,
  prepay: undefined,
  autoSettle: undefined,
  sources: {},
  ...overrides,
});

/** A REST endpoint that answers `node_info` for one network and records what was asked. */
const nodeInfo = (network) => {
  const calls = [];
  const send = async (url) => {
    calls.push(url);
    return { status: 200, json: async () => ({ default_node_info: { network }, application_version: { version: "v2.0.20" } }) };
  };
  send.calls = calls;
  return send;
};

/** A temporary directory that cleans itself up. */
function sandbox(t) {
  const dir = mkdtempSync(join(tmpdir(), "tab-cli-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));

/** Every string anywhere in a value, so a key cannot hide behind nesting. */
function allStrings(value, found = []) {
  if (typeof value === "string") found.push(value);
  else if (Array.isArray(value)) value.forEach((entry) => allStrings(entry, found));
  else if (value !== null && typeof value === "object") Object.values(value).forEach((entry) => allStrings(entry, found));
  return found;
}

// ---------------------------------------------------------------- detection

test("every known client has a config path on this platform, or is honestly absent", () => {
  for (const os of ["linux", "darwin", "win32"]) {
    const targets = detectMcpClients({ os, env: { APPDATA: "C:\\Users\\tester\\AppData\\Roaming" }, cwd: "/tmp/project" });
    assert.deepEqual(targets.map((target) => target.id), [...MCP_CLIENT_IDS]);
    for (const target of targets) {
      assert.ok(target.configPath !== undefined, `${target.id} on ${os} resolves a path`);
      assert.ok(target.configPath.length > 0);
    }
  }
});

test("a Windows detection with no APPDATA reports the clients that need it as absent, not as a guessed path", () => {
  const targets = detectMcpClients({ os: "win32", env: {}, cwd: "/tmp/project" });
  const desktop = targets.find((target) => target.id === "claude-desktop");
  assert.equal(desktop.configPath, undefined);
  // Claude Code is project-scoped and needs no APPDATA, so it still resolves.
  assert.ok(targets.find((target) => target.id === "claude-code").configPath.endsWith(".mcp.json"));
});

// ---------------------------------------------------------------- the stanza

test("the stanza runs this build's own bin with node, and carries publishable env only", () => {
  const stanza = buildTabStanza({ ME_CHAIN_ID: "mechain_400-1", INDEXER_API_URL: "https://indexer.example" });
  assert.equal(stanza.command, "node");
  assert.equal(stanza.args.length, 2);
  assert.match(stanza.args[0], /bin[\\/]tab\.mjs$/);
  assert.ok(existsSync(stanza.args[0]), "the bin the stanza names exists");
  assert.equal(stanza.args[1], "mcp");
  assert.deepEqual(stanza.env, { ME_CHAIN_ID: "mechain_400-1", INDEXER_API_URL: "https://indexer.example" });
});

test("assertNoSecret refuses a key by shape and by name, and passes the real stanza", () => {
  assert.equal(assertNoSecret(buildTabStanza({ ME_REST_URL: "https://rest.example" })).ok, true);

  const byShape = assertNoSecret({ command: "node", env: { SOMETHING: "ab".repeat(32) } });
  assert.equal(byShape.ok, false);
  assert.equal(byShape.error.code, "STANZA_CARRIES_SECRET");
  assert.match(byShape.error.message, /signing key/);

  // A prefixed form is refused too.
  assert.equal(assertNoSecret({ env: { X: `0x${"ab".repeat(32)}` } }).ok, false);

  for (const name of ["AGENT_PRIVATE_KEY", "apiKey", "SESSION_TOKEN", "mnemonic"]) {
    const byName = assertNoSecret({ env: { [name]: "anything" } });
    assert.equal(byName.ok, false, `${name} must be refused by name`);
  }
});

test("merging keeps every other server and every other top-level key", () => {
  const previous = {
    theme: "dark",
    mcpServers: { other: { command: "node", args: ["other.js"] } },
  };
  const merged = mergeTabStanza(previous, buildTabStanza());
  assert.equal(merged.ok, true);
  assert.equal(merged.value.merged.theme, "dark");
  assert.deepEqual(merged.value.merged.mcpServers.other, { command: "node", args: ["other.js"] });
  assert.equal(merged.value.merged.mcpServers[TAB_SERVER_KEY].command, "node");
  assert.equal(merged.value.hadStanza, false);
  assert.equal(merged.value.changed, true);
});

test("merging refuses a file whose mcpServers key is not an object rather than replacing it", () => {
  const merged = mergeTabStanza({ mcpServers: "yes please" }, buildTabStanza());
  assert.equal(merged.ok, false);
  assert.equal(merged.error.code, "CONFIG_MCP_SERVERS_INVALID");
});

test("merging replaces a secret that was under the tab key, and leaves another server's alone", () => {
  const previous = { mcpServers: { tab: { command: "node", env: { PRIVATE_KEY: "x" } } } };
  const merged = mergeTabStanza(previous, buildTabStanza());
  assert.equal(merged.ok, true);
  assert.equal(merged.value.merged.mcpServers.tab.env, undefined, "the tab key is replaced, so the secret is gone");

  // Another server's API key is that server's business. Refusing on it would make
  // connect fail on exactly the machines that already use MCP, and dropping it
  // would break their setup, so it is carried through untouched.
  const other = mergeTabStanza({ mcpServers: { other: { env: { API_KEY: "sk-live-abc" } } } }, buildTabStanza());
  assert.equal(other.ok, true);
  assert.equal(other.value.merged.mcpServers.other.env.API_KEY, "sk-live-abc");
  assert.equal(other.value.merged.mcpServers.tab.command, "node");
});

// ---------------------------------------------------------------- connect

test("connect writes the stanza, is idempotent on a second run, and backs up only when it changes", async (t) => {
  const dir = sandbox(t);
  const configPath = join(dir, "mcp.json");
  const at = new Date("2026-09-06T12:00:00.000Z");

  const first = await runConnect({
    chain,
    settings: settings(),
    configPath,
    env: { INDEXER_API_URL: "https://indexer.example" },
    now: () => at,
    logger: silent,
  });
  assert.equal(first.ok, true, first.ok ? "" : first.error.message);
  assert.equal(first.value.changed, true);
  assert.equal(first.value.hadStanza, false);
  assert.equal(first.value.backupPath, undefined, "there was no file to back up");
  assert.ok(existsSync(configPath));

  const written = readJson(configPath);
  assert.equal(written.mcpServers.tab.args[1], "mcp");
  assert.equal(written.mcpServers.tab.env.ME_CHAIN_ID, "mechain_400-1");
  assert.equal(written.mcpServers.tab.env.TAB_AGENT_ADDRESS, AGENT);
  assert.equal(written.mcpServers.tab.env.INDEXER_API_URL, "https://indexer.example");

  const second = await runConnect({
    chain,
    settings: settings(),
    configPath,
    env: { INDEXER_API_URL: "https://indexer.example" },
    now: () => at,
    logger: silent,
  });
  assert.equal(second.ok, true);
  assert.equal(second.value.changed, false, "the second run writes nothing");
  assert.equal(second.value.hadStanza, true);
  assert.equal(second.value.backupPath, undefined, "an unchanged run takes no backup");
  assert.equal(second.value.diff, "");
  assert.deepEqual(readJson(configPath), written, "the file is byte-identical after the second run");
  assert.deepEqual(
    readdirSync(dir).filter((name) => name.includes("tab-backup")),
    [],
    "no backup was left behind by the idempotent run",
  );
});

test("connect backs up the previous file when it does change it, and keeps other servers", async (t) => {
  const dir = sandbox(t);
  const configPath = join(dir, "mcp.json");
  writeFileSync(configPath, `${JSON.stringify({ mcpServers: { other: { command: "node" } } }, null, 2)}\n`);

  const report = await runConnect({
    chain,
    settings: settings(),
    configPath,
    env: {},
    now: () => new Date("2026-09-06T12:00:00.000Z"),
    logger: silent,
  });
  assert.equal(report.ok, true, report.ok ? "" : report.error.message);
  assert.equal(report.value.changed, true);
  assert.ok(report.value.backupPath !== undefined);
  assert.deepEqual(readJson(report.value.backupPath), { mcpServers: { other: { command: "node" } } });
  assert.deepEqual(readJson(configPath).mcpServers.other, { command: "node" });
  assert.match(report.value.diff, /\+\s+"tab"/);
});

test("connect writes no private key, under any environment", async (t) => {
  const dir = sandbox(t);
  const configPath = join(dir, "mcp.json");

  // Secrets an operator's environment may carry, set to key-shaped values.
  const hostile = {
    ME_REST_URL: "https://rest.example",
    INDEXER_API_URL: "https://indexer.example",
    AGENT_PRIVATE_KEY: "11".repeat(32),
    DEPLOYER_MNEMONIC: "twelve words of a placeholder phrase that is not a real wallet at all",
    GATEWAY_OPERATOR_KEY: "44".repeat(32),
    TAB_AGENT_MNEMONIC: "twelve other words standing in for an agent phrase in this test only",
    TAB_AGENT_PRIVATE_KEY: "55".repeat(32),
    DATABASE_URL: "postgres://tab:tab@127.0.0.1:44050/tab",
  };

  const report = await runConnect({ settings: settings(), configPath, env: hostile, logger: silent });
  assert.equal(report.ok, true, report.ok ? "" : report.error.message);

  const raw = readFileSync(configPath, "utf8");
  for (const [name, value] of Object.entries(hostile)) {
    if (name === "ME_REST_URL" || name === "INDEXER_API_URL") continue;
    assert.ok(!raw.includes(value), `${name} must not reach the config file`);
    assert.ok(!raw.includes(name), `${name} must not even be named in the config file`);
  }
  // And nothing key-shaped got in by another route.
  for (const value of allStrings(readJson(configPath))) {
    assert.ok(!/^(0x)?[0-9a-fA-F]{64}$/.test(value), `\`${value}\` is key-shaped and must not be written`);
  }
  assert.equal(assertNoSecret(readJson(configPath).mcpServers.tab).ok, true);
});

test("connect on a dry run prints the change and writes nothing", async (t) => {
  const dir = sandbox(t);
  const configPath = join(dir, "mcp.json");
  const report = await runConnect({ settings: settings(), configPath, env: {}, dryRun: true, logger: silent });
  assert.equal(report.ok, true);
  assert.equal(report.value.dryRun, true);
  assert.equal(report.value.changed, true, "it reports what would change");
  assert.ok(report.value.diff.includes(`"${TAB_SERVER_KEY}"`));
  assert.equal(existsSync(configPath), false, "and writes nothing");
});

test("connect leaves a config file it cannot parse exactly as it found it", async (t) => {
  const dir = sandbox(t);
  const configPath = join(dir, "mcp.json");
  writeFileSync(configPath, "{ not json at all");
  const report = await runConnect({ settings: settings(), configPath, env: {}, logger: silent });
  assert.equal(report.ok, false);
  assert.equal(report.error.code, "CONFIG_MALFORMED");
  assert.equal(readFileSync(configPath, "utf8"), "{ not json at all");
  assert.deepEqual(readdirSync(dir), ["mcp.json"], "no backup, no rewrite");
});

test("connect refuses an unknown client id and names the clients it knows", async (t) => {
  const dir = sandbox(t);
  const cwd = join(dir, "project");
  const report = await runConnect({
    chain,
    settings: settings(),
    client: "nonesuch",
    env: {},
    cwd,
    logger: silent,
  });
  assert.equal(report.ok, false);
  assert.equal(report.error.code, "CLIENT_UNKNOWN");
  assert.match(report.error.message, /claude-code/);
});

// ---------------------------------------------------------------- the diff

test("the diff shows the added lines with context and elides the rest", () => {
  const before = `${JSON.stringify({ a: 1, b: 2, c: 3, d: 4, e: 5, mcpServers: {} }, null, 2)}\n`;
  const after = `${JSON.stringify({ a: 1, b: 2, c: 3, d: 4, e: 5, mcpServers: { tab: { command: "node" } } }, null, 2)}\n`;
  const diff = unifiedDiff(before, after);
  assert.match(diff, /^@@/m, "unchanged runs are elided");
  assert.match(diff, /\+\s+"tab"/);
  assert.ok(!diff.includes('\n "a": 1'), "distant context is not printed");
  assert.equal(unifiedDiff(before, before), "", "no change is no diff");
});

// ---------------------------------------------------------------- doctor

test("doctor reports a client config with no tab stanza as a warning, and one with a key as a failure", async (t) => {
  const dir = sandbox(t);
  const empty = join(dir, "empty.json");
  writeFileSync(empty, "{}\n");

  const withoutStanza = await runDoctor({ chain, settings: settings(), fetchImpl: nodeInfo("mechain_400-1"), clientConfigPath: empty, logger: silent });
  const clientCheck = withoutStanza.checks.find((check) => check.name === "mcp-client-config");
  assert.equal(clientCheck.status, "warn", "a missing stanza is a warning, not a failure");

  const compromised = join(dir, "compromised.json");
  writeFileSync(
    compromised,
    `${JSON.stringify({ mcpServers: { tab: { command: "node", env: { AGENT_PRIVATE_KEY: KEY_SHAPED } } } }, null, 2)}\n`,
  );
  const withKey = await runDoctor({ chain, settings: settings(), fetchImpl: nodeInfo("mechain_400-1"), clientConfigPath: compromised, logger: silent });
  const keyCheck = withKey.checks.find((check) => check.name === "mcp-client-config");
  assert.equal(keyCheck.status, "fail");
  assert.equal(withKey.ok, false);
  assert.ok(!JSON.stringify(withKey).includes(KEY_SHAPED), "the key appears nowhere in the report");
});

test("doctor checks the chain id the REST endpoint answers against the configured network", async () => {
  const matching = nodeInfo("mechain_400-1");
  const good = await runDoctor({ chain, settings: settings(), fetchImpl: matching, logger: silent });
  const restCheck = good.checks.find((check) => check.name === "chain");
  assert.equal(restCheck.status, "pass");
  assert.match(restCheck.detail, /mechain_400-1 running v2\.0\.20/);
  assert.equal(matching.calls[0], "http://rest.test/cosmos/base/tendermint/v1beta1/node_info");

  const wrong = await runDoctor({ chain, settings: settings({ network: ME_MAINNET }), fetchImpl: nodeInfo("mechain_400-1"), logger: silent });
  const mismatch = wrong.checks.find((check) => check.name === "chain");
  assert.equal(mismatch.status, "fail");
  assert.match(mismatch.detail, /expects me-chain/);
  assert.equal(wrong.ok, false);
});

test("doctor fails on a REST endpoint that cannot be read, and warns when no agent key is configured", async () => {
  const report = await runDoctor({
    chain,
    settings: settings(),
    fetchImpl: async () => {
      throw new Error("connect ECONNREFUSED");
    },
    timeoutMs: 1500,
    logger: silent,
  });
  assert.equal(report.checks.find((check) => check.name === "chain").status, "fail");
  assert.equal(report.checks.find((check) => check.name === "agent-key").status, "warn");
  assert.equal(report.ok, false);
});

// ---------------------------------------------------------------- the entry point

test("the CLI answers help and an unknown command without throwing", async () => {
  const lines = [];
  const io = { out: (line) => lines.push(line), err: (line) => lines.push(line) };

  assert.equal(await runCli([], { io }), 0);
  assert.match(lines.join("\n"), /payout rounds and post-paid billing on ME Network/);

  lines.length = 0;
  assert.equal(await runCli(["teleport"], { io }), 1);
  assert.match(lines.join("\n"), /is not a command/);

  lines.length = 0;
  assert.equal(await runCli(["--version"], { io }), 0);
  const manifest = JSON.parse(readFileSync(join(dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8"));
  assert.equal(lines[0], manifest.version);
});

test("the CLI connect command is idempotent end to end and prints the no-key guarantee", async (t) => {
  const dir = sandbox(t);
  const configPath = join(dir, "mcp.json");
  const env = { INDEXER_API_URL: "https://indexer.example", AGENT_PRIVATE_KEY: KEY_SHAPED };
  // The indexer is unreachable by construction, so the run never touches the network.
  const fetchImpl = async () => {
    throw new Error("offline");
  };

  const first = [];
  assert.equal(
    await runCli(["connect", "--config", configPath], { io: { out: (l) => first.push(l), err: (l) => first.push(l) }, env, cwd: dir, fetchImpl }),
    0,
  );
  assert.match(first.join("\n"), /No private key was written/);
  assert.match(first.join("\n"), /Added the tab server stanza/);

  const second = [];
  assert.equal(
    await runCli(["connect", "--config", configPath], { io: { out: (l) => second.push(l), err: (l) => second.push(l) }, env, cwd: dir, fetchImpl }),
    0,
  );
  assert.match(second.join("\n"), /Already connected/);
  assert.ok(!readFileSync(configPath, "utf8").includes(KEY_SHAPED));
});

// ---------------------------------------------------------------- flags

test("a boolean flag never swallows the token after it", () => {
  const dry = parseFlags(["connect", "--dry-run", "claude-code", "--config", "mcp.json"]);
  assert.equal(dry.ok, true);
  assert.deepEqual(dry.value.positional, ["connect", "claude-code"]);
  assert.ok(dry.value.booleans.has("dry-run"));
  assert.equal(dry.value.values["config"], "mcp.json");

  const http = parseFlags(["mcp", "--http", "stray", "--port", "44099"]);
  assert.ok(http.ok && http.value.booleans.has("http"));
  assert.equal(http.value.values["port"], "44099");

  // Written out, a boolean takes true or false and nothing else.
  assert.equal(parseFlags(["mcp", "--http=true"]).value.booleans.has("http"), true);
  assert.equal(parseFlags(["mcp", "--http=false"]).value.booleans.has("http"), false);
  assert.equal(parseFlags(["mcp", "--http=yes"]).error.code, "FLAG_NOT_BOOLEAN");
  assert.equal(parseFlags(["connect", "--config"]).error.code, "FLAG_VALUE_MISSING");
});

test("connect --dry-run followed by a word stays a dry run and writes nothing", async (t) => {
  const dir = sandbox(t);
  const configPath = join(dir, "mcp.json");
  const lines = [];
  const code = await runCli(["connect", "--dry-run", "claude-code", "--config", configPath], {
    io: { out: (l) => lines.push(l), err: (l) => lines.push(l) },
    env: {},
    cwd: dir,
    fetchImpl: async () => {
      throw new Error("offline");
    },
  });
  assert.equal(code, 0, lines.join("\n"));
  assert.match(lines.join("\n"), /Dry run/);
  assert.equal(existsSync(configPath), false, "a dry run writes nothing");
});

/** A TCP port nothing on this machine is listening on right now. */
async function freePort() {
  const { createServer } = await import("node:net");
  return new Promise((resolve, reject) => {
    const probe = createServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const { port } = probe.address();
      probe.close(() => resolve(port));
    });
  });
}

test("mcp --http followed by a word still serves HTTP, not stdio", async (t) => {
  const dir = sandbox(t);
  const lines = [];
  const port = await freePort();
  let serving;
  t.after(async () => {
    await serving?.close();
  });
  const code = await runCli(["mcp", "--http", "stray", "--port", String(port), "--host", "127.0.0.1"], {
    io: { out: (l) => lines.push(l), err: (l) => lines.push(l) },
    env: {},
    cwd: dir,
    onServing: (bound) => {
      serving = bound;
    },
  });
  assert.equal(code, 0, lines.join("\n"));
  assert.ok(serving !== undefined, "the HTTP transport was bound");
  assert.equal(serving.port, port);
  assert.match(lines.join("\n"), new RegExp(`MCP over streamable HTTP at http://127\\.0\\.0\\.1:${port}/mcp`));
  const answer = await fetch(`http://127.0.0.1:${port}/elsewhere`);
  assert.equal(answer.status, 404);
  assert.equal((await answer.json()).error.code, "ENDPOINT_UNKNOWN");
});

test("the CLI settle command refuses to broadcast when the process forbids it", async (t) => {
  const dir = sandbox(t);
  const lines = [];
  const code = await runCli(
    ["settle", "--service", "tab.demo.a", "--asset", "mechain_400-1:umec", "--amount", "1", "--broadcast"],
    { io: { out: (l) => lines.push(l), err: (l) => lines.push(l) }, env: {}, cwd: dir, allowBroadcast: false },
  );
  assert.equal(code, 1);
  assert.match(lines.join("\n"), /broadcasting is disabled/);
});
