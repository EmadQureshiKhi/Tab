"use client";

/**
 * Charges: every delivery on every tab in plain words, a dispute button while
 * its window is open, and each dispute's status. Disputing escrows exactly the
 * charged amount, so a person gains nothing by disputing what they owe.
 */

import { useState } from "react";
import type { TabBookContractTypes as Book } from "@tabai/chain";
import { sha256Hex } from "@trytabai/explain";
import { ok, type Result } from "@tabai/shared";

import { DISPUTE_LABEL, deliveryStanding, deliveryWords, disputeActive, disputeEligibility, disputeEscrow, foldResolved, foldSettled, listAgents, listTabs, loadDeliveries, settleHref, tabOwes, type DeliveryStanding, type Query } from "../../../src/screens/owner";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { useApp, type Loadable } from "../app-state";
import { ActionButton, Amount, amountText, Words, EmptyLine, Field, Loading, Notice, Panel, ReadError, ScreenHeader, StateBadge, type Tone } from "../kit";
import { OwnerGate, useQuery } from "../owner-gate";
import { useRead } from "../use-read";
import { cooldownUntil } from "../../../src/screens/v2";
import { coveredWords } from "./cover";

export interface TabCharges {
  readonly tab: Book.TabInfo;
  readonly deliveries: readonly Book.Delivery[];
}

export interface ChargesData {
  readonly tabs: readonly TabCharges[];
  readonly disputes: readonly Book.DisputeInfo[];
  readonly labels: Readonly<Record<string, string>>;
}

const STANDING: Record<DeliveryStanding, { text: string; tone: Tone }> = {
  open: { text: "Unpaid", tone: "pending" },
  settled: { text: "Settled", tone: "settled" },
  prepaid: { text: "Prepaid", tone: "settled" },
  disputed: { text: "Disputed", tone: "notice" },
  contested: { text: "Contested", tone: "notice" },
  escalated: { text: "Escalated", tone: "notice" },
  refunded: { text: "Refunded", tone: "muted" },
  upheld: { text: "Paid to the service", tone: "muted" },
  split: { text: "Split", tone: "muted" },
};

const DISPUTE_WORDS: Record<Book.DisputeStatus, string> = {
  open: "Waiting for the service to accept or contest",
  contested: "The service contested it; you may escalate",
  escalated: "Escalated; curation rules",
  refunded: "Refunded to you",
  upheld: "Paid to the service",
  split: "Split: half back to you, half to the service",
};

/**
 * Who resolved a dispute. At the deadline, silence counts against whoever had
 * to act next: the service on an open dispute (refunds the owner), the owner on
 * a contested one (paid to the service), and curation on an escalated one,
 * which refunds the owner on tab-book 0.5.0 and splits the escrow from 0.6.0.
 * Only a contested dispute can be escalated, so a deadline refund that carries
 * a `contest_hash` was curation's silence, and one without was the service's.
 */
export function resolvedWords(dispute: Book.DisputeInfo): string {
  if (dispute.resolved_by === "service") return "by the service";
  if (dispute.resolved_by === "curation") return "by curation";
  if (dispute.status === "split") return "at the deadline: curation did not rule in time";
  if (dispute.status !== "refunded") return "at the deadline: it was not escalated in time";
  return dispute.contest_hash === null || dispute.contest_hash === undefined ? "at the deadline: the service did not answer in time" : "at the deadline: curation did not rule in time";
}

/**
 * What happens to an escalated dispute if curation does not rule by its
 * deadline: refunded on tab-book 0.5.0; split in half from 0.6.0, except a
 * financed delivery's, which is refunded as before. Unsaid until the book's
 * version is read.
 */
export function silenceWords(dispute: Pick<Book.DisputeInfo, "financed">, silence: "refund" | "split" | undefined): string {
  if (silence === undefined) return "";
  return silence === "split" && dispute.financed !== true ? "; if curation does not rule by then, the escrow is split in half" : "; if curation does not rule by then, you are refunded";
}

export interface ChargesViewProps {
  readonly networkName: string;
  /** What this book does when curation does not rule on an escalated dispute in time; unsaid until the book's version is read. */
  readonly curationSilence?: "refund" | "split" | undefined;
  /** A lost dispute limits this person's next ones until `until` (tab-book 0.6.0), within `capBps` of their unsettled charges. */
  readonly cooldown?: { readonly until: number; readonly capBps: number } | undefined;
  /** The example account's ME ID, when no wallet is connected: its settle links must name it. */
  readonly exampleDid?: string | undefined;
  readonly data: Loadable<ChargesData>;
  readonly nowSeconds: number | undefined;
  readonly disputing: string | undefined;
  readonly reason: string;
  readonly onStartDispute: (key: string | undefined) => void;
  readonly onReason: (text: string) => void;
  readonly onDispute: (tab: Book.TabInfo, delivery: Book.Delivery) => void;
  readonly onEscalate: (dispute: Book.DisputeInfo) => void;
  readonly onRetry: () => void;
}

const fmt = (seconds: number) => `${new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;

export function ChargesView(props: ChargesViewProps) {
  const { data } = props;
  return (
    <section className="flex flex-col gap-6">
      <ScreenHeader eyebrow={props.networkName} title="Charges">
        Every call your agents were billed for, in plain words. Inside a charge's dispute window you can flag it and pay its amount into escrow: if the
        service accepts or does not answer in time you are refunded, and if it contests you may escalate to curation, which rules.
        {props.curationSilence === "split"
          ? " If curation does not rule in time, the escrow is split: half back to you, half to the service."
          : props.curationSilence === "refund"
            ? " If curation does not rule in time, you are refunded."
            : null}
      </ScreenHeader>
      {props.cooldown === undefined ? null : (
        <Notice tone="pending" title="A lost dispute limits new ones" testId="dispute-cooldown">
          You lost a dispute recently. Until <span className="whitespace-nowrap">{fmt(props.cooldown.until)}</span>, a new dispute is refused if it would take what you
          have in dispute in a currency above {props.cooldown.capBps / 100}% of your unsettled charges there. After that, a tab with no open dispute may
          again always open one.
        </Notice>
      )}
      {data.state === "idle" || data.state === "loading" ? (
        <Loading what="your charges" />
      ) : data.state === "error" ? (
        <ReadError what="your charges" message={data.message} onRetry={props.onRetry} />
      ) : (
        <>
          {data.value.disputes.length === 0 ? null : (
            <Panel title="Disputes">
              {(() => {
                const renderDispute = (dispute: Book.DisputeInfo) => (
                  <li key={`${dispute.service_id}-${dispute.denom}-${dispute.seq}`} className="flex flex-col gap-1.5 py-3" data-testid="dispute-row">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-sm text-foreground">
                        Delivery {dispute.seq} with <span className="font-mono">{dispute.service_id}</span>, <Amount base={dispute.amount} denom={dispute.denom} />
                        {disputeActive(dispute) ? " in escrow" : ""}
                      </p>
                      <StateBadge tone={dispute.status === "refunded" ? "settled" : dispute.status === "upheld" || dispute.status === "split" ? "muted" : "notice"}>{DISPUTE_LABEL[dispute.status]}</StateBadge>
                    </div>
                    <p className="text-xs text-muted-foreground">
                      {DISPUTE_WORDS[dispute.status]}
                      {dispute.resolved_by === null || dispute.resolved_by === undefined ? `; deadline ${fmt(dispute.deadline)}` : `, ${resolvedWords(dispute)}`}
                      {dispute.status === "escalated" ? silenceWords(dispute, props.curationSilence) : ""}
                    </p>
                    {dispute.status === "contested" ? (
                      <ActionButton size="sm" variant="outline" onClick={() => props.onEscalate(dispute)} disabledReason={props.nowSeconds !== undefined && props.nowSeconds > dispute.deadline ? "The escalation window has closed." : undefined}>
                        Escalate to curation
                      </ActionButton>
                    ) : null}
                  </li>
                );
                const { shown, folded } = foldResolved(data.value.disputes);
                return (
                  <>
                    <ul className="flex flex-col divide-y divide-border/60">{shown.map(renderDispute)}</ul>
                    {folded.length === 0 ? null : (
                      <details className="border-t border-border/60 pt-3" data-testid="disputes-fold">
                        <summary className="cursor-pointer text-sm text-muted-foreground underline-offset-2 hover:underline">
                          {folded.length} earlier resolved dispute{folded.length === 1 ? "" : "s"}
                        </summary>
                        <ul className="flex flex-col divide-y divide-border/60">{folded.map(renderDispute)}</ul>
                      </details>
                    )}
                  </>
                );
              })()}
            </Panel>
          )}
          {data.value.tabs.length === 0 ? (
            <EmptyLine>No charges yet. When a service bills one of your agents, the delivery shows here.</EmptyLine>
          ) : (
            data.value.tabs.map(({ tab, deliveries }) => (
              <Panel
                key={`${tab.service_id}-${tab.denom}`}
                title={<span className="font-mono">{tab.service_id}</span>}
                aside={
                  <span className="flex items-center gap-3 text-sm">
                    <span className="text-muted-foreground">
                      Open <Amount base={tab.open} denom={tab.denom} strong />
                    </span>
                    {tabOwes(tab) ? (
                      <Button asChild variant="outline" size="sm">
                        <a className="no-underline" href={settleHref(tab, props.exampleDid)}>
                          Settle
                        </a>
                      </Button>
                    ) : null}
                  </span>
                }
              >
                {coveredWords(tab) === undefined ? null : (
                  <p className="text-xs text-muted-foreground" data-testid="tab-covered">
                    {coveredWords(tab)}
                  </p>
                )}
                {deliveries.length === 0 ? (
                  <EmptyLine>No deliveries on this tab.</EmptyLine>
                ) : (
                  (() => {
                    const renderDelivery = (delivery: Book.Delivery) => {
                      const key = `${tab.service_id}|${tab.denom}|${delivery.seq}`;
                      const standing = deliveryStanding(delivery);
                      const eligible = disputeEligibility(delivery, props.nowSeconds);
                      return (
                        <li key={key} className="flex flex-col gap-2 py-3" data-testid="delivery-row" data-service={tab.service_id} data-seq={delivery.seq}>
                          <div className="flex flex-col gap-1 sm:flex-row sm:items-start sm:justify-between sm:gap-4">
                            <p className="text-sm text-foreground">
                              <Words text={deliveryWords(delivery, tab.service_id, tab.denom, props.data.state === "ready" ? props.data.value.labels[delivery.agent] : undefined, amountText)} />
                            </p>
                            <div className="flex shrink-0 items-center gap-2">
                              <Amount base={delivery.amount} denom={tab.denom} strong />
                              <StateBadge tone={STANDING[standing].tone}>{STANDING[standing].text}</StateBadge>
                            </div>
                          </div>
                          {standing === "open" ? (
                            props.disputing === key ? (
                              <div className="flex flex-col gap-3 rounded-md border border-border p-3">
                                <Field id={`reason-${delivery.seq}`} label="What went wrong?" hint="Only a hash of this goes on chain; keep the text for the service.">
                                  <Input id={`reason-${delivery.seq}`} value={props.reason} onChange={(e) => props.onReason(e.target.value)} placeholder="What went wrong with the call" maxLength={500} />
                                </Field>
                                <div className="flex flex-col gap-2 sm:flex-row">
                                  <ActionButton size="sm" onClick={() => props.onDispute(tab, delivery)} disabledReason={props.reason.trim() === "" ? "Say what went wrong first." : undefined} testId="dispute-submit">
                                    Review the dispute
                                  </ActionButton>
                                  <Button variant="ghost" size="sm" onClick={() => props.onStartDispute(undefined)}>
                                    Cancel
                                  </Button>
                                </div>
                              </div>
                            ) : (
                              <div className="flex flex-wrap items-center gap-3">
                                <ActionButton size="sm" variant="outline" onClick={() => props.onStartDispute(key)} disabledReason={eligible.reason} testId="dispute-open">
                                  Dispute this charge
                                </ActionButton>
                                {eligible.allowed ? <span className="text-xs text-muted-foreground">Window open until {fmt(delivery.dispute_by)}</span> : null}
                              </div>
                            )
                          ) : null}
                        </li>
                      );
                    };
                    // Every charge still in play, and the latest few paid ones; older paid ones fold away.
                    const { shown, folded } = foldSettled(deliveries);
                    return (
                      <>
                        <ul className="flex flex-col divide-y divide-border/60">{shown.map(renderDelivery)}</ul>
                        {folded.length === 0 ? null : (
                          <details className="group border-t border-border/60 pt-3" data-testid="settled-fold">
                            <summary className="cursor-pointer text-sm text-muted-foreground underline-offset-2 hover:underline">
                              {folded.length} earlier charge{folded.length === 1 ? "" : "s"}, paid or resolved
                            </summary>
                            <ul className="flex flex-col divide-y divide-border/60">{folded.map(renderDelivery)}</ul>
                          </details>
                        )}
                      </>
                    );
                  })()
                )}
              </Panel>
            ))
          )}
        </>
      )}
    </section>
  );
}

export async function loadCharges(query: Query, book: string, did: string): Promise<Result<ChargesData>> {
  const [tabs, agents, disputes] = await Promise.all([
    listTabs(query, book, did),
    listAgents(query, book, did),
    query<Book.DisputesResponse>(book, { disputes: { did, limit: 100 } }),
  ]);
  if (!tabs.ok) return tabs;
  if (!agents.ok) return agents;
  if (!disputes.ok) return disputes;
  const out: TabCharges[] = [];
  for (const tab of tabs.value) {
    const deliveries = await loadDeliveries(query, book, tab);
    if (!deliveries.ok) return deliveries;
    out.push({ tab, deliveries: deliveries.value });
  }
  return ok({
    tabs: out,
    disputes: disputes.value.disputes,
    labels: Object.fromEntries(agents.value.map((agent) => [agent.address, agent.label])),
  });
}

export function ChargesScreen() {
  const query = useQuery();
  return <OwnerGate title="Charges" example="dispute">{(gate) => <ChargesLoaded did={gate.did} book={gate.book} query={query} example={gate.example !== undefined} owner={gate.owner} />}</OwnerGate>;
}

function ChargesLoaded({ did, book, query, example, owner }: { did: string; book: string; query: Query; example: boolean; owner: Book.Owner | null | undefined }) {
  const app = useApp();
  const [data, reload] = useRead(true, () => loadCharges(query, book, did), [did, book]);
  const [config] = useRead(true, () => query<Partial<Book.ConfigResponse>>(book, { config: {} }), [book]);
  const now = app.heartbeat.latest === undefined ? undefined : Math.floor(app.heartbeat.latest.timeMs / 1000);
  const until = config.state === "ready" ? cooldownUntil(owner, config.value.lost_dispute_cooldown_secs, now) : undefined;
  // Said only once the book's version is known: an unread version is neither.
  const curationSilence = !app.features.bookKnown ? undefined : app.features.splitOnSilence ? "split" : "refund";
  const [disputing, setDisputing] = useState<string | undefined>(undefined);
  const [reason, setReason] = useState("");
  return (
    <ChargesView
      networkName={app.networkName}
      curationSilence={curationSilence}
      cooldown={until === undefined || config.state !== "ready" || config.value.dispute_cap_bps === undefined ? undefined : { until, capBps: config.value.dispute_cap_bps }}
      exampleDid={example ? did : undefined}
      data={data}
      nowSeconds={app.heartbeat.latest === undefined ? undefined : Math.floor(app.heartbeat.latest.timeMs / 1000)}
      disputing={disputing}
      reason={reason}
      onStartDispute={(key) => {
        setDisputing(key);
        setReason("");
      }}
      onReason={setReason}
      onRetry={reload}
      onDispute={(tab, delivery) =>
        void app
          .sign({
            type: "execute",
            kind: "tab-book",
            contract: book,
            msg: { open_dispute: { did, service_id: tab.service_id, denom: tab.denom, seq: delivery.seq, reason_hash: sha256Hex(reason.trim()) } },
            funds: disputeEscrow(delivery, tab.denom),
            title: "Dispute a charge",
          })
          .then((outcome) => {
            if (outcome.status?.phase === "final" || outcome.status?.phase === "included") setDisputing(undefined);
            reload();
          })
      }
      onEscalate={(dispute) =>
        void app
          .sign({ type: "execute", kind: "tab-book", contract: book, msg: { escalate_dispute: { did, service_id: dispute.service_id, denom: dispute.denom, seq: dispute.seq } }, funds: [], title: "Escalate a dispute" })
          .then(reload)
      }
    />
  );
}
