"use client";

/**
 * Agents: the list, adding or editing one, and one agent's detail.
 *
 * Adding takes the agent's address and public key (pasted, or from a key
 * tool's JSON), a cap per currency, an expiry and, where the wallet can name a
 * fee granter, a gas sponsorship toggle that grants the agent a small fee
 * allowance from the owner right after it is added. The detail shows spending
 * against each cap, the services it authorised, its delegate keys, and the
 * two stops: revoke this agent, or freeze every agent at once.
 */

import { useEffect, useMemo, useState } from "react";
import type { TabBookContractTypes as Book, TabRegistryContractTypes as Registry } from "@tabai/chain";
import { isMeAddress, MEC, ok, parseDisplayAmount, type MeAsset } from "@tabai/shared";

import { feeAllowance, type FeeAllowanceInfo } from "../../../src/chain/reads";
import { checkAgentForm, parsePastedKey, pubkeyBytes, signatureBytes, utcInputValue, verifyAgentConsent, type AgentForm, type ConsentCheck } from "../../../src/screens/agent-input";
import { listAgents, type Query } from "../../../src/screens/owner";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { useApp, type Loadable } from "../app-state";
import { ActionButton, Address, Amount, amountText, EmptyLine, FactRow, Field, Loading, Notice, Panel, ReadError, ScreenHeader, StateBadge } from "../kit";
import { OwnerGate, useQuery } from "../owner-gate";
import { useRead } from "../use-read";

/* ------------------------------------------------------------------ list */

export function AgentsListView({ networkName, agents, nowSeconds, example = false, onRetry }: { networkName: string; agents: Loadable<readonly Book.AgentInfo[]>; nowSeconds: number | undefined; example?: boolean; onRetry: () => void }) {
  return (
    <section className="flex flex-col gap-6">
      <ScreenHeader
        eyebrow={networkName}
        title="Agents"
        actions={
          example ? undefined : (
            <Button asChild variant="customTallPrimary" size="sm">
              <a href="/agents/new" className="no-underline" data-testid="add-agent-link">
                Add an agent
              </a>
            </Button>
          )
        }
      >
        Each agent is a key you named, with a spending cap per currency and an expiry. It never holds your money; you can revoke it at once.
      </ScreenHeader>
      {agents.state === "idle" || agents.state === "loading" ? (
        <Loading what="your agents" />
      ) : agents.state === "error" ? (
        <ReadError what="your agents" message={agents.message} onRetry={onRetry} />
      ) : agents.value.length === 0 ? (
        <EmptyLine>No agents yet. Add the key your agent signs with and give it a cap.</EmptyLine>
      ) : (
        <ul className="grid gap-3 md:grid-cols-2">
          {agents.value.map((agent) => {
            const expired = nowSeconds !== undefined && agent.expiry <= nowSeconds;
            return (
              <li key={agent.address}>
                <a href={`/agents/${agent.address}`} className="raised-panel flex flex-col gap-3 rounded-lg p-4 no-underline hover:border-accent/60">
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex min-w-0 flex-col">
                      <span className="text-sm font-semibold text-foreground">{agent.label === "" ? "Unnamed agent" : agent.label}</span>
                      <Address address={agent.address} />
                    </div>
                    <StateBadge tone={agent.revoked ? "danger" : expired ? "muted" : "settled"}>{agent.revoked ? "Revoked" : expired ? "Expired" : "Active"}</StateBadge>
                  </div>
                  {agent.caps.map((cap) => (
                    <p key={cap.denom} className="text-sm text-muted-foreground">
                      Spent <Amount base={cap.spent} denom={cap.denom} /> of <Amount base={cap.max_spend} denom={cap.denom} />
                    </p>
                  ))}
                </a>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export function AgentsListScreen() {
  const app = useApp();
  const query = useQuery();
  return (
    <OwnerGate title="Agents" example="settle">
      {(gate) => <AgentsListLoaded example={gate.example !== undefined} did={gate.did} book={gate.book} query={query} networkName={app.networkName} nowSeconds={app.heartbeat.latest === undefined ? undefined : Math.floor(app.heartbeat.latest.timeMs / 1000)} />}
    </OwnerGate>
  );
}

function AgentsListLoaded({ example, did, book, query, networkName, nowSeconds }: { example: boolean; did: string; book: string; query: Query; networkName: string; nowSeconds: number | undefined }) {
  const [agents, reload] = useRead(true, () => listAgents(query, book, did), [did, book]);
  return <AgentsListView networkName={networkName} agents={agents} nowSeconds={nowSeconds} example={example} onRetry={reload} />;
}

/* ------------------------------------------------------------------ add or edit */

export interface AgentFormViewProps {
  readonly mode: "add" | "edit";
  readonly networkName: string;
  readonly assets: readonly MeAsset[];
  readonly form: AgentForm;
  readonly errors: Record<string, string | undefined>;
  readonly showErrors: boolean;
  readonly sponsorSupported: boolean;
  /** How the pasted consent signature checks out, and for which ME ID. */
  readonly consent: ConsentCheck;
  readonly ownerDid: string;
  readonly sponsor: boolean;
  readonly sponsorLimit: string;
  readonly busy: boolean;
  readonly done: string | undefined;
  readonly onChange: (form: AgentForm) => void;
  readonly onPaste: (text: string) => void;
  readonly onSponsor: (on: boolean) => void;
  readonly onSponsorLimit: (value: string) => void;
  readonly onSubmit: () => void;
}

export function AgentFormView(props: AgentFormViewProps) {
  const { form, errors, showErrors } = props;
  const err = (key: string) => (showErrors ? errors[key] : undefined);
  const set = (patch: Partial<AgentForm>) => props.onChange({ ...form, ...patch });
  return (
    <section className="flex flex-col gap-6">
      <ScreenHeader eyebrow={props.networkName} title={props.mode === "add" ? "Add an agent" : "Edit agent"}>
        {props.mode === "add"
          ? "Name the key your agent signs its charges with. It can spend only up to its caps, only until its expiry, and only with services it authorised. You never hold its key: paste what tab agent new prints."
          : "Change this agent's caps, expiry or name. Its key stays the same; a new key is a new agent."}
      </ScreenHeader>
      {props.done === undefined ? null : (
        <Notice tone="settled" title={props.done} action={<Button asChild variant="outline" size="sm"><a className="no-underline" href={`/agents/${form.address}`}>Open the agent</a></Button>} />
      )}
      <Panel title="The agent's key">
        {props.mode === "add" ? (
          <Field id="paste" label="Paste what tab agent new printed" hint="Its three lines (address, pubkey, consent) or its JSON. Never paste a recovery phrase or private key.">
            <textarea
              id="paste"
              rows={3}
              onChange={(event) => props.onPaste(event.target.value)}
              className="w-full rounded-[2px] border border-border bg-background px-3 py-2 font-mono text-sm text-foreground"
              placeholder='{"address": "me1...", "pubkey": "A..."}'
              spellCheck={false}
            />
          </Field>
        ) : null}
        <Field id="agent-address" label="Agent address" error={err("address")}>
          <Input id="agent-address" variant="mono" value={form.address} readOnly={props.mode === "edit"} onChange={(e) => set({ address: e.target.value })} placeholder="me1..." autoComplete="off" spellCheck={false} aria-invalid={err("address") === undefined ? undefined : true} />
        </Field>
        {props.mode === "add" ? (
          <Field id="agent-pubkey" label="Public key" error={err("pubkey")} hint="33 bytes, hex or base64. Tab checks it gives the address above.">
            <Input id="agent-pubkey" variant="mono" value={form.pubkey} onChange={(e) => set({ pubkey: e.target.value })} placeholder="A... or 02..." autoComplete="off" spellCheck={false} aria-invalid={err("pubkey") === undefined ? undefined : true} />
          </Field>
        ) : null}
        {props.mode === "add" ? (
          <Field
            id="agent-signature"
            label="The agent's consent"
            error={err("signature")}
            hint={`Printed by tab agent new --owner-did ${props.ownerDid}. It proves this agent key agreed to work for your ME ID.`}
          >
            <Input id="agent-signature" variant="mono" value={form.signature ?? ""} onChange={(e) => set({ signature: e.target.value })} placeholder="base64, 64 bytes" autoComplete="off" spellCheck={false} aria-invalid={err("signature") === undefined ? undefined : true} />
          </Field>
        ) : null}
        {props.mode === "add" && props.consent === "valid" ? (
          <p className="text-sm text-status-settled" data-testid="consent-valid">
            Checked: this agent key agreed to work for ME ID {props.ownerDid} on {props.networkName}.
          </p>
        ) : null}
        <Field id="agent-label" label="Name" error={err("label")} hint="What you call it in charges, such as research-bot.">
          <Input id="agent-label" value={form.label} onChange={(e) => set({ label: e.target.value })} placeholder="research-bot" maxLength={64} />
        </Field>
      </Panel>
      <Panel title="Limits">
        {props.assets.map((asset) => (
          <Field key={asset.denom} id={`cap-${asset.denom}`} label={`Spending cap in ${asset.symbol}`} error={err(`cap:${asset.denom}`)} hint={`The most this agent can ever spend in ${asset.symbol}. Leave it empty and the agent cannot spend ${asset.symbol} at all.`}>
            <Input id={`cap-${asset.denom}`} variant="numeric" inputMode="decimal" value={form.caps[asset.denom] ?? ""} onChange={(e) => set({ caps: { ...form.caps, [asset.denom]: e.target.value } })} placeholder="Cannot spend" />
          </Field>
        ))}
        <Field id="agent-expiry" label="Works until (UTC)" error={err("expiry")}>
          <Input id="agent-expiry" type="datetime-local" value={form.expiry} onChange={(e) => set({ expiry: e.target.value })} />
        </Field>
      </Panel>
      {props.mode === "add" ? (
        props.sponsorSupported ? (
          <Panel title="Gas sponsorship">
            <label className="flex cursor-pointer items-start gap-3 text-sm text-foreground">
              <input type="checkbox" checked={props.sponsor} onChange={(e) => props.onSponsor(e.target.checked)} className="mt-1 accent-[var(--tab-accent)]" data-testid="sponsor-toggle" />
              <span>
                Pay this agent's network fees from your balance, so it needs no MEC of its own. You sign a second, separate grant right after
                adding it, limited to contract calls and to the amount below for seven days.
              </span>
            </label>
            {props.sponsor ? (
              <Field id="sponsor-limit" label="Most it may spend on fees (MEC)">
                <Input id="sponsor-limit" variant="numeric" inputMode="decimal" value={props.sponsorLimit} onChange={(e) => props.onSponsorLimit(e.target.value)} />
              </Field>
            ) : null}
          </Panel>
        ) : (
          <p className="text-xs text-muted-foreground">Gas sponsorship needs Keplr: this wallet cannot name who pays the fee.</p>
        )
      ) : null}
      <ActionButton onClick={props.onSubmit} busy={props.busy} busyLabel="Waiting for the signature" testId="agent-submit">
        {props.mode === "add" ? "Review and add" : "Review and save"}
      </ActionButton>
    </section>
  );
}

const defaultExpiry = (nowSeconds: number) => utcInputValue(nowSeconds + 30 * 24 * 3600);

export function AgentFormScreen({ agent }: { agent?: string }) {
  const app = useApp();
  const query = useQuery();
  return (
    <OwnerGate title={agent === undefined ? "Add an agent" : "Edit agent"}>
      {(gate) =>
        agent === undefined ? (
          <AgentFormLoaded book={gate.book} did={gate.did} existing={undefined} query={query} />
        ) : (
          <AgentEditLoader book={gate.book} did={gate.did} agent={agent} query={query} networkName={app.networkName} />
        )
      }
    </OwnerGate>
  );
}

function AgentEditLoader({ book, did, agent, query, networkName }: { book: string; did: string; agent: string; query: Query; networkName: string }) {
  const [info, reload] = useRead(isMeAddress(agent), () => query<Book.AgentResponse>(book, { agent: { agent } }), [book, agent]);
  if (!isMeAddress(agent)) return <Notice tone="danger" title="That is not an agent address">An agent address starts with me1 and carries a valid checksum.</Notice>;
  if (info.state === "idle" || info.state === "loading") return <Loading what="the agent" />;
  if (info.state === "error") return <ReadError what="the agent" message={info.message} onRetry={reload} />;
  return <AgentFormLoaded book={book} did={did} existing={info.value.agent} query={query} key={networkName} />;
}

function AgentFormLoaded({ book, did, existing }: { book: string; did: string; existing: Book.AgentInfo | undefined; query: Query }) {
  const app = useApp();
  const assets = app.endpoints.network.assets;
  const nowSeconds = app.heartbeat.latest === undefined ? Math.floor(Date.now() / 1000) : Math.floor(app.heartbeat.latest.timeMs / 1000);
  const [form, setForm] = useState<AgentForm>(() => ({
    address: existing?.address ?? "",
    pubkey: "",
    label: existing?.label ?? "",
    caps: Object.fromEntries((existing?.caps ?? []).map((cap) => [cap.denom, displayOf(cap.max_spend, cap.denom, assets)])),
    expiry: existing === undefined ? defaultExpiry(nowSeconds) : utcInputValue(existing.expiry),
  }));
  const [showErrors, setShowErrors] = useState(false);
  const [sponsor, setSponsor] = useState(false);
  const [sponsorLimit, setSponsorLimit] = useState("0.05");
  const [busy, setBusy] = useState(false);
  const [done, setDone] = useState<string | undefined>(undefined);
  const mode = existing === undefined ? "add" : "edit";
  const [consent, setConsent] = useState<ConsentCheck>("missing");
  useEffect(() => {
    let stopped = false;
    const raw = form.signature?.trim() ?? "";
    const signature = signatureBytes(raw);
    const pubkey = pubkeyBytes(form.pubkey);
    if (raw === "") setConsent("missing");
    else if (signature === undefined || pubkey === undefined) setConsent("malformed");
    else void verifyAgentConsent(pubkey, signature, app.chainId, book, did).then((valid) => !stopped && setConsent(valid ? "valid" : "invalid"));
    return () => {
      stopped = true;
    };
  }, [form.signature, form.pubkey, app.chainId, book, did]);
  const check = useMemo(
    () => checkAgentForm(form, assets, nowSeconds, mode, consent),
    [form, assets, nowSeconds, mode, consent],
  );
  const signer = app.wallet.signer;
  const submit = async () => {
    setShowErrors(true);
    if (check.msg === undefined) return;
    setBusy(true);
    const add = check.msg.add_agent;
    const msg =
      mode === "add"
        ? check.msg
        : { update_agent: { agent: add.agent, caps: add.caps, expiry: add.expiry, label: add.label } };
    const outcome = await app.sign({ type: "execute", kind: "tab-book", contract: book, msg, funds: [], title: mode === "add" ? "Add an agent" : "Save the agent" });
    const landed = outcome.status?.phase === "final" || outcome.status?.phase === "included";
    if (landed && mode === "add" && sponsor && signer?.supportsFeeGranter === true) {
      const limit = parseDisplayAmount(sponsorLimit, MEC.decimals) ?? 5_000_000n;
      await app.sign({
        type: "fee_grant",
        grantee: add.agent,
        granteeLabel: add.label === "" ? "this agent" : add.label,
        terms: { spendLimit: limit, denom: MEC.denom, expiration: new Date(Date.now() + 7 * 24 * 3600 * 1000) },
        title: "Sponsor the agent's gas",
      });
    }
    setBusy(false);
    if (landed) setDone(mode === "add" ? "Agent added." : "Agent saved.");
  };
  return (
    <AgentFormView
      mode={mode}
      networkName={app.networkName}
      assets={assets}
      form={form}
      errors={check.errors}
      showErrors={showErrors}
      sponsorSupported={signer?.supportsFeeGranter === true}
      consent={consent}
      ownerDid={did}
      sponsor={sponsor}
      sponsorLimit={sponsorLimit}
      busy={busy}
      done={done}
      onChange={setForm}
      onPaste={(text) => {
        const pasted = parsePastedKey(text);
        setForm((current) => ({
          ...current,
          ...(pasted.address === undefined ? {} : { address: pasted.address }),
          ...(pasted.pubkey === undefined ? {} : { pubkey: pasted.pubkey }),
          ...(pasted.signature === undefined ? {} : { signature: pasted.signature }),
        }));
      }}
      onSponsor={setSponsor}
      onSponsorLimit={setSponsorLimit}
      onSubmit={() => void submit()}
    />
  );
}

function displayOf(base: string, denom: string, assets: readonly MeAsset[]): string {
  const decimals = assets.find((asset) => asset.denom === denom)?.decimals ?? 0;
  const value = BigInt(base);
  const scale = 10n ** BigInt(decimals);
  const fraction = (value % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${value / scale}${fraction === "" ? "" : `.${fraction}`}`;
}

/* ------------------------------------------------------------------ detail */

export interface AgentDetail {
  readonly agent: Book.AgentInfo;
  readonly authorisations: readonly Book.AuthorisationInfo[];
  readonly delegates: readonly Book.DelegateInfo[];
  readonly allowance: FeeAllowanceInfo | null | "unread";
  /** Services this agent authorised that the registry has paused. */
  readonly paused: readonly string[];
  /** Base units refunded to the owner after a dispute of this agent's charges, by currency: still counted in `spent`. */
  readonly refunded: Readonly<Record<string, string>>;
}

export function AgentDetailView(props: {
  networkName: string;
  explorerUrl: string;
  detail: Loadable<AgentDetail>;
  nowSeconds: number | undefined;
  isOwner: boolean;
  /** The example account: its buttons open previews, and there is no edit form to open. */
  example?: boolean;
  onRestoreCap: (denom: string, refunded: string) => void;
  onRevoke: () => void;
  onFreeze: () => void;
  onRetry: () => void;
}) {
  const { detail } = props;
  return (
    <section className="flex flex-col gap-6">
      {detail.state === "idle" || detail.state === "loading" ? (
        <>
          <ScreenHeader eyebrow={`${props.networkName} agent`} title="Agent" />
          <Loading what="the agent" />
        </>
      ) : detail.state === "error" ? (
        <>
          <ScreenHeader eyebrow={`${props.networkName} agent`} title="Agent" />
          <ReadError what="the agent" message={detail.message} onRetry={props.onRetry} />
        </>
      ) : (
        (() => {
          const { agent, authorisations, delegates, allowance, paused } = detail.value;
          const expired = props.nowSeconds !== undefined && agent.expiry <= props.nowSeconds;
          return (
            <>
              <ScreenHeader
                eyebrow={`${props.networkName} agent`}
                title={agent.label === "" ? "Unnamed agent" : agent.label}
                actions={
                  props.isOwner && props.example !== true && !agent.revoked ? (
                    <Button asChild variant="outline" size="sm">
                      <a className="no-underline" href={`/agents/${agent.address}/edit`}>
                        Edit
                      </a>
                    </Button>
                  ) : undefined
                }
              >
                <Address address={agent.address} href={`${props.explorerUrl}/en-US/accountDetails/${agent.address}`} full />
              </ScreenHeader>
              {agent.revoked ? <Notice tone="danger" title="Revoked">This agent was revoked. Revocation is final: its charges are refused from then on.</Notice> : null}
              <Panel title="Spent against its caps" aside={<StateBadge tone={agent.revoked ? "danger" : expired ? "muted" : "settled"}>{agent.revoked ? "Revoked" : expired ? "Expired" : "Active"}</StateBadge>}>
                {agent.caps.length === 0 ? (
                  <EmptyLine>No caps: this agent cannot spend anything.</EmptyLine>
                ) : (
                  agent.caps.map((cap) => {
                    const max = BigInt(cap.max_spend);
                    const spent = BigInt(cap.spent);
                    const share = max === 0n ? 0 : Number((spent * 1000n) / max) / 10;
                    return (
                      <div key={cap.denom} className="flex flex-col gap-1.5">
                        <div className="flex justify-between text-sm">
                          <span>
                            <Amount base={cap.spent} denom={cap.denom} strong /> spent
                          </span>
                          <span className="text-muted-foreground">
                            of <Amount base={cap.max_spend} denom={cap.denom} />
                          </span>
                        </div>
                        <div className="h-2 overflow-hidden rounded-full bg-muted" role="meter" aria-valuemin={0} aria-valuemax={100} aria-valuenow={share} aria-label={`Spent ${share} percent of the cap`}>
                          <div className={share >= 90 ? "h-full bg-status-danger" : "h-full bg-accent"} style={{ width: `${Math.min(100, share)}%` }} />
                        </div>
                        {(() => {
                          const refunded = detail.value.refunded[cap.denom];
                          if (refunded === undefined) return null;
                          return (
                            <div className="flex flex-col gap-2 pt-1" data-testid="refund-note">
                              <p className="text-xs text-muted-foreground">
                                <Amount base={refunded} denom={cap.denom} /> of this was refunded after a dispute. The money came back, and the amount still counts as
                                spent, so the owner can raise the cap to make room for it.
                              </p>
                              {props.isOwner && !agent.revoked ? (
                                <ActionButton size="sm" variant="outline" onClick={() => props.onRestoreCap(cap.denom, refunded)} testId="restore-cap">
                                  Raise the cap by {amountText(refunded, cap.denom)}
                                </ActionButton>
                              ) : null}
                            </div>
                          );
                        })()}
                      </div>
                    );
                  })
                )}
                <dl>
                  <FactRow label="Works until">{new Date(agent.expiry * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC</FactRow>
                  <FactRow label="Added">{new Date(agent.added_at * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC</FactRow>
                  <FactRow label="Gas sponsorship">
                    {allowance === "unread" ? (
                      "Could not be read"
                    ) : allowance === null ? (
                      "None: it pays its own fees"
                    ) : (
                      <>
                        Yes
                        {allowance.spendLimit === null ? null : (
                          <>
                            , <Amount base={allowance.spendLimit.amount} denom={allowance.spendLimit.denom} /> left
                          </>
                        )}
                        {allowance.expiration === null ? "" : ` until ${allowance.expiration.slice(0, 16).replace("T", " ")} UTC`}
                      </>
                    )}
                  </FactRow>
                </dl>
              </Panel>
              <Panel title="Services it authorised">
                {paused.length === 0 ? null : (
                  <p className="text-xs text-status-pending">
                    A paused service takes no new charges, and this agent cannot authorise it or prepay it until it is resumed.
                  </p>
                )}
                {authorisations.length === 0 ? (
                  <EmptyLine>None yet. An agent authorises each service it buys from, with its own maximum.</EmptyLine>
                ) : (
                  <ul className="flex flex-col divide-y divide-border/60">
                    {authorisations.map((auth) => {
                      const lapsed = props.nowSeconds !== undefined && auth.expiry <= props.nowSeconds;
                      return (
                        <li key={`${auth.service_id}-${auth.denom}`} className="flex flex-col gap-1 py-2.5 sm:flex-row sm:items-center sm:justify-between">
                          <span className="font-mono text-sm">{auth.service_id}</span>
                          <span className="flex items-center gap-2 text-sm text-muted-foreground">
                            <Amount base={auth.spent} denom={auth.denom} /> of <Amount base={auth.max} denom={auth.denom} />
                            {paused.includes(auth.service_id) ? <StateBadge tone="pending">Service paused</StateBadge> : <StateBadge tone={lapsed ? "muted" : "settled"}>{lapsed ? "Lapsed" : "Active"}</StateBadge>}
                          </span>
                        </li>
                      );
                    })}
                  </ul>
                )}
              </Panel>
              <Panel title="Delegate keys">
                {delegates.length === 0 ? (
                  <EmptyLine>No delegates. A delegate is a short-lived key the agent lets sign its charges.</EmptyLine>
                ) : (
                  <ul className="flex flex-col gap-2">
                    {delegates.map((delegate) => (
                      <li key={delegate.pubkey} className="flex flex-col gap-0.5 text-sm">
                        <span className="font-mono break-all">{delegate.pubkey}</span>
                        <span className="text-xs text-muted-foreground">until {new Date(delegate.expiry * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC</span>
                      </li>
                    ))}
                  </ul>
                )}
              </Panel>
              {props.isOwner ? (
                <Panel title="Stop it">
                  <p className="text-sm text-muted-foreground">
                    Revoking stops this agent for good; its later charges are refused. Freezing stops every agent you run until you unfreeze. Neither
                    moves money, and you can still dispute charges you did not expect.
                  </p>
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
                    <ActionButton variant="danger" onClick={props.onRevoke} disabledReason={agent.revoked ? "Already revoked." : undefined} testId="revoke-agent">
                      Revoke this agent
                    </ActionButton>
                    <ActionButton variant="outline" onClick={props.onFreeze}>
                      Freeze all my agents
                    </ActionButton>
                  </div>
                </Panel>
              ) : null}
            </>
          );
        })()
      )}
    </section>
  );
}

export async function loadAgentDetail(query: Query, book: string, agent: string, ownerAddress: string, readAllowance: (granter: string, grantee: string) => Promise<AgentDetail["allowance"]>, registry?: string) {
  const [info, auths, delegates] = await Promise.all([
    query<Book.AgentResponse>(book, { agent: { agent } }),
    query<Book.AuthorisationsResponse>(book, { authorisations: { agent, limit: 100 } }),
    query<Book.DelegatesResponse>(book, { delegates: { agent } }),
  ]);
  if (!info.ok) return info;
  if (!auths.ok) return auths;
  if (!delegates.ok) return delegates;
  const services = [...new Set(auths.value.authorisations.map((auth) => auth.service_id))];
  const [allowance, refunded, states] = await Promise.all([
    readAllowance(ownerAddress, agent),
    refundedCharges(query, book, info.value.agent),
    registry === undefined ? [] : Promise.all(services.map((serviceId) => query<Registry.ServiceResponse>(registry, { service: { service_id: serviceId } }))),
  ]);
  const paused = services.filter((_, index) => {
    const state = states[index];
    return state?.ok === true && state.value.service.paused;
  });
  return ok<AgentDetail>({ agent: info.value.agent, authorisations: auths.value.authorisations, delegates: delegates.value.delegates, allowance, paused, refunded });
}

/**
 * What was refunded of this agent's charges, by currency. A dispute names the
 * owner and the delivery, not the agent, so each refunded one is matched to its
 * delivery. A read that fails leaves the note out; the figures above it stand.
 */
export async function refundedCharges(query: Query, book: string, agent: Pick<Book.AgentInfo, "address" | "did">): Promise<Record<string, string>> {
  const disputes = await query<Book.DisputesResponse>(book, { disputes: { did: agent.did, limit: 100 } });
  if (!disputes.ok) return {};
  const amounts = await Promise.all(
    disputes.value.disputes
      .filter((dispute) => dispute.status === "refunded" || dispute.status === "split")
      .map(async (dispute) => {
        const at = await query<Book.DeliveriesResponse>(book, {
          deliveries: { did: agent.did, service_id: dispute.service_id, denom: dispute.denom, start_after: dispute.seq - 1, limit: 1 },
        });
        const delivery = at.ok ? at.value.deliveries.find((entry) => entry.seq === dispute.seq) : undefined;
        // A split (tab-book 0.6.0) gives the payer back all but the lower half.
        const back = dispute.status === "split" ? BigInt(dispute.amount) - BigInt(dispute.amount) / 2n : BigInt(dispute.amount);
        return delivery?.agent === agent.address ? { denom: dispute.denom, amount: back } : undefined;
      }),
  );
  const out: Record<string, string> = {};
  for (const entry of amounts) if (entry !== undefined) out[entry.denom] = (BigInt(out[entry.denom] ?? "0") + entry.amount).toString();
  return out;
}

/** The agent's caps with one raised by `refunded`: what `update_agent` is sent, every other cap as it is. */
export function restoredCaps(agent: Pick<Book.AgentInfo, "caps">, denom: string, refunded: string): Book.AgentCap[] {
  return agent.caps.map((cap) => ({ denom: cap.denom, max_spend: cap.denom === denom ? (BigInt(cap.max_spend) + BigInt(refunded)).toString() : cap.max_spend }));
}

export function AgentDetailScreen({ agent }: { agent: string }) {
  const app = useApp();
  const query = useQuery();
  if (!isMeAddress(agent)) {
    return (
      <section className="flex flex-col gap-6">
        <ScreenHeader eyebrow={app.networkName} title="Agent" />
        <Notice tone="danger" title="That is not an agent address">
          <span className="font-mono break-all">{agent}</span> is not an ME Network account address. An agent address starts with me1 and carries a valid checksum.
        </Notice>
      </section>
    );
  }
  return (
    <OwnerGate title="Agent" example="settle">
      {(gate) => <AgentDetailLoaded example={gate.example !== undefined} agent={agent} book={gate.book} owner={gate.address} did={gate.did} query={query} />}
    </OwnerGate>
  );
}

function AgentDetailLoaded({ example, agent, book, owner, did, query }: { example: boolean; agent: string; book: string; owner: string; did: string; query: Query }) {
  const app = useApp();
  const [detail, reload] = useRead(
    true,
    () =>
      loadAgentDetail(query, book, agent, owner, async (granter, grantee) => {
        const read = await feeAllowance(app.config, granter, grantee);
        return read.ok ? read.value : "unread";
      }, app.contracts["tab-registry"]),
    [agent, book, owner],
  );
  const isOwner = detail.state === "ready" && detail.value.agent.did === did;
  return (
    <AgentDetailView
      networkName={app.networkName}
      explorerUrl={app.explorerUrl}
      detail={detail}
      nowSeconds={app.heartbeat.latest === undefined ? undefined : Math.floor(app.heartbeat.latest.timeMs / 1000)}
      isOwner={isOwner}
      example={example}
      onRestoreCap={(denom, refunded) => {
        if (detail.state !== "ready") return;
        const caps = restoredCaps(detail.value.agent, denom, refunded);
        void app.sign({ type: "execute", kind: "tab-book", contract: book, msg: { update_agent: { agent, caps } }, funds: [], title: "Raise the cap by what was refunded" }).then(reload);
      }}
      onRetry={reload}
      onRevoke={() => void app.sign({ type: "execute", kind: "tab-book", contract: book, msg: { revoke_agent: { agent } }, funds: [], title: "Revoke this agent" }).then(reload)}
      onFreeze={() => void app.sign({ type: "execute", kind: "tab-book", contract: book, msg: { freeze: {} }, funds: [], title: "Freeze every agent" }).then(() => app.refreshIdentity())}
    />
  );
}

