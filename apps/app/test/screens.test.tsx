/**
 * Every screen's states, rendered to static markup from its pure view: not
 * connected, not deployed, loading, a failed read with its retry, empty, and
 * the data itself in the words a person reads. The containers only feed these
 * views, so what the views say is what the app says.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import type { TabBookContractTypes as Book, TabRegistryContractTypes as Registry, TabRoundsContractTypes as Rounds } from "@tabai/chain";

import { SignSheetBody } from "../components/app/sign-sheet";
import { StatusBarView } from "../components/app/status-bar";
import { ExampleBannerView, ExampleElsewhereView, sampleRequest, type ExampleAccount } from "../components/app/example-owner";
import { exampleGate, GateView, gateOf } from "../components/app/owner-gate";
import { ConnectView } from "../components/app/screens/connect";
import { IdentityView } from "../components/app/screens/identity";
import { HomeView } from "../components/app/screens/home";
import { AgentDetailView, AgentFormView, AgentsListView, refundedCharges, refundKey, restoredCaps, type AgentDetail } from "../components/app/screens/agents";
import { ChargesView, resolvedWords } from "../components/app/screens/charges";
import { SettleView } from "../components/app/screens/settle";
import { ServiceDetailView, type ServiceDetail, ServicesView, RegisterServiceView, changeWords, checkServiceForm, disputeCountWords, newServiceForm, serviceFormFromPaste, windowWords } from "../components/app/screens/services";
import { directoryUrl, parseDirectory } from "../src/screens/service-directory";
import { ApproveView, CreateRoundView, DraftReview, ReceiptsView, RoundView, RoundsListView, checkRoundForm, lineStateWords } from "../components/app/screens/rounds";
import { recordRuns, RecordsView, runTitle, sourceWords } from "../components/app/screens/records";
import { recordsFromJson, recordsFromMarkdown, mergeRecords } from "../src/records/parse";
import { recordsNaming } from "../src/rounds/draft";
import { checkAgentForm, parsePastedKey, pubkeyBytes } from "../src/screens/agent-input";
import { DELIVERIES_SHOWN, deliveryWords, disputeEligibility, disputeEscrow, foldResolved, foldSettled, loadDeliveries, loadSettlePlan, openTabsOf, settleHref, type Query } from "../src/screens/owner";
import { sheetFromExplanation } from "../src/sheet/model";
import { amountText } from "../components/app/kit";
import { isMeAddress, MEC, ok, USDT } from "@tabai/shared";
import { exampleOwner } from "../src/config/example-owner";
import { findPastBill, pastNow, readerAsOf } from "../src/sheet/past";
import { readTotals } from "../src/totals";
import { NetworkTotalsView } from "../components/app/network-totals";

const html = (node: React.ReactElement) => renderToStaticMarkup(node).replace(/<!-- -->/g, "");
const noop = () => undefined;
const ADDR = "me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq";
const OTHER = "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m";
const NOW = 1_800_000_000;

const delivery = (seq: number, patch: Partial<Book.Delivery> = {}): Book.Delivery => ({
  seq,
  agent: ADDR,
  tool: "verify",
  units: 3,
  unit_price: "100000",
  amount: "300000",
  at: NOW - 100,
  settle_by: NOW + 1000,
  dispute_by: NOW + 500,
  from_prepaid: "0",
  state: "open",
  settled: false,
  cum_total: "0",
  cum_prepaid: "0",
  claim_hash: "",
  ...patch,
});
const tab: Book.TabInfo = { did: "7", service_id: "tab.demo.a", denom: "umec", last_seq: 4, settled_seq: 1, open: "600000", prepaid: "0", delinquent_seq: null, financed_seq: 0, covered: "0" };
const agent: Book.AgentInfo = { address: ADDR, did: "7", label: "research-bot", pubkey: "", caps: [{ denom: "umec", max_spend: "50000000", spent: "45000000" }], expiry: NOW + 100, revoked: false, added_at: NOW - 100 };

/* ---------------------------------------------------------------- shared pieces */

test("the status bar is quiet while blocks arrive and says ME Network paused when they stop", () => {
  const live = html(<StatusBarView networkName="ME Network Testnet" heartbeat={{ latest: { height: 5820000, timeMs: NOW * 1000 - 4000 }, lastNewBlockAt: NOW * 1000, paused: false, error: undefined }} nowMs={NOW * 1000} />);
  assert.match(live, /block 5,820,000 · 4s ago/);
  const paused = html(<StatusBarView networkName="ME Network Testnet" heartbeat={{ latest: { height: 5820000, timeMs: NOW * 1000 - 200_000 }, lastNewBlockAt: NOW * 1000 - 200_000, paused: true, error: undefined }} nowMs={NOW * 1000} />);
  assert.match(paused, /ME Network paused\./);
  assert.match(html(<StatusBarView networkName="X" heartbeat={{ latest: undefined, lastNewBlockAt: undefined, paused: false, error: "down" }} nowMs={0} />), /waiting for the chain/);
});

test("the owner gate words each missing step", () => {
  const base = { networkName: "ME Network Testnet", contracts: { "tab-book": OTHER }, owner: { state: "ready" as const, value: null }, wallet: { status: "connected" as const, address: ADDR } };
  assert.equal(gateOf({ ...base, wallet: { status: "disconnected" } }).kind, "no-wallet");
  assert.equal(gateOf({ ...base, contracts: {} }).kind, "not-deployed");
  assert.equal(gateOf({ ...base, owner: { state: "loading" } }).kind, "loading");
  assert.equal(gateOf({ ...base, owner: { state: "error", message: "x" } }).kind, "error");
  assert.equal(gateOf(base).kind, "not-registered");
  assert.match(html(<GateView gate={{ kind: "not-registered" }} />), /not registered as an owner yet/);
  assert.match(html(<GateView gate={{ kind: "not-deployed", network: "ME Network Mainnet" }} />), /not deployed on ME Network Mainnet, so nothing is shown/);
  assert.match(html(<GateView gate={{ kind: "no-wallet" }} />), /Connect your wallet first/);
});

test("the sign sheet: explained, refused, cannot-explain, waiting, failed and not-found states", () => {
  const explained = sheetFromExplanation(
    {
      status: "explained",
      contract: "tab-book",
      contract_address: OTHER,
      message: "settle",
      network: { chain_id: "mechain_400-1", name: "ME Network Testnet" },
      sender: ADDR,
      sentence: "You pay 0.006 MEC to settle deliveries 2 to 4.",
      amounts: [{ label: "You pay", amount: { denom: "umec", base: "600000", display: "0.006 MEC", words: "zero point zero zero six MEC", known: true } }],
      recipients: [
        { role: "Collection address of tab.demo.a", address: OTHER, amount: { denom: "umec", base: "600000", display: "0.006 MEC", words: "zero point zero zero six MEC", known: true }, holder: "person", me_id: { status: "active", did: "9", kyc_level: 2, region: "ken", tier: 2 }, first_payment: true, note: null },
      ],
      parties: [],
      facts: [],
      warnings: [],
      fee: { payer: ADDR, sponsored: false, sentence: "You pay the network fee in MEC from this address." },
      complete: true,
      canonical: { msg_json: '{"settle":{}}', bytes_text: "", message_hash: "ab".repeat(32) },
    },
    "Settle a tab",
    [{ denom: "umec", amount: "600000" }],
    undefined,
  );
  const common = { title: "Settle a tab", buildError: undefined, error: undefined, walletName: "mewallet" as const, walletConnected: true, explorerUrl: "https://x", networkName: "ME Network Testnet", onConfirm: noop };
  const ready = html(<SignSheetBody {...common} model={explained} phase="ready" status={undefined} />);
  assert.match(ready, /You pay 0.006 MEC/);
  assert.match(ready, /zero point zero zero six MEC/);
  assert.match(ready, /Verified human, KYC level 2, region Kenya \(ken\)/);
  assert.match(ready, /First payment from you to this address/);
  assert.match(ready, /Message hash/);
  assert.match(ready, /Sign with Meta Earth Wallet extension/);
  const pending = html(<SignSheetBody {...common} model={explained} phase="tracking" status={{ hash: "AB".repeat(32), phase: "pending", checks: 1 }} />);
  assert.match(pending, /Waiting for the chain/);
  assert.match(pending, /Pending/);
  const failed = html(<SignSheetBody {...common} model={explained} phase="done" status={{ hash: "AB".repeat(32), phase: "failed", checks: 2, reason: "owner is frozen" }} />);
  assert.match(failed, /Reason: owner is frozen\. Only the fee was spent\./);
  const lost = html(<SignSheetBody {...common} model={explained} phase="done" status={{ hash: "AB".repeat(32), phase: "not_found", checks: 9 }} />);
  assert.match(lost, /may have been sent to the other one/);
  const refused = html(<SignSheetBody {...common} model={{ ...explained, blocked: "The contract will refuse this, so signing would only spend the fee: x" }} phase="ready" status={undefined} />);
  assert.match(refused, /disabled=""/);
  assert.match(refused, /would only spend the fee/);
  const cannot = sheetFromExplanation({ status: "cannot_explain", code: "UNKNOWN_CONTRACT", reason: "not Tab's", sentence: "Tab cannot explain this message. Do not sign it blindly.", message_hash: null }, "X", [], undefined);
  assert.match(html(<SignSheetBody {...common} model={cannot} phase="ready" status={undefined} />), /Do not sign it blindly/);
  assert.match(html(<SignSheetBody {...common} model={explained} phase="ready" status={undefined} walletConnected={false} />), /Connect a wallet to sign/);
  assert.match(html(<SignSheetBody {...common} model={undefined} phase="explaining" status={undefined} />), /Reading the chain to explain/);
});

/* ---------------------------------------------------------------- connect and identity */

test("connect: found, none, connected, a style mismatch and an error", () => {
  const detected = [
    { kind: "mepass" as const, name: "ME Pass", available: false, reason: "Open Tab inside the ME Pass app to sign with it." },
    { kind: "mewallet" as const, name: "Meta Earth Wallet extension", available: false, reason: "not installed" },
    { kind: "keplr" as const, name: "Keplr", available: true, reason: undefined },
  ];
  const props = { network: "testnet" as const, networkName: "ME Network Testnet", detected, style: "evm" as const, probeAddress: OTHER, probeResult: undefined, explorerUrl: "x", onStyle: noop, onConnect: noop, onDisconnect: noop, onProbe: noop };
  const fresh = html(<ConnectView {...props} wallet={{ status: "disconnected" }} />);
  assert.match(fresh, /Which address does your ME Pass show\?/);
  assert.match(fresh, /Found/);
  const none = html(<ConnectView {...props} detected={detected.map((d) => ({ ...d, available: false }))} wallet={{ status: "disconnected" }} />);
  assert.match(none, /No wallet found in this browser/);
  assert.match(none, /install the Meta Earth Wallet extension or Keplr/);
  const mismatch = html(<ConnectView {...props} wallet={{ status: "connected", address: ADDR, styles: { requested: "evm", actual: "standard" } }} />);
  assert.match(mismatch, /Your wallet uses the other address style/);
  assert.match(mismatch, /Sign a test transaction/);
  const failed = html(<ConnectView {...props} wallet={{ status: "error", error: Object.assign(new Error("You declined"), { code: "rejected", hint: "Press Connect again", txHash: undefined, raw: undefined, name: "SignerError" }) as never }} />);
  assert.match(failed, /You declined/);
});

test("identity: every refusal, both tiers, registering and its disabled reason", () => {
  const props = { networkName: "T", address: ADDR, bookDeployed: true, guardian: "", onGuardian: noop, onRegister: noop, onRetry: noop };
  const none = html(<IdentityView {...props} identity={{ state: "ready", value: { found: false } }} owner={{ state: "ready", value: null }} />);
  assert.match(none, /This address has no ME ID; use your main ME Pass address\./);
  assert.doesNotMatch(none, /Register as an owner/);
  const id = (active: boolean, kycLevel: number) => ({ state: "ready" as const, value: { found: true as const, id: { did: "7", address: ADDR, active, kycLevel, regionId: "ken", subAccount: "" } } });
  assert.match(html(<IdentityView {...props} identity={id(false, 2)} owner={{ state: "ready", value: null }} />), /settle still works/);
  assert.match(html(<IdentityView {...props} identity={id(true, 1)} owner={{ state: "ready", value: null }} />), /Advanced Verification/);
  const registered = html(<IdentityView {...props} identity={id(true, 2)} owner={{ state: "ready", value: { did: "7", main: ADDR, guardian: null, frozen: false, registered_at: NOW, delinquent_tabs: 0 } }} />);
  assert.match(registered, /Verified human, KYC level 2, region Kenya \(ken\)\./);
  assert.match(registered, /Registered owner/);
  const guarded = html(<IdentityView {...props} identity={{ state: "ready", value: { found: false } }} owner={{ state: "ready", value: null }} guardDid="" onGuardDid={noop} onGuardFreeze={noop} />);
  assert.match(guarded, /Guarding someone\?/);
  assert.match(guarded, /Type their ME ID first/);
  assert.match(html(<IdentityView {...props} address={undefined} identity={{ state: "idle" }} owner={{ state: "idle" }} />), /No wallet connected/);
  assert.match(html(<IdentityView {...props} identity={{ state: "error", message: "timeout" }} owner={{ state: "idle" }} />), /Nothing has been refused/);
  assert.match(html(<IdentityView {...props} bookDeployed={false} identity={id(true, 2)} owner={{ state: "idle" }} />), /not deployed/);
  assert.match(html(<IdentityView {...props} guardian="nope" identity={id(true, 2)} owner={{ state: "ready", value: null }} />), /not a valid me1 address/);
});

/* ---------------------------------------------------------------- owner screens */

test("home: credit per denom, open tabs, agents, the delinquency fix and the frozen notice", () => {
  const home = {
    credit: [{ denom: "umec", limit: { did: "7", denom: "umec", tier: "credit" as const, computed: "20000000", effective: "20000000", delinquent: true }, headroom: { did: "7", denom: "umec", limit: "20000000", open: "600000", headroom: "0", delinquent: true } }],
    tabs: [{ ...tab, delinquent_seq: 2 }],
    agents: [agent],
    delinquent: [{ tab: { ...tab, delinquent_seq: 2 }, seq: 2, due: { did: "7", service_id: "tab.demo.a", denom: "umec", from_seq: 2, through_seq: 2, total: "300000", prepaid: "0", disputed: "0", financed: "0", due: "300000" } }],
    due: [
      { tab, due: { did: "7", service_id: "tab.demo.a", denom: "umec", from_seq: 2, through_seq: 4, total: "600000", prepaid: "0", disputed: "0", financed: "0", due: "600000" }, by: NOW + 86_400 },
      { tab: { ...tab, service_id: "other.svc", last_seq: 1, settled_seq: 0 }, due: { did: "7", service_id: "other.svc", denom: "umec", from_seq: 1, through_seq: 1, total: "100000", prepaid: "0", disputed: "0", financed: "0", due: "100000" } },
    ],
  };
  const props = { networkName: "T", identity: { state: "idle" as const }, nowSeconds: NOW, did: "7", onFix: noop, onSettleAll: noop, onUnfreeze: noop, onRetry: noop };
  const out = html(<HomeView {...props} frozen home={{ state: "ready", value: home }} />);
  assert.match(out, /No agent you run can be charged until this is paid/);
  assert.match(out, /Settle 0.003 MEC/);
  assert.match(out, /2 tabs have something due: 0\.007 MEC in all/);
  assert.match(out, /Settle everything due/);
  assert.match(out, /Your apps and agents are frozen/);
  assert.match(out, /tab\.demo\.a/);
  assert.match(out, /research-bot/);
  const dated = (tabs: (typeof tab)[], by: number | undefined) =>
    html(<HomeView {...props} frozen={false} home={{ state: "ready", value: { ...home, tabs, delinquent: [], due: [{ ...home.due[0]!, by }] } }} />).replace(/<[^>]+>/g, "");
  const at = (seconds: number) => `${new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;
  assert.ok(dated([tab], NOW + 86_400).includes(`Deliveries 2 to 4 unpaidSettle by ${at(NOW + 86_400)}`));
  assert.ok(dated([tab], NOW).includes(`Settle by ${at(NOW)}`), "the last second is still in time");
  assert.ok(dated([tab], NOW - 1).includes(`Deliveries 2 to 4 unpaid, overdueWas due ${at(NOW - 1)}`), "late before anybody marked it");
  assert.doesNotMatch(dated([tab], undefined), /Settle by|Was due/);
  const empty = html(<HomeView {...props} frozen={false} home={{ state: "ready", value: { credit: [], tabs: [], agents: [], delinquent: [], due: [] } }} />);
  assert.match(empty, /No open tabs/);
  assert.match(empty, /Nothing can charge your tab yet/);
  assert.match(html(<HomeView {...props} frozen={false} home={{ state: "loading" }} />), /Reading your credit, tabs and agents/);
  assert.match(html(<HomeView {...props} frozen={false} home={{ state: "error", message: "boom" }} />), /Could not read your home/);
});

test("agents: list, empty, form errors, sponsorship shown only where supported, and detail with stop buttons", () => {
  assert.match(html(<AgentsListView networkName="T" agents={{ state: "ready", value: [{ agent }, { agent: { ...agent, address: OTHER, revoked: true } }] }} nowSeconds={NOW} onRetry={noop} />), /Revoked/);
  assert.match(html(<AgentsListView networkName="T" agents={{ state: "ready", value: [] }} nowSeconds={NOW} onRetry={noop} />), /Nothing can charge your tab yet/);
  const form = { address: "bad", pubkey: "", label: "", caps: {}, expiry: "2020-01-01T00:00" };
  const check = checkAgentForm(form, [MEC], NOW);
  const props = { mode: "add" as const, networkName: "T", assets: [MEC], form, errors: check.errors, showErrors: true, consent: "missing" as const, ownerDid: "7", sponsor: false, sponsorLimit: "0.05", busy: false, done: undefined, onChange: noop, onPaste: noop, onSponsor: noop, onSponsorLimit: noop, onSubmit: noop };
  const shown = html(<AgentFormView {...props} sponsorSupported />);
  // An empty cap is no spending at all in that coin, as the book reads it, never no limit.
  const quiet = html(<AgentFormView {...props} showErrors={false} sponsorSupported />);
  assert.match(quiet, /Leave it empty and the agent cannot spend MEC at all\./);
  assert.match(quiet, /placeholder="Cannot spend"/);
  assert.doesNotMatch(quiet, /Leave empty for none/);
  assert.match(shown, /Paste the agent&#x27;s me1 address/);
  assert.match(shown, /Gas sponsorship/);
  assert.match(shown, /Paste the agent&#x27;s consent: tab agent new/);
  assert.match(html(<AgentFormView {...props} sponsorSupported consent="valid" />), /Checked: this agent key agreed to work for ME ID 7/);
  assert.match(shown, /Pick a time in the future/);
  const hidden = html(<AgentFormView {...props} sponsorSupported={false} />);
  assert.doesNotMatch(hidden, /sponsor-toggle/);
  assert.match(hidden, /Gas sponsorship needs Keplr:/);
  const detail = { agent, authorisations: [{ agent: ADDR, service_id: "tab.demo.a", denom: "umec", max: "5000000", spent: "100", expiry: NOW + 5 }], delegates: [], allowance: null, paused: ["tab.demo.a"], refunded: {} };
  const out = html(<AgentDetailView networkName="T" explorerUrl="x" detail={{ state: "ready", value: detail }} nowSeconds={NOW} isOwner onRestoreCap={noop} onRevoke={noop} onFreeze={noop} onRetry={noop} />);
  assert.match(out, /Revoke this agent/);
  assert.match(out, /Freeze all my agents/);
  assert.match(out, /aria-valuenow="90"/);
  assert.match(out, /None: it pays its own fees/);
  assert.match(out, /Service paused/);
  assert.match(out, /cannot authorise it or prepay it/);
  assert.doesNotMatch(html(<AgentDetailView networkName="T" explorerUrl="x" detail={{ state: "ready", value: detail }} nowSeconds={NOW} isOwner={false} onRestoreCap={noop} onRevoke={noop} onFreeze={noop} onRetry={noop} />), /Revoke this agent/);
  const sponsored = { ...detail, allowance: { spendLimit: { denom: "umec", amount: "5000000" }, expiration: "2027-01-31T00:00:00Z" } };
  const withAllowance = html(<AgentDetailView networkName="T" explorerUrl="x" detail={{ state: "ready", value: sponsored }} nowSeconds={NOW} isOwner onRestoreCap={noop} onRevoke={noop} onFreeze={noop} onRetry={noop} />).replace(/<[^>]+>/g, "");
  assert.match(withAllowance, /Yes, 0\.05 MEC left until 2027-01-31 00:00 UTC/);
});

test("charges: plain words, the dispute button while its window is open, disputes and their status", () => {
  const data = {
    tabs: [{ tab, deliveries: [delivery(4), delivery(3, { state: "disputed" }), delivery(2, { dispute_by: NOW - 1 }), delivery(1, { settled: true })] }],
    disputes: [{ did: "7", service_id: "tab.demo.a", denom: "umec", seq: 3, amount: "300000", reason_hash: "", status: "contested" as const, opened_at: NOW, deadline: NOW + 10, financed: false, credit: "0" }],
    labels: { [ADDR]: "research-bot" },
  };
  const props = { networkName: "T", nowSeconds: NOW, disputing: undefined, reason: "", onStartDispute: noop, onReason: noop, onDispute: noop, onEscalate: noop, onRetry: noop };
  const out = html(<ChargesView {...props} data={{ state: "ready", value: data }} />);
  assert.match(out.replace(/<[^>]+>/g, ""), /research-bot called tab\.demo\.a verify 3 times at 0\.001 MEC each/);
  assert.match(out, /<code class="font-mono[^"]*">verify<\/code>/);
  assert.match(out, /Dispute this charge/);
  assert.match(out, /The dispute window has closed/);
  assert.match(out, /Escalate to curation/);
  assert.match(out, /Settled/);
  assert.match(html(<ChargesView {...props} data={{ state: "ready", value: { tabs: [], disputes: [], labels: {} } }} />), /No charges yet/);
  const open = html(<ChargesView {...props} disputing="tab.demo.a|umec|4" data={{ state: "ready", value: data }} />);
  assert.match(open, /What went wrong\?/);
  assert.match(open, /Say what went wrong first/);
});

test("charges: a deadline refund names whoever stayed silent, the service or curation", () => {
  const base: Book.DisputeInfo = { did: "7", service_id: "tab.demo.a", denom: "umec", seq: 3, amount: "300000", reason_hash: "", status: "refunded", opened_at: NOW, deadline: NOW + 10, financed: false, credit: "0", resolved_by: "deadline", resolved_at: NOW + 11 };
  assert.equal(resolvedWords(base), "at the deadline: the service did not answer in time");
  assert.equal(resolvedWords({ ...base, contest_hash: null }), "at the deadline: the service did not answer in time");
  assert.equal(resolvedWords({ ...base, contest_hash: "ab".repeat(32) }), "at the deadline: curation did not rule in time");
  assert.equal(resolvedWords({ ...base, status: "upheld", contest_hash: "ab".repeat(32) }), "at the deadline: it was not escalated in time");
  assert.equal(resolvedWords({ ...base, resolved_by: "curation" }), "by curation");
  const props = { networkName: "T", nowSeconds: NOW, disputing: undefined, reason: "", onStartDispute: noop, onReason: noop, onDispute: noop, onEscalate: noop, onRetry: noop };
  const out = html(<ChargesView {...props} data={{ state: "ready", value: { tabs: [], disputes: [{ ...base, contest_hash: "ab".repeat(32) }, { ...base, seq: 2, status: "upheld", contest_hash: "cd".repeat(32) }], labels: {} } }} />);
  assert.match(out, /Refunded to you, at the deadline: curation did not rule in time/);
  assert.match(out, /Paid to the service, at the deadline: it was not escalated in time/);
  assert.doesNotMatch(out, /Upheld|Released to the service/);
});

test("settle: what is paid, the fee, where the money goes, and nothing due", () => {
  const plan = {
    did: "7",
    serviceId: "tab.demo.a",
    denom: "umec",
    tab,
    due: { did: "7", service_id: "tab.demo.a", denom: "umec", from_seq: 2, through_seq: 4, total: "900000", prepaid: "0", disputed: "300000", financed: "0", due: "600000" },
    deliveries: [delivery(2), delivery(3, { state: "disputed" }), delivery(4)],
    feeBps: 50,
    collection: OTHER,
    treasury: ADDR,
  };
  const out = html(<SettleView networkName="T" plan={{ state: "ready", value: plan }} explorerUrl="x" done={false} onSettle={noop} onRetry={noop} />);
  assert.match(out, /Deliveries paid.*2 to 4/s);
  assert.match(out, /Disputed, not due/);
  assert.match(out, /0\.00597 MEC to the service&#x27;s collection address/);
  assert.match(out, /0\.5%/);
  assert.match(out, /Settle 0\.006 MEC/);
  // A financed part goes to the vault at face value; the fee is taken only from the service's share, and with no collection address the owner is paid.
  const financed = html(<SettleView networkName="T" plan={{ state: "ready", value: { ...plan, collection: null, due: { ...plan.due, financed: "200000" } } }} explorerUrl="x" done={false} onSettle={noop} onRetry={noop} />);
  assert.match(financed, /0\.00398 MEC to the service&#x27;s owner/);
  assert.match(financed, /About 0\.00002 MEC protocol fee/);
  assert.match(financed.replace(/<[^>]+>/g, ""), /0\.002 MEC a lender already advanced goes back to the vault in full/);
  const nothing = html(<SettleView networkName="T" plan={{ state: "ready", value: { ...plan, tab: { ...tab, settled_seq: 4 }, due: { ...plan.due, due: "0" } } }} explorerUrl="x" done={false} onSettle={noop} onRetry={noop} />);
  assert.match(nothing, /Nothing is due on this tab/);
  assert.doesNotMatch(nothing, /Where the money goes|settle-submit/);
});

/* ---------------------------------------------------------------- services */

test("services: what a service says about itself comes from the directory, checked and cut, beside the chain's facts", () => {
  const entries = parseDirectory({
    services: [
      { serviceId: "tab.watch", name: "Transaction and bridge watcher", description: "Where a transaction stands.", endpoint: "https://gw.test/tab.watch", tools: [{ tool: "watch.tx", description: "Send a hash." }, { tool: "BAD TOOL" }] },
      { serviceId: "NOT AN ID", name: "x" },
      "junk",
    ],
  });
  assert.equal(entries.length, 1);
  assert.deepEqual(entries[0]?.tools, [{ tool: "watch.tx", description: "Send a hash." }]);
  assert.deepEqual(parseDirectory(null), []);
  assert.equal(directoryUrl("testnet", { NEXT_PUBLIC_SERVICE_DIRECTORY_TESTNET: "https://gw.test/services" }), "https://gw.test/services");
  assert.equal(directoryUrl("testnet", { NEXT_PUBLIC_SERVICE_DIRECTORY_TESTNET: "ftp://gw.test" }), undefined);
  assert.equal(directoryUrl("mainnet", {}), undefined);
  const service: Registry.ServiceInfo = { service_id: "tab.watch", owner: ADDR, owner_did: "7", operator: ADDR, collections: [{ denom: "umec", address: OTHER }], settlement_window_secs: 300, dispute_window_secs: 240, tier: "curated", registered_at: NOW, paused: false };
  const directory = new Map(entries.map((entry) => [entry.serviceId, entry]));
  const browse = html(<ServicesView networkName="T" services={{ state: "ready", value: [service] }} onRetry={noop} directory={directory} />);
  assert.match(browse, /Transaction and bridge watcher/);
  assert.match(browse, /Where a transaction stands./);
  const detail = { service, prices: [{ tool: "watch.tx", denom: "umec", unit_price: "500000" }], pending: [], ledger: null, stats: null, inbox: { disputes: [], source: { kind: "indexer" as const, lagBlocks: 0 } } } satisfies ServiceDetail;
  const page = html(<ServiceDetailView networkName="T" explorerUrl="x" detail={{ state: "ready", value: detail }} nowSeconds={NOW} me={undefined} bondAmount="" bondDenom="umec" assets={[MEC]} onBondAmount={noop} onBondDenom={noop} onDeposit={noop} onApply={noop} onPrune={noop} onAccept={noop} onContest={noop} onRetry={noop} about={directory.get("tab.watch")} />);
  assert.match(page, /Send a hash./);
  assert.match(page, /From the service&#x27;s own directory/);
});

test("services: browse, not deployed, register errors, and a service with a queued change, Bond and inbox", () => {
  const service: Registry.ServiceInfo = { service_id: "tab.demo.a", owner: ADDR, owner_did: "7", operator: ADDR, collections: [{ denom: "umec", address: OTHER }], settlement_window_secs: 300, dispute_window_secs: 240, tier: "curated", registered_at: NOW, paused: false };
  assert.match(html(<ServicesView networkName="T" services={{ state: "ready", value: [service] }} onRetry={noop} />), /Settle within 5 minutes; disputes within 4 minutes/);
  assert.match(html(<ServicesView networkName="T" services="not-deployed" onRetry={noop} />), /not deployed/);
  // The contract version 2 run's proof services: curated, described by no directory, listed plainly with the rest.
  const proofs = ["v2proof.own", "v2proof.peer-two", "v2proof.peer-three"].map((service_id) => ({ ...service, service_id, tier: "curated" as const }));
  const listed = html(<ServicesView networkName="T" services={{ state: "ready", value: [service, ...proofs] }} onRetry={noop} />);
  for (const id of ["v2proof.own", "v2proof.peer-two", "v2proof.peer-three"]) assert.ok(listed.includes(`href="/services/${id}"`) && listed.includes(`>${id}</span>`), id);
  assert.equal(listed.match(/href="\/services\/[^"]+"/g)?.filter((link) => link !== 'href="/services/new"').length, 4);
  const form = { serviceId: "X", operator: "", collections: {}, prices: [{ tool: "", denom: "umec", price: "" }], settlementMinutes: "5", disputeMinutes: "9" };
  const check = checkServiceForm(form, [MEC]);
  assert.equal(check.msg, undefined);
  const out = html(<RegisterServiceView networkName="T" assets={[MEC]} form={form} errors={check.errors} showErrors maxWindow={86400} registryDeployed connected done={false} onChange={noop} onSubmit={noop} />);
  assert.match(out, /Use 3 to 64 lower-case letters/);
  assert.match(out, /cannot be longer than the settlement window/);
  const good = checkServiceForm({ serviceId: "my.svc", operator: ADDR, collections: { umec: OTHER }, prices: [{ tool: "verify", denom: "umec", price: "0.001" }], settlementMinutes: "5", disputeMinutes: "4" }, [MEC]);
  assert.deepEqual(good.msg?.register_service.prices, [{ tool: "verify", denom: "umec", unit_price: "100000" }]);
  // The registry's longest settlement window binds the form, as the contract would.
  const tooLong = checkServiceForm({ serviceId: "my.svc", operator: ADDR, collections: { umec: OTHER }, prices: [{ tool: "verify", denom: "umec", price: "0.001" }], settlementMinutes: "10", disputeMinutes: "4" }, [MEC], { maxSettlement: 300 });
  assert.equal(tooLong.msg, undefined);
  assert.equal(tooLong.errors["settlement"], "At most 5 minutes.");
  // A new mainnet service starts inside the mainnet bounds (book floor 6 hours, registry ceiling 3 days), so it passes as it opens.
  const mainnetFloors = { settlement: 21_600, dispute: 21_600, maxSettlement: 259_200 };
  const fresh = newServiceForm("mainnet", ADDR);
  assert.equal(fresh.settlementMinutes, "2880");
  assert.equal(fresh.disputeMinutes, "2880");
  const filled = { ...fresh, serviceId: "my.svc", prices: [{ tool: "verify", denom: "umec", price: "0.001" }] };
  assert.deepEqual(checkServiceForm(filled, [MEC], mainnetFloors).errors, {});
  assert.equal(checkServiceForm(filled, [MEC], mainnetFloors).msg?.register_service.settlement_window_secs, 172_800);
  assert.equal(checkServiceForm({ ...filled, settlementMinutes: "5", disputeMinutes: "4" }, [MEC], mainnetFloors).errors["settlement"], "At least 6 hours.");
  assert.equal(checkServiceForm({ ...filled, settlementMinutes: "4400" }, [MEC], mainnetFloors).errors["settlement"], "At most 3 days.");
  const testnetForm = newServiceForm("testnet", ADDR);
  assert.equal(testnetForm.settlementMinutes, "5");
  assert.equal(testnetForm.disputeMinutes, "4");
  const detail = {
    service,
    prices: [{ tool: "verify", denom: "umec", unit_price: "100000" }],
    pending: [{ id: 1, target: { service: { service_id: "tab.demo.a" } }, change: { set_prices: { prices: [{ tool: "verify", denom: "umec", unit_price: "120000" }] } }, proposer: ADDR, queued_at: NOW, eta: NOW + 60, expires_at: NOW + 60 + 7 * 86400 }],
    ledger: { service_id: "tab.demo.a", positions: [{ denom: "umec", staked: "500000000", withdrawn: "0", taken: "0", pending: "0", free: "500000000", notice_ends: null }] },
    stats: { service_id: "tab.demo.a", open_disputes: 1, lost_disputes: 2, upheld_disputes: 0, split_disputes: 0 },
    inbox: { disputes: [{ did: "7", service_id: "tab.demo.a", denom: "umec", seq: 3, amount: "300000", reason_hash: "", status: "open" as const, opened_at: NOW, deadline: NOW + 10, financed: false, credit: "0" }], source: { kind: "indexer" as const, lagBlocks: 0 } },
  } satisfies ServiceDetail;
  const page = html(<ServiceDetailView networkName="T" explorerUrl="x" detail={{ state: "ready", value: detail }} nowSeconds={NOW} me={ADDR} bondAmount="" bondDenom="umec" assets={[MEC]} onBondAmount={noop} onBondDenom={noop} onDeposit={noop} onApply={noop} onPrune={noop} onAccept={noop} onContest={noop} onRetry={noop} />);
  assert.match(page, /New prices: verify at 0\.0012 MEC/);
  assert.match(page, /Applies from .* until /);
  assert.match(page, /Still in the timelock/);
  const later = html(<ServiceDetailView networkName="T" explorerUrl="x" detail={{ state: "ready", value: { ...detail, service: { ...service, paused: true } } }} nowSeconds={NOW + 8 * 86400} me={ADDR} bondAmount="" bondDenom="umec" assets={[MEC]} onBondAmount={noop} onBondDenom={noop} onDeposit={noop} onApply={noop} onPrune={noop} onAccept={noop} onContest={noop} onRetry={noop} counterparty={{ blocked: "A dispute with this service is still open.", onRemove: noop }} />);
  assert.match(later, /Expired at/);
  assert.match(later, /Prune/);
  assert.match(later, /agents cannot authorise it or prepay it/);
  assert.match(later, /Remove from my counterparties/);
  assert.match(later, /A dispute with this service is still open/);
  // tab-book 0.6.0 counts split disputes; 0.5.0 has no such outcome and its stats carry no such field.
  assert.match(page, /2 refunded, 0 paid to the service, 0 split, 1 open/);
  assert.equal(disputeCountWords({ open_disputes: 1, lost_disputes: 2, upheld_disputes: 3 }), "2 refunded, 3 paid to the service, 1 open");
  assert.equal(disputeCountWords({ open_disputes: 0, lost_disputes: 0, upheld_disputes: 0, split_disputes: 4 }), "0 refunded, 0 paid to the service, 4 split, 0 open");
  assert.match(page, /Accept and refund/);
  assert.match(page, /Free.*5 .*MEC/s);
  assert.equal(windowWords(86400), "1 day");
  assert.deepEqual([windowWords(1), windowWords(45), windowWords(60), windowWords(7_200)], ["1 second", "45 seconds", "1 minute", "2 hours"]);
  assert.equal(changeWords({ set_operator: { operator: ADDR } }, amountText), `New operator ${ADDR}`);
});

/* ---------------------------------------------------------------- rounds */

const round = (patch: Partial<Rounds.RoundInfo> = {}): Rounds.RoundInfo => ({
  id: 1,
  title: "Community helpers",
  processed: 0,
  creator: ADDR,
  creator_did: "7",
  region: "ken",
  min_kyc: 1,
  denom: "umec",
  approvers: [{ address: ADDR, did: "7" }, { address: OTHER, did: "8" }],
  quorum: 2,
  approve_by: NOW + 100,
  pay_by: NOW + 200,
  refund_to: ADDR,
  purpose_hash: "",
  created_at: NOW,
  status: "sealed",
  pool: "300000000",
  total: "290000000",
  paid: "0",
  skipped: "0",
  refunded: "0",
  line_count: 2,
  cursor: 0,
  approvals: 1,
  split_version: 1,
  split_hash: "ef".repeat(32),
  ...patch,
});

test("rounds: list, create form, a sealed round to approve, payout with a skip, the phone view and receipts", () => {
  assert.match(html(<RoundsListView networkName="T" rounds={{ state: "ready", value: [round()] }} onRetry={noop} />), /Kenya \(ken\), 2 payees, 1 of 2 approvals/);
  assert.match(html(<RoundsListView networkName="T" rounds="not-deployed" onRetry={noop} />), /not deployed/);
  const form = { title: "", purpose: "", region: "Kenya", minKyc: "0", pool: "", denom: "umec", approvers: "nope", quorum: "3", approveBy: "2020-01-01T00:00", payBy: "2020-01-01T00:00", refundTo: "" };
  const check = checkRoundForm(form, [MEC], NOW);
  assert.match(html(<CreateRoundView networkName="T" assets={[MEC]} form={form} errors={check.errors} showErrors deployed connected onChange={noop} onSubmit={noop} />), /A region id such as ken/);
  const lines: Rounds.Line[] = [
    { index: 0, address: ADDR, did: "7", amount: "100000000", note_hash: "", state: "paid" },
    { index: 1, address: OTHER, did: "8", amount: "190000000", note_hash: "", state: { skipped: { reason: "region" } } },
  ];
  const props = { networkName: "T", explorerUrl: "x", nowSeconds: NOW, aiConfigured: true, csv: "", rule: "", draft: { state: "idle" as const }, proposing: undefined, onCsv: noop, onRule: noop, onDraft: noop, onPropose: noop, onApprove: noop, onPay: noop, onPayLines: noop, onClose: noop, onCancel: noop, onRetry: noop };
  const sealed = html(<RoundView {...props} me={ADDR} data={{ state: "ready", value: { round: round(), lines, approvals: [] } }} />);
  assert.match(sealed, /Approve this split/);
  assert.match(sealed, /Skipped: outside the region/);
  const three: Rounds.Line[] = [...lines, { index: 2, address: ADDR.replace("q", "p"), did: "9", amount: "1", note_hash: "", state: "pending" }];
  const paying = html(<RoundView {...props} me={OTHER} data={{ state: "ready", value: { round: round({ status: "approved", cursor: 2, processed: 2, line_count: 3 }), lines: three, approvals: [] } }} />);
  assert.match(paying, /Pay the next 50/);
  assert.match(paying, /2 of 3 processed/);
  assert.match(paying, /Try again/);
  assert.match(paying, /closes only when every line is paid/);
  const drafting = html(<RoundView {...props} me={ADDR} data={{ state: "ready", value: { round: round({ status: "open", line_count: 0, split_hash: null }), lines: [], approvals: [] } }} />);
  assert.match(drafting, /Draft the split/);
  assert.match(drafting, /Add the records and the rule first/);
  const off = html(<RoundView {...props} aiConfigured={false} me={ADDR} data={{ state: "ready", value: { round: round({ status: "open", line_count: 0, split_hash: null }), lines: [], approvals: [] } }} />);
  assert.match(off, /Drafting is off on this deployment/);
  const phone = html(<ApproveView data={{ state: "ready", value: { round: round(), lines, approvals: [] } }} me={OTHER} onApprove={noop} onRetry={noop} />);
  assert.match(phone, /2 people in/);
  assert.match(html(<ApproveView data={{ state: "ready", value: { round: round({ line_count: 1 }), lines: lines.slice(0, 1), approvals: [] } }} me={OTHER} onApprove={noop} onRetry={noop} />), /1 person in/);
  assert.match(phone, /You approve exactly this split/);
  assert.match(html(<ApproveView data={{ state: "ready", value: { round: round(), lines, approvals: [] } }} me="me1x" onApprove={noop} onRetry={noop} />), /not an approver of this round/);
  const receipt = { roundId: 1, title: "R", mode: "lines" as const, roundStatus: "approved" as const, denom: "umec", payBy: NOW + 60, index: 0, amount: "100000000", state: "paid" as const, txHash: "AB".repeat(32) };
  assert.match(html(<ReceiptsView networkName="T" explorerUrl="x" address={ADDR} receipts={{ state: "ready", value: { receipts: [receipt], source: { kind: "indexer", lagBlocks: 0 } } }} nowSeconds={NOW} onRetry={noop} />), /Paid/);
  assert.match(html(<ReceiptsView networkName="T" explorerUrl="x" address="x" receipts="bad-address" nowSeconds={NOW} onRetry={noop} />), /not an ME address/);
  assert.equal(lineStateWords({ skipped: { reason: "kyc" } }).text, "Skipped: KYC too low");
});

test("the draft review shows the flagged line with its reason and the hash it will seal", () => {
  const draft = {
    round_id: 2,
    split_version: 1,
    denom: "umec",
    pool: "100",
    region: "ken",
    min_kyc: 1,
    records_hash: "",
    draft_hash: "",
    split_hash: "cd".repeat(32),
    lines: [{ index: 0, address: ADDR, amount: "90", reason: "Cleaned up", note_hash: "" }],
    flagged: [{ index: 1, address: OTHER, amount: "10", reason: "Organised", flag: "wrong_region", message: "This ME ID is in nga." }],
    allocated: "90",
    unallocated: "10",
    warnings: [],
  };
  const out = html(<DraftReview draft={draft} csv={`address,task,hours\n${ADDR},"Cleaned, swept",4\n${OTHER},Organised,2`} proposing={{ step: 2, of: 3, title: "Add lines 1 to 1" }} onPropose={noop} />);
  assert.match(out, /Left out \(1\)/);
  assert.match(out, /Outside the round&#x27;s region/);
  assert.match(out, /Step 2 of 3: Add lines 1 to 1/);
  // Each amount stands beside the payee's own records, and nobody else's.
  assert.match(out, /From your records: Cleaned, swept, 4</);
  assert.doesNotMatch(out, /From your records: Organised/);
  assert.match(out, /the amounts are the AI&#x27;s suggestion, and you decide/);
  assert.deepEqual(recordsNaming(`a,b\r\n${ADDR},"say ""hi"", now"\n${ADDR},x`, ADDR), ['say "hi", now', "x"]);
});

/* ---------------------------------------------------------------- records and helpers */

test("run records: read from JSON by shape and from the Markdown table, merged and linked", () => {
  const json = recordsFromJson("testnet-probe.json", { network: "testnet", txs: { store: { hash: "a".repeat(64), height: 5, at: "2026-12-13T03:06:14Z" } }, superseded: [{ code_id: "134", txs: { store: { hash: "b".repeat(64) } } }] });
  assert.deepEqual(json.map((r) => [r.label, r.note]), [["store", undefined], ["store", "superseded code 134"]]);
  const md = recordsFromMarkdown(`## Mainnet\n| Action | Hash |\n|---|---|\n| settle | ${"C".repeat(64)} |\n`);
  assert.equal(md[0]?.network, "mainnet");
  const merged = mergeRecords([json, md, json]);
  assert.equal(merged.length, 3);
  // The structured record wins per hash and keeps its height, time and note; the Markdown only fills gaps.
  const mdSame = recordsFromMarkdown(`## Testnet\n| What | Tx hash | Explorer | Height |\n|---|---|---|---|\n| store, superseded code 1 | \`${"B".repeat(64)}\` | x | 77 |\n| refused thing, refused by design | \`${"D".repeat(64)}\` | x | 88 |\n`);
  assert.deepEqual(mdSame.map((r) => [r.height, r.note, r.refused?.reason]), [[77, "superseded code 1", undefined], [88, undefined, "refused by design"]]);
  const preferred = mergeRecords([json, mdSame]);
  const store = preferred.find((r) => r.hash === "B".repeat(64));
  assert.equal(store?.source, "testnet-probe.json");
  assert.equal(store?.height, 77);
  assert.equal(store?.note, "superseded code 134");
  const refusedJson = recordsFromJson("testnet-e2e.json", { network: "testnet", txs: { "register_owner refused without an ME ID": { hash: "E".repeat(64), height: 9, expect_failure: true, code: 5, log: "failed to execute message; message index: 0: me1x has no ME ID as a main address: execute wasm contract failed" } } });
  assert.deepEqual(refusedJson[0]?.refused, { reason: "me1x has no ME ID as a main address" });
  const refusedPage = html(<RecordsView records={refusedJson} sources={[]} explorers={{ testnet: "t", mainnet: "m" }} />);
  assert.match(refusedPage, /Refused by design/);
  assert.match(refusedPage, /Meant to fail, and it did: me1x has no ME ID as a main address/);
  assert.match(refusedPage, /1 transaction, 1 refused by design/);
  assert.equal(sourceWords(["deploy/records/testnet-a.json", "deploy/records/testnet-b.json", "RUN_RECORDS.md"]), "2 deploy record files in deploy/records and RUN_RECORDS.md");
  assert.equal(sourceWords([]), "the deploy records");
  const out = html(<RecordsView records={merged} sources={["RUN_RECORDS.md"]} explorers={{ testnet: "https://t", mainnet: "https://m" }} />);
  assert.match(out, /https:\/\/m\/en-US\/transactions\/C{64}/);
  assert.match(out, /superseded/);
  assert.match(html(<RecordsView records={[]} sources={[]} explorers={{ testnet: "", mainnet: "" }} />), /No run records yet/);
});

test("pasted keys, delivery words, dispute eligibility and amounts", () => {
  assert.deepEqual(parsePastedKey('{"agent":"me1abc","public_key":"Ap"}'), { address: "me1abc", pubkey: "Ap", signature: undefined });
  const hex = `02${"ab".repeat(32)}`;
  assert.equal(parsePastedKey(`address: ${ADDR}\npubkey: ${hex}`).pubkey, hex);
  assert.equal(pubkeyBytes(hex)?.length, 33);
  assert.equal(pubkeyBytes("04" + "ab".repeat(32)), undefined);
  assert.equal(deliveryWords(delivery(1, { units: 1 }), "svc", "umec", undefined, amountText), `Agent ${ADDR.slice(0, 9)}…${ADDR.slice(-4)} called svc \`verify\` once for 0.001 MEC, ${new Date((NOW - 100) * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`);
  assert.equal(disputeEligibility(delivery(1), NOW).allowed, true);
  assert.equal(disputeEligibility(delivery(1), undefined).allowed, false);
  // A delivery paid from prepaid credit can be disputed; only its cash part is escrowed.
  assert.equal(disputeEligibility(delivery(1, { from_prepaid: "300000" }), NOW).allowed, true);
  assert.deepEqual(disputeEscrow(delivery(1, { amount: "300000", from_prepaid: "100000" }), "umec"), [{ denom: "umec", amount: "200000" }]);
  assert.deepEqual(disputeEscrow(delivery(1, { amount: "300000", from_prepaid: "300000" }), "umec"), []);
  assert.deepEqual(disputeEscrow(delivery(1, { amount: "300000" }), "umec"), [{ denom: "umec", amount: "300000" }]);
  assert.equal(amountText("123456789", "umec"), "1.23456789 MEC");
  assert.equal(amountText("1500000", USDT.denom), "1.5 USDT");
});

test("charges: every charge in play shows, the latest three finished ones too, and older ones fold away", () => {
  const delivery = (seq: number, settled: boolean, state: Book.Delivery["state"] = "open"): Book.Delivery => ({
    seq, agent: "me1agent", tool: "verify", units: 1, unit_price: "1", amount: "1", at: seq, settle_by: seq, dispute_by: seq, from_prepaid: "0", state, settled, cum_total: "1", cum_prepaid: "0", claim_hash: "00".repeat(32),
  });
  // Newest first, as the loader returns them.
  const list = [delivery(9, false), delivery(8, true), delivery(7, false, "refunded"), delivery(6, false, "disputed"), delivery(5, true), delivery(4, false, "upheld"), delivery(3, true)];
  const { shown, folded } = foldSettled(list);
  assert.deepEqual(shown.map((d) => d.seq), [9, 8, 7, 6, 5]);
  assert.deepEqual(folded.map((d) => d.seq), [4, 3]);
  const dispute = (seq: number, status: Book.DisputeStatus): Book.DisputeInfo => ({ did: "7", service_id: "s", denom: "umec", seq, amount: "1", reason_hash: "", status, opened_at: seq, deadline: seq + 10, financed: false, credit: "0" });
  const disputes = foldResolved([dispute(1, "refunded"), dispute(2, "upheld"), dispute(3, "open"), dispute(4, "refunded"), dispute(5, "refunded"), dispute(6, "contested")]);
  assert.deepEqual(disputes.shown.map((d) => d.seq), [6, 5, 4, 3, 2]);
  assert.deepEqual(disputes.folded.map((d) => d.seq), [1]);
  assert.deepEqual(foldSettled([]), { shown: [], folded: [] });
});

test("charges: a tab longer than the screen reads shows its newest deliveries, not its oldest", async () => {
  // The book lists a tab's deliveries oldest first, 30 at a time, numbered from 1 with none removed.
  const bookOf = (lastSeq: number): { query: Query; asked: unknown[] } => {
    const asked: unknown[] = [];
    const query = (async (_contract: string, msg: unknown) => {
      const ask = (msg as { deliveries: { start_after?: number; limit: number } }).deliveries;
      asked.push(ask.start_after);
      const first = (ask.start_after ?? 0) + 1;
      const seqs = Array.from({ length: Math.max(0, Math.min(ask.limit, lastSeq - first + 1)) }, (_, i) => first + i);
      return ok({ deliveries: seqs.map((seq) => delivery(seq)) });
    }) as Query;
    return { query, asked };
  };
  const long = bookOf(350);
  const read = await loadDeliveries(long.query, "book", { did: "7", service_id: "tab.demo.a", denom: "umec", last_seq: 350 });
  assert.ok(read.ok);
  assert.equal(read.value.length, DELIVERIES_SHOWN);
  assert.equal(read.value[0]?.seq, 350);
  assert.equal(read.value.at(-1)?.seq, 51);
  assert.equal(long.asked[0], 50);
  const short = bookOf(4);
  const few = await loadDeliveries(short.query, "book", { did: "7", service_id: "tab.demo.a", denom: "umec", last_seq: 4 });
  assert.ok(few.ok);
  assert.deepEqual(few.value.map((d) => d.seq), [4, 3, 2, 1]);
  assert.equal(short.asked[0], undefined);
});

test("settle: a tab already paid through its last charge owes nothing, without asking the book what is due", async () => {
  const asked: string[] = [];
  const query: Query = async <T,>(_contract: string, msg: unknown) => {
    const name = Object.keys(msg as object)[0] ?? "";
    asked.push(name);
    const answers: Record<string, unknown> = {
      tab: { tab: { did: "7", service_id: "s", denom: "umec", last_seq: 19, settled_seq: 19, open: "0", prepaid: "0", first_delivery_at: 1, delinquent_seq: null, financed_seq: 0, covered: "0" } },
      config: { protocol_fee_bps: 50, treasury: "me1t" },
      deliveries: { deliveries: [] },
    };
    return name in answers ? { ok: true, value: answers[name] as T } : { ok: false, error: { category: "CHAIN", code: "CONTRACT_ERROR", message: "through_seq 19 must be in 20..=19", retryable: false } };
  };
  const plan = await loadSettlePlan(query, "book", "7", "s", "umec", undefined);
  assert.ok(plan.ok);
  assert.equal(plan.value.due.due, "0");
  assert.ok(!asked.includes("due"));
});

test("sign sheet: chain times in facts read as a person reads them", async () => {
  const { readableTimes } = await import("../src/sheet/model");
  assert.equal(readableTimes("2026-12-13T09:25:38Z"), "2026-12-13 09:25 UTC");
  assert.equal(readableTimes("open, 0.01 MEC in escrow, current deadline 2026-12-13T09:01:03.123Z"), "open, 0.01 MEC in escrow, current deadline 2026-12-13 09:01 UTC");
  assert.equal(readableTimes("2 minutes"), "2 minutes");
});

test("a pasted registration fills the form, and the form signs exactly that registration", () => {
  const OP = "me133l9a4yf6vz707czszes5wf6s5cgv78exusnyz";
  const registration = {
    register_service: {
      service_id: "tab.watch",
      operator: OP,
      collections: [{ denom: "umec", address: OP }, { denom: "uusdt", address: OP }],
      prices: [
        { tool: "watch.address", denom: "umec", unit_price: "500000" },
        { tool: "watch.address", denom: "uusdt", unit_price: "50000" },
        { tool: "watch.bridge", denom: "umec", unit_price: "1000000" },
        { tool: "watch.bridge", denom: "uusdt", unit_price: "100000" },
      ],
      settlement_window_secs: 172800,
      dispute_window_secs: 172800,
    },
  };
  const assets = [MEC, USDT];
  for (const text of [JSON.stringify(registration), JSON.stringify(registration.register_service, null, 2)]) {
    const form = serviceFormFromPaste(text, assets);
    assert.ok(form.ok);
    assert.equal(form.value.prices[0]?.price, "0.005");
    assert.equal(form.value.prices[1]?.price, "0.05");
    assert.equal(form.value.settlementMinutes, "2880");
    assert.deepEqual(checkServiceForm(form.value, assets).msg, registration);
  }
  for (const bad of ["{", "{}", JSON.stringify({ ...registration.register_service, settlement_window_secs: 61 }), JSON.stringify({ ...registration.register_service, collections: [{ denom: "ufoo", address: OP }] })]) {
    assert.equal(serviceFormFromPaste(bad, assets).ok, false, bad);
  }
});

/* ---------------------------------------------------------------- looking without a wallet */

test("with no wallet a screen waits, then shows the example account, and falls back to Connect when it cannot be read", () => {
  const owner = { did: "7", main: ADDR, guardian: null, frozen: false, registered_at: 1, delinquent_tabs: 0 } as Book.Owner;
  const none = { wallet: { status: "disconnected" as const }, walletSettled: true };
  const account = (state: ExampleAccount["owner"]): ExampleAccount => ({ address: ADDR, identity: { state: "idle" }, owner: state });
  const read = account({ state: "ready", value: owner });
  assert.equal(exampleGate({ ...none, walletSettled: false }, read, "book").kind, "loading");
  assert.equal(exampleGate({ ...none, wallet: { status: "connecting" } }, read, "book").kind, "loading");
  assert.equal(exampleGate(none, account({ state: "loading" }), "book").kind, "loading");
  assert.equal(exampleGate(none, account({ state: "error", message: "down" }), "book").kind, "no-wallet");
  assert.equal(exampleGate(none, account({ state: "ready", value: null }), "book").kind, "no-wallet");
  assert.deepEqual(exampleGate(none, read, "book"), { kind: "ready", did: "7", book: "book", address: ADDR, frozen: false, owner, example: read });
  assert.ok(isMeAddress(exampleOwner("testnet")?.address ?? ""));
  // An owner on Mainnet is a real person: no account of theirs is shown as an example.
  assert.equal(exampleOwner("mainnet"), undefined);
  const banner = html(<ExampleBannerView whose="the owner" address={ADDR} explorerUrl="https://x" />);
  assert.match(banner, /Live example: the owner/);
  assert.match(banner, /href="\/connect"/);
  const elsewhere = html(<ExampleElsewhereView switching={false} onSwitch={noop} />);
  assert.match(elsewhere, /See a live example/);
  assert.match(elsewhere, /href="\/records"/);
});

test("the example account's screens offer nothing that needs an account, and its settle links name it", () => {
  const home = { credit: [], tabs: [tab], due: [], delinquent: [], agents: [agent] };
  const props = { networkName: "T", identity: { state: "idle" as const }, frozen: false, home: { state: "ready" as const, value: home }, did: "7", nowSeconds: NOW, onFix: noop, onSettleAll: noop, onUnfreeze: noop, onRetry: noop };
  const example = html(<HomeView {...props} example />);
  assert.doesNotMatch(example, /Add an agent/);
  assert.match(example, /did=7/);
  const own = html(<HomeView {...props} />);
  assert.match(own, /Add an agent/);
  assert.doesNotMatch(own, /did=7/);
  assert.equal(settleHref({ service_id: "a b", denom: "umec" }), "/settle?service=a%20b&denom=umec");
  assert.doesNotMatch(html(<AgentsListView networkName="T" agents={{ state: "ready", value: [{ agent }] }} nowSeconds={NOW} example onRetry={noop} />), /Add an agent/);
});

test("a sign sheet opened without a wallet says it is a preview and cannot be signed", () => {
  const model = { status: "explained" as const, title: "Freeze", sentence: "You freeze every agent.", amounts: [], warnings: [], recipients: [], parties: [], facts: [], feeSentence: "", messageHash: null, complete: true, blocked: undefined, send: undefined } as unknown as Parameters<typeof SignSheetBody>[0]["model"];
  const props = { title: "Freeze", model, buildError: undefined, phase: "ready" as const, status: undefined, error: undefined, walletName: undefined, explorerUrl: "x", networkName: "T", onConfirm: noop };
  const preview = html(<SignSheetBody {...props} walletConnected={false} preview />);
  assert.match(preview, /Preview: this is what the example account would read/);
  assert.match(preview, /Connect a wallet to sign/);
  assert.match(preview, /<button[^>]*disabled/);
  assert.doesNotMatch(html(<SignSheetBody {...props} walletConnected />), /Preview:/);
});

/* ---------------------------------------------------------------- refunds and the cap */

test("a refunded charge of this agent is shown beside its cap, with one step that raises the cap by exactly that", async () => {
  const refund = (seq: number, amount: string, status: Book.DisputeStatus): Partial<Book.DisputeInfo> => ({ did: "7", service_id: "s", denom: "umec", seq, amount, status });
  const query: Query = async <T,>(_: string, msg: unknown) => {
    const m = msg as { disputes?: object; deliveries?: { start_after: number } };
    if (m.disputes !== undefined) return ok({ disputes: [refund(2, "1000", "refunded"), refund(3, "500", "refunded"), refund(4, "9", "upheld"), refund(5, "70", "refunded")] } as T);
    const seq = (m.deliveries?.start_after ?? 0) + 1;
    return ok({ deliveries: [delivery(seq, { agent: seq === 5 ? OTHER : ADDR })] } as T);
  };
  // Two refunds of this agent; the upheld one and the other agent's refund do not count.
  assert.deepEqual(await refundedCharges(query, "book", agent), { counting: { umec: "1500" }, givenBack: {} });
  const down: Query = async () => ({ ok: false, error: { message: "down" } }) as never;
  assert.deepEqual(await refundedCharges(down, "book", agent), { counting: {}, givenBack: {} });
  // tab-book 0.6.0: a refund that says so in its event lowered the agent's spending; one without (before the upgrade) still counts.
  const lowered = async () => ok<ReadonlySet<string>>(new Set([refundKey("s", "umec", 2)]));
  assert.deepEqual(await refundedCharges(query, "book", agent, lowered), { counting: { umec: "500" }, givenBack: { umec: "1000" } });
  // The events cannot be read: nothing is said, rather than a guess either way.
  const unread = async () => ({ ok: false as const, error: { category: "UPSTREAM" as const, code: "X", message: "down", retryable: true } });
  assert.deepEqual(await refundedCharges(query, "book", agent, unread), { counting: {}, givenBack: {} });
  const two = { caps: [{ denom: "umec", max_spend: "100", spent: "90" }, { denom: "uusdt", max_spend: "7", spent: "1" }] };
  assert.deepEqual(restoredCaps(two, "umec", "15"), [{ denom: "umec", max_spend: "115" }, { denom: "uusdt", max_spend: "7" }]);
  const detail: AgentDetail = { agent, authorisations: [], delegates: [], allowance: null, paused: [], refunded: { umec: "1000000" } };
  const view = (isOwner: boolean, value = detail) => html(<AgentDetailView networkName="T" explorerUrl="x" detail={{ state: "ready", value }} nowSeconds={NOW} isOwner={isOwner} onRestoreCap={noop} onRevoke={noop} onFreeze={noop} onRetry={noop} />).replace(/<[^>]+>/g, "");
  assert.match(view(true), /0\.01 MEC of this was refunded after a dispute/);
  assert.match(view(true), /Raise the cap by 0\.01 MEC/);
  assert.doesNotMatch(view(false), /Raise the cap by 0/);
  assert.doesNotMatch(view(true, { ...detail, refunded: {} }), /refunded after a dispute/);
});

test("run records are folded by run, every transaction kept, with each run's count and latest day", () => {
  const record = (source: string, letter: string, at?: string) => ({ network: "mainnet" as const, source, label: "settle", hash: letter.repeat(64), height: 1, at, note: undefined });
  const list = [record("mainnet-launch.json", "A", "2026-12-16T01:00:00Z"), record("indexer", "B"), record("mainnet-launch.json", "C", "2026-12-15T01:00:00Z")];
  assert.deepEqual(recordRuns(list).map((run) => [run.title, run.records.length, run.latest]), [["Launch", 2, "2026-12-16T01:00:00Z"], ["Seen on chain by Tab's indexer", 1, undefined]]);
  assert.deepEqual(["testnet-credit-growth.json", "testnet-tab-book.json", "testnet-region-rounds.json", "testnet-e2e.json", "RUN_RECORDS.md"].map(runTitle), ["Credit growth", "tab-book", "Region rounds", "End-to-end run", "RUN_RECORDS.md"]);
  // The testnet run of contract version 2 (scripts/v2-testnet.mjs), never "V2".
  assert.equal(runTitle("testnet-v2.json"), "Contract version 2");
  const page = html(<RecordsView records={list} sources={[]} explorers={{ testnet: "https://t", mainnet: "https://m" }} />);
  for (const letter of "ABC") assert.match(page, new RegExp(`https://m/en-US/transactions/${letter}{64}`));
  assert.equal(page.match(/data-testid="record-run"/g)?.length, 2);
  assert.match(page, /3 transactions/);
});

test("a tab whose only unsettled delivery was refunded owes nothing, so it is not an open tab", () => {
  const refundedOnly: Book.TabInfo = { ...tab, service_id: "tab.refunded", last_seq: 2, settled_seq: 1, open: "0" };
  const overdue: Book.TabInfo = { ...tab, service_id: "tab.overdue", delinquent_seq: 2 };
  assert.deepEqual(openTabsOf([refundedOnly, tab, overdue]).map((entry) => entry.service_id), ["tab.demo.a", "tab.overdue"]);
  const home = { credit: [], tabs: [refundedOnly, { ...tab, last_seq: 2 }], due: [], delinquent: [], agents: [] };
  const page = html(<HomeView networkName="T" identity={{ state: "idle" }} frozen={false} home={{ state: "ready", value: home }} did="7" nowSeconds={NOW} onFix={noop} onSettleAll={noop} onUnfreeze={noop} onRetry={noop} />);
  assert.doesNotMatch(page, /tab\.refunded/);
  assert.match(page, /Delivery 2 unpaid/);
});

/* ---------------------------------------------------------------- a past bill as a sample, and a network's totals */

test("the sample is the account's latest plainly paid bill, and its sheet reads the tab as it stood then", async () => {
  const bills: Record<string, Book.Delivery[]> = {
    "tab.a": [delivery(4, { settled: true, at: 100 }), delivery(5, { settled: true, at: 900, state: "refunded" }), delivery(6, { at: 950 })],
    "tab.b": [delivery(1, { settled: true, at: 700 }), delivery(2, { settled: true, at: 800, from_prepaid: "5" })],
    "tab.c": [delivery(3, { settled: true, at: 890 })],
  };
  const tabs = [{ ...tab, service_id: "tab.a", last_seq: 6, settled_seq: 5 }, { ...tab, service_id: "tab.b", last_seq: 2, settled_seq: 2 }, { ...tab, service_id: "tab.c", last_seq: 3, settled_seq: 3, financed_seq: 3 }];
  const query: Query = async <T,>(_: string, msg: unknown) => {
    const m = msg as { deliveries?: { service_id: string } };
    return ok((m.deliveries === undefined ? { tabs } : { deliveries: bills[m.deliveries.service_id] }) as T);
  };
  const found = await findPastBill(query, "book", "7");
  assert.ok(found.ok && found.value !== undefined);
  const bill = found.value;
  // Not the refunded, unpaid, prepaid or financed ones.
  assert.deepEqual([bill.serviceId, bill.delivery.seq], ["tab.b", 1]);
  assert.equal(pastNow(bill), 760);

  const asked: unknown[] = [];
  const chain = { smart: async (contract: string, message: Record<string, unknown>) => (asked.push([contract, message]), ok("tab" in message ? { tab: tabs[1] } : "live")) };
  const then = readerAsOf(chain, "book", bill);
  const key = { did: "7", service_id: "tab.b", denom: "umec" };
  const due = await then.smart("book", { due: { ...key, through_seq: 1 } });
  assert.ok(due.ok);
  assert.equal((due.value as Book.DueResponse).due, "300000");
  const listed = await then.smart("book", { deliveries: { ...key, start_after: 0, limit: 30 } });
  assert.ok(listed.ok);
  assert.deepEqual((listed.value as Book.DeliveriesResponse).deliveries.map((d) => [d.seq, d.settled]), [[1, false]]);
  const was = await then.smart("book", { tab: key });
  assert.ok(was.ok);
  assert.deepEqual([(was.value as Book.TabResponse).tab.settled_seq, (was.value as Book.TabResponse).tab.last_seq], [0, 1]);
  // Anything but this tab is read live: another contract, another tab, the settings.
  for (const [contract, message] of [["registry", { due: key }], ["book", { due: { ...key, service_id: "tab.a" } }], ["book", { config: {} }]] as const) assert.deepEqual(await then.smart(contract, message), ok("live"));
  assert.equal(asked.length, 4);

  const settle = sampleRequest("settle", "book", bill);
  assert.ok(settle.type === "execute");
  assert.deepEqual([settle.msg, settle.funds], [{ settle: { ...key, through_seq: 1 } }, [{ denom: "umec", amount: "300000" }]]);
  const dispute = sampleRequest("dispute", "book", bill);
  assert.ok(dispute.type === "execute");
  assert.match(JSON.stringify(dispute.msg), /"open_dispute":\{"did":"7","service_id":"tab.b","denom":"umec","seq":1,"reason_hash":"[0-9a-f]{64}"/);
});

test("a network's totals are added up from public lists, page by page, and carry no person", async () => {
  const lists: Record<string, unknown> = {
    "/services?limit=100": { services: [{ serviceId: "b", tier: "curated", paused: false, owner: ADDR }, { serviceId: "a", tier: "curated", paused: false }, { serviceId: "c", tier: "curated", paused: true }, { serviceId: "d", tier: "permissionless", paused: false }] },
    "/deliveries?limit=100": { deliveries: [{ did: "77777" }, { did: "77777" }], nextCursor: "n" },
    "/deliveries?limit=100&cursor=n": { deliveries: [{ did: "77777" }], nextCursor: null },
    "/settlements?limit=100": { settlements: [{ denom: "uusdt", due: "200000", payer: ADDR }, { denom: "umec", due: "1000000" }, { denom: "umec", due: "1500000" }], nextCursor: null },
    "/disputes?limit=100": { disputes: [{ status: "refunded" }, { status: "upheld" }, { status: "contested" }] },
    "/rounds?limit=100": { rounds: [{ denom: "umec", paid: "200000" }, { denom: "umec", paid: "0" }], nextCursor: null },
  };
  const read = async (url: string) => ({ ok: url.slice("http://ix".length) in lists, json: async () => lists[url.slice("http://ix".length)] });
  const totals = await readTotals("http://ix", read);
  assert.deepEqual(totals, {
    services: ["a", "b"],
    calls: 3,
    settled: [{ denom: "umec", amount: "2500000", count: 2 }, { denom: "uusdt", amount: "200000", count: 1 }],
    disputes: { refunded: 1, released: 1, split: 0, open: 1 },
    rounds: { count: 2, paid: [{ denom: "umec", amount: "200000" }] },
    partial: false,
  });
  assert.doesNotMatch(JSON.stringify(totals), /77777|me1/);
  assert.equal(await readTotals("http://ix", async () => ({ ok: false, json: async () => ({}) })), undefined);
  const page = html(<NetworkTotalsView networkName="ME Network Mainnet" totals={totals!} />).replace(/<[^>]+>/g, " ").replace(/\s+/g, " ");
  assert.match(page, /Tab on ME Network Mainnet so far/);
  assert.match(page, /0\.025 MEC/);
  assert.match(page, /1 refunded, 1 paid to the service, 1 open/);
});
