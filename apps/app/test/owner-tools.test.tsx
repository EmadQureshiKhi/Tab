/**
 * The service owner's queued changes (one set_prices for every price update,
 * collections, windows with the book's floors, the operator), settling
 * everything due in one batch, taking a Bond back (request, notice with its
 * countdown, withdrawal), and the AI-written summary that is shown only when
 * every check passes.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import type { TabBondContractTypes as Bond } from "@tabai/chain";
import { explain, type ExplainHost, type ExecuteToSign } from "@trytabai/explain";
import { MEC, ok } from "@tabai/shared";

import { ServiceChangesPanel } from "../components/app/screens/service-changes";
import { ServiceDetailView, type ServiceDetail } from "../components/app/screens/services";
import { SignSheetBody } from "../components/app/sign-sheet";
import { forwardExplain } from "../src/proxy/ai";
import { RateLimiter } from "../src/proxy/mainnet";
import { settleAllPlan } from "../src/screens/owner";
import { bondExit, checkWithdrawRequest, durationWords } from "../src/screens/service-rules";
import { checkCollectionsChange, checkOperatorChange, checkPriceChange, checkWindowsChange, priceRowsOf } from "../src/screens/service-changes";
import { requestSummary, type SummaryFetch } from "../src/sheet/summary";

const html = (node: React.ReactElement) => renderToStaticMarkup(node).replace(/<!-- -->/g, "");
const noop = () => undefined;
const A = "me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq";
const B = "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m";
const BOOK = "me1yg603fzc5cfhw5qhudzfzqddlux6qx2eckmvfjr80fkzn8t2cjcssjep5z";
const prices = [
  { tool: "verify", denom: "umec", unit_price: "100000" },
  { tool: "summarise", denom: "umec", unit_price: "300000" },
];

test("prices: one set_prices with every change, addition and removal, and nothing when nothing changed", () => {
  const rows = priceRowsOf(prices, [MEC]);
  assert.deepEqual(rows, [{ tool: "verify", denom: "umec", price: "0.001" }, { tool: "summarise", denom: "umec", price: "0.003" }]);
  assert.equal(checkPriceChange("svc", prices, rows, [MEC], ["umec"]).errors["prices"], "Nothing changed.");
  const next = [{ tool: "verify", denom: "umec", price: "0.0012" }, { tool: "translate", denom: "umec", price: "0.002" }];
  const check = checkPriceChange("svc", prices, next, [MEC], ["umec"]);
  assert.deepEqual(check.msg, {
    queue_change: {
      target: { service: { service_id: "svc" } },
      change: {
        set_prices: {
          prices: [
            { tool: "summarise", denom: "umec", unit_price: null },
            { tool: "translate", denom: "umec", unit_price: "200000" },
            { tool: "verify", denom: "umec", unit_price: "120000" },
          ],
        },
      },
    },
  });
  const emptied = checkPriceChange("svc", prices, [{ tool: "verify", denom: "umec", price: "" }, rows[1] ?? rows[0]!], [MEC], ["umec"]);
  assert.deepEqual((emptied.msg?.queue_change.change as { set_prices: { prices: unknown[] } }).set_prices.prices, [{ tool: "verify", denom: "umec", unit_price: null }]);
  assert.match(checkPriceChange("svc", prices, [{ tool: "Bad Tool", denom: "umec", price: "1" }], [MEC], ["umec"]).errors["row:0"] ?? "", /tool name/);
  assert.match(checkPriceChange("svc", prices, [{ tool: "x", denom: "uusdt", price: "1" }], [MEC], ["umec"]).errors["row:0"] ?? "", /collection address/);
  assert.match(checkPriceChange("svc", prices, [{ tool: "x", denom: "umec", price: "1" }, { tool: "x", denom: "umec", price: "2" }], [MEC], ["umec"]).errors["row:1"] ?? "", /twice/);
});

test("collections, windows and the operator", () => {
  const current = [{ denom: "umec", address: A }];
  assert.equal(checkCollectionsChange("svc", current, { umec: A }, [MEC]).errors["collections"], "Nothing changed.");
  assert.deepEqual(checkCollectionsChange("svc", current, { umec: B }, [MEC]).msg?.queue_change.change, { set_collections: { collections: [{ denom: "umec", address: B }] } });
  assert.match(checkCollectionsChange("svc", current, { umec: "" }, [MEC]).errors["collections"] ?? "", /at least one/);
  const service = { settlement_window_secs: 300, dispute_window_secs: 240 };
  assert.deepEqual(checkWindowsChange("svc", service, "10", "5", {}, undefined).msg?.queue_change.change, { set_windows: { settlement_window_secs: 600, dispute_window_secs: 300 } });
  assert.match(checkWindowsChange("svc", service, "1", "1", { settlement: 120 }, undefined).errors["settlement"] ?? "", /At least 2 minutes/);
  assert.match(checkWindowsChange("svc", service, "5", "6", {}, undefined).errors["dispute"] ?? "", /cannot be longer/);
  assert.match(checkWindowsChange("svc", service, "100", "5", {}, 3600).errors["settlement"] ?? "", /At most 1 hour\./);
  // The mainnet bounds read in hours and days, as the book and registry hold them.
  assert.equal(checkWindowsChange("svc", service, "60", "60", { settlement: 21_600, dispute: 21_600 }, 259_200).errors["settlement"], "At least 6 hours.");
  assert.equal(checkWindowsChange("svc", service, "4400", "360", { settlement: 21_600, dispute: 21_600 }, 259_200).errors["settlement"], "At most 3 days.");
  assert.equal(checkWindowsChange("svc", service, "5", "4", {}, undefined).errors["windows"], "Nothing changed.");
  assert.deepEqual(checkOperatorChange("svc", A, B).msg?.queue_change.change, { set_operator: { operator: B } });
  assert.match(checkOperatorChange("svc", A, A).errors["operator"] ?? "", /already/);
});

test("the change panel and Cancel for the proposer on the service page", () => {
  const service = { service_id: "svc", owner: A, owner_did: "7", operator: A, collections: [{ denom: "umec", address: B }], settlement_window_secs: 300, dispute_window_secs: 240, tier: "curated" as const, registered_at: 0, paused: false };
  const panel = html(<ServiceChangesPanel service={service} prices={prices} assets={[MEC]} timelockSecs={120} floors={{}} maxSettlementSecs={86400} onQueue={noop} />);
  assert.match(panel, /Change this service/);
  assert.match(panel, /wait in public for 2 minutes/);
  assert.match(panel, /Nothing changed\./);
  const windows = html(<ServiceChangesPanel service={service} prices={prices} assets={[MEC]} timelockSecs={120} floors={{}} maxSettlementSecs={86400} onQueue={noop} initialTab="windows" />);
  assert.match(windows, /Settlement window \(minutes\)/);
  const detail: ServiceDetail = {
    service,
    prices,
    pending: [{ id: 3, target: { service: { service_id: "svc" } }, change: { set_operator: { operator: B } }, proposer: A, queued_at: 0, eta: 100, expires_at: 1000 }],
    ledger: null,
    stats: null,
    inbox: null,
  };
  const props = { networkName: "T", explorerUrl: "x", detail: { state: "ready" as const, value: detail }, nowSeconds: 50, bondAmount: "", bondDenom: "umec", assets: [MEC], onBondAmount: noop, onBondDenom: noop, onDeposit: noop, onApply: noop, onPrune: noop, onAccept: noop, onContest: noop, onRetry: noop, onCancel: noop };
  assert.match(html(<ServiceDetailView {...props} me={A} changes={{ timelockSecs: 120, floors: {}, maxSettlementSecs: 86400, onQueue: noop }} />), /Cancel/);
  const stranger = html(<ServiceDetailView {...props} me={B} />);
  assert.doesNotMatch(stranger, /cancel-change/);
  assert.doesNotMatch(stranger, /Change this service/);
});

test("a Bond on its way out: held, under notice with a countdown, withdrawable, taken back in full", () => {
  const position: Bond.BondPosition = { denom: "umec", staked: "15000000", withdrawn: "0", taken: "0", pending: "0", notice_ends: null, free: "15000000" };
  assert.deepEqual(bondExit(position, 100), { kind: "held" });
  const pending = { ...position, pending: "15000000", free: "0", notice_ends: 1_000 };
  assert.deepEqual(bondExit(pending, 160), { kind: "notice", pending: 15_000_000n, endsAt: 1_000, leftSecs: 840 });
  assert.deepEqual(bondExit(pending, undefined), { kind: "notice", pending: 15_000_000n, endsAt: 1_000, leftSecs: undefined });
  assert.deepEqual(bondExit(pending, 1_000), { kind: "withdrawable", pending: 15_000_000n, endsAt: 1_000 });
  assert.deepEqual(bondExit({ ...position, free: "0", withdrawn: "15000000" }, 2_000), { kind: "exited", withdrawn: 15_000_000n });
  // Part withdrawn, the rest still free: still held.
  assert.deepEqual(bondExit({ ...position, free: "5000000", withdrawn: "10000000" }, 2_000), { kind: "held" });

  assert.equal(durationWords(840), "14 minutes");
  assert.equal(durationWords(800), "13 minutes 20 seconds");
  assert.equal(durationWords(993_600), "11 days 12 hours");
  assert.equal(durationWords(86_400 + 59), "1 day");
  assert.equal(durationWords(3_600), "1 hour");
  assert.equal(durationWords(0), "0 seconds");
  assert.equal(durationWords(-5), "0 seconds");

  assert.deepEqual(checkWithdrawRequest("svc", "umec", "0.15", 8, 15_000_000n), { msg: { request_withdraw: { service_id: "svc", denom: "umec", amount: "15000000" } } });
  assert.deepEqual(checkWithdrawRequest("svc", "umec", "", 8, 15_000_000n), { error: "Type an amount." });
  assert.deepEqual(checkWithdrawRequest("svc", "umec", "0", 8, 15_000_000n), { error: "The amount must be above zero." });
  assert.deepEqual(checkWithdrawRequest("svc", "umec", "0.16", 8, 15_000_000n), { error: "That is more than the free Bond." });
  assert.deepEqual(checkWithdrawRequest("svc", "uusdt", "0.1234567", 6, 10n ** 9n), { error: "Type an amount with at most 6 decimals." });

  const service = { service_id: "svc", owner: A, owner_did: "7", operator: A, collections: [{ denom: "umec", address: B }], settlement_window_secs: 300, dispute_window_secs: 240, tier: "curated" as const, registered_at: 0, paused: true };
  const detail = (p: Bond.BondPosition): ServiceDetail => ({ service, prices, pending: [], ledger: { service_id: "svc", positions: [p] }, stats: null, inbox: null });
  const props = { networkName: "T", explorerUrl: "x", bondAmount: "", bondDenom: "umec", assets: [MEC], onBondAmount: noop, onBondDenom: noop, onDeposit: noop, onApply: noop, onPrune: noop, onAccept: noop, onContest: noop, onRetry: noop };
  const exit = { noticeSecs: 840, onRequest: noop, onCancel: noop, onWithdraw: noop };

  const held = html(<ServiceDetailView {...props} detail={{ state: "ready", value: detail(position) }} nowSeconds={100} me={A} bondExit={exit} />);
  assert.match(held, /Take the Bond back/);
  assert.match(held, /withdraw it after the notice of 14 minutes/);
  assert.match(held, /Use the whole free Bond: 0\.15 MEC/);
  assert.doesNotMatch(held, /bond-withdrawal/);
  // Nobody but the owner sees the request.
  assert.doesNotMatch(html(<ServiceDetailView {...props} detail={{ state: "ready", value: detail(position) }} nowSeconds={100} me={B} />), /Take the Bond back/);

  const notice = html(<ServiceDetailView {...props} detail={{ state: "ready", value: detail(pending) }} nowSeconds={200} me={A} bondExit={exit} />);
  assert.match(notice, /data-exit="notice"/);
  assert.match(notice, /is leaving the Bond/);
  assert.match(notice, /Withdrawable from <span class="whitespace-nowrap">1970-01-01 00:16 UTC<\/span>, in <span[^>]*data-testid="bond-countdown"[^>]*>13 minutes 20 seconds<\/span>/);
  assert.match(notice, /The notice is still running\./);
  assert.match(notice, /Cancel the withdrawal/);
  assert.doesNotMatch(notice, /Take the Bond back/, "nothing free is left to request");
  // Anyone sees the countdown; only the owner gets the buttons.
  const seen = html(<ServiceDetailView {...props} detail={{ state: "ready", value: detail(pending) }} nowSeconds={200} me={B} />);
  assert.match(seen, /bond-countdown/);
  assert.doesNotMatch(seen, /bond-withdraw"/);

  const due = html(<ServiceDetailView {...props} detail={{ state: "ready", value: detail(pending) }} nowSeconds={1_000} me={A} bondExit={exit} />);
  assert.match(due, /data-exit="withdrawable"/);
  assert.match(due, /the owner can withdraw it now/);
  assert.match(due, /Withdraw 0\.15 MEC/);
  assert.doesNotMatch(due, /The notice is still running/);

  const gone = html(<ServiceDetailView {...props} detail={{ state: "ready", value: detail({ ...position, free: "0", withdrawn: "15000000" }) }} nowSeconds={2_000} me={A} bondExit={exit} />);
  assert.match(gone, /data-exit="exited"/);
  assert.match(gone, /withdrawn <span[^>]*>0\.15/);
  assert.match(gone, /Taken back in full: 0\.15 MEC went back to the service&#x27;s owner, so this service backs no credit in MEC now\./);
});

test("settle everything due: one item per tab with something due, one coin per denom", () => {
  const due = (service: string, denom: string, amount: string, through: number) => ({
    tab: { did: "7", service_id: service, denom, last_seq: through, settled_seq: 0, open: amount, prepaid: "0", financed_seq: 0, covered: "0" },
    due: { did: "7", service_id: service, denom, from_seq: 1, through_seq: through, total: amount, prepaid: "0", disputed: "0", financed: "0", due: amount },
  });
  const plan = settleAllPlan("7", [due("a", "umec", "100", 3), due("b", "umec", "50", 1), due("c", "uusdt", "7", 2), due("d", "umec", "0", 4)]);
  assert.deepEqual(plan, {
    items: [
      { did: "7", service_id: "a", denom: "umec", through_seq: 3 },
      { did: "7", service_id: "b", denom: "umec", through_seq: 1 },
      { did: "7", service_id: "c", denom: "uusdt", through_seq: 2 },
    ],
    funds: [
      { denom: "umec", amount: "150" },
      { denom: "uusdt", amount: "7" },
    ],
  });
  assert.equal(settleAllPlan("7", [due("a", "umec", "0", 1)]), undefined);
});

/** A host where everything reads, so explain produces a real explanation for a revoke. */
const host: ExplainHost = {
  meId: { read: async () => ok({ found: false as const }) },
  chain: { smart: async () => ok({ agent: { address: B, did: "7", label: "bot", caps: [], expiry: 1, revoked: false } }) },
  deployment: { "tab-book": BOOK },
};

async function localExplanation() {
  const input: ExecuteToSign = { chain_id: "mechain_400-1", contract: BOOK, kind: "tab-book", sender: A, msg: { revoke_agent: { agent: B } }, funds: [] };
  return { input, explanation: await explain(input, host) };
}

const answerWith = (body: unknown, okStatus = true): SummaryFetch => async () => ({ ok: okStatus, json: async () => body });

test("the AI summary is shown only when the service accepted it, it explained the same message, and the local check agrees", async () => {
  const { input, explanation } = await localExplanation();
  assert.equal(explanation.status, "explained");
  const hash = explanation.status === "explained" ? explanation.canonical.message_hash : "";
  const good = { explanation: { status: "explained", canonical: { message_hash: hash } }, ai_summary: { status: "accepted", text: "This stops the agent for good." } };
  assert.equal(await requestSummary(input, explanation, answerWith(good)), "This stops the agent for good.");
  assert.equal(await requestSummary(input, explanation, answerWith({ ...good, ai_summary: { status: "dropped", reason: "x" } })), undefined);
  assert.equal(await requestSummary(input, explanation, answerWith({ ...good, explanation: { status: "explained", canonical: { message_hash: "00" } } })), undefined);
  assert.equal(await requestSummary(input, explanation, answerWith({ ...good, ai_summary: { status: "accepted", text: "This sends 5 MEC to the agent." } })), undefined);
  assert.equal(await requestSummary(input, explanation, answerWith(good, false)), undefined);
  assert.equal(await requestSummary(input, explanation, async () => Promise.reject(new Error("down"))), undefined);
});

test("the sheet labels the summary and says the figures do not come from it", () => {
  const model = { status: "explained" as const, title: "T", sentence: "You revoke.", amounts: [], recipients: [], parties: [], facts: [], warnings: [], feeSentence: "", messageHash: null, complete: true, blocked: undefined, send: undefined };
  const out = html(<SignSheetBody title="T" model={model} buildError={undefined} phase="ready" status={undefined} error={undefined} walletName={undefined} walletConnected explorerUrl="x" networkName="N" aiSummary="This stops the agent for good." onConfirm={noop} />);
  assert.match(out, /AI-written summary/);
  assert.match(out, /not from this paragraph/);
  assert.doesNotMatch(html(<SignSheetBody title="T" model={model} buildError={undefined} phase="ready" status={undefined} error={undefined} walletName={undefined} walletConnected explorerUrl="x" networkName="N" onConfirm={noop} />), /AI-written summary/);
});

test("the explain route forwards to /explain with the token, behind its own limit", async () => {
  let seen: { url: string; auth: string | undefined } | undefined;
  const response = await forwardExplain(new Request("http://app.test/api/ai/explain", { method: "POST", body: "{}" }), {
    aiUrl: "http://ai:44040",
    token: "t",
    origin: undefined,
    limiter: new RateLimiter(1, 60_000),
    now: () => 0,
    fetch: async (url, init) => {
      seen = { url, auth: init.headers["authorization"] };
      return new Response("{}", { status: 200 });
    },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(seen, { url: "http://ai:44040/explain", auth: "Bearer t" });
});
