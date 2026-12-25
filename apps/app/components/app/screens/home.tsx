"use client";

/**
 * Owner home: tier, credit limit and headroom per denom, open tabs per
 * service, agents, and a delinquency banner whose one tap settles exactly the
 * amount that clears it.
 */

import type { MeIdLookup } from "@tabai/chain";
import { ok, type Result } from "@tabai/shared";

import { identityCard } from "../../../src/identity";
import { loadOwnerHome, openTabsOf, settleAllPlan, settleHref, type DelinquentFix, type OwnerHome, type SettleAllPlan } from "../../../src/screens/owner";
import { CreditGauge } from "../../custom-ui/credit-gauge";
import { assetUnitFor } from "../../custom-ui/format";
import { Button } from "../../ui/button";
import { useApp, type Loadable } from "../app-state";
import { ActionButton, Amount, amountText, EmptyLine, Loading, Notice, Panel, ReadError, ScreenHeader, StateBadge, utcText } from "../kit";
import type { ExampleAccount } from "../example-owner";
import { NetworkTotalsPanel } from "../network-totals";
import { OwnerGate, useQuery } from "../owner-gate";
import { useRead } from "../use-read";
import { accessEntries, accessOf, accessState, type AccessEntry } from "../../../src/connect/approval";
import { coveredOf, durationWords } from "../../../src/screens/v2";
import { AccessBadge, AccessLine } from "./agents";

interface HomeRead extends OwnerHome {
  /** What says of a website's key whether the website ended it. */
  readonly access?: readonly AccessEntry[];
}

export interface HomeViewProps {
  readonly networkName: string;
  readonly identity: Loadable<MeIdLookup>;
  readonly frozen: boolean;
  /** When the freeze began (tab-book 0.6.0 keeps it): a call made before then can still be billed while its claim is fresh. */
  readonly frozenAt?: number | null | undefined;
  /** The book's claim age, for the freeze's words. */
  readonly claimMaxAgeSecs?: number | undefined;
  readonly home: Loadable<HomeRead>;
  /** The owner's ME ID, which the batch names. */
  readonly did?: string | undefined;
  /** The example account, shown with no wallet: its settle links name its ME ID, and it adds no agents. */
  readonly example?: boolean | undefined;
  readonly nowSeconds: number | undefined;
  readonly onFix: (fix: DelinquentFix) => void;
  readonly onSettleAll: (plan: SettleAllPlan) => void;
  readonly onUnfreeze: () => void;
  readonly onRetry: () => void;
}

/** What one service is owed, and by when. */
function TabRow({ tab, settleBy, nowSeconds, href }: { readonly tab: OwnerHome["tabs"][number]; readonly settleBy: number | undefined; readonly nowSeconds: number | undefined; readonly href: string }) {
  const overdue = (tab.delinquent_seq ?? null) !== null || (settleBy !== undefined && nowSeconds !== undefined && settleBy < nowSeconds);
  return (
    <li className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
      <div className="flex min-w-0 flex-col gap-0.5">
        <p className="font-mono text-sm font-medium text-foreground">{tab.service_id}</p>
        <p className="text-xs text-muted-foreground">
          {tab.last_seq === tab.settled_seq + 1 ? `Delivery ${tab.last_seq}` : `Deliveries ${tab.settled_seq + 1} to ${tab.last_seq}`} unpaid
          {overdue ? ", overdue" : ""}
          {coveredOf(tab) > 0n ? `; ${amountText(coveredOf(tab), tab.denom)} of it goes back to the cover pool first` : ""}
        </p>
        {settleBy === undefined ? null : (
          <p className={overdue ? "text-xs text-status-danger" : "text-xs text-muted-foreground"}>
            {overdue ? "Was due " : "Settle by "}
            <span className="whitespace-nowrap">{utcText(settleBy)}</span>
          </p>
        )}
      </div>
      <div className="flex items-center gap-3">
        <Amount base={tab.open} denom={tab.denom} strong />
        <Button asChild variant="outline" size="sm">
          <a className="no-underline" href={href}>
            Settle
          </a>
        </Button>
      </div>
    </li>
  );
}

export function HomeView(props: HomeViewProps) {
  const { home, identity } = props;
  const card = identity.state === "ready" ? identityCard(identity.value) : undefined;
  // What can still charge the tab; the rest is on the list's own page.
  const access = home.state === "ready" ? (home.value.access ?? home.value.agents.map((agent) => ({ agent }))) : [];
  const stillLive = access.filter(({ agent, authorisations }: AccessEntry) => ["active", "used"].includes(accessState(agent, props.nowSeconds, authorisations)));
  return (
    <section className="flex flex-col gap-6">
      <ScreenHeader
        eyebrow={props.networkName}
        title="Home"
        actions={
          props.example === true ? undefined : (
            <Button asChild variant="customTallPrimary" size="sm">
              <a href="/agents/new" className="no-underline">
                Add an agent
              </a>
            </Button>
          )
        }
      >
        {card === undefined ? "Your credit, your tabs, and what may charge them." : card.headline}
      </ScreenHeader>

      {props.frozen ? (
        <Notice tone="danger" title="Your apps and agents are frozen" action={<ActionButton size="sm" variant="outline" onClick={props.onUnfreeze}>Unfreeze</ActionButton>}>
          {props.frozenAt === null || props.frozenAt === undefined ? (
            "Nothing can charge you until you unfreeze. Your guardian can freeze, but only you can unfreeze."
          ) : (
            <>
              No call made from <span className="whitespace-nowrap">{new Date(props.frozenAt * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC</span> on can be charged until you
              unfreeze; a call made before then can still be billed {props.claimMaxAgeSecs === undefined ? "for a few minutes" : `for up to ${durationWords(props.claimMaxAgeSecs)}`} after it
              was made. Your guardian can freeze, but only you can unfreeze.
            </>
          )}
        </Notice>
      ) : null}

      {home.state === "idle" || home.state === "loading" ? (
        <Loading what="your credit, tabs and agents" />
      ) : home.state === "error" ? (
        <ReadError what="your home" message={home.message} onRetry={props.onRetry} />
      ) : (
        <>
          {home.value.delinquent.map((fix) => (
            <Notice
              key={`${fix.tab.service_id}-${fix.tab.denom}`}
              tone="danger"
              title="No agent you run can be charged until this is paid"
              action={
                <ActionButton size="sm" variant="danger" onClick={() => props.onFix(fix)} testId="fix-delinquency">
                  Settle {amountText(fix.due.due, fix.tab.denom)}
                </ActionButton>
              }
            >
              Delivery {fix.seq} on your tab with {fix.tab.service_id} passed its settlement window unpaid and was marked overdue. Settling{" "}
              {amountText(fix.due.due, fix.tab.denom)} through it clears the mark at once.
              {coveredOf(fix.tab) > 0n
                ? ` Tab's cover pool has paid ${fix.tab.service_id} ${amountText(coveredOf(fix.tab), fix.tab.denom)} of what you owe here. You still owe all of it, and what you settle pays the pool back first.`
                : null}
            </Notice>
          ))}

          <div className={home.value.credit.length > 1 ? "grid gap-4 md:grid-cols-2" : "grid gap-4"}>
            {home.value.credit.map((entry) => (
              <div key={entry.denom} className="flex flex-col gap-2">
                <CreditGauge
                  asset={assetUnitFor(entry.denom)}
                  creditLimitBaseUnits={BigInt(entry.headroom.limit)}
                  openAmountBaseUnits={BigInt(entry.headroom.open)}
                  headroomBaseUnits={BigInt(entry.headroom.headroom)}
                  delinquent={entry.headroom.delinquent}
                />
                <p className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                  <StateBadge tone={entry.limit.tier === "credit" ? "settled" : entry.limit.tier === "verified" ? "pending" : "danger"}>
                    {entry.limit.tier === "credit" ? "Tier 2" : entry.limit.tier === "verified" ? "Tier 1" : "Tier 0"}
                  </StateBadge>
                  {entry.limit.tier === "credit"
                    ? "The limit starts at a baseline and grows only with on-time settlement with bonded services."
                    : entry.limit.tier === "verified"
                      ? "KYC level 1: prepaid calls only. Advanced Verification unlocks credit."
                      : "No credit: this ME ID is refused for new charges."}
                </p>
              </div>
            ))}
          </div>

          <Panel title="Open tabs" aside={<a className="text-sm text-accent underline-offset-2 hover:underline" href="/charges">All charges</a>}>
            {(() => {
              const plan = props.did === undefined ? undefined : settleAllPlan(props.did, home.value.due);
              if (plan === undefined || plan.items.length < 2) return null;
              return (
                <div className="flex flex-col gap-2 rounded-md border border-border p-3 sm:flex-row sm:items-center sm:justify-between">
                  <p className="text-sm text-foreground">
                    {plan.items.length} tabs have something due: {plan.funds.map((coin) => amountText(coin.amount, coin.denom)).join(" and ")} in all. One transaction pays every
                    service.
                  </p>
                  <ActionButton size="sm" onClick={() => props.onSettleAll(plan)} testId="settle-all">
                    Settle everything due
                  </ActionButton>
                </div>
              );
            })()}
            {openTabsOf(home.value.tabs).length === 0 ? (
              <EmptyLine>No open tabs. When an agent of yours is served on credit, its tab with that service appears here.</EmptyLine>
            ) : (
              <ul className="flex flex-col divide-y divide-border/60">
                {openTabsOf(home.value.tabs).map((tab) => (
                  <TabRow
                    key={`${tab.service_id}-${tab.denom}`}
                    tab={tab}
                    settleBy={home.value.due.find((entry) => entry.tab.service_id === tab.service_id && entry.tab.denom === tab.denom)?.by}
                    nowSeconds={props.nowSeconds}
                    href={settleHref(tab, props.example === true ? props.did : undefined)}
                  />
                ))}
              </ul>
            )}
          </Panel>

          <Panel title="Apps and agents" aside={<a className="text-sm text-accent underline-offset-2 hover:underline" href="/agents">Manage</a>}>
            {stillLive.length === 0 ? (
              <EmptyLine>{access.length === 0 ? "Nothing can charge your tab yet." : "Nothing can charge your tab now."} Press Pay with Tab on a website that offers it, or add the key your agent signs with.</EmptyLine>
            ) : (
              <ul className="flex flex-col divide-y divide-border/60">
                {stillLive.map(({ agent }) => {
                  return (
                    <li key={agent.address} className="flex flex-col gap-1 py-3 sm:flex-row sm:items-center sm:justify-between">
                      <a href={`/agents/${agent.address}`} className="flex min-w-0 flex-col gap-0.5 no-underline">
                        <span className="text-sm font-medium break-all text-foreground">{accessOf(agent).title}</span>
                        <AccessLine agent={agent} />
                      </a>
                      <div className="flex flex-wrap items-center gap-2">
                        {agent.caps.map((cap) => (
                          <span key={cap.denom} className="text-xs text-muted-foreground">
                            <Amount base={cap.spent} denom={cap.denom} /> of <Amount base={cap.max_spend} denom={cap.denom} />
                          </span>
                        ))}
                        <AccessBadge entry={{ agent }} nowSeconds={props.nowSeconds} />
                      </div>
                    </li>
                  );
                })}
              </ul>
            )}
          </Panel>
        </>
      )}
    </section>
  );
}

export function HomeScreen() {
  const app = useApp();
  const query = useQuery();
  const denoms = app.endpoints.network.assets.map((asset) => asset.denom);
  return (
    <OwnerGate title="Home" example="settle" elsewhere={<NetworkTotalsPanel />}>
      {(gate) => <HomeLoaded did={gate.did} book={gate.book} frozen={gate.frozen} frozenAt={gate.owner?.frozen_at} denoms={denoms} query={query} {...(gate.example === undefined ? {} : { example: gate.example })} />}
    </OwnerGate>
  );
}

function HomeLoaded({ did, book, frozen, frozenAt, denoms, query, example }: { did: string; book: string; frozen: boolean; frozenAt: number | null | undefined; denoms: string[]; query: ReturnType<typeof useQuery>; example?: ExampleAccount }) {
  const app = useApp();
  // The claim age says how long a call made before a freeze can still be billed; read only when a freeze has a moment.
  const [config] = useRead(frozen && frozenAt !== null && frozenAt !== undefined, () => query<{ claim_max_age_secs: number }>(book, { config: {} }), [book, frozen, frozenAt]);
  const nowSeconds = app.heartbeat.latest === undefined ? undefined : Math.floor(app.heartbeat.latest.timeMs / 1000);
  const loadHome = async (): Promise<Result<HomeRead>> => {
    const read = await loadOwnerHome(query, book, did, denoms);
    return read.ok ? ok({ ...read.value, access: await accessEntries(query, book, read.value.agents, nowSeconds) }) : read;
  };
  const [home, reload] = useRead(true, loadHome, [did, book, denoms.join(",")]);
  return (
    <HomeView
      networkName={app.networkName}
      identity={example === undefined ? app.identity : example.identity}
      example={example !== undefined}
      frozen={frozen}
      frozenAt={frozenAt}
      claimMaxAgeSecs={config.state === "ready" ? config.value.claim_max_age_secs : undefined}
      did={did}
      home={home}
      nowSeconds={nowSeconds}
      onRetry={reload}
      onUnfreeze={() => void app.sign({ type: "execute", kind: "tab-book", contract: book, msg: { unfreeze: {} }, funds: [], title: "Unfreeze your agents" }).then(() => app.refreshIdentity())}
      onSettleAll={(plan) =>
        void app
          .sign({ type: "execute", kind: "tab-book", contract: book, msg: { settle_batch: { items: plan.items } }, funds: plan.funds, title: "Settle everything due" })
          .then(reload)
      }
      onFix={(fix) =>
        void app
          .sign({
            type: "execute",
            kind: "tab-book",
            contract: book,
            msg: { settle: { did, service_id: fix.tab.service_id, denom: fix.tab.denom, through_seq: fix.seq } },
            funds: [{ denom: fix.tab.denom, amount: fix.due.due }],
            title: "Clear the delinquency",
          })
          .then(reload)
      }
    />
  );
}
