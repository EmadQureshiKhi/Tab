import assert from "node:assert/strict";
import test from "node:test";

import { TESTNET, TESTNET_VAULT, MAINNET, bondInstantiate, bookInstantiate, registryInstantiate, vaultParams } from "../lib/params.mjs";

const addrs = { registry: "me1registry", bond: "me1bond", curation: "me1curation", treasury: "me1treasury" };

test("the testnet instantiate messages are the ones the live testnet was deployed with", () => {
  const book = bookInstantiate(addrs);
  assert.deepEqual(book.credit, [{ denom: "umec", tier_two: { baseline: "20000000", ceiling: "200000000" }, min_counterparty_contribution: null, min_bond: "1000000" }]);
  assert.equal(book.ramp_secs, 1_800);
  assert.equal(book.response_window_secs, 120);
  assert.equal(registryInstantiate({ curation: "c", tabContracts: [] }).timelock_secs, TESTNET.registry_timelock_secs);
  assert.equal(bondInstantiate(addrs).notice_secs, 840);
  assert.deepEqual(vaultParams(), TESTNET_VAULT);
});

test("mainnet starts at its launch timelock and carries both denoms", () => {
  assert.equal(registryInstantiate({ curation: "c", tabContracts: [] }, MAINNET).timelock_secs, 3_600);
  assert.equal(registryInstantiate({ curation: "c", tabContracts: [] }, MAINNET).migrate_delay_secs, 35 * 86_400);
  const book = bookInstantiate(addrs, MAINNET);
  assert.deepEqual(
    book.credit.map((c) => c.denom),
    ["umec", "uusdt"],
  );
  assert.deepEqual(vaultParams(MAINNET), MAINNET.vault);
});

test("mainnet's Bond notice covers the longest settlement window and a whole dispute, and every exit fits the migrate delay", () => {
  const m = MAINNET;
  const chain = m.response_window_secs + m.escalation_window_secs + m.ruling_window_secs;
  assert.ok(m.bond_notice_secs >= m.max_settlement_window_secs + chain);
  // A withdrawal while the vault is silent waits one more notice.
  assert.ok(2 * m.bond_notice_secs < m.registry_migrate_delay_secs);
  assert.ok(chain < m.registry_migrate_delay_secs);
  assert.ok(m.service_dispute_window_secs <= m.service_settlement_window_secs);
  assert.ok(m.service_settlement_window_secs <= m.max_settlement_window_secs);
  assert.ok(m.min_dispute_window_secs <= m.min_settlement_window_secs);
});
