"use client";

/**
 * The cover pool (tab-book 0.6.0): what each currency's pool holds, adding to
 * it, and a curated service claiming from it for a tab its person left
 * unpaid.
 *
 * Every protocol fee leaves `cover_share_bps` of itself in the pool; anyone
 * may add more with `fund_cover`. `claim_cover` pays the service the
 * deliveries that are unpaid and past both their windows on a tab marked
 * overdue, up to the tier-two baseline per tab, and the person still owes all
 * of it: their settlements pay the pool back first. A service never claims
 * for a tab of the person who owns it, and one claim reads at most the oldest
 * 1,000 deliveries after the last settlement. Nothing here is offered by a
 * book before 0.6.0, which has no pool and refuses these messages.
 */

import { useState } from "react";
import type { MeChainConfig, TabBookContractTypes as Book } from "@tabai/chain";
import { ok, parseDisplayAmount, type MeAsset, type Result } from "@tabai/shared";

import { searchTxs } from "../../../src/chain/reads";
import { readWithFallback, type IndexerClient, type IndexerHealth, type ReadSource } from "../../../src/indexer/client";
import type { Query } from "../../../src/screens/owner";
import { coverClaim, coveredOf, MAX_COVER_READS, type CoverClaim } from "../../../src/screens/v2";
import { assetUnitFor } from "../../custom-ui/format";
import { Input } from "../../ui/input";
import { useApp, type Loadable } from "../app-state";
import { ActionButton, Amount, amountText, EmptyLine, Field, Loading, Panel, ReadError, SourceLine } from "../kit";
import { useQuery } from "../owner-gate";
import { useRead } from "../use-read";

/** A book's config as either version answers it: `cover_share_bps` arrived with 0.6.0. */
type CoverConfig = Pick<Book.ConfigResponse, "credit" | "protocol_fee_bps"> & { readonly cover_share_bps?: number };

/** One currency's pool. */
export interface CoverPoolEntry {
  readonly denom: string;
  readonly amount: string;
  /** The most one tab can draw: the denom's tier-two baseline. */
  readonly perTab: string;
}

export interface CoverPool {
  readonly shareBps: number;
  readonly pools: readonly CoverPoolEntry[];
}

/** The book's pool in every denom it has credit terms for (the only denoms a pool keeps or pays). */
export async function loadCoverPool(query: Query, book: string): Promise<Result<CoverPool>> {
  const config = await query<CoverConfig>(book, { config: {} });
  if (!config.ok) return config;
  const pools: CoverPoolEntry[] = [];
  for (const credit of config.value.credit) {
    const pool = await query<Book.CoverPoolResponse>(book, { cover_pool: { denom: credit.denom } });
    if (!pool.ok) return pool;
    pools.push({ denom: credit.denom, amount: pool.value.amount, perTab: credit.tier_two.baseline });
  }
  return ok({ shareBps: config.value.cover_share_bps ?? 5000, pools });
}

/** "Half", or the share as a percentage. */
export const shareWords = (bps: number): string => (bps === 5000 ? "Half" : `${bps / 100}%`);

/** What the pool is, in one paragraph. */
export function coverPoolWords(pool: CoverPool): string {
  const perTab = pool.pools.map((entry) => amountText(entry.perTab, entry.denom)).join(" or ");
  return `${shareWords(pool.shareBps)} of every protocol fee Tab takes stays in this pool. It pays a curated service for a tab its person left unpaid, up to ${perTab} a tab, and the person still owes all of it: what they settle later pays the pool back first. Anyone may add to it.`;
}

export function CoverPoolView(props: {
  readonly pool: Loadable<CoverPool>;
  readonly assets: readonly MeAsset[];
  readonly amount: string;
  readonly denom: string;
  readonly onAmount: (value: string) => void;
  readonly onDenom: (value: string) => void;
  readonly onFund: () => void;
  readonly onRetry: () => void;
}) {
  const { pool } = props;
  const base = parseDisplayAmount(props.amount, props.assets.find((a) => a.denom === props.denom)?.decimals ?? 8);
  return (
    <Panel title="Cover pool">
      {pool.state === "idle" || pool.state === "loading" ? (
        <Loading what="the cover pool" />
      ) : pool.state === "error" ? (
        <ReadError what="the cover pool" message={pool.message} onRetry={props.onRetry} />
      ) : (
        <>
          <p className="text-sm text-muted-foreground">{coverPoolWords(pool.value)}</p>
          <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3" data-testid="cover-pool">
            {pool.value.pools.map((entry) => (
              <div key={entry.denom} data-denom={entry.denom}>
                <dt className="text-xs text-muted-foreground">In {assetUnitFor(entry.denom).symbol}</dt>
                <dd>
                  <Amount base={entry.amount} denom={entry.denom} strong />
                </dd>
              </div>
            ))}
          </dl>
          <div className="grid gap-2 sm:grid-cols-[1fr_8rem_auto] sm:items-end">
            <Field id="cover-amount" label="Add to the pool">
              <Input id="cover-amount" variant="numeric" inputMode="decimal" value={props.amount} onChange={(e) => props.onAmount(e.target.value)} placeholder="Amount" />
            </Field>
            <Field id="cover-denom" label="Currency">
              <select id="cover-denom" value={props.denom} onChange={(e) => props.onDenom(e.target.value)} className="h-9 rounded-[2px] border border-border bg-background px-2 text-sm">
                {pool.value.pools.map((entry) => (
                  <option key={entry.denom} value={entry.denom}>
                    {assetUnitFor(entry.denom).symbol}
                  </option>
                ))}
              </select>
            </Field>
            <ActionButton size="default" variant="customTallSecondary" onClick={props.onFund} disabledReason={base === undefined || base === 0n ? "Type an amount." : undefined} testId="cover-fund">
              Review the addition
            </ActionButton>
          </div>
        </>
      )}
    </Panel>
  );
}

/** The pool on the services page, for a book that has one. */
export function CoverPoolPanel() {
  const app = useApp();
  const query = useQuery();
  const book = app.contracts["tab-book"];
  const enabled = book !== undefined && app.features.coverPool;
  const [pool, reload] = useRead(enabled, () => loadCoverPool(query, book ?? ""), [book, enabled]);
  const [amount, setAmount] = useState("");
  const [denom, setDenom] = useState("umec");
  if (!enabled || book === undefined) return null;
  const assets = app.endpoints.network.assets;
  return (
    <CoverPoolView
      pool={pool}
      assets={assets}
      amount={amount}
      denom={denom}
      onAmount={setAmount}
      onDenom={setDenom}
      onRetry={reload}
      onFund={() => {
        const base = parseDisplayAmount(amount, assets.find((a) => a.denom === denom)?.decimals ?? 8);
        if (base === undefined || base === 0n) return;
        void app.sign({ type: "execute", kind: "tab-book", contract: book, msg: { fund_cover: {} }, funds: [{ denom, amount: base.toString() }], title: "Add to the cover pool" }).then(reload);
      }}
    />
  );
}

/* ------------------------------------------------------------------ a service claiming cover */

/** One overdue tab with the service and what a claim would pay now. */
export interface CoverTab {
  readonly tab: Book.TabInfo;
  readonly claim: CoverClaim;
}

export interface CoverClaims {
  readonly tabs: readonly CoverTab[];
  readonly source: ReadSource;
  /** The pool claims are paid from, read with them. */
  readonly pool?: CoverPool;
}

/** The overdue tabs with a service, from the node: its `tab_delinquent_marked` events, then each tab's state now. */
export async function nodeDelinquentTabs(config: MeChainConfig, book: string, serviceId: string): Promise<Result<{ did: string; denom: string }[]>> {
  const found = await searchTxs(config, [`wasm-tab_delinquent_marked.service_id='${serviceId}'`], 100);
  if (!found.ok) return found;
  const keys = new Map<string, { did: string; denom: string }>();
  for (const tx of found.value) {
    for (const event of tx.events) {
      if (event.type !== "wasm-tab_delinquent_marked") continue;
      const attr = (key: string) => event.attributes.find((a) => a.key === key)?.value ?? "";
      if (attr("_contract_address") !== "" && attr("_contract_address") !== book) continue;
      keys.set(`${attr("did")}|${attr("denom")}`, { did: attr("did"), denom: attr("denom") });
    }
  }
  return ok([...keys.values()]);
}

/** The page the book's `deliveries` query answers at most. */
const DELIVERIES_PAGE = 100;

/**
 * Every tab with `serviceId` still marked overdue, read from the book, with
 * what `claim_cover` would pay on each now: the deliveries one claim reads
 * (the oldest {@link MAX_COVER_READS} after the last settled or financed one)
 * and, from `ownerDid`, the service's registry owner, whose own tabs draw no
 * cover. The list of candidates may come from the indexer or the node; every
 * figure is the book's own.
 */
export async function loadCoverClaims(
  query: Query,
  book: string,
  serviceId: string,
  candidates: () => Promise<Result<{ value: { did: string; denom: string }[]; source: ReadSource }>>,
  now: number,
  ownerDid?: string,
): Promise<Result<CoverClaims>> {
  const [keys, pool] = await Promise.all([candidates(), loadCoverPool(query, book)]);
  if (!keys.ok) return keys;
  if (!pool.ok) return pool;
  const tabs: CoverTab[] = [];
  for (const key of keys.value.value) {
    const read = await query<Book.TabResponse>(book, { tab: { did: key.did, service_id: serviceId, denom: key.denom } });
    if (!read.ok) return read;
    const tab = read.value.tab;
    if (tab.delinquent_seq === null || tab.delinquent_seq === undefined) continue;
    const after = Math.max(tab.settled_seq, tab.financed_seq ?? 0);
    const deliveries: Book.Delivery[] = [];
    for (let start = after; deliveries.length < MAX_COVER_READS; ) {
      const page = await query<Book.DeliveriesResponse>(book, { deliveries: { did: key.did, service_id: serviceId, denom: key.denom, start_after: start, limit: DELIVERIES_PAGE } });
      if (!page.ok) return page;
      deliveries.push(...page.value.deliveries);
      const last = page.value.deliveries.at(-1);
      if (page.value.deliveries.length < DELIVERIES_PAGE || last === undefined) break;
      start = last.seq;
    }
    const entry = pool.value.pools.find((p) => p.denom === key.denom);
    const claim: CoverClaim =
      entry === undefined ? { kind: "none", reason: "The book keeps no cover in this currency." } : coverClaim(tab, deliveries, BigInt(entry.perTab), BigInt(entry.amount), now, ownerDid);
    tabs.push({ tab, claim });
  }
  return ok({ tabs, source: keys.value.source, pool: pool.value });
}

export function CoverClaimsView(props: { readonly claims: Loadable<CoverClaims>; readonly onClaim: (tab: Book.TabInfo) => void; readonly onRetry: () => void }) {
  const { claims } = props;
  return (
    <Panel title="Tabs left unpaid">
      <p className="text-sm text-muted-foreground">
        When a person leaves a tab with this service unpaid past its windows and it is marked overdue, Tab&apos;s cover pool can pay you what is overdue,
        up to a limit per tab. They still owe all of it, and what they settle later pays the pool back first.
      </p>
      {claims.state === "ready" && claims.value.pool !== undefined && claims.value.pool.pools.length > 0 ? (
        <p className="text-xs text-muted-foreground" data-testid="cover-holds">
          The pool holds {claims.value.pool.pools.map((entry) => amountText(entry.amount, entry.denom)).join(" and ")} now; one tab can draw at most{" "}
          {claims.value.pool.pools.map((entry) => amountText(entry.perTab, entry.denom)).join(" or ")}.
        </p>
      ) : null}
      {claims.state === "idle" || claims.state === "loading" ? (
        <Loading what="the overdue tabs" />
      ) : claims.state === "error" ? (
        <ReadError what="the overdue tabs" message={claims.message} onRetry={props.onRetry} />
      ) : claims.value.tabs.length === 0 ? (
        <EmptyLine>No tab with this service is marked overdue.</EmptyLine>
      ) : (
        <ul className="flex flex-col divide-y divide-border/60">
          {claims.value.tabs.map(({ tab, claim }) => (
            <li key={`${tab.did}-${tab.denom}`} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between" data-testid="cover-tab" data-did={tab.did}>
              <div className="flex min-w-0 flex-col gap-0.5 text-sm">
                <span>
                  ME ID {tab.did}: <Amount base={tab.open} denom={tab.denom} strong /> unpaid, overdue since delivery {tab.delinquent_seq}
                </span>
                <span className="text-xs text-muted-foreground">
                  {coveredOf(tab) > 0n ? `The pool has paid ${amountText(coveredOf(tab), tab.denom)} on this tab so far. ` : ""}
                  {claim.kind === "claimable" ? overdueWords(claim, tab.denom) : claim.reason}
                </span>
              </div>
              {claim.kind === "claimable" ? (
                <ActionButton size="sm" variant="outline" onClick={() => props.onClaim(tab)} testId="cover-claim">
                  Claim {amountText(claim.amount, tab.denom)} from the pool
                </ActionButton>
              ) : null}
            </li>
          ))}
        </ul>
      )}
      {claims.state === "ready" ? <SourceLine source={claims.value.source} /> : null}
    </Panel>
  );
}

/** How much of a tab a claim finds past both windows, said of the deliveries it reads. */
export function overdueWords(claim: Extract<CoverClaim, { kind: "claimable" }>, denom: string): string {
  const amount = amountText(claim.overdue, denom);
  return claim.windowed
    ? `Of the ${MAX_COVER_READS.toLocaleString("en-US")} oldest deliveries one claim reads, ${amount} is past both windows. Later ones count once a settlement moves that window on.`
    : `${amount} of it is past both windows.`;
}

/**
 * The claims panel on a service's page: for its operator or owner, while it
 * is curated (only a curated service may claim), on a book with a pool.
 * `ownerDid` is the service's registry owner, whose own tabs draw no cover.
 */
export function CoverClaimsPanel({ serviceId, ownerDid, show }: { serviceId: string; ownerDid: string | undefined; show: boolean }) {
  const app = useApp();
  const query = useQuery();
  const book = app.contracts["tab-book"];
  const enabled = show && book !== undefined && app.features.coverPool && app.indexerHealth.state !== "checking";
  const now = app.heartbeat.latest === undefined ? Math.floor(Date.now() / 1000) : Math.floor(app.heartbeat.latest.timeMs / 1000);
  const [claims, reload] = useRead(
    enabled,
    () =>
      loadCoverClaims(
        query,
        book ?? "",
        serviceId,
        () => candidatesOf(app.indexerHealth, app.indexer, () => nodeDelinquentTabs(app.config, book ?? "", serviceId), serviceId),
        now,
        ownerDid,
      ),
    [enabled, book, serviceId, ownerDid, app.indexerHealth.state],
  );
  if (!enabled || book === undefined) return null;
  return (
    <CoverClaimsView
      claims={claims}
      onRetry={reload}
      onClaim={(tab) =>
        void app
          .sign({ type: "execute", kind: "tab-book", contract: book, msg: { claim_cover: { did: tab.did, service_id: serviceId, denom: tab.denom } }, funds: [], title: "Claim from the cover pool" })
          .then(reload)
      }
    />
  );
}

/** The indexer's overdue tabs for a service, or the node's when the indexer is not healthy. */
async function candidatesOf(health: IndexerHealth, indexer: IndexerClient, fromNode: () => Promise<Result<{ did: string; denom: string }[]>>, serviceId: string) {
  return readWithFallback(health, () => indexer.delinquentTabs(serviceId), fromNode);
}

/** A tab's covered part, said for the person who owes it, or nothing on a tab the pool never paid. */
export function coveredWords(tab: Pick<Book.TabInfo, "service_id" | "denom"> & { readonly covered?: string | null }): string | undefined {
  const covered = coveredOf(tab);
  if (covered === 0n) return undefined;
  return `Tab's cover pool has paid ${tab.service_id} ${amountText(covered, tab.denom)} of this tab. You still owe all of it, and what you settle pays the pool back first.`;
}
