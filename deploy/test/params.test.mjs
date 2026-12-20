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

test("version 2's instantiate fields: the timelock floor, the credit grace, the cover share and the cooldown", () => {
  const testnet = registryInstantiate({ curation: "c", tabContracts: [] });
  assert.equal(testnet.min_timelock_secs, 60);
  assert.ok(testnet.min_timelock_secs <= testnet.timelock_secs);
  // A fresh mainnet deploy starts at its 1 h launch timelock, so its floor is that hour.
  const mainnet = registryInstantiate({ curation: "c", tabContracts: [] }, MAINNET);
  assert.equal(mainnet.min_timelock_secs, 3_600);
  assert.equal(MAINNET.registry_min_timelock_secs, 86_400);
  assert.ok(MAINNET.registry_min_timelock_secs <= MAINNET.registry_timelock_secs);
  for (const p of [TESTNET, MAINNET]) {
    const bond = bondInstantiate(addrs, p);
    assert.equal(bond.credit_grace_secs, p.bond_credit_grace_secs);
    // The bond refuses a grace of the notice or more.
    assert.ok(bond.credit_grace_secs < bond.notice_secs);
    const book = bookInstantiate(addrs, p);
    assert.equal(book.cover_share_bps, 5_000);
    assert.ok(book.lost_dispute_cooldown_secs >= 1 && book.lost_dispute_cooldown_secs <= 365 * 86_400);
    // tab-book's fee cap since version 2.
    assert.ok(book.protocol_fee_bps <= 500);
  }
  assert.equal(bookInstantiate(addrs).lost_dispute_cooldown_secs, 600);
  assert.equal(bookInstantiate(addrs, MAINNET).lost_dispute_cooldown_secs, 2_592_000);
});
