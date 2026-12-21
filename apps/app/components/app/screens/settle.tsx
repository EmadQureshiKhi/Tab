"use client";

/**
 * Settle: the deliveries paid through a sequence number, the protocol fee and
 * where each part of the money goes, then one signature. Anyone may settle
 * anyone's tab (an owner, an agent's operator, a friend), so a link with
 * `?did=` works without an owner record; without it, the connected owner's
 * own tab is settled.
 */

import { useState } from "react";
import type { TabBookContractTypes as Book, TabRegistryContractTypes as Registry } from "@tabai/chain";
import { ME_MAINNET, ok, type Result } from "@tabai/shared";

import { networkCookieAssignment } from "../../../src/dashboard/network";
import { deliveryStanding, deliveryWords, loadSettlePlan, type Query } from "../../../src/screens/owner";
import type { SettleLink } from "../../../src/screens/settle-link";
import { Button } from "../../ui/button";
import { useApp, type Loadable } from "../app-state";
import { ActionButton, Address, Amount, amountText, Words, FactRow, Loading, NotDeployed, Notice, Panel, ReadError, ScreenHeader } from "../kit";
import { gateOf, GateView, useQuery } from "../owner-gate";
import { useRead } from "../use-read";
import { coveredOf } from "../../../src/screens/v2";

export interface SettlePlan {
  readonly did: string;
  readonly serviceId: string;
  readonly denom: string;
  readonly tab: Book.TabInfo;
  readonly due: Book.DueResponse;
  readonly deliveries: readonly Book.Delivery[];
  readonly feeBps: number;
  readonly collection: string | null;
  readonly treasury: string;
}

export function SettleView({ networkName, plan, explorerUrl, done, onSettle, onRetry, linkAmount }: { networkName: string; plan: Loadable<SettlePlan>; explorerUrl: string; done: boolean; onSettle: () => void; onRetry: () => void; linkAmount?: string | undefined }) {
  return (
    <section className="flex flex-col gap-6">
      <ScreenHeader eyebrow={networkName} title="Settle a tab">
        Settling pays the service in the same transaction. Anyone may settle any tab, and paying never needs credit or an ME ID check.
      </ScreenHeader>
      {plan.state === "idle" || plan.state === "loading" ? (
        <Loading what="the tab" />
      ) : plan.state === "error" ? (
        <ReadError what="the tab" message={plan.message} onRetry={onRetry} />
      ) : (
        (() => {
          const p = plan.value;
          const due = BigInt(p.due.due);
          const nothing = p.tab.last_seq <= p.tab.settled_seq || due === 0n;
          // The vault is owed the face value of what it financed; of the service's share, the cover pool first gets back
          // what it paid on this tab (tab-book 0.6.0, no fee on that part), and the fee comes out of the rest (settlement.rs).
          const financed = BigInt(p.due.financed);
          const serviceGross = due > financed ? due - financed : 0n;
          const covered = coveredOf(p.tab);
          const toCover = covered < serviceGross ? covered : serviceGross;
          const fee = ((serviceGross - toCover) * BigInt(p.feeBps)) / 10_000n;
          return (
            <>
              {linkAmount !== undefined && linkAmount !== p.due.due ? (
                <Notice tone="notice" title="The amount changed since the link was made">
                  The link said {amountText(linkAmount, p.denom)}; the chain says {amountText(p.due.due, p.denom)} is due now, and that is what you would
                  pay.
                </Notice>
              ) : null}
              {done ? <Notice tone="settled" title="Settled">The service has been paid and the tab moved on. <a className="underline" href="/home">Back home</a></Notice> : null}
              <Panel title={<span>Tab with <span className="font-mono">{p.serviceId}</span></span>}>
                <dl>
                  <FactRow label="Person (ME ID)">{p.did}</FactRow>
                  <FactRow label="Deliveries paid">{nothing ? "None outstanding" : `${p.due.from_seq} to ${p.due.through_seq}`}</FactRow>
                  <FactRow label="Total charged">
                    <Amount base={p.due.total} denom={p.denom} />
                  </FactRow>
                  {p.due.prepaid === "0" ? null : (
                    <FactRow label="Already prepaid">
                      <Amount base={p.due.prepaid} denom={p.denom} />
                    </FactRow>
                  )}
                  {p.due.disputed === "0" ? null : (
                    <FactRow label="Disputed, not due">
                      <Amount base={p.due.disputed} denom={p.denom} />
                    </FactRow>
                  )}
                  <FactRow label="You pay now">
                    <Amount base={p.due.due} denom={p.denom} strong />
                  </FactRow>
                </dl>
              </Panel>
              {nothing ? null : (
                <>
              <Panel title="Where the money goes">
                <ul className="flex flex-col gap-3 text-sm">
                  <li className="flex flex-col gap-0.5">
                    <span className="text-foreground">
                      {amountText((serviceGross - toCover - fee).toString(), p.denom)} to the service's {p.collection === null ? "owner" : "collection address"}
                    </span>
                    {p.collection === null ? <span className="text-xs text-status-pending">The registry has no collection address for this currency, so the contract pays the service's owner.</span> : <Address address={p.collection} href={`${explorerUrl}/en-US/accountDetails/${p.collection}`} />}
                  </li>
                  <li className="flex flex-col gap-0.5">
                    <span className="text-foreground">
                      About {amountText(fee.toString(), p.denom)} protocol fee ({(p.feeBps / 100).toString()}%) to Tab's treasury, paid by the service
                    </span>
                    <Address address={p.treasury} />
                  </li>
                  {toCover === 0n ? null : (
                    <li className="flex flex-col gap-0.5" data-testid="settle-to-cover">
                      <span className="text-foreground">
                        {amountText(toCover.toString(), p.denom)} back to Tab&apos;s cover pool, with no fee on it
                      </span>
                      <span className="text-xs text-muted-foreground">The pool paid the service that much of this tab when it was overdue, so it is paid back first.</span>
                    </li>
                  )}
                  {p.due.financed === "0" ? null : (
                    <li className="text-foreground">
                      <Amount base={p.due.financed} denom={p.denom} /> a lender already advanced goes back to the vault in full.
                    </li>
                  )}
                </ul>
                <p className="text-xs text-muted-foreground">The contract makes the exact split; the sheet before you sign shows each recipient's ME ID.</p>
              </Panel>
                </>
              )}
              {p.deliveries.length === 0 ? null : (
                <Panel title="What you are paying for">
                  <ul className="flex flex-col gap-2 text-sm">
                    {p.deliveries.map((delivery) => (
                      <li key={delivery.seq} className="flex flex-col gap-0.5 sm:flex-row sm:justify-between sm:gap-4">
                        <span>
                          {delivery.seq}. <Words text={deliveryWords(delivery, p.serviceId, p.denom, undefined, amountText)} />
                        </span>
                        <span className="shrink-0">
                          <Amount base={delivery.amount} denom={p.denom} />
                          {deliveryStanding(delivery) === "open" ? "" : ` (${deliveryStanding(delivery)})`}
                        </span>
                      </li>
                    ))}
                  </ul>
                </Panel>
              )}
              {nothing && !done ? (
                <Notice tone="muted" title="Nothing is due on this tab">
                  Every charge on it is paid or resolved. <a className="underline" href="/home">Back home</a>
                </Notice>
              ) : (
                <ActionButton onClick={onSettle} disabledReason={nothing ? "Nothing is due on this tab." : undefined} testId="settle-submit">
                  Settle {amountText(p.due.due, p.denom)}
                </ActionButton>
              )}
            </>
          );
        })()
      )}
    </section>
  );
}

export async function loadSettle(query: Query, book: string, registry: string | undefined, did: string, serviceId: string, denom: string, through: number | undefined): Promise<Result<SettlePlan>> {
  const plan = await loadSettlePlan(query, book, did, serviceId, denom, through);
  if (!plan.ok) return plan;
  let collection: string | null = null;
  if (registry !== undefined) {
    const service = await query<Registry.ServiceResponse>(registry, { service: { service_id: serviceId } });
    if (!service.ok) return service;
    collection = service.value.service.collections.find((entry) => entry.denom === denom)?.address ?? null;
  }
  return ok({
    did,
    serviceId,
    denom,
    tab: plan.value.tab,
    due: plan.value.due,
    deliveries: plan.value.deliveries,
    feeBps: plan.value.config.protocol_fee_bps,
    collection,
    treasury: plan.value.config.treasury,
  });
}

export function SettleScreen({ link }: { link: SettleLink }) {
  const app = useApp();
  const query = useQuery();
  const book = app.contracts["tab-book"];
  const { did: linkDid, service, denom, through } = link;
  if (link.problems.length > 0) {
    return (
      <section className="flex flex-col gap-6">
        <ScreenHeader eyebrow={app.networkName} title="Settle a tab" />
        <Notice tone="danger" title="This settle link is not valid">
          {link.problems.join("; ")}. Nothing was read or paid. Ask for a new link.
        </Notice>
      </section>
    );
  }
  if (link.chain !== undefined && link.chain !== app.chainId) {
    const target = link.chain === ME_MAINNET.chainId ? "mainnet" : "testnet";
    return (
      <section className="flex flex-col gap-6">
        <ScreenHeader eyebrow={app.networkName} title="Settle a tab" />
        <Notice
          tone="pending"
          title={`This link is for ME Network ${target === "mainnet" ? "Mainnet" : "Testnet"}`}
          action={
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                document.cookie = networkCookieAssignment(target);
                window.location.reload();
              }}
            >
              Switch network
            </Button>
          }
        >
          You are on {app.networkName}. Tab never pays a tab on another network than the one the link names.
        </Notice>
      </section>
    );
  }
  if (book === undefined) return <NotDeployed contract="the tab book" network={app.networkName} />;
  if (service === undefined || denom === undefined) {
    return (
      <section className="flex flex-col gap-6">
        <ScreenHeader eyebrow={app.networkName} title="Settle a tab" />
        <Notice tone="muted" title="Pick a tab to settle" action={<Button asChild variant="outline" size="sm"><a className="no-underline" href="/home">Your tabs</a></Button>}>
          Open a tab from your home or your charges, or follow a settle link someone sent you.
        </Notice>
      </section>
    );
  }
  if (linkDid === undefined) {
    const gate = gateOf(app);
    if (gate.kind !== "ready") {
      return (
        <section className="flex flex-col gap-6">
          <ScreenHeader eyebrow={app.networkName} title="Settle a tab" />
          <GateView gate={gate} onRetry={app.refreshIdentity} />
        </section>
      );
    }
    return <SettleLoaded book={book} did={gate.did} service={service} denom={denom} through={through} linkAmount={link.amount} query={query} />;
  }
  return <SettleLoaded book={book} did={linkDid} service={service} denom={denom} through={through} linkAmount={link.amount} query={query} />;
}

function SettleLoaded({ book, did, service, denom, through, linkAmount, query }: { book: string; did: string; service: string; denom: string; through: number | undefined; linkAmount: string | undefined; query: Query }) {
  const app = useApp();
  const registry = app.contracts["tab-registry"];
  const [plan, reload] = useRead(true, () => loadSettle(query, book, registry, did, service, denom, through), [book, registry, did, service, denom, through]);
  const [done, setDone] = useState(false);
  return (
    <SettleView
      networkName={app.networkName}
      linkAmount={linkAmount}
      plan={plan}
      explorerUrl={app.explorerUrl}
      done={done}
      onRetry={reload}
      onSettle={() => {
        if (plan.state !== "ready") return;
        void app
          .sign({
            type: "execute",
            kind: "tab-book",
            contract: book,
            msg: { settle: { did, service_id: service, denom, through_seq: plan.value.due.through_seq } },
            funds: [{ denom, amount: plan.value.due.due }],
            title: "Settle a tab",
          })
          .then((outcome) => {
            if (outcome.status?.phase === "final" || outcome.status?.phase === "included") setDone(true);
            reload();
          });
      }}
    />
  );
}
