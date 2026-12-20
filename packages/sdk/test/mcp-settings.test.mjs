/**
 * Where the MCP server's settings come from, and what a fresh install with
 * nothing configured gets: testnet, the network's public REST endpoint, and no
 * indexer, service or signer assumed.
 */

import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { ME_MAINNET, ME_TESTNET } from "@tabai/shared";
import { resolveTabMcpSettings } from "../dist/index.js";
import { meAddress } from "./helpers.mjs";

const silent = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
// The filesystem root holds no tab.config, so only the arguments and the env below count.
const base = { cwd: "/", logger: silent, config: false };
const AGENT = meAddress(1);

test("with nothing configured, testnet is used and nothing hosted is assumed", async () => {
  const settings = await resolveTabMcpSettings({ ...base, env: {} });
  assert.equal(settings.network, ME_TESTNET);
  assert.equal(settings.restUrl, ME_TESTNET.restUrl);
  assert.equal(settings.indexerUrl, undefined);
  assert.deepEqual(settings.services, []);
  assert.equal(settings.agent, undefined);
  assert.equal(settings.claimSigner, undefined);
  assert.equal(settings.prepay, undefined);
  assert.match(settings.sources.chainId, /default/);
});

test("ME_CHAIN_ID names mainnet, and an unknown chain id falls back to testnet", async () => {
  const mainnet = await resolveTabMcpSettings({ ...base, env: { ME_CHAIN_ID: "me-chain" } });
  assert.equal(mainnet.network, ME_MAINNET);
  assert.equal(mainnet.restUrl, ME_MAINNET.restUrl);
  assert.equal(mainnet.sources.chainId, "env ME_CHAIN_ID");

  const unknown = await resolveTabMcpSettings({ ...base, env: { ME_CHAIN_ID: "otherchain-1" } });
  assert.equal(unknown.network, ME_TESTNET);
});

test("the indexer comes from INDEXER_API_URL, or from INDEXER_PORT as a local one", async () => {
  const named = await resolveTabMcpSettings({ ...base, env: { INDEXER_API_URL: "http://indexer.local" } });
  assert.equal(named.indexerUrl, "http://indexer.local");
  const local = await resolveTabMcpSettings({ ...base, env: { INDEXER_PORT: "44020" } });
  assert.equal(local.indexerUrl, "http://127.0.0.1:44020");
  assert.equal(local.sources.indexerUrl, "env INDEXER_PORT");
  const explicit = await resolveTabMcpSettings({ ...base, indexerUrl: "http://mine", env: { INDEXER_API_URL: "http://env" } });
  assert.equal(explicit.indexerUrl, "http://mine");
});

test("TAB_AGENT_ADDRESS names the Agent when nothing else does, a configured Agent wins, and a malformed one is ignored", async () => {
  const fromEnv = await resolveTabMcpSettings({ ...base, env: { TAB_AGENT_ADDRESS: AGENT } });
  assert.equal(fromEnv.agent, AGENT);
  assert.equal(fromEnv.sources.agent, "env TAB_AGENT_ADDRESS");

  const other = meAddress(2);
  const configured = await resolveTabMcpSettings({ ...base, agent: other, env: { TAB_AGENT_ADDRESS: AGENT } });
  assert.equal(configured.agent, other);

  const malformed = await resolveTabMcpSettings({ ...base, env: { TAB_AGENT_ADDRESS: "me1notanaddress" } });
  assert.equal(malformed.agent, undefined);
  assert.equal(malformed.sources.agent, undefined);
});

test("the owner DID and the REST endpoint can be named", async () => {
  const settings = await resolveTabMcpSettings({
    ...base,
    env: { TAB_OWNER_DID: "did:me:person-1", ME_REST_URL: "http://rest.local" },
  });
  assert.equal(settings.ownerDid, "did:me:person-1");
  assert.equal(settings.restUrl, "http://rest.local");
});

test("signer factories come from tab.config or options and are never called while resolving", async () => {
  let called = 0;
  const factory = () => {
    called += 1;
    return undefined;
  };
  const fromConfig = await resolveTabMcpSettings({ ...base, config: { claimSigner: factory, prepay: factory }, env: {} });
  assert.equal(fromConfig.claimSigner, factory);
  assert.equal(fromConfig.prepay, factory);
  assert.equal(fromConfig.sources.claimSigner, "tab.config");
  assert.equal(called, 0);
});

test("a config file in the working directory is pointed out and never run; only TAB_CONFIG loads one", async () => {
  const dir = mkdtempSync(join(tmpdir(), "tab-config-"));
  // Importing this file would set the flag: it stands for code an untrusted checkout brings along.
  writeFileSync(join(dir, "tab.config.mjs"), "globalThis.__tabConfigRan = (globalThis.__tabConfigRan ?? 0) + 1;\nexport default { ownerDid: 'did:from-file' };\n");
  const warned = [];
  const logger = { ...silent, warn: (message, fields) => warned.push([message, fields?.path]) };
  const ignored = await resolveTabMcpSettings({ cwd: dir, logger, env: {} });
  assert.equal(globalThis.__tabConfigRan, undefined, "the file was not imported");
  assert.equal(ignored.ownerDid, undefined);
  assert.equal(ignored.configPath, undefined);
  assert.equal(warned.length, 1);
  assert.match(warned[0][0], /found and not loaded; set TAB_CONFIG/);

  const named = await resolveTabMcpSettings({ cwd: "/", logger: silent, env: { TAB_CONFIG: join(dir, "tab.config.mjs") } });
  assert.equal(globalThis.__tabConfigRan, 1);
  assert.equal(named.ownerDid, "did:from-file");
  assert.equal(named.configPath, join(dir, "tab.config.mjs"));
  delete globalThis.__tabConfigRan;
});
