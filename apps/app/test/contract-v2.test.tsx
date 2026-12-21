/**
 * Contract version 2 on every screen that shows it, and contract version 1
 * still right: the version read from each contract's cw2 record, the readers
 * of fields only version 2 answers, the cover pool, agent service lists,
 * round funders and returns, the Bond's credit grace, and the moments of a
 * revocation, a freeze and a lost dispute.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { renderToStaticMarkup } from "react-dom/server";
import type { TabBookContractTypes as Book, TabBondContractTypes as Bond, TabRoundsContractTypes as Rounds } from "@tabai/chain";
import { chainConfig } from "@tabai/chain";
import { ME_TESTNET, MEC, ok, type Result } from "@tabai/shared";

import { AgentDetailView, AgentFormView, type AgentDetail } from "../components/app/screens/agents";
import { ChargesView, silenceWords } from "../components/app/screens/charges";
import { CoverClaimsView, CoverPoolView, coverPoolWords, coveredWords, loadCoverClaims, loadCoverPool, nodeDelinquentTabs, overdueWords, shareWords } from "../components/app/screens/cover";
import { HomeView } from "../components/app/screens/home";
import { FundingPanel, returnWords, RoundView, treeAside } from "../components/app/screens/rounds";
import { escalatedWords, ServiceDetailView, type ServiceDetail } from "../components/app/screens/services";
import { SettleView, type SettlePlan } from "../components/app/screens/settle";
import { CONTRACT_INFO_KEY, readContractVersion, readTabVersions, tabFeatures, NO_VERSIONS } from "../src/chain/versions";
import { checkTreeForRound } from "../src/rounds/tree";
import { checkAgentForm, type AgentForm } from "../src/screens/agent-input";
import type { Query } from "../src/screens/owner";
import { agentServicesOf, cooldownUntil, coverClaim, coveredOf, creditCountsUntil, MAX_COVER_READS, proRataShares, servicesError, servicesUpdate, splitCountOf, typedServices } from "../src/screens/v2";

const html = (node: React.ReactElement) => renderToStaticMarkup(node).replace(/<!-- -->/g, "");
const text = (node: React.ReactElement) =>
  html(node)
    .replace(/<[^>]+>/g, "")
    .replace(/&#x27;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, "&");
const noop = () => undefined;
const ADDR = "me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq";
const OTHER = "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m";
const THIRD = "me1yg603fzc5cfhw5qhudzfzqddlux6qx2eckmvfjr80fkzn8t2cjcssjep5z";
const NOW = 1_800_000_000;

/* ---------------------------------------------------------------- versions */

/** A REST fetch that answers each contract's cw2 record from `records`. */
function cw2Fetch(records: Record<string, unknown>) {
  const asked: string[] = [];
  const fetchImpl = async (url: string) => {
    asked.push(url);
    const match = /\/cosmwasm\/wasm\/v1\/contract\/([^/]+)\/raw\/(.+)$/.exec(url);
    const record = match === null ? undefined : records[match[1] ?? ""];
    if (record === "down") return { status: 500, text: async () => JSON.stringify({ code: 13, message: "internal" }) };
    const data = record === undefined || record === null ? null : typeof record === "string" ? record : Buffer.from(JSON.stringify(record)).toString("base64");
    return { status: 200, text: async () => JSON.stringify({ data }) };
  };
  const config = chainConfig(ME_TESTNET, { restUrl: "http://rest.test", rpcUrl: "http://rpc.test", fetch: fetchImpl as never });
  if (!config.ok) throw new Error(config.error.message);
  return { config: config.value, asked };
}

test("a contract's version comes from its cw2 record, read raw under contract_info", async () => {
  const { config, asked } = cw2Fetch({ book: { contract: "tab-book", version: "0.6.0" }, none: null, junk: "bm90IGpzb24=" });
  assert.deepEqual(await readContractVersion(config, "book"), ok({ contract: "tab-book", version: "0.6.0" }));
  assert.equal(asked[0], `http://rest.test/cosmwasm/wasm/v1/contract/book/raw/${CONTRACT_INFO_KEY}`);
  assert.equal(Buffer.from(CONTRACT_INFO_KEY, "base64").toString("utf8"), "contract_info");
  assert.deepEqual(await readContractVersion(config, "none"), ok(null));
  const junk = await readContractVersion(config, "junk");
  assert.ok(!junk.ok);
});

test("the four versions are read at once; a missing, unreadable or misnamed record counts as unknown", async () => {
  const { config } = cw2Fetch({
    book: { contract: "tab-book", version: "0.6.0" },
    bond: { contract: "tab-bond", version: "0.4.0" },
    registry: "down",
    rounds: { contract: "tab-book", version: "9.9.9" },
  });
  const versions = await readTabVersions(config, { "tab-book": "book", "tab-bond": "bond", "tab-registry": "registry", "tab-rounds": "rounds" });
  // The registry's read failed, so it is read again later; the rounds record names another contract, so it is unknown.
  assert.deepEqual(versions, { book: "0.6.0", bond: "0.4.0", registry: undefined, rounds: undefined, unread: ["tab-registry"] });
  const none = await readTabVersions(config, {});
  assert.deepEqual(none, NO_VERSIONS);
});

test("what each version does: 0.6.0 books, 0.4.0 bonds and rounds; the old code and an unknown version offer nothing new", () => {
  const v2 = tabFeatures({ book: "0.6.0", bond: "0.4.0", registry: "0.3.0", rounds: "0.4.0" });
  assert.ok(v2.coverPool && v2.agentServices && v2.refundLowersSpent && v2.splitOnSilence && v2.lostDisputeCooldown && v2.bondCreditGrace && v2.roundsProRata);
  const v1 = tabFeatures({ book: "0.5.0", bond: "0.3.0", registry: "0.2.0", rounds: "0.3.0" });
  assert.ok(Object.entries(v1).every(([name, on]) => name.endsWith("Known") || on === false));
  assert.ok(Object.values(tabFeatures(NO_VERSIONS)).every((on) => on === false));
  // Known only where a version was read: an unread book's rules are neither version's.
  assert.deepEqual([v1.bookKnown, v1.bondKnown, v1.roundsKnown], [true, true, true]);
  // A later version keeps what 0.6.0 brought; a mixed network gets each contract's own.
  const mixed = tabFeatures({ book: "0.7.1", bond: "0.3.0", registry: undefined, rounds: "1.0.0" });
  assert.deepEqual([mixed.coverPool, mixed.bondCreditGrace, mixed.roundsProRata], [true, false, true]);
});

/* ---------------------------------------------------------------- readers of version 2 fields */

test("fields only version 2 answers read as the old contract means their absence", () => {
  assert.equal(coveredOf({}), 0n);
  assert.equal(coveredOf({ covered: "40" }), 40n);
  assert.equal(splitCountOf({}), undefined);
  assert.equal(splitCountOf({ split_disputes: 0 }), 0);
  assert.equal(agentServicesOf({}), undefined);
  assert.equal(agentServicesOf({ services: null }), undefined);
  assert.equal(agentServicesOf({ services: ["*"] }), undefined);
  assert.deepEqual(agentServicesOf({ services: ["tab.explain", "tab.watch"] }), ["tab.explain", "tab.watch"]);
  // A withdrawal on tab-bond 0.3.0 has no credit_ends: it stopped counting at the request.
  assert.equal(creditCountsUntil({ pending: "100" }, NOW), undefined);
  assert.equal(creditCountsUntil({ pending: "100", credit_ends: NOW + 60 }, NOW), NOW + 60);
  assert.equal(creditCountsUntil({ pending: "100", credit_ends: NOW - 1 }, NOW), undefined);
  assert.equal(creditCountsUntil({ pending: "0", credit_ends: NOW + 60 }, NOW), undefined);
  // The cooldown needs both the loss's moment (0.6.0's owner) and the book's cooldown.
  assert.equal(cooldownUntil({ lost_dispute_at: NOW - 60 }, 600, NOW), NOW + 540);
  assert.equal(cooldownUntil({ lost_dispute_at: NOW - 600 }, 600, NOW), undefined);
  assert.equal(cooldownUntil({}, 600, NOW), undefined);
  assert.equal(cooldownUntil({ lost_dispute_at: NOW - 60 }, undefined, NOW), undefined);
});

test("an agent's service list: typed, checked, and sent to update_agent only when it changed", () => {
  assert.deepEqual(typedServices(" tab.explain,\ntab.watch  tab.id "), ["tab.explain", "tab.watch", "tab.id"]);
  assert.equal(servicesError(["tab.explain"]), undefined);
  assert.match(servicesError([]) ?? "", /at least one service/);
  assert.match(servicesError(["tab.explain", "tab.explain"]) ?? "", /named twice/);
  assert.match(servicesError(["*"]) ?? "", /not a service id/);
  assert.match(servicesError(Array.from({ length: 33 }, (_, i) => `svc.${i}x`)) ?? "", /At most 32/);
  assert.equal(servicesUpdate(undefined, undefined), undefined);
  assert.equal(servicesUpdate(["a.b.c"], ["a.b.c"]), undefined);
  assert.deepEqual(servicesUpdate(["a.b.c"], undefined), ["*"]);
  assert.deepEqual(servicesUpdate(undefined, ["a.b.c"]), ["a.b.c"]);
  assert.deepEqual(servicesUpdate(["a.b.c"], ["a.b.c", "d.e.f"]), ["a.b.c", "d.e.f"]);
});

test("add_agent carries services only for a book that takes them, and only when some are named", () => {
  const form: AgentForm = { address: ADDR, pubkey: "", label: "bot", caps: { umec: "1" }, expiry: "2030-01-01T00:00", servicesMode: "listed", services: "tab.explain, tab.watch" };
  const edit = (agentServices: boolean, patch: Partial<AgentForm> = {}) => checkAgentForm({ ...form, ...patch }, [MEC], NOW, "edit", "missing", agentServices);
  assert.deepEqual(edit(true).msg?.add_agent.services, ["tab.explain", "tab.watch"]);
  assert.equal(edit(false).msg?.add_agent.services, undefined);
  assert.equal(edit(true, { servicesMode: "any" }).msg?.add_agent.services, undefined);
  assert.match(edit(true, { services: "" }).errors.services ?? "", /at least one service/);
  // A 0.5.0 book refuses the field, so a list typed there is neither checked nor sent.
  assert.equal(edit(false, { services: "" }).errors.services, undefined);
});

/* ---------------------------------------------------------------- the cover pool */

const tabInfo = (patch: Partial<Book.TabInfo> = {}): Book.TabInfo => ({ did: "9", service_id: "tab.demo.a", denom: "umec", last_seq: 3, settled_seq: 1, open: "1500", prepaid: "0", delinquent_seq: 2, financed_seq: 0, covered: "0", ...patch });
const late = (seq: number, amount: string, patch: Partial<Book.Delivery> = {}) => ({ seq, state: "open" as Book.DeliveryState, amount, settle_by: NOW - 100, dispute_by: NOW - 160, ...patch });

test("claim_cover as the book computes it: overdue, unfinanced, past both windows, up to the baseline less what was covered, up to the pool", () => {
  const deliveries = [late(2, "900"), late(3, "600")];
  assert.deepEqual(coverClaim(tabInfo(), deliveries, 20_000n, 2_500n, NOW), { kind: "claimable", amount: 1_500n, overdue: 1_500n, windowed: false });
  // The baseline caps a tab, less what the pool already paid on it.
  assert.deepEqual(coverClaim(tabInfo({ covered: "200" }), deliveries, 1_000n, 2_500n, NOW), { kind: "claimable", amount: 800n, overdue: 1_500n, windowed: false });
  // The pool caps a claim.
  assert.deepEqual(coverClaim(tabInfo(), deliveries, 20_000n, 700n, NOW), { kind: "claimable", amount: 700n, overdue: 1_500n, windowed: false });
  // A delivery still inside its dispute window, a disputed one or a financed one is not covered.
  assert.deepEqual(coverClaim(tabInfo(), [late(2, "900", { dispute_by: NOW + 10 }), late(3, "600", { state: "disputed" })], 20_000n, 2_500n, NOW).kind, "none");
  assert.deepEqual(coverClaim(tabInfo({ financed_seq: 3 }), deliveries, 20_000n, 2_500n, NOW).kind, "none");
  assert.match((coverClaim(tabInfo({ delinquent_seq: null }), deliveries, 20_000n, 2_500n, NOW) as { reason: string }).reason, /not marked overdue/);
  assert.match((coverClaim(tabInfo({ covered: "1500" }), deliveries, 20_000n, 2_500n, NOW) as { reason: string }).reason, /already paid/);
  assert.match((coverClaim(tabInfo(), deliveries, 20_000n, 0n, NOW) as { reason: string }).reason, /pool is empty/);
});

test("claim_cover pays nothing to a service the tab's person owns; an unknown owner is not refused", () => {
  const deliveries = [late(2, "900"), late(3, "600")];
  const own = coverClaim(tabInfo(), deliveries, 20_000n, 2_500n, NOW, "9");
  assert.deepEqual(own, { kind: "none", reason: "This tab belongs to the person who owns this service, and a person's own service never draws cover for their tab." });
  assert.equal(coverClaim(tabInfo(), deliveries, 20_000n, 2_500n, NOW, "").kind, "claimable");
  assert.equal(coverClaim(tabInfo(), deliveries, 20_000n, 2_500n, NOW, "2612000000001").kind, "claimable");
  // The book checks delinquency first.
  assert.match((coverClaim(tabInfo({ delinquent_seq: null }), deliveries, 20_000n, 2_500n, NOW, "9") as { reason: string }).reason, /not marked overdue/);
});

/** Deliveries 1 to `count` after a tab's last settlement, each as `make` says, on a tab whose last delivery is `count`. */
const manyLate = (count: number, make: (seq: number) => ReturnType<typeof late>) => ({ tab: tabInfo({ last_seq: count, settled_seq: 0, delinquent_seq: 1 }), deliveries: Array.from({ length: count }, (_, i) => make(i + 1)) });

test("claim_cover counts only the 1,000 oldest deliveries after the last settlement, as the book reads one claim", () => {
  assert.equal(MAX_COVER_READS, 1_000);
  // Deliveries 1 to 1,000 are overdue at 10 base units each; delivery 1,001, at 50,000, is past what one claim reads.
  const small = (seq: number) => late(seq, seq === 1_001 ? "50000" : "10");
  const capped = manyLate(1_001, small);
  assert.deepEqual(coverClaim(capped.tab, capped.deliveries, 20_000n, 100_000n, NOW), { kind: "claimable", amount: 10_000n, overdue: 10_000n, windowed: true });
  // In any order the loader hands them over.
  assert.deepEqual(coverClaim(capped.tab, [...capped.deliveries].reverse(), 20_000n, 100_000n, NOW), { kind: "claimable", amount: 10_000n, overdue: 10_000n, windowed: true });
  // Exactly 1,000: nothing is left out.
  const exact = manyLate(1_000, small);
  assert.deepEqual(coverClaim(exact.tab, exact.deliveries, 20_000n, 100_000n, NOW), { kind: "claimable", amount: 10_000n, overdue: 10_000n, windowed: false });
  // A disputed delivery still takes one of the reads.
  const disputed = manyLate(1_001, (seq) => late(seq, seq === 1_001 ? "50000" : "10", seq === 1_001 ? {} : { state: "disputed" }));
  const none = coverClaim(disputed.tab, disputed.deliveries, 20_000n, 100_000n, NOW);
  assert.deepEqual(none, { kind: "none", reason: "None of the 1,000 oldest deliveries one claim reads is both unpaid and past its windows. Later ones count once a settlement moves that window on." });
  assert.equal(overdueWords({ kind: "claimable", amount: 10_000n, overdue: 10_000n, windowed: true }, "umec"), "Of the 1,000 oldest deliveries one claim reads, 0.0001 MEC is past both windows. Later ones count once a settlement moves that window on.");
  assert.equal(overdueWords({ kind: "claimable", amount: 10_000n, overdue: 10_000n, windowed: false }, "umec"), "0.0001 MEC of it is past both windows.");
});

test("the claims panel reads up to the 1,000 deliveries one claim reads, in pages of 100, and leaves the owner's own tab unclaimed", async () => {
  const asked: number[] = [];
  const capped = manyLate(1_001, (seq) => late(seq, seq === 1_001 ? "50000" : "10"));
  const book: Query = async <T,>(_: string, msg: unknown): Promise<Result<T>> => {
    const [name, args] = Object.entries(msg as Record<string, Record<string, number>>)[0] ?? ["", {}];
    if (name === "config") return ok({ credit: [{ denom: "umec", tier_two: { baseline: "20000", ceiling: "100000" } }], protocol_fee_bps: 50, cover_share_bps: 5000 } as T);
    if (name === "cover_pool") return ok({ denom: "umec", amount: "100000" } as T);
    if (name === "tab") return ok({ tab: capped.tab } as T);
    if (name === "deliveries") {
      asked.push(args["start_after"] ?? 0);
      return ok({ deliveries: capped.deliveries.filter((d) => d.seq > (args["start_after"] ?? 0)).slice(0, Math.min(args["limit"] ?? 30, 100)) } as T);
    }
    return ok({} as T);
  };
  const candidates = async () => ok({ value: [{ did: "9", denom: "umec" }], source: { kind: "node" as const, reason: "no indexer" } });
  const claims = await loadCoverClaims(book, "book", "tab.demo.a", candidates, NOW);
  assert.ok(claims.ok);
  if (!claims.ok) return;
  assert.deepEqual(claims.value.tabs[0]?.claim, { kind: "claimable", amount: 10_000n, overdue: 10_000n, windowed: true });
  assert.deepEqual(asked, [0, 100, 200, 300, 400, 500, 600, 700, 800, 900]);
  assert.match(text(<CoverClaimsView claims={{ state: "ready", value: claims.value }} onClaim={noop} onRetry={noop} />), /Of the 1,000 oldest deliveries one claim reads, 0\.0001 MEC is past both windows\./);
  const own = await loadCoverClaims(book, "book", "tab.demo.a", candidates, NOW, "9");
  assert.ok(own.ok);
  if (!own.ok) return;
  const page = text(<CoverClaimsView claims={{ state: "ready", value: own.value }} onClaim={noop} onRetry={noop} />);
  assert.match(page, /This tab belongs to the person who owns this service, and a person's own service never draws cover for their tab\./);
  assert.doesNotMatch(page, /Claim .* from the pool/);
});

/** A fake 0.6.0 book with one overdue tab of DID 9 with tab.demo.a. */
function coverBook(): Query {
  return async <T,>(_: string, msg: unknown): Promise<Result<T>> => {
    const name = Object.keys(msg as object)[0];
    if (name === "config") return ok({ credit: [{ denom: "umec", tier_two: { baseline: "1000", ceiling: "10000" } }], protocol_fee_bps: 50, cover_share_bps: 5000 } as T);
    if (name === "cover_pool") return ok({ denom: "umec", amount: "2500" } as T);
    if (name === "tab") return ok({ tab: tabInfo() } as T);
    if (name === "deliveries") return ok({ deliveries: [late(2, "900"), late(3, "600")] } as T);
    return ok({} as T);
  };
}

test("the pool and the overdue tabs a service may claim for are read from the book; the list of candidates may come from anywhere", async () => {
  const pool = await loadCoverPool(coverBook(), "book");
  assert.deepEqual(pool, ok({ shareBps: 5000, pools: [{ denom: "umec", amount: "2500", perTab: "1000" }] }));
  assert.equal(shareWords(5000), "Half");
  assert.equal(shareWords(2500), "25%");
  if (!pool.ok) return;
  assert.match(coverPoolWords(pool.value), /^Half of every protocol fee Tab takes stays in this pool\. It pays a curated service for a tab its person left unpaid, up to 0\.00001 MEC a tab/);
  const claims = await loadCoverClaims(coverBook(), "book", "tab.demo.a", async () => ok({ value: [{ did: "9", denom: "umec" }], source: { kind: "node" as const, reason: "no indexer" } }), NOW);
  assert.ok(claims.ok);
  if (!claims.ok) return;
  assert.deepEqual(claims.value.tabs.map((t) => [t.tab.did, t.claim]), [["9", { kind: "claimable", amount: 1000n, overdue: 1500n, windowed: false }]]);
  const page = text(<CoverClaimsView claims={{ state: "ready", value: claims.value }} onClaim={noop} onRetry={noop} />);
  assert.match(page, /ME ID 9: .*unpaid, overdue since delivery 2/);
  assert.match(page, /Claim 0\.00001 MEC from the pool/);
  assert.match(page, /The pool holds 0\.000025 MEC now; one tab can draw at most\s+0\.00001 MEC\./);
  assert.match(text(<CoverClaimsView claims={{ state: "ready", value: { tabs: [], source: claims.value.source } }} onClaim={noop} onRetry={noop} />), /No tab with this service is marked overdue/);
  const view = text(<CoverPoolView pool={{ state: "ready", value: pool.value }} assets={[MEC]} amount="" denom="umec" onAmount={noop} onDenom={noop} onFund={noop} onRetry={noop} />);
  assert.match(view, /Cover pool/);
  assert.match(view, /In MEC/);
  assert.match(view, /Anyone may add to it/);
});

test("the node's delinquency events name the candidate tabs, for this book only", async () => {
  const search = async (url: string, init?: { body?: string }) => {
    const query = JSON.parse(init?.body ?? "{}").params?.query;
    assert.equal(query, "wasm-tab_delinquent_marked.service_id='tab.demo.a'");
    const event = (contract: string, did: string) => ({ type: "wasm-tab_delinquent_marked", attributes: [{ key: "_contract_address", value: contract }, { key: "did", value: did }, { key: "denom", value: "umec" }] });
    return { status: 200, text: async () => JSON.stringify({ result: { txs: [{ hash: "ab", height: "1", tx_result: { code: 0, events: [event("book", "9"), event("other", "8"), event("book", "9")] } }] } }) };
  };
  const config = chainConfig(ME_TESTNET, { restUrl: "http://rest.test", rpcUrl: "http://rpc.test", fetch: search as never });
  if (!config.ok) throw new Error(config.error.message);
  assert.deepEqual(await nodeDelinquentTabs(config.value, "book", "tab.demo.a"), ok([{ did: "9", denom: "umec" }]));
});

test("a person's covered tab says the pool is paid back first, and settling shows that part with no fee", () => {
  assert.equal(coveredWords(tabInfo()), undefined);
  assert.equal(coveredWords({ ...tabInfo(), covered: undefined } as never), undefined);
  assert.match(coveredWords(tabInfo({ covered: "400" })) ?? "", /cover pool has paid tab\.demo\.a .* of this tab\. You still owe all of it, and what you settle pays the pool back first/);
  const plan = (covered: string | undefined): SettlePlan => ({
    did: "9",
    serviceId: "tab.demo.a",
    denom: "umec",
    tab: { ...tabInfo({ delinquent_seq: null }), ...(covered === undefined ? { covered: undefined } : { covered }) } as Book.TabInfo,
    due: { did: "9", service_id: "tab.demo.a", denom: "umec", from_seq: 2, through_seq: 3, total: "100000000", prepaid: "0", disputed: "0", financed: "0", due: "100000000" },
    deliveries: [],
    feeBps: 50,
    collection: OTHER,
    treasury: THIRD,
  });
  const covered = text(<SettleView networkName="T" plan={{ state: "ready", value: plan("40000000") }} explorerUrl="x" done={false} onSettle={noop} onRetry={noop} />);
  // 1 MEC due: 0.4 MEC back to the pool, the fee on the other 0.6 MEC only, the rest to the service.
  assert.match(covered, /0\.4 MEC back to Tab's cover pool, with no fee on it/);
  assert.match(covered, /0\.597 MEC to the service's collection address/);
  assert.match(covered, /About 0\.003 MEC protocol fee/);
  // A tab of tab-book 0.5.0 has no covered field: the split is as it always was.
  const old = text(<SettleView networkName="T" plan={{ state: "ready", value: plan(undefined) }} explorerUrl="x" done={false} onSettle={noop} onRetry={noop} />);
  assert.doesNotMatch(old, /cover pool/);
  assert.match(old, /0\.995 MEC to the service's collection address/);
});

/* ---------------------------------------------------------------- disputes, freezes and revocations */

test("the charges page says what curation's silence does on this book, and a lost dispute's cooldown", () => {
  const props = { networkName: "T", data: { state: "ready" as const, value: { tabs: [], disputes: [], labels: {} } }, nowSeconds: NOW, disputing: undefined, reason: "", onStartDispute: noop, onReason: noop, onDispute: noop, onEscalate: noop, onRetry: noop };
  assert.match(text(<ChargesView {...props} curationSilence="split" />), /If curation does not rule in time, the escrow is split: half back to you, half to the service\./);
  assert.match(text(<ChargesView {...props} curationSilence="refund" />), /If curation does not rule in time, you are refunded\./);
  // Until the book's version is read, neither is said.
  assert.doesNotMatch(text(<ChargesView {...props} />), /If curation does not rule/);
  const cooled = text(<ChargesView {...props} cooldown={{ until: NOW + 540, capBps: 2000 }} />);
  assert.match(cooled, /A lost dispute limits new ones/);
  assert.match(cooled, /a new dispute is refused if it would take what you have in dispute in a currency above 20% of your unsettled charges there/);
  assert.doesNotMatch(text(<ChargesView {...props} />), /lost dispute/);
  // An escalated dispute: split on 0.6.0 unless a lender financed the delivery, refunded on 0.5.0, unsaid while the version is unknown.
  assert.equal(silenceWords({ financed: false }, "split"), "; if curation does not rule by then, the escrow is split in half");
  assert.equal(silenceWords({ financed: true }, "split"), "; if curation does not rule by then, you are refunded");
  assert.equal(silenceWords({ financed: false }, "refund"), "; if curation does not rule by then, you are refunded");
  assert.equal(silenceWords({ financed: false }, undefined), "");
  // A service's inbox: from the indexer, which cannot tell whether a lender financed the delivery, both outcomes are said.
  assert.equal(escalatedWords({ financed: false }, "split", true), "If it does not, the escrow is split in half between the owner and this service.");
  assert.match(escalatedWords({ financed: false }, "split", false), /or refunded to the owner if a lender financed the delivery\.$/);
  assert.equal(escalatedWords({ financed: true }, "split", true), "If it does not, the owner is refunded.");
  assert.equal(escalatedWords({ financed: false }, "refund", false), "If it does not, the owner is refunded.");
});

test("a freeze and a revocation with their moments say what a call made before them can still do", () => {
  const home = { credit: [], tabs: [], agents: [], delinquent: [], due: [] };
  const homeProps = { networkName: "T", identity: { state: "idle" as const }, frozen: true, home: { state: "ready" as const, value: home }, did: "7", nowSeconds: NOW, onFix: noop, onSettleAll: noop, onUnfreeze: noop, onRetry: noop };
  assert.match(text(<HomeView {...homeProps} />), /No agent of yours can be charged until you unfreeze/);
  const frozen = text(<HomeView {...homeProps} frozenAt={NOW - 120} claimMaxAgeSecs={300} />);
  assert.match(frozen, /No call your agents make from 2027-01-15 07:58 UTC on can be charged until you\s+unfreeze; a call made before then can still be billed for up to 5 minutes after it\s+was made/);
  const agent: Book.AgentInfo = { address: ADDR, did: "7", label: "old-bot", pubkey: "", caps: [{ denom: "umec", max_spend: "100", spent: "100" }], expiry: NOW + 100, revoked: true, added_at: NOW - 100 };
  const detail = (patch: Partial<Book.AgentInfo>, extra: Partial<AgentDetail> = {}): AgentDetail => ({ agent: { ...agent, ...patch }, authorisations: [], delegates: [], allowance: null, paused: [], refunded: {}, claimMaxAgeSecs: 300, ...extra });
  const view = (value: AgentDetail) => text(<AgentDetailView networkName="T" explorerUrl="x" detail={{ state: "ready", value }} nowSeconds={NOW} isOwner onRestoreCap={noop} onRevoke={noop} onFreeze={noop} onRetry={noop} />);
  assert.match(view(detail({})), /Revocation is final: its charges are refused from then on/);
  const revoked = view(detail({ revoked_at: NOW - 60 }));
  assert.match(revoked, /This agent was revoked at 2027-01-15 07:59 UTC\. Revocation is final:\s+nothing it signs from then on is accepted\. A call it made before then can still be billed for up to 5 minutes after it was made\./);
  // Its services: any (no list, as on 0.5.0) or the owner's list.
  assert.match(view(detail({})), /May useAny service/);
  assert.match(view(detail({ services: ["tab.explain", "tab.watch"] })), /May usetab\.explaintab\.watch/);
  // A 0.6.0 refund that lowered its spending says so, and offers no cap raise.
  const given = view(detail({ revoked: false }, { givenBack: { umec: "1000000" } }));
  assert.match(given, /0\.01 MEC was refunded after a dispute and taken off what it has spent, so it may spend that again/);
  assert.doesNotMatch(given, /Raise the cap/);
});

test("the agent form offers a service list only where the book takes one", () => {
  const form: AgentForm = { address: ADDR, pubkey: "", label: "", caps: {}, expiry: "2030-01-01T00:00", servicesMode: "listed", services: "tab.explain" };
  const props = { mode: "edit" as const, networkName: "T", assets: [MEC], form, errors: {}, showErrors: false, sponsorSupported: false, consent: "missing" as const, ownerDid: "7", sponsor: false, sponsorLimit: "", busy: false, done: undefined, onChange: noop, onPaste: noop, onSponsor: noop, onSponsorLimit: noop, onSubmit: noop };
  const v2 = text(<AgentFormView {...props} agentServices />);
  assert.match(v2, /Services it may use/);
  assert.match(v2, /Only the services I list/);
  assert.match(v2, /Change this agent's caps, expiry, name or the services it may use/);
  assert.match(html(<AgentFormView {...props} agentServices />), /tab\.explain/);
  const v1 = text(<AgentFormView {...props} />);
  assert.doesNotMatch(v1, /Services it may use/);
  assert.match(v1, /Change this agent's caps, expiry or name\./);
});

/* ---------------------------------------------------------------- the Bond's credit grace */

test("a Bond withdrawal says until when it still counts toward credit on tab-bond 0.4.0, and that it backs none on 0.3.0", () => {
  const position = (patch: Partial<Bond.BondPosition>): Bond.BondPosition => ({ denom: "umec", staked: "500000000", withdrawn: "0", taken: "0", pending: "100000000", free: "400000000", notice_ends: NOW + 600, ...patch });
  const service = { service_id: "tab.demo.a", owner: ADDR, owner_did: "7", operator: ADDR, collections: [{ denom: "umec", address: ADDR }], settlement_window_secs: 300, dispute_window_secs: 240, tier: "curated" as const, registered_at: NOW - 100, paused: false };
  const detail = (positions: Bond.BondPosition[]): ServiceDetail => ({ service, prices: [], pending: [], ledger: { service_id: "tab.demo.a", positions }, stats: null, inbox: null });
  const view = (positions: Bond.BondPosition[], grace?: number) =>
    text(
      <ServiceDetailView
        networkName="T"
        explorerUrl="x"
        detail={{ state: "ready", value: detail(positions) }}
        nowSeconds={NOW}
        me={ADDR}
        bondAmount=""
        bondDenom="umec"
        assets={[MEC]}
        onBondAmount={noop}
        onBondDenom={noop}
        onDeposit={noop}
        onApply={noop}
        onPrune={noop}
        onAccept={noop}
        onContest={noop}
        onRetry={noop}
        bondExit={{ noticeSecs: 900, ...(grace === undefined ? {} : { creditGraceSecs: grace }), onRequest: noop, onCancel: noop, onWithdraw: noop }}
      />,
    );
  const graced = view([position({ credit_ends: NOW + 60 })], 360);
  assert.match(graced, /It still counts toward the credit of the people who use this service until 2027-01-15 08:01 UTC, so their limits do not\s+drop at once/);
  assert.match(graced, /for the first 6 minutes it still counts toward the credit it backs, so no one's limit drops at once/);
  const old = view([position({})]);
  assert.match(old, /It backs no credit now and still bears first loss until then\./);
  assert.match(old, /It leaves the free Bond at once, with the credit it backs, and you withdraw it after the notice of 15 minutes\./);
  // After the grace, even on 0.4.0 it backs no credit.
  assert.match(view([position({ credit_ends: NOW - 1 })], 360), /It backs no credit now/);
});

/* ---------------------------------------------------------------- rounds */

const roundInfo = (patch: Partial<Rounds.RoundInfo> = {}): Rounds.RoundInfo => ({
  id: 2,
  title: "Helpers",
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
  status: "open",
  pool: "100000000",
  total: "0",
  paid: "0",
  skipped: "0",
  refunded: "0",
  line_count: 0,
  cursor: 0,
  approvals: 0,
  split_version: 0,
  ...patch,
});

test("pro rata returns as tab-rounds 0.4.0 pays them: each funder its floor share, the creator the rest at the refund address", () => {
  const round = roundInfo({ pool: "1000", refund_to: THIRD });
  const shares = proRataShares(round, [{ funder: ADDR, amount: "500" }, { funder: OTHER, amount: "333" }, { funder: THIRD, amount: "167" }], 100n);
  assert.deepEqual(shares, [{ funder: ADDR, to: THIRD, amount: 51n }, { funder: OTHER, to: OTHER, amount: 33n }, { funder: THIRD, to: THIRD, amount: 16n }]);
  assert.equal(returnWords(round), "the refund address");
  assert.equal(returnWords({ ...round, return_rule: "pro_rata" }), "its funders, in proportion to what each added");
});

test("who funded a pro rata round and what each got back; adding to a round says where the money goes on each rule", () => {
  const contributions = [{ funder: ADDR, amount: "80000000" }, { funder: OTHER, amount: "20000000" }];
  const open = text(<FundingPanel round={roundInfo({ return_rule: "pro_rata", funders: 2 })} contributions={contributions} me={OTHER} nowSeconds={NOW} onFund={noop} />);
  assert.match(open, /Who funded it/);
  assert.match(open, /Added 0\.8 MEC/);
  assert.match(open, /The creator/);
  assert.match(open, /Added 0\.2 MEC/);
  assert.match(open, /You/);
  assert.match(open, /You would get back your share of whatever the round does not pay, at your own address\./);
  const closed = text(
    <FundingPanel
      round={roundInfo({ return_rule: "pro_rata", status: "closed", paid: "75000000", refunded: "25000000" })}
      contributions={[{ ...contributions[0]!, returned: "20000000", returned_to: THIRD }, { ...contributions[1]!, returned: "5000000", returned_to: OTHER }]}
      me={OTHER}
      nowSeconds={NOW}
      onFund={noop}
    />,
  );
  assert.match(closed, /Got back 0\.2 MEC at the refund address/);
  assert.match(closed, /Got back 0\.05 MEC/);
  assert.doesNotMatch(closed, /Add to the pool/);
  // A round created before 0.4.0 returns to its refund address, and says so to whoever adds to it.
  const old = text(<FundingPanel round={roundInfo({ refund_to: THIRD })} contributions={undefined} me={OTHER} nowSeconds={NOW} onFund={noop} />);
  assert.match(old, /whatever is not paid goes back to its refund address, not to whoever added it/);
  assert.doesNotMatch(old, /Who funded it/);
  // Such a round has no funder limit (its contract answers no max_funders), however many have added to it.
  assert.doesNotMatch(html(<FundingPanel round={roundInfo({ refund_to: THIRD, funders: 60 })} contributions={undefined} me={OTHER} nowSeconds={NOW} onFund={noop} />), /already has/);
  assert.equal(html(<FundingPanel round={roundInfo({ status: "closed" })} contributions={undefined} me={OTHER} nowSeconds={NOW} onFund={noop} />), "");
  // A full pro rata round takes more only from those already in it.
  const full = Array.from({ length: 50 }, (_, i) => ({ funder: `${ADDR}${i}`, amount: "1" }));
  assert.match(html(<FundingPanel round={roundInfo({ return_rule: "pro_rata", funders: 50 })} contributions={full} me={OTHER} nowSeconds={NOW} onFund={noop} />), /already has 50 funders/);
});

test("a round's own rule decides its words: cancelled, skipped and returned", () => {
  const props = {
    networkName: "T",
    explorerUrl: "x",
    me: ADDR,
    nowSeconds: NOW,
    aiConfigured: false,
    csv: "",
    rule: "",
    draft: { state: "idle" as const },
    proposing: undefined,
    onCsv: noop,
    onRule: noop,
    onDraft: noop,
    onPropose: noop,
    onApprove: noop,
    onPay: noop,
    onPayLines: noop,
    onClose: noop,
    onCancel: noop,
    onRetry: noop,
  };
  const view = (round: Rounds.RoundInfo, contributions?: { funder: string; amount: string }[]) => text(<RoundView {...props} data={{ state: "ready", value: { round, lines: [], approvals: [], ...(contributions === undefined ? {} : { contributions }) } }} />);
  assert.match(view(roundInfo({ status: "cancelled" })), /The pool went back to the refund address\./);
  assert.match(view(roundInfo({ status: "cancelled", return_rule: "pro_rata" }), [{ funder: ADDR, amount: "100000000" }]), /The pool went back to its funders, each exactly what it added/);
  const skipped = { status: "approved" as const, approvals: 2, skipped: "100", line_count: 1, split_hash: "ab" };
  assert.match(view(roundInfo(skipped)), /Whatever stays skipped goes back\s+to the refund address at close/);
  assert.match(view(roundInfo({ ...skipped, return_rule: "pro_rata" }), []), /Whatever stays skipped goes back\s+to its funders, in proportion to what each added at close/);
  assert.match(view(roundInfo({ ...skipped, return_rule: "pro_rata" }), []), /Returned to its funders/);
});

test("mainnet round 1, a tab-rounds 0.3.0 round, keeps verifying against its published version 1 tree, on 0.3.0 and after an upgrade to 0.4.0", () => {
  const document = JSON.parse(readFileSync(new URL("../public/trees/mainnet/rounds/1/tree", import.meta.url), "utf8")) as unknown;
  // The round as mainnet's tab-rounds 0.3.0 answers it (read 2026-12-21; closed, both leaves paid).
  const round = roundInfo({
    id: 1,
    creator: "me1gvtxss79kgcu0spdq3elhlpsvjxy39l98szmsa",
    region: "pak",
    pool: "200000",
    status: "closed",
    mode: "merkle",
    split_version: 1,
    root: "a4f626a3561c3ce6bb3fa58b977a7950b226dfe34f745913bc5582e2a2e7bf30",
    split_hash: "24ae7ab852051b69eb66119133b3b1a936539857dadec6efb5e797f5ffd8e3cb",
    line_count: 2,
    total: "200000",
    paid: "200000",
    processed: 2,
  });
  const checked = checkTreeForRound(document, round);
  assert.ok(checked.ok, checked.ok ? "" : checked.error.message);
  assert.equal(checked.ok && checked.value.version, 1);
  // tab-rounds 0.4.0 reads a round sealed before it as tree version none, which is version 1.
  assert.ok(checkTreeForRound(document, { ...round, tree_version: null, return_rule: "refund_to" }).ok);
  // A round that claimed version 2 would not take this tree.
  assert.ok(!checkTreeForRound(document, { ...round, tree_version: 2 }).ok);
});

test("the tree panel names the tree version the round sealed, version 1 for a round from before tab-rounds 0.4.0", () => {
  assert.equal(treeAside({ tree_version: 2, split_version: 1 }), "tree version 2, split version 1");
  assert.equal(treeAside({ tree_version: null, split_version: 3 }), "tree version 1, split version 3");
  assert.equal(treeAside({ split_version: 1 }), "tree version 1, split version 1");
});
