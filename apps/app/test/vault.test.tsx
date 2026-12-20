/**
 * Tab Vault (phase two, testnet only): the screen's reads from chain
 * fixtures, its states, the realised share price history, a service's
 * financing panel, and the rule that no figure is ever a projection.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import type { TabBookContractTypes as Book, TabVaultContractTypes as Vault } from "@tabai/chain";
import { err, ok } from "@tabai/shared";

import { FinancingPanel, PriceHistoryChart, VaultView, type VaultViewProps } from "../components/app/screens/vault";
import { resolveContracts } from "../src/config/contracts";
import type { Query } from "../src/screens/owner";
import { coverUsedBps, decimalAtoms, loadFinancing, loadVault, priceText, realisedChangeBps, redeemBlocked, splitOf, type VaultSnapshot } from "../src/screens/vault";

const html = (node: React.ReactElement) => renderToStaticMarkup(node).replace(/<!-- -->/g, "");
const noop = () => undefined;
const VAULT = "me1yg603fzc5cfhw5qhudzfzqddlux6qx2eckmvfjr80fkzn8t2cjcssjep5z";
const BOND = "me165mtzdh6j3p43dutrj24qhre6hyfaskctyal8n5zut652hfkudvq2n9n8j";
const BOOK = "me1mmcu5h7zfg9e7ptzqh8hfvaphr95etlr07cfqjt8jattjpklfpts8wfccq";
const ME = "me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq";
const NOW = 1_800_000_000;
const PROJECTION = /\b(APY|APR|projected|expected (return|yield)|per year|annual)\b/i;

const params: Vault.VaultParams = { advance_bps: 8000, discount_bps: 150, bond_cover_bps: 9500, did_cap_bps: 500, treasury_share_bps: 1000, write_down_windows: 3, min_hold_secs: 300 };
const config: Vault.ConfigResponse = { registry: BOOK, book: BOOK, bond: BOND, treasury: ME, denom: "umec", params, pending_params: null };
const pool = (patch: Partial<Vault.PoolResponse> = {}): Vault.PoolResponse => ({
  denom: "umec",
  idle: "30000000",
  advanced: "1570000",
  clawback: "0",
  total_assets: "31570000",
  total_shares: "31570000",
  queued_shares: "0",
  queue_cash: "0",
  recovery_cash: "0",
  payable: "0",
  income: "0",
  losses: "0",
  share_price: "1",
  ...patch,
});
const point = (index: number, price: string, at: number): Vault.PricePoint => ({ index, height: 5_900_000 + index, at, share_price: price, total_assets: "1", total_shares: "1" });
const exposure: Vault.ServiceExposureResponse = { service_id: "tab.demo.b", advanced: "1570000", holdback: "400000", clawback: "0", payable: "0", required_bond: "1652632" };
const lender: Vault.LenderResponse = { address: ME, shares: "30000000", queued: "0", claimable: "0", value: "30000000", entries: [] };

/** A query that answers from a table keyed by contract and the query's one key. */
function fixtures(table: Record<string, unknown>): { query: Query; asked: string[] } {
  const asked: string[] = [];
  const query = (async (contract: string, msg: unknown) => {
    const key = `${contract}:${Object.keys(msg as object)[0]}`;
    asked.push(key);
    return key in table ? ok(table[key]) : err({ category: "CHAIN", code: "CONTRACT_ERROR", message: `no fixture for ${key}`, retryable: false });
  }) as Query;
  return { query, asked };
}

const vaultTable = (): Record<string, unknown> => ({
  [`${VAULT}:config`]: config,
  [`${VAULT}:pool`]: pool(),
  [`${VAULT}:token_info`]: { name: "Tab Vault MEC", symbol: "tvMEC", decimals: 8, total_supply: "31570000" },
  [`${VAULT}:price_history`]: { points: [point(1, "1", NOW - 600), point(2, "1.000750119770224", NOW)] },
  [`${VAULT}:positions`]: { positions: [{ did: "7", service_id: "tab.demo.b", face: "2000000", principal: "1570000", discount: "30000", holdback: "400000", through_seq: 2, first_advanced_at: NOW, last_advanced_at: NOW, written_down: null }] },
  [`${VAULT}:write_downs`]: { write_downs: [] },
  [`${VAULT}:service`]: exposure,
  [`${BOND}:free`]: { service_id: "tab.demo.b", denom: "umec", free: "15000000" },
  [`${VAULT}:lender`]: lender,
});

test("the vault is a contract kind with its own override, and mainnet has none unless one is set", () => {
  const generated = { testnet: { "tab-vault": VAULT }, mainnet: {} } as const;
  assert.equal(resolveContracts("testnet", {}, generated)["tab-vault"], VAULT);
  assert.equal(resolveContracts("mainnet", {}, generated)["tab-vault"], undefined);
  assert.equal(resolveContracts("testnet", { NEXT_PUBLIC_TAB_VAULT_TESTNET: BOND }, generated)["tab-vault"], BOND);
});

test("loadVault reads the pool, history, exposure with the Bond behind it, and the connected lender", async () => {
  const { query, asked } = fixtures(vaultTable());
  const read = await loadVault(query, { vault: VAULT, bond: BOND }, ME);
  assert.ok(read.ok, read.ok ? "" : read.error.message);
  assert.equal(read.value.services.length, 1);
  assert.equal(read.value.services[0]?.freeBond, "15000000");
  assert.equal(read.value.lender?.shares, "30000000");
  assert.ok(asked.includes(`${BOND}:free`));
  // Without a wallet, no lender read.
  const anon = fixtures(vaultTable());
  const anonymous = await loadVault(anon.query, { vault: VAULT, bond: BOND }, undefined);
  assert.ok(anonymous.ok);
  assert.equal(anonymous.value.lender, null);
  assert.ok(!anon.asked.includes(`${VAULT}:lender`));
  // A failed read is the failure, never a zero.
  const broken = vaultTable();
  delete broken[`${VAULT}:pool`];
  const failed = await loadVault(fixtures(broken).query, { vault: VAULT, bond: BOND }, ME);
  assert.equal(failed.ok, false);
});

test("prices are exact decimals, the realised change is history only, and cover is in basis points", () => {
  assert.equal(decimalAtoms("1"), 10n ** 18n);
  assert.equal(decimalAtoms("1.5"), 15n * 10n ** 17n);
  assert.equal(priceText("1.000750119770224"), "1.000750");
  assert.equal(realisedChangeBps([point(1, "1", 1), point(2, "1.0075", 2)]), 75n);
  assert.equal(realisedChangeBps([point(1, "1", 1)]), null);
  assert.equal(coverUsedBps({ exposure, freeBond: "15700000" }), 1000n);
  assert.equal(coverUsedBps({ exposure, freeBond: null }), null);
  assert.equal(redeemBlocked(null, 5n), "Connect a wallet to see your shares.");
  assert.equal(redeemBlocked(lender, undefined), "Enter how many shares to redeem.");
  assert.equal(redeemBlocked(lender, 40_000_000n), "You hold 30,000,000 shares.");
  assert.equal(redeemBlocked(lender, 1_000n), undefined);
  // The contract's rounding: advance down, discount up.
  assert.deepEqual(splitOf(2_000_001n, params), { paid: 1_569_999n, holdback: 400_001n, discount: 30_001n });
});

const viewProps = (snapshot: VaultViewProps["snapshot"], patch: Partial<VaultViewProps> = {}): VaultViewProps => ({
  networkName: "Testnet",
  explorerUrl: "https://www.explorer-testnet.me",
  vaultAddress: VAULT,
  snapshot,
  connected: true,
  depositAmount: "",
  redeemShares: "",
  onDepositAmount: noop,
  onRedeemShares: noop,
  onDeposit: noop,
  onRedeem: noop,
  onWithdraw: noop,
  onClaim: noop,
  onProcessQueue: noop,
  onRetry: noop,
  ...patch,
});

test("the Vault screen: labelled phase two on testnet, realised figures only, exposure with its Bond, lending", async () => {
  const read = await loadVault(fixtures(vaultTable()).query, { vault: VAULT, bond: BOND }, ME);
  assert.ok(read.ok);
  const page = html(<VaultView {...viewProps({ state: "ready", value: read.value })} />);
  assert.match(page, /Phase two, testnet/);
  assert.match(page, /Testnet in this release/);
  assert.match(page, /Realised share price/);
  assert.match(page, /0\.07% since the first point/);
  assert.match(page, /tab\.demo\.b/);
  assert.match(page, /10\.46% of free Bond used/);
  assert.match(page, /Your shares/);
  assert.match(page, /Review and deposit/);
  assert.match(page, /No loss has reached lenders/);
  assert.doesNotMatch(page, PROJECTION);
  assert.match(html(<VaultView {...viewProps({ state: "loading" })} />), /Reading Tab Vault/);
  assert.match(html(<VaultView {...viewProps({ state: "error", message: "the node is down" })} onRetry={noop} />), /Could not read Tab Vault/);
  const disconnected = html(<VaultView {...viewProps({ state: "ready", value: { ...read.value, lender: null } }, { connected: false })} />);
  assert.match(disconnected, /Connect a wallet to lend/);
});

test("queued redemptions, recoveries and an empty history say what they are", async () => {
  const read = await loadVault(fixtures(vaultTable()).query, { vault: VAULT, bond: BOND }, ME);
  assert.ok(read.ok);
  const snapshot: VaultSnapshot = {
    ...read.value,
    pool: pool({ queued_shares: "1570000", idle: "0" }),
    history: [],
    writeDowns: [{ id: 1, at: NOW, cause: "write_down", did: "7", service_id: "tab.demo.b", loss: "92", recovered: "40", claimed: "0", shares: "100" }],
    recoveries: [{ writeDown: { id: 1, at: NOW, cause: "write_down", did: "7", service_id: "tab.demo.b", loss: "92", recovered: "40", claimed: "0", shares: "100" }, claimable: 40n }],
    lender: { ...lender, claimable: "5000" },
  };
  const page = html(<VaultView {...viewProps({ state: "ready", value: snapshot })} />);
  assert.match(page, /Redemptions are waiting/);
  assert.match(page, /No idle cash to fill them yet/);
  assert.match(page, /No price point yet/);
  assert.match(page, /Loss 1/);
  assert.match(page, /Claim/);
  assert.match(page, /Withdraw/);
});

test("the price history draws one line through recorded points and lists them as a table", () => {
  const chart = html(<PriceHistoryChart points={[point(1, "1", NOW - 600), point(2, "1.0005", NOW - 300), point(3, "0.9990", NOW)]} />);
  assert.equal((chart.match(/<path /g) ?? []).length, 1);
  assert.match(chart, /1\.000500 per share/);
  assert.match(chart, /0\.999000/);
  assert.match(chart, /Show as a table/);
  assert.match(chart, /nothing here forecasts/);
  // One point still draws, centred.
  const lone = html(<PriceHistoryChart points={[point(1, "1", NOW)]} />);
  assert.match(lone, /left:50%;top:50%/);
  assert.match(lone, /One realised point so far/);
});

test("financing: an advance through the last open delivery, at the vault's split, and nothing when nothing is open", async () => {
  const deliveries: Book.Delivery[] = [
    { seq: 3, agent: ME, tool: "t", units: 1, unit_price: "1000000", amount: "1000000", at: NOW, settle_by: NOW + 300, dispute_by: NOW + 240, from_prepaid: "0", state: "open", settled: false, cum_total: "0", cum_prepaid: "0", claim_hash: "" },
    { seq: 4, agent: ME, tool: "t", units: 1, unit_price: "1000000", amount: "1000000", at: NOW, settle_by: NOW + 300, dispute_by: NOW + 240, from_prepaid: "0", state: "disputed", settled: false, cum_total: "0", cum_prepaid: "0", claim_hash: "" },
    { seq: 5, agent: ME, tool: "t", units: 1, unit_price: "1000000", amount: "1000000", at: NOW, settle_by: NOW + 300, dispute_by: NOW + 240, from_prepaid: "0", state: "open", settled: false, cum_total: "0", cum_prepaid: "0", claim_hash: "" },
  ];
  const tab: Book.TabInfo = { did: "7", service_id: "tab.demo.a", denom: "umec", last_seq: 5, settled_seq: 2, open: "3000000", prepaid: "0", delinquent_seq: null, financed_seq: 0, covered: "0" };
  const { query, asked } = fixtures({
    [`${BOOK}:tab`]: { tab },
    [`${BOOK}:deliveries`]: { deliveries },
    [`${BOOK}:due`]: { did: "7", service_id: "tab.demo.a", denom: "umec", from_seq: 3, through_seq: 5, total: "3000000", disputed: "1000000", prepaid: "0", financed: "0", due: "2000000" },
  });
  const read = await loadFinancing(query, { book: BOOK }, config, "7", "tab.demo.a");
  assert.ok(read.ok, read.ok ? "" : read.error.message);
  assert.equal(read.value.throughSeq, 5);
  assert.deepEqual([read.value.face, read.value.paid, read.value.holdback, read.value.discount], [2_000_000n, 1_570_000n, 400_000n, 30_000n]);
  assert.ok(asked.includes(`${BOOK}:due`));
  const panel = html(
    <FinancingPanel serviceId="tab.demo.a" denom="umec" payable="400000" did="7" onDid={noop} onRead={noop} view={{ state: "ready", value: read.value }} onAdvance={noop} onPayService={noop} />,
  );
  assert.match(panel, /Phase two, testnet/);
  assert.match(panel, /3 to 5, 2 open \(disputed and prepaid ones are not financed\)/);
  assert.match(panel, /Review and take the advance/);
  assert.match(panel, /Pay it out/);
  assert.doesNotMatch(panel, PROJECTION);

  const none = await loadFinancing(fixtures({ [`${BOOK}:tab`]: { tab }, [`${BOOK}:deliveries`]: { deliveries: [] } }).query, { book: BOOK }, config, "7", "tab.demo.a");
  assert.ok(none.ok);
  assert.equal(none.value.throughSeq, null);
  const empty = html(<FinancingPanel serviceId="tab.demo.a" denom="umec" payable="0" did="7" onDid={noop} onRead={noop} view={{ state: "ready", value: none.value }} onAdvance={noop} onPayService={noop} />);
  assert.match(empty, /Nothing on this tab can be financed now/);
  assert.match(empty, /Nothing is owed right now/);
});
