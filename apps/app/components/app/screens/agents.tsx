"use client";

/**
 * Apps and agents: everything that may charge the person's tab, adding or
 * editing an agent, and one key's detail.
 *
 * On chain a website's approval, a plan and an agent are the same thing, a key
 * with a cap and an end. The list tells them apart by what their label and
 * their services say, and each can be stopped where it stands.
 *
 * Adding takes the agent's address and public key (pasted, or from a key
 * tool's JSON), a cap per currency, an expiry and, where the wallet can name a
 * fee granter, a gas sponsorship toggle that grants the agent a small fee
 * allowance from the owner right after it is added. The detail shows spending
 * against each cap, the services it authorised, its delegate keys, and the
 * two stops: revoke this agent, or freeze every agent at once.
 */

import { useEffect, useMemo, useState, type ReactNode } from "react";
import type { TabBookContractTypes as Book, TabRegistryContractTypes as Registry } from "@tabai/chain";
import { isMeAddress, MEC, ok, parseDisplayAmount, type MeAsset, type Result } from "@tabai/shared";

import { feeAllowance, searchTxs, type FeeAllowanceInfo } from "../../../src/chain/reads";
import { agentServicesOf, durationWords, MAX_AGENT_SERVICES, servicesUpdate } from "../../../src/screens/v2";
import { checkAgentForm, formServices, parsePastedKey, pubkeyBytes, signatureBytes, utcInputValue, verifyAgentConsent, type AgentForm, type ConsentCheck } from "../../../src/screens/agent-input";
import { accessEnd, accessOf, accessState, everyWords, MAX_LIVE_KEYS, type Access, type AccessState } from "../../../src/connect/approval";
import { listAgents, type Query } from "../../../src/screens/owner";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { chainNowSeconds, useApp, type Loadable } from "../app-state";
import { ActionButton, Address, Amount, amountText, EmptyLine, FactRow, Field, Loading, Notice, Panel, ReadError, ScreenHeader, StateBadge, utcText } from "../kit";
import { OwnerGate, useQuery } from "../owner-gate";
import { useRead } from "../use-read";
import { AgentFeesPanel, payFeesRequest, stopFeesRequest } from "./agent-fees";

/* ------------------------------------------------------------------ list */

/** One key on the person's list: the key, and for a live one of a website, what that website may charge with it. */
export interface AccessEntry {
  readonly agent: Book.AgentInfo;
  readonly authorisations?: readonly Book.AuthorisationInfo[];
}

const STATES: Record<AccessState, { readonly tone: "settled" | "danger" | "muted" | "pending"; readonly words: (access: Access) => string }> = {
  active: { tone: "settled", words: () => "Active" },
  revoked: { tone: "danger", words: ({ kind }) => (kind === "agent" ? "Revoked" : "Stopped") },
  expired: { tone: "muted", words: ({ kind }) => (kind === "agent" ? "Expired" : "Ended") },
  ended: { tone: "muted", words: () => "Ended by the website" },
  used: { tone: "pending", words: () => "Limit used up" },
};

export function AccessBadge({ entry, nowSeconds }: { readonly entry: AccessEntry; readonly nowSeconds: number | undefined }) {
  const state = STATES[accessState(entry.agent, nowSeconds, entry.authorisations)];
  return <StateBadge tone={state.tone}>{state.words(accessOf(entry.agent))}</StateBadge>;
}

/** What it is, in a line: an agent's address, or what a website may charge for. */
export function AccessLine({ agent }: { readonly agent: Book.AgentInfo }) {
  const { kind, plan } = accessOf(agent);
  if (kind === "agent") return <Address address={agent.address} />;
  return (
    <span className="text-sm text-muted-foreground">
      {plan === undefined ? (
        "Charges for what you use"
      ) : (
        <>
          Plan {plan.id}: <Amount base={plan.unitPrice} denom={plan.denom} /> every {everyWords(plan.every)}, {plan.payments === 1 ? "once" : `${plan.payments} times`}
        </>
      )}
    </span>
  );
}

function AccessCard({ entry, nowSeconds, onStop }: { readonly entry: AccessEntry; readonly nowSeconds: number | undefined; readonly onStop: ((agent: Book.AgentInfo) => void) | undefined }) {
  const { agent } = entry;
  const { title } = accessOf(agent);
  const state = accessState(agent, nowSeconds, entry.authorisations);
  const live = state !== "revoked" && state !== "expired";
  return (
    <li className="raised-panel flex flex-col gap-3 rounded-lg p-4" data-testid="access-card">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <a href={`/agents/${agent.address}`} className="inline-flex min-h-6 items-center text-sm font-semibold break-all text-foreground underline-offset-2 hover:underline">
            {title}
          </a>
          <AccessLine agent={agent} />
        </div>
        <AccessBadge entry={entry} nowSeconds={nowSeconds} />
      </div>
      <div className="flex items-end justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-0.5 text-sm text-muted-foreground">
          {agent.caps.map((cap) => (
            <p key={cap.denom}>
              Spent <Amount base={cap.spent} denom={cap.denom} /> of <Amount base={cap.max_spend} denom={cap.denom} />
            </p>
          ))}
          {live ? <p>Until {utcText(accessEnd(agent, nowSeconds))}</p> : null}
        </div>
        {state !== "revoked" && onStop !== undefined ? (
          <Button variant="outline" size="sm" onClick={() => onStop(agent)} aria-label={`Stop ${title}`} data-testid="access-stop">
            Stop
          </Button>
        ) : null}
      </div>
      {state === "ended" ? <p className="text-xs text-muted-foreground">It said it will charge nothing more. Stop it too, and it no longer can.</p> : null}
    </li>
  );
}

export function AgentsListView({ networkName, agents, nowSeconds, example = false, canApprove = false, onRetry, onStop }: { networkName: string; agents: Loadable<readonly AccessEntry[]>; nowSeconds: number | undefined; example?: boolean; canApprove?: boolean; onRetry: () => void; onStop?: (agent: Book.AgentInfo) => void }) {
  const lists = (entries: readonly AccessEntry[]) => {
    const over = ({ agent }: AccessEntry) => agent.revoked || (nowSeconds !== undefined && agent.expiry <= nowSeconds);
    const live = entries.filter((entry) => !over(entry));
    const website = ({ agent }: AccessEntry) => accessOf(agent).kind !== "agent";
    return { apps: live.filter(website), keys: live.filter((entry) => !website(entry)), past: entries.filter(over) };
  };
  const list = (entries: readonly AccessEntry[]) => (
    <ul className="grid gap-3 md:grid-cols-2">
      {entries.map((entry) => (
        <AccessCard key={entry.agent.address} entry={entry} nowSeconds={nowSeconds} onStop={onStop} />
      ))}
    </ul>
  );
  return (
    <section className="flex flex-col gap-6">
      <ScreenHeader
        eyebrow={networkName}
        title="Apps and agents"
        actions={
          example ? undefined : (
            <>
              {canApprove ? (
                <Button asChild variant="outline" size="sm">
                  <a href="/approve" className="no-underline" data-testid="enter-code-link">
                    Enter a code
                  </a>
                </Button>
              ) : null}
              <Button asChild variant="customTallPrimary" size="sm">
                <a href="/agents/new" className="no-underline" data-testid="add-agent-link">
                  Add an agent
                </a>
              </Button>
            </>
          )
        }
      >
        Everything you let charge your tab: websites and apps, plans you pay each period, and agents of your own. Each has the most it can ever charge and an end date, none of them holds your money, and you can stop any of them at once.
      </ScreenHeader>
      {agents.state === "idle" || agents.state === "loading" ? (
        <Loading what="your apps and agents" />
      ) : agents.state === "error" ? (
        <ReadError what="your apps and agents" message={agents.message} onRetry={onRetry} />
      ) : agents.value.length === 0 ? (
        <EmptyLine>Nothing can charge your tab yet. Press Pay with Tab on a website that offers it, or add the key your agent signs with.</EmptyLine>
      ) : (
        (() => {
          const { apps, keys, past } = lists(agents.value);
          return (
            <>
              {apps.length === 0 ? null : (
                <div className="flex flex-col gap-3">
                  <h2 className="font-host text-base font-semibold text-foreground">Websites and apps</h2>
                  {list(apps)}
                </div>
              )}
              {keys.length === 0 ? null : (
                <div className="flex flex-col gap-3">
                  <h2 className="font-host text-base font-semibold text-foreground">Agents</h2>
                  {list(keys)}
                </div>
              )}
              {apps.length + keys.length > 0 ? null : <EmptyLine>Nothing can charge your tab now.</EmptyLine>}
              {past.length === 0 ? null : (
                <details className="flex flex-col gap-3">
                  <summary className="min-h-11 cursor-pointer py-2 text-sm text-muted-foreground">
                    Over: {past.length} that can no longer charge you
                  </summary>
                  {past.every(({ agent }) => agent.revoked) ? null : <p className="text-xs text-muted-foreground">You can have {MAX_LIVE_KEYS} at a time, and one that has ended counts until you stop it.</p>}
                  {list(past)}
                </details>
              )}
            </>
          );
        })()
      )}
    </section>
  );
}

export function AgentsListScreen() {
  const app = useApp();
  const query = useQuery();
  return (
    <OwnerGate title="Apps and agents" example="settle">
      {(gate) => <AgentsListLoaded example={gate.example !== undefined} did={gate.did} book={gate.book} query={query} />}
    </OwnerGate>
  );
}

/** The person's keys, and for each live one of a website what it may charge, which says whether the website ended it. */
export async function loadAccess(query: Query, book: string, did: string, now: number | undefined): Promise<Result<readonly AccessEntry[]>> {
  const agents = await listAgents(query, book, did);
  if (!agents.ok) return agents;
  const entries: AccessEntry[] = [];
  // A few at a time: a person may have 64 of them.
  for (let from = 0; from < agents.value.length; from += 8) {
    entries.push(
      ...(await Promise.all(
        agents.value.slice(from, from + 8).map(async (agent) => {
          if (accessOf(agent).kind === "agent" || agent.revoked || (now !== undefined && agent.expiry <= now)) return { agent };
          const read = await query<Book.AuthorisationsResponse>(book, { authorisations: { agent: agent.address, limit: 100 } });
          return read.ok ? { agent, authorisations: read.value.authorisations } : { agent };
        }),
      )),
    );
  }
  return ok(entries);
}

function AgentsListLoaded({ example, did, book, query }: { example: boolean; did: string; book: string; query: Query }) {
  const app = useApp();
  const nowSeconds = chainNowSeconds(app.heartbeat);
  const [agents, reload] = useRead(true, () => loadAccess(query, book, did, nowSeconds), [did, book]);
  return (
    <AgentsListView
      networkName={app.networkName}
      agents={agents}
      nowSeconds={nowSeconds}
      example={example}
      canApprove={app.relayUrl !== undefined && app.features.agentServices}
      onRetry={reload}
      onStop={(agent) => void app.sign({ type: "execute", kind: "tab-book", contract: book, msg: { revoke_agent: { agent: agent.address } }, funds: [], title: `Stop ${accessOf(agent).title}` }).then(reload)}
    />
  );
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
  /** The book takes a service list for each agent (tab-book 0.6.0). */
  readonly agentServices?: boolean;
  /** The service this key is for, when it is a website's: its name and its service then stay as they are. */
  readonly website?: string | undefined;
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
      <ScreenHeader eyebrow={props.networkName} title={props.mode === "add" ? "Add an agent" : props.website === undefined ? "Edit agent" : `Edit ${props.website}`}>
        {props.website !== undefined
          ? "Change the most this app can ever charge you, and until when."
          : props.mode === "add"
          ? "Name the key your agent signs its charges with. It can spend only up to its caps, only until its expiry, and only with services it authorised. You never hold its key: paste what tab agent new prints."
          : props.agentServices === true
            ? "Change this agent's caps, expiry, name or the services it may use. Its key stays the same; a new key is a new agent."
            : "Change this agent's caps, expiry or name. Its key stays the same; a new key is a new agent."}
      </ScreenHeader>
      {props.done === undefined ? null : (
        <Notice tone="settled" title={props.done} action={<Button asChild variant="outline" size="sm"><a className="no-underline" href={`/agents/${form.address}`}>{props.website === undefined ? "Open the agent" : "Open the app"}</a></Button>} />
      )}
      <Panel title={props.website === undefined ? "The agent's key" : "The app's key"}>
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
        <Field id="agent-address" label={props.website === undefined ? "Agent address" : "Address"} error={err("address")}>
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
        {props.website === undefined ? (
          <Field id="agent-label" label="Name" error={err("label")} hint="What you call it in charges, such as research-bot.">
            <Input id="agent-label" value={form.label} onChange={(e) => set({ label: e.target.value })} placeholder="A name you will recognise" maxLength={64} />
          </Field>
        ) : null}
      </Panel>
      <Panel title="Limits">
        {props.assets.map((asset) => (
          <Field key={asset.denom} id={`cap-${asset.denom}`} label={`Spending cap in ${asset.symbol}`} error={err(`cap:${asset.denom}`)} hint={props.website === undefined ? `The most this agent can ever spend in ${asset.symbol}. Leave it empty and the agent cannot spend ${asset.symbol} at all.` : `The most it can ever charge in ${asset.symbol}, what it charged already included.`}>
            <Input id={`cap-${asset.denom}`} variant="numeric" inputMode="decimal" value={form.caps[asset.denom] ?? ""} onChange={(e) => set({ caps: { ...form.caps, [asset.denom]: e.target.value } })} placeholder="Cannot spend" />
          </Field>
        ))}
        <Field id="agent-expiry" label="Works until (UTC)" error={err("expiry")}>
          <Input id="agent-expiry" type="datetime-local" value={form.expiry} onChange={(e) => set({ expiry: e.target.value })} />
        </Field>
      </Panel>
      {props.agentServices === true && props.website === undefined ? (
        <Panel title="Services it may use">
          <fieldset className="flex flex-col gap-2" data-testid="agent-services-mode">
            <legend className="sr-only">Which services the agent may use</legend>
            {(
              [
                { mode: "any", title: "Any service", detail: "It may authorise any service it buys from, each with its own maximum." },
                { mode: "listed", title: "Only the services I list", detail: "It can authorise, and be billed by, only these. A stolen key could bill no other service." },
              ] as const
            ).map((option) => {
              const checked = (form.servicesMode ?? "any") === option.mode;
              return (
                <label
                  key={option.mode}
                  className={`flex cursor-pointer items-start gap-3 rounded-md border px-3 py-3 transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-accent/60 ${checked ? "border-accent bg-accent/5" : "border-border hover:border-accent/50"}`}
                >
                  <input type="radio" name="agent-services-mode" value={option.mode} checked={checked} onChange={() => set({ servicesMode: option.mode })} className="mt-1 size-4 shrink-0 accent-current" data-testid={`agent-services-${option.mode}`} />
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className="text-sm font-semibold text-foreground">{option.title}</span>
                    <span className="text-xs text-muted-foreground">{option.detail}</span>
                  </span>
                </label>
              );
            })}
          </fieldset>
          {form.servicesMode === "listed" ? (
            <Field id="agent-services" label="Service ids" error={err("services")} hint={`Up to ${MAX_AGENT_SERVICES}, separated by commas or new lines, such as tab.explain.`}>
              <textarea
                id="agent-services"
                rows={2}
                value={form.services ?? ""}
                onChange={(e) => set({ services: e.target.value })}
                className="w-full rounded-[2px] border border-border bg-background px-3 py-2 font-mono text-sm text-foreground"
                spellCheck={false}
                aria-invalid={err("services") === undefined ? undefined : true}
              />
            </Field>
          ) : null}
        </Panel>
      ) : null}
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
  if (accessOf(info.value.agent).kind === "plan") {
    return (
      <Notice tone="muted" title="A plan cannot be changed" action={<Button asChild variant="outline" size="sm"><a className="no-underline" href={`/agents/${agent}`}>Open the plan</a></Button>}>
        Its price and its payments are what you agreed to. You can stop it at any time.
      </Notice>
    );
  }
  return <AgentFormLoaded book={book} did={did} existing={info.value.agent} query={query} key={networkName} />;
}

function AgentFormLoaded({ book, did, existing }: { book: string; did: string; existing: Book.AgentInfo | undefined; query: Query }) {
  const app = useApp();
  // A website charges in one currency, so its other caps are not offered.
  const website = existing !== undefined && accessOf(existing).kind === "app" ? accessOf(existing).title : undefined;
  const assets = app.endpoints.network.assets.filter(({ denom }) => website === undefined || existing?.caps.some((cap) => cap.denom === denom) === true);
  const nowSeconds = app.heartbeat.latest === undefined ? Math.floor(Date.now() / 1000) : Math.floor(app.heartbeat.latest.timeMs / 1000);
  const [form, setForm] = useState<AgentForm>(() => ({
    address: existing?.address ?? "",
    pubkey: "",
    label: existing?.label ?? "",
    caps: Object.fromEntries((existing?.caps ?? []).map((cap) => [cap.denom, displayOf(cap.max_spend, cap.denom, assets)])),
    expiry: existing === undefined ? defaultExpiry(nowSeconds) : utcInputValue(existing.expiry),
    servicesMode: existing !== undefined && agentServicesOf(existing) !== undefined ? "listed" : "any",
    services: existing === undefined ? "" : (agentServicesOf(existing) ?? []).join(", "),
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
  // A service list goes only to a book that takes one; an older one refuses the field.
  const agentServices = app.features.agentServices;
  const check = useMemo(
    () => checkAgentForm(form, assets, nowSeconds, mode, consent, agentServices),
    [form, assets, nowSeconds, mode, consent, agentServices],
  );
  const signer = app.wallet.signer;
  const submit = async () => {
    setShowErrors(true);
    if (check.msg === undefined) return;
    setBusy(true);
    const add = check.msg.add_agent;
    const services = agentServices && existing !== undefined ? servicesUpdate(agentServicesOf(existing), formServices(form)) : undefined;
    const msg =
      mode === "add"
        ? check.msg
        : { update_agent: { agent: add.agent, caps: add.caps, expiry: add.expiry, label: add.label, ...(services === undefined ? {} : { services }) } };
    const outcome = await app.sign({ type: "execute", kind: "tab-book", contract: book, msg, funds: [], title: mode === "add" ? "Add an agent" : website === undefined ? "Save the agent" : `Change ${website}` });
    const landed = outcome.status?.phase === "final" || outcome.status?.phase === "included";
    if (landed && mode === "add" && sponsor && signer?.supports.feeGranter === true) {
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
    if (landed) setDone(mode === "add" ? "Agent added." : website === undefined ? "Agent saved." : "Saved.");
  };
  return (
    <AgentFormView
      mode={mode}
      networkName={app.networkName}
      assets={assets}
      form={form}
      errors={check.errors}
      showErrors={showErrors}
      sponsorSupported={signer?.supports.feeGranter === true}
      consent={consent}
      ownerDid={did}
      sponsor={sponsor}
      sponsorLimit={sponsorLimit}
      busy={busy}
      done={done}
      agentServices={agentServices}
      website={website}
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
  /** Base units refunded the way tab-book 0.6.0 refunds, by currency: taken off `spent` at the refund. */
  readonly givenBack?: Readonly<Record<string, string>>;
  /** The book's claim age: how long after a revocation a call made before it can still be billed. */
  readonly claimMaxAgeSecs?: number | undefined;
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
  /** Who pays its network fees, for its owner. */
  fees?: ReactNode;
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
          const { kind, title, plan } = accessOf(agent);
          const website = kind !== "agent";
          const state = accessState(agent, props.nowSeconds, authorisations);
          return (
            <>
              <ScreenHeader
                eyebrow={`${props.networkName} ${kind}`}
                title={title}
                actions={
                  // A plan's terms are what was agreed: it is stopped, never edited.
                  props.isOwner && props.example !== true && !agent.revoked && kind !== "plan" ? (
                    <Button asChild variant="outline" size="sm">
                      <a className="no-underline" href={`/agents/${agent.address}/edit`}>
                        Edit
                      </a>
                    </Button>
                  ) : undefined
                }
              >
                {website ? (
                  <p className="mb-1">
                    <AccessLine agent={agent} />
                  </p>
                ) : null}
                <Address address={agent.address} href={`${props.explorerUrl}/en-US/accountDetails/${agent.address}`} full />
              </ScreenHeader>
              {state === "ended" ? (
                <Notice tone="muted" title="Ended by the website">
                  It said it will charge nothing more. Stop it below too, and it no longer can.
                </Notice>
              ) : null}
              {agent.revoked ? (
                <Notice tone="danger" title={website ? "Stopped" : "Revoked"}>
                  {agent.revoked_at === null || agent.revoked_at === undefined ? (
                    `${website ? "You stopped this app" : "This agent was revoked"}. Revocation is final: its charges are refused from then on.`
                  ) : (
                    <>
                      {website ? "You stopped this app" : "This agent was revoked"} at <span className="whitespace-nowrap">{new Date(agent.revoked_at * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC</span>. Revocation is final:
                      nothing it signs from then on is accepted. A call it made before then can still be billed{" "}
                      {detail.value.claimMaxAgeSecs === undefined ? "for a few minutes" : `for up to ${durationWords(detail.value.claimMaxAgeSecs)}`} after it was made.
                    </>
                  )}
                </Notice>
              ) : null}
              <Panel title="Spent against its caps" aside={<AccessBadge entry={{ agent, authorisations }} nowSeconds={props.nowSeconds} />}>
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
                          const given = detail.value.givenBack?.[cap.denom];
                          if (given === undefined) return null;
                          return (
                            <p className="pt-1 text-xs text-muted-foreground" data-testid="refund-given-back">
                              <Amount base={given} denom={cap.denom} /> was refunded after a dispute and taken off what it has spent, so it may spend that again.
                            </p>
                          );
                        })()}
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
                  <FactRow label="Works until">{utcText(accessEnd(agent, props.nowSeconds))}</FactRow>
                  <FactRow label={website ? "Approved" : "Added"}>{utcText(agent.added_at)}</FactRow>
                  {plan === undefined ? null : <FactRow label="Payments">{plan.payments === 1 ? "One" : `${plan.payments}, then it ends`}</FactRow>}
                  <FactRow label="May use">
                    {(() => {
                      const allowed = agentServicesOf(agent);
                      return allowed === undefined ? (
                        "Any service"
                      ) : (
                        <span className="flex flex-wrap justify-end gap-x-2 gap-y-0.5" data-testid="agent-services">
                          {allowed.map((id) => (
                            <span key={id} className="font-mono">
                              {id}
                            </span>
                          ))}
                        </span>
                      );
                    })()}
                  </FactRow>
                  {website ? null : (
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
                  )}
                </dl>
              </Panel>
              <Panel title={website ? "What it may charge now" : "Services it authorised"}>
                {paused.length === 0 ? null : (
                  <p className="text-xs text-status-pending">
                    A paused service takes no new charges, and this agent cannot authorise it or prepay it until it is resumed.
                  </p>
                )}
                {authorisations.length === 0 ? (
                  <EmptyLine>{website ? "Nothing yet: the website has not finished setting itself up." : "None yet. An agent authorises each service it buys from, with its own maximum."}</EmptyLine>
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
              {website && delegates.length === 0 ? null : (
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
              )}
              {website ? null : props.fees}
              {props.isOwner ? (
                <Panel title="Stop it">
                  <p className="text-sm text-muted-foreground">
                    {website
                      ? "Stopping it is for good: its later charges are refused, and it can only charge you again if you approve it again."
                      : "Revoking stops this agent for good; its later charges are refused."}{" "}
                    Freezing stops every app and agent you have until you unfreeze. Neither moves money, and you can still dispute charges you did not
                    expect.
                  </p>
                  <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
                    <ActionButton variant="danger" onClick={props.onRevoke} disabledReason={agent.revoked ? `Already ${website ? "stopped" : "revoked"}.` : undefined} testId="revoke-agent">
                      {website ? "Stop it" : "Revoke this agent"}
                    </ActionButton>
                    <ActionButton variant="outline" onClick={props.onFreeze}>
                      {website ? "Freeze everything" : "Freeze all my agents"}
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

export async function loadAgentDetail(
  query: Query,
  book: string,
  agent: string,
  ownerAddress: string,
  readAllowance: (granter: string, grantee: string) => Promise<AgentDetail["allowance"]>,
  registry?: string,
  /** On tab-book 0.6.0: the refunds that lowered this agent's spending (see {@link refundedCharges}). */
  lowered?: () => Promise<Result<ReadonlySet<string>>>,
) {
  const [info, auths, delegates, config] = await Promise.all([
    query<Book.AgentResponse>(book, { agent: { agent } }),
    query<Book.AuthorisationsResponse>(book, { authorisations: { agent, limit: 100 } }),
    query<Book.DelegatesResponse>(book, { delegates: { agent } }),
    query<Pick<Book.ConfigResponse, "claim_max_age_secs">>(book, { config: {} }),
  ]);
  if (!info.ok) return info;
  if (!auths.ok) return auths;
  if (!delegates.ok) return delegates;
  const services = [...new Set(auths.value.authorisations.map((auth) => auth.service_id))];
  const [allowance, refunds, states] = await Promise.all([
    readAllowance(ownerAddress, agent),
    refundedCharges(query, book, info.value.agent, lowered),
    registry === undefined ? [] : Promise.all(services.map((serviceId) => query<Registry.ServiceResponse>(registry, { service: { service_id: serviceId } }))),
  ]);
  const paused = services.filter((_, index) => {
    const state = states[index];
    return state?.ok === true && state.value.service.paused;
  });
  return ok<AgentDetail>({
    agent: info.value.agent,
    authorisations: auths.value.authorisations,
    delegates: delegates.value.delegates,
    allowance,
    paused,
    refunded: refunds.counting,
    givenBack: refunds.givenBack,
    claimMaxAgeSecs: config.ok ? config.value.claim_max_age_secs : undefined,
  });
}

/** The book's version is unknown, so which refunds lowered spending is too. */
const unknownRefunds = async (): Promise<Result<ReadonlySet<string>>> => ({
  ok: false,
  error: { category: "UPSTREAM", code: "VERSION_UNKNOWN", message: "the tab book's version could not be read", retryable: true },
});

/** A refunded delivery's key in {@link refundedCharges}: service, denom and sequence number. */
export const refundKey = (serviceId: string, denom: string, seq: number): string => `${serviceId}|${denom}|${seq}`;

/**
 * The refunds of a tab-book 0.6.0 book that lowered `agent`'s spending: each
 * `tab_dispute_refunded` names the agent, so a refund without one was made
 * before the book's upgrade and still counts as spent.
 */
export async function loweredRefunds(search: typeof searchTxs, config: Parameters<typeof searchTxs>[0], book: string, agent: string): Promise<Result<ReadonlySet<string>>> {
  const found = await search(config, [`wasm-tab_dispute_refunded.agent='${agent}'`], 100);
  if (!found.ok) return found;
  const keys = new Set<string>();
  for (const tx of found.value) {
    for (const event of tx.events) {
      if (event.type !== "wasm-tab_dispute_refunded") continue;
      const attr = (key: string) => event.attributes.find((a) => a.key === key)?.value ?? "";
      if ((attr("_contract_address") !== "" && attr("_contract_address") !== book) || attr("agent") !== agent) continue;
      keys.add(refundKey(attr("service_id"), attr("denom"), Number(attr("seq"))));
    }
  }
  return ok(keys);
}

/** What was refunded of an agent's charges, by currency: what still counts as spent, and what the refund took off. */
export interface RefundedCharges {
  readonly counting: Record<string, string>;
  readonly givenBack: Record<string, string>;
}

/**
 * What was refunded of this agent's charges, by currency. A dispute names the
 * owner and the delivery, not the agent, so each refunded one is matched to its
 * delivery. Before tab-book 0.6.0 a refund leaves the agent's spending as it
 * was, so every one still counts as spent; from 0.6.0 a refund lowers it, and
 * `lowered` names the refunds that did. A read that fails leaves the note out;
 * the figures above it stand.
 */
export async function refundedCharges(query: Query, book: string, agent: Pick<Book.AgentInfo, "address" | "did">, lowered?: () => Promise<Result<ReadonlySet<string>>>): Promise<RefundedCharges> {
  const none: RefundedCharges = { counting: {}, givenBack: {} };
  const [disputes, taken] = await Promise.all([query<Book.DisputesResponse>(book, { disputes: { did: agent.did, limit: 100 } }), lowered === undefined ? undefined : lowered()]);
  if (!disputes.ok) return none;
  if (taken !== undefined && !taken.ok) return none;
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
        const given = taken?.value.has(refundKey(dispute.service_id, dispute.denom, dispute.seq)) === true;
        return delivery?.agent === agent.address ? { denom: dispute.denom, amount: back, given } : undefined;
      }),
  );
  const out: RefundedCharges = { counting: {}, givenBack: {} };
  for (const entry of amounts) {
    if (entry === undefined) continue;
    const into = entry.given ? out.givenBack : out.counting;
    into[entry.denom] = (BigInt(into[entry.denom] ?? "0") + entry.amount).toString();
  }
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
  // The refund note depends on the book's version, so the read waits for it.
  const [detail, reload] = useRead(
    app.versions.state === "ready",
    () =>
      loadAgentDetail(
        query,
        book,
        agent,
        owner,
        async (granter, grantee) => {
          const read = await feeAllowance(app.config, granter, grantee);
          return read.ok ? read.value : "unread";
        },
        app.contracts["tab-registry"],
        // A tab-book 0.6.0 refund lowers the agent's spending and says so in an event; one from before does neither.
        // While the book's version is unknown, nothing is said about refunds rather than a guess either way.
        !app.features.bookKnown ? unknownRefunds : app.features.refundLowersSpent ? () => loweredRefunds(searchTxs, app.config, book, agent) : undefined,
      ),
    [agent, book, owner, app.features.bookKnown, app.features.refundLowersSpent],
  );
  const isOwner = detail.state === "ready" && detail.value.agent.did === did;
  const now = chainNowSeconds(app.heartbeat) ?? Math.floor(Date.now() / 1000);
  return (
    <AgentDetailView
      networkName={app.networkName}
      explorerUrl={app.explorerUrl}
      detail={detail}
      nowSeconds={app.heartbeat.latest === undefined ? undefined : Math.floor(app.heartbeat.latest.timeMs / 1000)}
      isOwner={isOwner}
      example={example}
      fees={
        detail.state === "ready" && isOwner && !example ? (
          <AgentFeesPanel
            agent={agent}
            owner={owner}
            allowance={detail.value.allowance}
            until={detail.value.agent.expiry}
            over={detail.value.agent.revoked || detail.value.agent.expiry <= now}
            canSign={app.wallet.signer?.supports.feeGranter === true}
            onPay={() => void app.sign(payFeesRequest(agent, detail.value.agent.label, detail.value.agent.expiry, now)).then(reload)}
            onStop={() => void app.sign(stopFeesRequest(agent, detail.value.agent.label)).then(reload)}
            onRetry={reload}
          />
        ) : undefined
      }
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

