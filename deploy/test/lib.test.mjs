// The deploy scripts' pure helpers: the mainnet probe batch and its approval
// id, fee estimates, network selection and the instantiate2 address.
//
//   cd deploy && pnpm test

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { fromHex } from "@cosmjs/encoding";
import { NETWORKS } from "../lib/networks.mjs";
import { estimateFee, probeBatch } from "../lib/mainnet-probe.mjs";
import { instantiate2Address } from "../lib/kit.mjs";
import { TESTNET, VAULT, vaultInstantiate } from "../lib/params.mjs";

const artifact = { sha256: "1cd9535f8f8e9bbf3b92d6f8343623ac486409ef44a4297d6b8553a15dd54fa9", bytes: 267_038 };
const deployer = "me15hcnkqxpqdu5g6l8a3qkdyugsv0wna86rcj7a6";

test("the probe batch id names exactly one batch", () => {
  const first = probeBatch({ network: NETWORKS.mainnet, deployer, artifact });
  assert.match(first.id, /^[0-9a-f]{16}$/);
  assert.equal(probeBatch({ network: NETWORKS.mainnet, deployer, artifact }).id, first.id, "stable for the same batch");
  assert.notEqual(probeBatch({ network: NETWORKS.mainnet, deployer, artifact: { ...artifact, sha256: "00".repeat(32) } }).id, first.id, "another artifact");
  assert.notEqual(probeBatch({ network: NETWORKS.mainnet, deployer: "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m", artifact }).id, first.id, "another signer");
  assert.notEqual(probeBatch({ network: NETWORKS.testnet, deployer, artifact }).id, first.id, "another network");
  const kinds = first.batch.steps.map((step) => step.msg ?? "query");
  assert.deepEqual(kinds, ["/cosmwasm.wasm.v1.MsgStoreCode", "/cosmwasm.wasm.v1.MsgInstantiateContract", "/cosmwasm.wasm.v1.MsgExecuteContract", "query"]);
  assert.equal(first.batch.chain_id, "me-chain");
});

test("fees are simulated gas plus 30% at the minimum gas price, never under the 10,000 umec floor", () => {
  const price = { numerator: 2n, denominator: 100n }; // 0.02 umec per gas
  assert.equal(estimateFee(NETWORKS.mainnet, price, 10_934_431), 284_296n);
  assert.equal(estimateFee(NETWORKS.mainnet, price, 195_614), 10_000n);
});

test("only probe.mjs and mainnet.mjs (each behind an approved batch id) may name mainnet; every other script refuses it", () => {
  const deployDir = fileURLToPath(new URL("..", import.meta.url));
  for (const script of ["deploy.mjs", "upgrade.mjs", "migrate-check.mjs", "simulate.mjs", "whoami.mjs", "did-check.mjs"]) {
    const run = spawnSync(process.execPath, [script, "--network", "mainnet"], { cwd: deployDir, encoding: "utf8" });
    assert.equal(run.status, 1, script);
    assert.match(run.stderr, /never touches mainnet/, script);
  }
});

test("instantiate2 addresses match cosmjs's published vector", () => {
  const address = instantiate2Address(
    fromHex("13a1fc994cc6d1c81b746ee0c0ff6f90043875e0bf1d9be6b7d779fc978dc2a5"),
    "purple1nxvenxve42424242hwamhwamenxvenxvhxf2py",
    fromHex("61"),
    "purple",
  );
  assert.equal(address, "purple1t6r960j945lfv8mhl4mage2rg97w63xeynwrupum2s2l7em4lprs9ce5hk");
});

test("the preflight finds an upgrade plan in either proposal form", async () => {
  const { upgradePlanOf } = await import("../lib/mainnet-probe.mjs");
  const plan = { name: "v2.0.20", height: "16559125" };
  assert.deepEqual(upgradePlanOf([{ "@type": "/cosmos.upgrade.v1beta1.MsgSoftwareUpgrade", plan }]), plan);
  // How ME's own upgrade proposals arrive: a legacy proposal wrapped in MsgExecLegacyContent.
  assert.deepEqual(
    upgradePlanOf([{ "@type": "/cosmos.gov.v1.MsgExecLegacyContent", content: { "@type": "/cosmos.upgrade.v1beta1.SoftwareUpgradeProposal", plan } }]),
    plan,
  );
  assert.equal(upgradePlanOf([{ "@type": "/cosmos.bank.v1beta1.MsgSend" }]), undefined);
  assert.equal(upgradePlanOf([{ "@type": "/cosmos.gov.v1.MsgExecLegacyContent", content: { "@type": "/cosmos.gov.v1beta1.TextProposal" } }]), undefined);
});

test("the testnet vault keeps the production rates with a 300 s hold, inside the contract's bounds", () => {
  const msg = vaultInstantiate({ registry: "r", book: "b", bond: "o", treasury: "t" });
  assert.deepEqual(Object.keys(msg).sort(), ["bond", "book", "denom", "params", "registry", "share_decimals", "share_name", "share_symbol", "treasury"]);
  assert.equal(msg.params.min_hold_secs, 300);
  // tab-book refuses financing that pays a service less than half of face.
  assert.ok(VAULT.params.advance_bps - VAULT.params.discount_bps >= 5_000);
  // The Bond a service keeps covers every loss on its advances.
  assert.ok(VAULT.params.bond_cover_bps <= 10_000);
  // The hold is at least one settlement window, so a deposit cannot ride one settlement in and out.
  assert.ok(VAULT.params.min_hold_secs >= TESTNET.max_settlement_window_secs);
});
