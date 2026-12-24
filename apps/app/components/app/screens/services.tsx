"use client";

/**
 * Services: browse the registry, register a service, and one service's page:
 * its price list with changes waiting out the timelock, its Bond (and, for
 * its owner, taking the Bond back: a request, the notice counting down, the
 * withdrawal), its dispute inbox and how many disputes it has lost.
 */

import { useMemo, useState, type ReactNode } from "react";
import type { TabBondContractTypes as Bond, TabBookContractTypes as Book, TabRegistryContractTypes as Registry } from "@tabai/chain";
import { sha256Hex } from "@trytabai/explain";
import { formatBaseUnits, isMeAddress, isServiceId, isToolName, ok, parseDisplayAmount, type MeAsset, type Result } from "@tabai/shared";

import type { MeChainConfig } from "@tabai/chain";
import type { NetworkKey } from "../../../src/config/contracts";

import { searchTxs } from "../../../src/chain/reads";
import { readWithFallback, type ReadSource } from "../../../src/indexer/client";
import { bondExit, changeWindow, checkWithdrawRequest, counterpartyBlocked, durationWords, loadCounterpartyFacts } from "../../../src/screens/service-rules";
import { creditCountsUntil, splitCountOf } from "../../../src/screens/v2";
import { CoverClaimsPanel, CoverPoolPanel } from "./cover";
import { loadDirectory, type DirectoryEntry } from "../../../src/screens/service-directory";
import { ServiceChangesPanel, type ServiceChangesProps } from "./service-changes";
import { ServiceFinancing } from "./vault";
import { DISPUTE_LABEL, disputeActive, foldResolved, type Query } from "../../../src/screens/owner";
import { assetUnitFor } from "../../custom-ui/format";
import { TierBadge } from "../../custom-ui/tier-badge";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { useApp, type Loadable } from "../app-state";
import { ActionButton, Address, Amount, amountText, EmptyLine, FactRow, Field, Loading, NotDeployed, Notice, Panel, ReadError, ScreenHeader, SourceLine, StateBadge } from "../kit";
import { gateOf, useQuery } from "../owner-gate";
import { useRead } from "../use-read";

const fmt = (seconds: number) => `${new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;

export function windowWords(seconds: number): string {
  if (seconds % 86_400 === 0) return `${seconds / 86_400} day${seconds === 86_400 ? "" : "s"}`;
  if (seconds % 3_600 === 0) return `${seconds / 3_600} hour${seconds === 3_600 ? "" : "s"}`;
  if (seconds % 60 === 0) return `${seconds / 60} minute${seconds === 60 ? "" : "s"}`;
  return `${seconds} second${seconds === 1 ? "" : "s"}`;
}

/* ------------------------------------------------------------------ browse */

export async function listServices(query: Query, registry: string): Promise<Result<Registry.ServiceInfo[]>> {
  const out: Registry.ServiceInfo[] = [];
  let after: string | undefined;
  for (;;) {
    const page = await query<Registry.ServicesResponse>(registry, { services: { limit: 30, ...(after === undefined ? {} : { start_after: after }) } });
    if (!page.ok) return page;
    out.push(...page.value.services);
    const last = page.value.services.at(-1);
    if (page.value.services.length < 30 || last === undefined || out.length >= 300) return ok(out);
    after = last.service_id;
  }
}

export function ServicesView({
  networkName,
  services,
  onRetry,
  vault = false,
  directory = new Map(),
  directoryLoading = false,
  cover,
}: {
  networkName: string;
  services: Loadable<readonly Registry.ServiceInfo[]> | "not-deployed";
  onRetry: () => void;
  /** Whether Tab Vault (phase two) is deployed on this network. */
  vault?: boolean;
  /** What services say about themselves, from the service directory; empty shows only what the chain says. */
  directory?: ReadonlyMap<string, DirectoryEntry>;
  /** The directory is still being read: each card keeps the room its words will take. */
  directoryLoading?: boolean;
  /** The cover pool's panel, on a book that has one (tab-book 0.6.0). */
  cover?: ReactNode;
}) {
  return (
    <section className="flex flex-col gap-6">
      <ScreenHeader
        eyebrow={networkName}
        title="Services"
        actions={
          <Button asChild variant="customTallPrimary" size="sm">
            <a href="/services/new" className="no-underline">
              Register a service
            </a>
          </Button>
        }
      >
        Any API, MCP server or AI service bills agents per call after it delivers, at a price fixed on chain. Every service has a verified person behind
        it, and price changes wait out a public timelock.
      </ScreenHeader>
      {services === "not-deployed" ? (
        <NotDeployed contract="the service registry" network={networkName} />
      ) : services.state === "idle" || services.state === "loading" ? (
        <Loading what="the registry" />
      ) : services.state === "error" ? (
        <ReadError what="the registry" message={services.message} onRetry={onRetry} />
      ) : services.value.length === 0 ? (
        <EmptyLine>No service is registered on {networkName} yet.</EmptyLine>
      ) : (
        <ul className="grid gap-3 md:grid-cols-2">
          {/* Live services first; a paused one stays listed (its tabs still settle) after them. */}
          {[...services.value].sort((a, b) => Number(a.paused) - Number(b.paused)).map((service) => (
            <li key={service.service_id}>
              <a href={`/services/${encodeURIComponent(service.service_id)}`} className="raised-panel flex h-full flex-col gap-3 rounded-lg p-4 no-underline hover:border-accent/60">
                {/* The badges move under a long id rather than break it mid-word. */}
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <span className="min-w-0 font-mono text-sm font-semibold break-words text-foreground">{service.service_id}</span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    {service.paused ? <StateBadge tone="pending">Paused</StateBadge> : null}
                    <TierBadge tier={service.tier} />
                  </span>
                </div>
                {directory.get(service.service_id)?.name ? (
                  <div className="flex flex-col gap-1">
                    <span className="text-sm font-semibold text-foreground">{directory.get(service.service_id)?.name}</span>
                    {directory.get(service.service_id)?.description ? <p className="line-clamp-3 text-sm text-muted-foreground">{directory.get(service.service_id)?.description}</p> : null}
                  </div>
                ) : directoryLoading ? (
                  <span aria-hidden="true" className="flex flex-col gap-2 py-1">
                    <span className="h-4 w-2/5 animate-pulse rounded bg-muted" />
                    <span className="h-14 animate-pulse rounded bg-muted" />
                  </span>
                ) : null}
                <p className="text-sm text-muted-foreground">
                  Settle within {windowWords(service.settlement_window_secs)}; disputes within {windowWords(service.dispute_window_secs)}.
                </p>
                <p className="text-xs text-muted-foreground">Accepts {service.collections.map((c) => assetUnitFor(c.denom).symbol).join(" and ") || "nothing yet"}</p>
              </a>
            </li>
          ))}
        </ul>
      )}
      {cover ?? null}
      {vault ? (
        <p className="text-sm text-muted-foreground" data-testid="vault-link">
          Curated services can be paid now for signed, undisputed and unsettled deliveries through{" "}
          <a href="/vault" className="text-accent underline-offset-2 hover:underline">
            Tab Vault
          </a>{" "}
          (phase two, testnet only).
        </p>
      ) : null}
    </section>
  );
}

export function ServicesScreen() {
  const app = useApp();
  const query = useQuery();
  const registry = app.contracts["tab-registry"];
  const [services, reload] = useRead(registry !== undefined, () => listServices(query, registry ?? ""), [registry]);
  const directory = useDirectory(app.network);
  return (
    <ServicesView
      networkName={app.networkName}
      services={registry === undefined ? "not-deployed" : services}
      onRetry={reload}
      directory={directory.entries}
      directoryLoading={directory.loading}
      vault={app.contracts["tab-vault"] !== undefined}
      cover={<CoverPoolPanel />}
    />
  );
}

/** The service directory for `network`, loaded once per network; empty until it answers, or when it cannot be read. */
function useDirectory(network: "testnet" | "mainnet"): { readonly entries: ReadonlyMap<string, DirectoryEntry>; readonly loading: boolean } {
  const [directory] = useRead(true, async () => ok(await loadDirectory(network)), [network]);
  return { entries: directory.state === "ready" ? directory.value : new Map(), loading: directory.state === "idle" || directory.state === "loading" };
}

/* ------------------------------------------------------------------ register */

export interface ServiceForm {
  readonly serviceId: string;
  readonly operator: string;
  readonly collections: Readonly<Record<string, string>>;
  readonly prices: readonly { tool: string; denom: string; price: string }[];
  readonly settlementMinutes: string;
  readonly disputeMinutes: string;
}

/** The book's lowest windows (its config's `min_settlement_window_secs` and `min_dispute_window_secs`). */
export interface WindowFloors {
  readonly settlement?: number | undefined;
  readonly dispute?: number | undefined;
  /** The registry's longest settlement window (its config's `max_settlement_window_secs`). */
  readonly maxSettlement?: number | undefined;
}

export function checkServiceForm(form: ServiceForm, assets: readonly MeAsset[], floors: WindowFloors = {}) {
  const errors: Record<string, string> = {};
  if (!isServiceId(form.serviceId.trim())) errors["serviceId"] = "Use 3 to 64 lower-case letters, digits, dots, underscores or dashes.";
  if (!isMeAddress(form.operator.trim())) errors["operator"] = "The operator is the me1 address that records deliveries.";
  const collections: { denom: string; address: string }[] = [];
  for (const asset of assets) {
    const address = (form.collections[asset.denom] ?? "").trim();
    if (address === "") continue;
    if (!isMeAddress(address)) errors[`collection:${asset.denom}`] = "Not a valid me1 address.";
    else collections.push({ denom: asset.denom, address });
  }
  if (collections.length === 0) errors[`collection:${assets[0]?.denom ?? "umec"}`] = "Name where settled money goes in at least one currency.";
  const prices: { tool: string; denom: string; unit_price: string }[] = [];
  form.prices.forEach((row, index) => {
    const asset = assets.find((a) => a.denom === row.denom);
    if (!isToolName(row.tool.trim())) errors[`price:${index}`] = "A tool name is 1 to 64 lower-case letters, digits, dots, underscores or dashes.";
    else if (asset === undefined) errors[`price:${index}`] = "Pick a currency this network settles in.";
    else {
      const base = parseDisplayAmount(row.price, asset.decimals);
      if (base === undefined || base === 0n) errors[`price:${index}`] = `Type a price above zero in ${asset.symbol}.`;
      else if (!collections.some((c) => c.denom === row.denom)) errors[`price:${index}`] = `Add a ${asset.symbol} collection address to price in ${asset.symbol}.`;
      else prices.push({ tool: row.tool.trim(), denom: row.denom, unit_price: base.toString() });
    }
  });
  if (form.prices.length === 0) errors["prices"] = "Price at least one tool.";
  const settlement = Number(form.settlementMinutes) * 60;
  const dispute = Number(form.disputeMinutes) * 60;
  if (!Number.isSafeInteger(settlement) || settlement <= 0) errors["settlement"] = "Whole minutes above zero.";
  if (!Number.isSafeInteger(dispute) || dispute <= 0) errors["dispute"] = "Whole minutes above zero.";
  else if (dispute > settlement) errors["dispute"] = "The dispute window cannot be longer than the settlement window.";
  if (errors["settlement"] === undefined && floors.settlement !== undefined && settlement < floors.settlement) errors["settlement"] = `At least ${windowWords(floors.settlement)}.`;
  if (errors["settlement"] === undefined && floors.maxSettlement !== undefined && settlement > floors.maxSettlement) errors["settlement"] = `At most ${windowWords(floors.maxSettlement)}.`;
  if (errors["dispute"] === undefined && floors.dispute !== undefined && dispute < floors.dispute) errors["dispute"] = `At least ${windowWords(floors.dispute)}.`;
  if (Object.keys(errors).length > 0) return { errors, msg: undefined };
  return {
    errors,
    msg: {
      register_service: {
        service_id: form.serviceId.trim(),
        operator: form.operator.trim(),
        collections,
        prices,
        settlement_window_secs: settlement,
        dispute_window_secs: dispute,
      },
    },
  };
}

/**
 * A registration pasted as JSON (the `register_service` message, with or
 * without its outer key, as `deploy/mainnet.mjs` and the docs print it) turned
 * into the form, so nobody retypes addresses and prices on a phone. Every
 * field still goes through `checkServiceForm`, and the sign sheet explains the
 * exact message before anything is signed.
 */
export function serviceFormFromPaste(text: string, assets: readonly MeAsset[]): Result<ServiceForm> {
  const refuse = (message: string): Result<ServiceForm> => ({ ok: false, error: { category: "VALIDATION", code: "PASTE_UNREADABLE", message, retryable: false } });
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return refuse("This is not a registration: paste the whole block, from the first { to the last }.");
  }
  const outer = value as { register_service?: unknown };
  const r = (typeof outer === "object" && outer !== null && "register_service" in outer ? outer.register_service : value) as {
    service_id?: unknown;
    operator?: unknown;
    collections?: unknown;
    prices?: unknown;
    settlement_window_secs?: unknown;
    dispute_window_secs?: unknown;
  };
  if (typeof r !== "object" || r === null || typeof r.service_id !== "string" || typeof r.operator !== "string") return refuse("This block has no service id and operator.");
  if (!Array.isArray(r.collections) || !Array.isArray(r.prices)) return refuse("This block has no collections and prices.");
  if (typeof r.settlement_window_secs !== "number" || typeof r.dispute_window_secs !== "number" || r.settlement_window_secs % 60 !== 0 || r.dispute_window_secs % 60 !== 0) {
    return refuse("Its windows must be whole minutes, in seconds.");
  }
  const collections: Record<string, string> = {};
  for (const c of r.collections as { denom?: unknown; address?: unknown }[]) {
    if (typeof c?.denom !== "string" || typeof c.address !== "string") return refuse("A collection needs a currency and an address.");
    if (!assets.some((a) => a.denom === c.denom)) return refuse(`This network does not settle in ${c.denom}.`);
    collections[c.denom] = c.address;
  }
  const prices: { tool: string; denom: string; price: string }[] = [];
  for (const p of r.prices as { tool?: unknown; denom?: unknown; unit_price?: unknown }[]) {
    const asset = assets.find((a) => a.denom === p?.denom);
    if (typeof p?.tool !== "string" || asset === undefined || typeof p.unit_price !== "string" || !/^\d+$/.test(p.unit_price)) return refuse("A price needs a tool, a currency of this network and a whole number of base units.");
    prices.push({ tool: p.tool, denom: asset.denom, price: formatBaseUnits(BigInt(p.unit_price), asset.decimals) });
  }
  return ok({
    serviceId: r.service_id,
    operator: r.operator,
    collections,
    prices,
    settlementMinutes: String(r.settlement_window_secs / 60),
    disputeMinutes: String(r.dispute_window_secs / 60),
  });
}

/** The optional paste box above the form: a valid block fills every field below; anything else says why. */
function PasteRegistration({ assets, onForm }: { assets: readonly MeAsset[]; onForm: (form: ServiceForm) => void }) {
  const [state, setState] = useState<{ text: string; message: string | undefined; filled: boolean }>({ text: "", message: undefined, filled: false });
  return (
    <Field
      id="paste-registration"
      label="Paste a registration (optional)"
      hint={state.filled ? undefined : "If you were given the service's registration as a block of text, paste it here to fill every field below."}
      error={state.message}
    >
      <textarea
        id="paste-registration"
        rows={3}
        value={state.text}
        onChange={(event) => {
          const text = event.target.value;
          if (text.trim() === "") return setState({ text, message: undefined, filled: false });
          const parsed = serviceFormFromPaste(text, assets);
          if (parsed.ok) onForm(parsed.value);
          setState({ text, message: parsed.ok ? undefined : parsed.error.message, filled: parsed.ok });
        }}
        className="w-full rounded-[2px] border border-border bg-background px-3 py-2 font-mono text-xs"
        spellCheck={false}
        autoComplete="off"
        data-testid="paste-registration"
      />
      {state.filled ? (
        <span className="text-sm text-status-settled" data-testid="paste-filled">
          Filled from the registration: check each field below, then review it before you sign.
        </span>
      ) : null}
    </Field>
  );
}

export function RegisterServiceView(props: {
  networkName: string;
  assets: readonly MeAsset[];
  form: ServiceForm;
  errors: Record<string, string>;
  showErrors: boolean;
  maxWindow: number | undefined;
  registryDeployed: boolean;
  connected: boolean;
  done: boolean;
  onChange: (form: ServiceForm) => void;
  onSubmit: () => void;
}) {
  const { form } = props;
  const err = (key: string) => (props.showErrors ? props.errors[key] : undefined);
  const set = (patch: Partial<ServiceForm>) => props.onChange({ ...form, ...patch });
  return (
    <section className="flex flex-col gap-6">
      <ScreenHeader eyebrow={props.networkName} title="Register a service">
        You register from an address with an active ME ID, so every service has a verified person behind it. Later changes to prices, collections,
        windows or the operator are queued in public and apply only after a timelock.
      </ScreenHeader>
      {!props.registryDeployed ? <NotDeployed contract="the service registry" network={props.networkName} /> : null}
      {props.done ? <Notice tone="settled" title="Service registered">Post a Bond on its page so the people who use it can draw on credit.</Notice> : null}
      <Panel title="The service">
        <PasteRegistration assets={props.assets} onForm={props.onChange} />
        <Field id="service-id" label="Service id" error={err("serviceId")} hint="Shown to everyone who pays you, such as tab.watch.">
          <Input id="service-id" variant="mono" value={form.serviceId} onChange={(e) => set({ serviceId: e.target.value.toLowerCase() })} placeholder="Lower-case id" autoComplete="off" />
        </Field>
        <Field id="operator" label="Operator address" error={err("operator")} hint="The key your gateway records deliveries with. It may be a separate bot key.">
          <Input id="operator" variant="mono" value={form.operator} onChange={(e) => set({ operator: e.target.value })} placeholder="me1..." autoComplete="off" />
        </Field>
        {props.assets.map((asset) => (
          <Field key={asset.denom} id={`collection-${asset.denom}`} label={`Where ${asset.symbol} payments go`} error={err(`collection:${asset.denom}`)} hint={`Leave empty to not accept ${asset.symbol}.`}>
            <Input id={`collection-${asset.denom}`} variant="mono" value={form.collections[asset.denom] ?? ""} onChange={(e) => set({ collections: { ...form.collections, [asset.denom]: e.target.value } })} placeholder="me1..." autoComplete="off" />
          </Field>
        ))}
      </Panel>
      <Panel title="Price list" aside={<Button variant="outline" size="sm" onClick={() => set({ prices: [...form.prices, { tool: "", denom: props.assets[0]?.denom ?? "umec", price: "" }] })}>Add a tool</Button>}>
        {err("prices") === undefined ? null : <p className="text-xs text-status-danger">{err("prices")}</p>}
        {form.prices.map((row, index) => (
          <div key={index} className="grid gap-2 sm:grid-cols-[1fr_8rem_8rem_auto] sm:items-end">
            <Field id={`tool-${index}`} label="Tool" error={err(`price:${index}`)}>
              <Input id={`tool-${index}`} variant="mono" value={row.tool} onChange={(e) => set({ prices: form.prices.map((r, i) => (i === index ? { ...r, tool: e.target.value.toLowerCase() } : r)) })} placeholder="Tool name" />
            </Field>
            <Field id={`price-${index}`} label="Price per call">
              <Input id={`price-${index}`} variant="numeric" inputMode="decimal" value={row.price} onChange={(e) => set({ prices: form.prices.map((r, i) => (i === index ? { ...r, price: e.target.value } : r)) })} placeholder="Price" />
            </Field>
            <Field id={`denom-${index}`} label="Currency">
              <select id={`denom-${index}`} value={row.denom} onChange={(e) => set({ prices: form.prices.map((r, i) => (i === index ? { ...r, denom: e.target.value } : r)) })} className="h-9 rounded-[2px] border border-border bg-background px-2 text-sm">
                {props.assets.map((asset) => (
                  <option key={asset.denom} value={asset.denom}>
                    {asset.symbol}
                  </option>
                ))}
              </select>
            </Field>
            <Button variant="ghost" size="sm" onClick={() => set({ prices: form.prices.filter((_, i) => i !== index) })} aria-label={`Remove tool ${index + 1}`}>
              Remove
            </Button>
          </div>
        ))}
      </Panel>
      <Panel title="Windows">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field id="settlement" label="Settlement window (minutes)" error={err("settlement")} hint={props.maxWindow === undefined ? "How long a person has to settle each delivery." : `At most ${windowWords(props.maxWindow)}.`}>
            <Input id="settlement" variant="numeric" inputMode="numeric" value={form.settlementMinutes} onChange={(e) => set({ settlementMinutes: e.target.value })} />
          </Field>
          <Field id="dispute" label="Dispute window (minutes)" error={err("dispute")} hint="How long after a delivery its owner may dispute it.">
            <Input id="dispute" variant="numeric" inputMode="numeric" value={form.disputeMinutes} onChange={(e) => set({ disputeMinutes: e.target.value })} />
          </Field>
        </div>
      </Panel>
      <ActionButton onClick={props.onSubmit} disabledReason={!props.registryDeployed ? `The service registry is not deployed on ${props.networkName}.` : !props.connected ? "Connect a wallet first." : undefined}>
        Review and register
      </ActionButton>
    </section>
  );
}

/**
 * The windows a new service starts with, in minutes, inside each network's
 * bounds: on mainnet the windows Tab's own services register
 * (`service_settlement_window_secs` and `service_dispute_window_secs` in
 * deploy/lib/params.mjs, 48 hours each, between the book's 6-hour floor and the
 * registry's 3-day ceiling); on testnet its longest settlement window (300 s)
 * and shortest dispute window (240 s).
 */
const DEFAULT_WINDOW_MINUTES: Readonly<Record<NetworkKey, { settlement: number; dispute: number }>> = {
  mainnet: { settlement: (48 * 3_600) / 60, dispute: (48 * 3_600) / 60 },
  testnet: { settlement: 300 / 60, dispute: 240 / 60 },
};

/** An empty registration for `network`, operated and collected by `me`, with windows the network accepts. */
export function newServiceForm(network: NetworkKey, me: string): ServiceForm {
  const windows = DEFAULT_WINDOW_MINUTES[network];
  return { serviceId: "", operator: me, collections: { umec: me }, prices: [{ tool: "", denom: "umec", price: "" }], settlementMinutes: String(windows.settlement), disputeMinutes: String(windows.dispute) };
}

export function RegisterServiceScreen() {
  const app = useApp();
  // A network switch starts the form again with that network's windows.
  return <RegisterServiceForm key={app.network} />;
}

function RegisterServiceForm() {
  const app = useApp();
  const query = useQuery();
  const registry = app.contracts["tab-registry"];
  const assets = app.endpoints.network.assets;
  const me = app.wallet.address ?? "";
  const [form, setForm] = useState<ServiceForm>(() => newServiceForm(app.network, me));
  const [showErrors, setShowErrors] = useState(false);
  const [done, setDone] = useState(false);
  const [config] = useRead(registry !== undefined, () => query<Registry.ConfigResponse>(registry ?? "", { config: {} }), [registry]);
  const book = app.contracts["tab-book"];
  const [bookConfig] = useRead(book !== undefined, () => query<Book.ConfigResponse>(book ?? "", { config: {} }), [book]);
  const floors: WindowFloors = {
    ...(bookConfig.state === "ready" ? { settlement: bookConfig.value.min_settlement_window_secs, dispute: bookConfig.value.min_dispute_window_secs } : {}),
    ...(config.state === "ready" ? { maxSettlement: config.value.max_settlement_window_secs } : {}),
  };
  const check = useMemo(() => checkServiceForm(form, assets, floors), [form, assets, floors.settlement, floors.dispute, floors.maxSettlement]);
  return (
    <RegisterServiceView
      networkName={app.networkName}
      assets={assets}
      form={form}
      errors={check.errors}
      showErrors={showErrors}
      maxWindow={config.state === "ready" ? config.value.max_settlement_window_secs : undefined}
      registryDeployed={registry !== undefined}
      connected={app.wallet.status === "connected"}
      done={done}
      onChange={setForm}
      onSubmit={() => {
        setShowErrors(true);
        if (check.msg === undefined || registry === undefined) return;
        void app.sign({ type: "execute", kind: "tab-registry", contract: registry, msg: check.msg, funds: [], title: "Register a service" }).then((outcome) => {
          if (outcome.status?.phase === "final" || outcome.status?.phase === "included") setDone(true);
        });
      }}
    />
  );
}

/* ------------------------------------------------------------------ one service */

export interface InboxItem {
  readonly dispute: Book.DisputeInfo;
}

export interface ServiceDetail {
  readonly service: Registry.ServiceInfo;
  readonly prices: readonly Registry.Price[];
  readonly pending: readonly Registry.PendingChange[];
  readonly ledger: Bond.LedgerResponse | null;
  readonly stats: Book.ServiceStatsResponse | null;
  /** The disputes against this service and where they were read from; `null` without a tab book. */
  readonly inbox: { readonly disputes: readonly Book.DisputeInfo[]; readonly source: ReadSource } | { readonly error: string } | null;
}

export function changeWords(change: Registry.Change, amount: (base: string, denom: string) => string): string {
  if ("set_prices" in change) return `New prices: ${change.set_prices.prices.map((p) => (p.unit_price === null || p.unit_price === undefined ? `${p.tool} removed` : `${p.tool} at ${amount(p.unit_price, p.denom)}`)).join(", ")}`;
  if ("set_collections" in change) return `New collection addresses for ${change.set_collections.collections.map((c) => assetUnitFor(c.denom).symbol).join(" and ")}`;
  if ("set_windows" in change) return `New windows: settle within ${windowWords(change.set_windows.settlement_window_secs)}, dispute within ${windowWords(change.set_windows.dispute_window_secs)}`;
  if ("set_operator" in change) return `New operator ${change.set_operator.operator}`;
  if ("set_tier" in change) return `Curation tier becomes ${change.set_tier.tier}`;
  return "A change to the registry's own settings";
}

/** How a service's disputes ended; a split count only from a book that splits (tab-book 0.6.0). */
export function disputeCountWords(stats: Pick<Book.ServiceStatsResponse, "lost_disputes" | "upheld_disputes" | "open_disputes"> & { readonly split_disputes?: number | null }): string {
  const split = splitCountOf(stats);
  return `${stats.lost_disputes} refunded, ${stats.upheld_disputes} paid to the service, ${split === undefined ? "" : `${split} split, `}${stats.open_disputes} open`;
}

/**
 * What happens to an escalated dispute in a service's inbox if curation does
 * not rule in time: the owner is refunded on tab-book 0.5.0; from 0.6.0 the
 * escrow is split, except on a delivery a lender financed, which is refunded.
 * Where the inbox cannot tell whether a lender financed it, it says both.
 */
export function escalatedWords(dispute: Pick<Book.DisputeInfo, "financed">, silence: "refund" | "split", financedKnown: boolean): string {
  if (silence === "refund" || dispute.financed === true) return "If it does not, the owner is refunded.";
  return financedKnown
    ? "If it does not, the escrow is split in half between the owner and this service."
    : "If it does not, the escrow is split in half between the owner and this service, or refunded to the owner if a lender financed the delivery.";
}

/* ------------------------------------------------------------------ the Bond on its way out */

export interface BondExitProps {
  /** tab-bond's withdrawal notice, once read. */
  readonly noticeSecs: number | undefined;
  /** tab-bond 0.4.0's credit grace: how long a request keeps counting toward credit; absent before 0.4.0. */
  readonly creditGraceSecs?: number | undefined;
  readonly onRequest: (msg: { request_withdraw: { service_id: string; denom: string; amount: string } }) => void;
  readonly onCancel: (denom: string) => void;
  readonly onWithdraw: (denom: string) => void;
}

/** One denom's Bond: what is free, what has left, and a withdrawal under notice with its countdown. */
function BondPositionRow({ position, nowSeconds, exit }: { position: Bond.BondPosition; nowSeconds: number | undefined; exit: BondExitProps | undefined }) {
  const state = bondExit(position, nowSeconds);
  // tab-bond 0.4.0 answers until when a requested withdrawal still counts toward credit; 0.3.0 answers no such time.
  const countsUntil = creditCountsUntil(position, nowSeconds);
  const withdrawn = BigInt(position.withdrawn);
  const taken = BigInt(position.taken);
  return (
    <li className="flex flex-col gap-2 py-2 text-sm" data-testid="bond-position" data-denom={position.denom} data-exit={state.kind}>
      <div className="flex flex-col gap-1 sm:flex-row sm:justify-between">
        <span>
          Free <Amount base={position.free} denom={position.denom} strong />
        </span>
        <span className="text-muted-foreground">
          staked <Amount base={position.staked} denom={position.denom} />
          {withdrawn > 0n ? (
            <>
              , withdrawn <Amount base={withdrawn} denom={position.denom} />
            </>
          ) : null}
          {taken > 0n ? (
            <>
              , taken by the vault <Amount base={taken} denom={position.denom} />
            </>
          ) : null}
        </span>
      </div>
      {state.kind === "notice" || state.kind === "withdrawable" ? (
        <div className="flex flex-col gap-2 rounded-md border border-status-notice/40 px-3 py-2 sm:flex-row sm:items-center sm:justify-between" data-testid="bond-withdrawal">
          <div className="flex flex-col gap-0.5">
            <span className="text-foreground">
              <Amount base={state.pending} denom={position.denom} strong /> is leaving the Bond
            </span>
            {state.kind === "notice" ? (
              <span className="text-xs text-muted-foreground">
                Withdrawable from <span className="whitespace-nowrap">{fmt(state.endsAt)}</span>
                {state.leftSecs === undefined ? null : (
                  <>
                    , in{" "}
                    <span className="whitespace-nowrap tabular-nums" data-testid="bond-countdown">
                      {durationWords(state.leftSecs)}
                    </span>
                  </>
                )}
                .{" "}
                {countsUntil === undefined ? (
                  "It backs no credit now and still bears first loss until then."
                ) : (
                  <span data-testid="bond-credit-grace">
                    It still counts toward the credit of the people who use this service until <span className="whitespace-nowrap">{fmt(countsUntil)}</span>, so their limits do not
                    drop at once, and it bears first loss until it is withdrawable.
                  </span>
                )}
              </span>
            ) : (
              <span className="text-xs text-muted-foreground">
                The notice ended at <span className="whitespace-nowrap">{fmt(state.endsAt)}</span>; the owner can withdraw it now.
              </span>
            )}
          </div>
          {exit === undefined ? null : (
            <div className="flex flex-wrap items-start gap-2">
              <ActionButton size="sm" variant="outline" onClick={() => exit.onCancel(position.denom)} testId="bond-cancel">
                Cancel the withdrawal
              </ActionButton>
              <ActionButton size="sm" onClick={() => exit.onWithdraw(position.denom)} testId="bond-withdraw" disabledReason={state.kind === "notice" ? "The notice is still running." : undefined}>
                Withdraw {amountText(state.pending, position.denom)}
              </ActionButton>
            </div>
          )}
        </div>
      ) : null}
      {state.kind === "exited" ? (
        <p className="text-xs text-muted-foreground" data-testid="bond-exited">
          Taken back in full: {amountText(state.withdrawn, position.denom)} went back to the service&apos;s owner, so this service backs no credit in {assetUnitFor(position.denom).symbol} now.
        </p>
      ) : null}
    </li>
  );
}

/** The owner's request to take part of the free Bond back. */
function BondRequestForm({ serviceId, positions, assets, exit }: { serviceId: string; positions: readonly Bond.BondPosition[]; assets: readonly MeAsset[]; exit: BondExitProps }) {
  const withFree = positions.filter((p) => BigInt(p.free) > 0n);
  const [denom, setDenom] = useState(withFree[0]?.denom ?? "umec");
  const [amount, setAmount] = useState("");
  const position = withFree.find((p) => p.denom === denom) ?? withFree[0];
  if (position === undefined) return null;
  const decimals = assets.find((a) => a.denom === position.denom)?.decimals ?? assetUnitFor(position.denom).decimals;
  const free = BigInt(position.free);
  const check = checkWithdrawRequest(serviceId, position.denom, amount, decimals, free);
  const notice = exit.noticeSecs === undefined ? "the notice" : `the notice of ${durationWords(exit.noticeSecs)}`;
  return (
    <div className="flex flex-col gap-2 border-t border-border/60 pt-3" data-testid="bond-request">
      <h3 className="font-mono text-[11px] tracking-widest text-muted-foreground uppercase">Take the Bond back</h3>
      <p className="text-xs text-muted-foreground">
        {exit.creditGraceSecs === undefined
          ? `As the owner you may ask for any part of the free Bond back. It leaves the free Bond at once, with the credit it backs, and you withdraw it after ${notice}.`
          : `As the owner you may ask for any part of the free Bond back. It leaves the free Bond at once and you withdraw it after ${notice}; for the first ${durationWords(exit.creditGraceSecs)} it still counts toward the credit it backs, so no one's limit drops at once.`}{" "}
        The notice outlasts every settlement and dispute window, so the people who use this service can still settle or dispute before it goes; until then it still bears first loss.
      </p>
      <div className="grid gap-2 sm:grid-cols-[1fr_8rem_auto] sm:items-end">
        <Field id="withdraw-amount" label="Amount to take back">
          <Input id="withdraw-amount" variant="numeric" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="Amount" />
        </Field>
        <Field id="withdraw-denom" label="Currency">
          <select id="withdraw-denom" value={position.denom} onChange={(e) => setDenom(e.target.value)} className="h-9 rounded-[2px] border border-border bg-background px-2 text-sm">
            {withFree.map((p) => (
              <option key={p.denom} value={p.denom}>
                {assetUnitFor(p.denom).symbol}
              </option>
            ))}
          </select>
        </Field>
        <ActionButton size="default" variant="customTallSecondary" onClick={() => ("msg" in check ? exit.onRequest(check.msg) : undefined)} disabledReason={"error" in check ? check.error : undefined} testId="bond-request-review">
          Review withdrawal request
        </ActionButton>
      </div>
      <Button variant="link" size="sm" className="h-auto self-start px-0 text-xs" onClick={() => setAmount(formatBaseUnits(free, decimals))} data-testid="bond-request-all">
        Use the whole free Bond: {amountText(free, position.denom)}
      </Button>
    </div>
  );
}

export function ServiceDetailView(props: {
  networkName: string;
  explorerUrl: string;
  detail: Loadable<ServiceDetail>;
  nowSeconds: number | undefined;
  me: string | undefined;
  bondAmount: string;
  bondDenom: string;
  assets: readonly MeAsset[];
  onBondAmount: (value: string) => void;
  onBondDenom: (value: string) => void;
  onDeposit: () => void;
  onApply: (change: Registry.PendingChange) => void;
  onPrune: (change: Registry.PendingChange) => void;
  /** The proposer may cancel a change that has not expired. */
  onCancel?: (change: Registry.PendingChange) => void;
  /** Present for the service's owner: the change panel's settings and its queue action. */
  changes?: Omit<ServiceChangesProps, "service" | "prices" | "assets"> | undefined;
  onAccept: (dispute: Book.DisputeInfo) => void;
  onContest: (dispute: Book.DisputeInfo, reason: string) => void;
  onRetry: () => void;
  /** Present when the connected owner may drop this service (`remove_counterparty`). */
  counterparty?: { readonly blocked: string | undefined; readonly onRemove: () => void } | undefined;
  /** Tab Vault's financing panel, for the service's owner or operator (phase two). */
  financing?: ReactNode;
  /** What the service says about itself, from the service directory. */
  about?: DirectoryEntry | undefined;
  /** Present for the service's owner: taking its Bond back (request, cancel, withdraw). */
  bondExit?: BondExitProps | undefined;
  /** The overdue tabs this service may claim cover for (tab-book 0.6.0), for its operator or owner. */
  coverClaims?: ReactNode;
  /** What this book does when curation does not rule on an escalated dispute in time; unsaid until its version is read. */
  curationSilence?: "refund" | "split" | undefined;
}) {
  const { detail } = props;
  if (detail.state !== "ready") {
    return (
      <section className="flex flex-col gap-6">
        <ScreenHeader eyebrow={`${props.networkName} service`} title="Service" />
        {detail.state === "error" ? <ReadError what="the service" message={detail.message} onRetry={props.onRetry} /> : <Loading what="the service" />}
      </section>
    );
  }
  const { service, prices, pending, ledger, stats, inbox } = detail.value;
  // The node's read of each dispute says whether a lender financed it; the indexer's list does not.
  const financedKnown = inbox !== null && !("error" in inbox) && inbox.source.kind === "node";
  const answers = props.me !== undefined && (props.me === service.operator || props.me === service.owner);
  const bondBase = parseDisplayAmount(props.bondAmount, props.assets.find((a) => a.denom === props.bondDenom)?.decimals ?? 8);
  return (
    <section className="flex flex-col gap-6">
      <ScreenHeader eyebrow={`${props.networkName} service`} title={service.service_id}>
        <span className="flex flex-wrap items-center gap-2">
          <TierBadge tier={service.tier} /> Registered {fmt(service.registered_at)} by ME ID {service.owner_did}.
        </span>
      </ScreenHeader>
      {props.about?.description ? (
        <Panel title={props.about.name || "What it does"}>
          <p className="text-sm text-foreground">{props.about.description}</p>
          <p className="text-xs text-muted-foreground">From the service&apos;s own directory. Prices, owner and Bond on this page are read from the chain.</p>
        </Panel>
      ) : null}
      {service.paused ? (
        <Notice tone="pending" title="Paused">
          This service is not taking new charges right now: agents cannot authorise it or prepay it, and new deliveries are refused. Open tabs
          with it stay payable, and its disputes keep their deadlines.
        </Notice>
      ) : null}
      <Panel title="Terms">
        <dl>
          <FactRow label="Owner">
            <Address address={service.owner} href={`${props.explorerUrl}/en-US/accountDetails/${service.owner}`} />
          </FactRow>
          <FactRow label="Operator">
            <Address address={service.operator} />
          </FactRow>
          {service.collections.map((c) => (
            <FactRow key={c.denom} label={`${assetUnitFor(c.denom).symbol} payments go to`}>
              <Address address={c.address} />
            </FactRow>
          ))}
          <FactRow label="Settlement window">{windowWords(service.settlement_window_secs)}</FactRow>
          <FactRow label="Dispute window">{windowWords(service.dispute_window_secs)}</FactRow>
          <FactRow label="Disputes">{stats === null ? "Not read" : disputeCountWords(stats)}</FactRow>
        </dl>
      </Panel>
      <Panel title="Price list">
        {prices.length === 0 ? (
          <EmptyLine>No prices yet.</EmptyLine>
        ) : (
          <ul className="flex flex-col divide-y divide-border/60">
            {[...new Set(prices.map((price) => price.tool))].map((name) => (
              <li key={name} className="flex justify-between gap-3 py-2 text-sm">
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="font-mono">{name}</span>
                  {props.about?.tools.find((tool) => tool.tool === name)?.description ? (
                    <span className="text-xs break-words text-muted-foreground">{props.about.tools.find((tool) => tool.tool === name)?.description}</span>
                  ) : null}
                </span>
                <span className="flex shrink-0 flex-col text-right">
                  {prices
                    .filter((price) => price.tool === name)
                    .map((price) => (
                      <span key={price.denom}>
                        <Amount base={price.unit_price} denom={price.denom} strong /> per call
                      </span>
                    ))}
                </span>
              </li>
            ))}
          </ul>
        )}
        {pending.length === 0 ? null : (
          <div className="flex flex-col gap-2">
            <h3 className="font-mono text-[11px] tracking-widest text-muted-foreground uppercase">Waiting out the timelock</h3>
            <ul className="flex flex-col gap-2">
              {pending.map((change) => {
                const phase = props.nowSeconds === undefined ? undefined : changeWindow(change, props.nowSeconds);
                return (
                  <li key={change.id} className="flex flex-col gap-2 rounded-md border border-status-notice/40 px-3 py-2 sm:flex-row sm:items-center sm:justify-between" data-testid="pending-change">
                    <div className="flex flex-col gap-0.5">
                      <span className="text-sm text-foreground">{changeWords(change.change, amountText)}</span>
                      <span className="text-xs text-muted-foreground">
                        {phase === "expired" ? (
                          <>
                            Expired at <span className="whitespace-nowrap">{fmt(change.expires_at)}</span>; it can no longer apply
                          </>
                        ) : (
                          <>
                            Applies from <span className="whitespace-nowrap">{fmt(change.eta)}</span> until <span className="whitespace-nowrap">{fmt(change.expires_at)}</span>
                          </>
                        )}
                      </span>
                    </div>
                    {phase === "expired" ? (
                      <ActionButton size="sm" variant="outline" onClick={() => props.onPrune(change)}>
                        Prune
                      </ActionButton>
                    ) : (
                      <div className="flex flex-wrap items-start gap-2">
                        {props.onCancel !== undefined && props.me !== undefined && props.me === change.proposer ? (
                          <ActionButton size="sm" variant="outline" onClick={() => props.onCancel?.(change)} testId="cancel-change">
                            Cancel
                          </ActionButton>
                        ) : null}
                      <ActionButton
                        size="sm"
                        variant="outline"
                        onClick={() => props.onApply(change)}
                        disabledReason={phase === undefined ? "Waiting for the chain's time." : phase === "timelock" ? "Still in the timelock." : undefined}
                      >
                        Apply
                      </ActionButton>
                      </div>
                    )}
                  </li>
                );
              })}
            </ul>
          </div>
        )}
      </Panel>
      {props.changes === undefined ? null : <ServiceChangesPanel service={service} prices={prices} assets={props.assets} {...props.changes} />}
      {props.financing ?? null}
      <Panel title="Bond">
        <p className="text-sm text-muted-foreground">
          A service's Bond is what lets the people who use it draw on credit: their limit is capped at 95% of the free Bond of the services they
          use. Anyone may add to it.
        </p>
        {ledger === null || ledger.positions.length === 0 ? (
          <EmptyLine>No Bond yet. This service adds nothing to the credit of the people who use it; someone whose services hold no Bond at all can only prepay.</EmptyLine>
        ) : (
          <ul className="flex flex-col divide-y divide-border/60">
            {ledger.positions.map((position) => (
              <BondPositionRow key={position.denom} position={position} nowSeconds={props.nowSeconds} exit={props.bondExit} />
            ))}
          </ul>
        )}
        <div className="grid gap-2 sm:grid-cols-[1fr_8rem_auto] sm:items-end">
          <Field id="bond-amount" label="Add to the Bond">
            <Input id="bond-amount" variant="numeric" inputMode="decimal" value={props.bondAmount} onChange={(e) => props.onBondAmount(e.target.value)} placeholder="Amount" />
          </Field>
          <Field id="bond-denom" label="Currency">
            <select id="bond-denom" value={props.bondDenom} onChange={(e) => props.onBondDenom(e.target.value)} className="h-9 rounded-[2px] border border-border bg-background px-2 text-sm">
              {service.collections.map((c) => (
                <option key={c.denom} value={c.denom}>
                  {assetUnitFor(c.denom).symbol}
                </option>
              ))}
            </select>
          </Field>
          <ActionButton size="default" onClick={props.onDeposit} disabledReason={bondBase === undefined || bondBase === 0n ? "Type an amount." : undefined}>
            Review deposit
          </ActionButton>
        </div>
        {props.bondExit === undefined || ledger === null ? null : <BondRequestForm serviceId={service.service_id} positions={ledger.positions} assets={props.assets} exit={props.bondExit} />}
      </Panel>
      <Panel title="Dispute inbox">
        {inbox === null ? (
          <EmptyLine>The tab book is not deployed on {props.networkName}.</EmptyLine>
        ) : "error" in inbox ? (
          <Notice tone="pending" title="The inbox could not be read">{inbox.error}</Notice>
        ) : inbox.disputes.length === 0 ? (
          <EmptyLine>No disputes against this service.</EmptyLine>
        ) : (
          (() => {
            const renderInbox = (dispute: Book.DisputeInfo) => (
              <li key={`${dispute.did}-${dispute.denom}-${dispute.seq}`} className="flex flex-col gap-2 py-3" data-testid="inbox-row" data-did={dispute.did} data-seq={dispute.seq}>
                <div className="flex flex-wrap items-center justify-between gap-2 text-sm">
                  <span>
                    ME ID {dispute.did}, delivery {dispute.seq}: <Amount base={dispute.amount} denom={dispute.denom} />
                    {disputeActive(dispute) ? " in escrow" : ""}
                  </span>
                  <StateBadge tone={dispute.status === "open" ? "pending" : "muted"}>{DISPUTE_LABEL[dispute.status]}</StateBadge>
                </div>
                {dispute.status === "escalated" && props.curationSilence !== undefined ? (
                  <p className="text-xs text-muted-foreground">
                    Curation rules by {fmt(dispute.deadline)}. {escalatedWords(dispute, props.curationSilence, financedKnown)}
                  </p>
                ) : null}
                {dispute.status === "open" ? (
                  <>
                    <p className="text-xs text-muted-foreground">Answer by {fmt(dispute.deadline)}; silence refunds the owner.</p>
                    {answers ? (
                      <div className="flex flex-col gap-2 sm:flex-row">
                        <ActionButton size="sm" variant="outline" onClick={() => props.onAccept(dispute)}>
                          Accept and refund
                        </ActionButton>
                        <ContestControl onContest={(reason) => props.onContest(dispute, reason)} />
                      </div>
                    ) : null}
                  </>
                ) : null}
              </li>
            );
            // Open disputes and the latest few resolved ones; older resolved ones fold away.
            const { shown, folded } = foldResolved(inbox.disputes);
            return (
              <>
                <ul className="flex flex-col divide-y divide-border/60">{shown.map(renderInbox)}</ul>
                {folded.length === 0 ? null : (
                  <details className="border-t border-border/60 pt-3" data-testid="inbox-fold">
                    <summary className="cursor-pointer text-sm text-muted-foreground underline-offset-2 hover:underline">
                      {folded.length} earlier resolved dispute{folded.length === 1 ? "" : "s"}
                    </summary>
                    <ul className="flex flex-col divide-y divide-border/60">{folded.map(renderInbox)}</ul>
                  </details>
                )}
              </>
            );
          })()
        )}
        {inbox !== null && !("error" in inbox) ? <SourceLine source={inbox.source} /> : null}
      </Panel>
      {props.coverClaims ?? null}
      {props.counterparty === undefined ? null : (
        <Panel title="Your credit counterparties">
          <p className="text-sm text-muted-foreground">
            Your credit limit counts the Bonds of the services you use. You can drop this service in {assetUnitFor(props.bondDenom).symbol} when
            nothing ties you to it there, so it no longer counts for you.
          </p>
          <ActionButton variant="outline" onClick={props.counterparty.onRemove} disabledReason={props.counterparty.blocked}>
            Remove from my counterparties
          </ActionButton>
        </Panel>
      )}
    </section>
  );
}

/** The dispute inbox from the node: the dispute events for this service, then each dispute's current state. */
export async function nodeInbox(query: Query, config: MeChainConfig, book: string, serviceId: string): Promise<Result<Book.DisputeInfo[]>> {
  const found = await searchTxs(config, [`wasm-tab_dispute_opened.service_id='${serviceId}'`], 50);
  if (!found.ok) return found;
  const keys = new Map<string, { did: string; denom: string; seq: number }>();
  for (const tx of found.value) {
    for (const event of tx.events) {
      if (event.type !== "wasm-tab_dispute_opened") continue;
      const attr = (key: string) => event.attributes.find((a) => a.key === key)?.value ?? "";
      if (attr("_contract_address") !== "" && attr("_contract_address") !== book) continue;
      keys.set(`${attr("did")}|${attr("denom")}|${attr("seq")}`, { did: attr("did"), denom: attr("denom"), seq: Number(attr("seq")) });
    }
  }
  const out: Book.DisputeInfo[] = [];
  for (const key of keys.values()) {
    const read = await query<Book.DisputeResponse>(book, { dispute: { did: key.did, service_id: serviceId, denom: key.denom, seq: key.seq } });
    if (read.ok) out.push(read.value.dispute);
  }
  return ok(out);
}

/** Contesting needs a reason; only its hash goes on chain. */
function ContestControl({ onContest }: { onContest: (reason: string) => void }) {
  const [open, setOpen] = useState(false);
  const [reason, setReason] = useState("");
  if (!open) {
    return (
      <ActionButton size="sm" variant="outline" onClick={() => setOpen(true)}>
        Contest
      </ActionButton>
    );
  }
  return (
    <div className="flex w-full flex-col gap-2 rounded-md border border-border p-3">
      <Field id="contest-reason" label="Why do you contest it?" hint="Only a hash of this goes on chain; keep the text for the owner and curation.">
        <Input id="contest-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} />
      </Field>
      <div className="flex flex-col gap-2 sm:flex-row">
        <ActionButton size="sm" onClick={() => onContest(reason)} disabledReason={reason.trim() === "" ? "Say why first." : undefined}>
          Review the contest
        </ActionButton>
        <Button variant="ghost" size="sm" onClick={() => setOpen(false)}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

export async function loadServiceDetail(query: Query, contracts: { registry: string; bond: string | undefined; book: string | undefined }, serviceId: string, inbox: (book: string) => Promise<NonNullable<ServiceDetail["inbox"]>>): Promise<Result<ServiceDetail>> {
  const [service, prices, pending] = await Promise.all([
    query<Registry.ServiceResponse>(contracts.registry, { service: { service_id: serviceId } }),
    query<Registry.PricesResponse>(contracts.registry, { prices: { service_id: serviceId, limit: 100 } }),
    query<Registry.PendingChangesResponse>(contracts.registry, { pending_changes: { service_id: serviceId, limit: 100 } }),
  ]);
  if (!service.ok) return service;
  if (!prices.ok) return prices;
  if (!pending.ok) return pending;
  let ledger: Bond.LedgerResponse | null = null;
  if (contracts.bond !== undefined) {
    const read = await query<Bond.LedgerResponse>(contracts.bond, { ledger: { service_id: serviceId } });
    if (!read.ok) return read;
    ledger = read.value;
  }
  let stats: Book.ServiceStatsResponse | null = null;
  let disputes: ServiceDetail["inbox"] = null;
  if (contracts.book !== undefined) {
    const read = await query<Book.ServiceStatsResponse>(contracts.book, { service_stats: { service_id: serviceId } });
    if (!read.ok) return read;
    stats = read.value;
    disputes = await inbox(contracts.book);
  }
  return ok({ service: service.value.service, prices: prices.value.prices, pending: pending.value.changes, ledger, stats, inbox: disputes });
}

export function ServiceDetailScreen({ serviceId }: { serviceId: string }) {
  const app = useApp();
  const query = useQuery();
  const registry = app.contracts["tab-registry"];
  const [bondAmount, setBondAmount] = useState("");
  const [bondDenom, setBondDenom] = useState("umec");
  const directory = useDirectory(app.network);
  const ownerGate = gateOf(app);
  const [registryConfig] = useRead(registry !== undefined, () => query<Registry.ConfigResponse>(registry ?? "", { config: {} }), [registry]);
  const [bookConfig] = useRead(app.contracts["tab-book"] !== undefined, () => query<Book.ConfigResponse>(app.contracts["tab-book"] ?? "", { config: {} }), [app.contracts["tab-book"]]);
  const [bondConfig] = useRead(app.contracts["tab-bond"] !== undefined, () => query<Bond.ConfigResponse>(app.contracts["tab-bond"] ?? "", { config: {} }), [app.contracts["tab-bond"]]);
  const now = app.heartbeat.latest === undefined ? Math.floor(Date.now() / 1000) : Math.floor(app.heartbeat.latest.timeMs / 1000);
  const [facts, reloadFacts] = useRead(
    ownerGate.kind === "ready",
    async () => (ownerGate.kind === "ready" ? loadCounterpartyFacts(query, ownerGate.book, ownerGate.did, serviceId, bondDenom, now) : ok(undefined)),
    [ownerGate.kind, serviceId, bondDenom],
  );
  const [detail, reload] = useRead(
    registry !== undefined && isServiceId(serviceId) && app.indexerHealth.state !== "checking",
    () =>
      loadServiceDetail(query, { registry: registry ?? "", bond: app.contracts["tab-bond"], book: app.contracts["tab-book"] }, serviceId, async (book) => {
        // The indexer knows every dispute by service; without a healthy one, the node's dispute events are searched instead.
        const read = await readWithFallback(app.indexerHealth, () => app.indexer.disputesForService(serviceId), () => nodeInbox(query, app.config, book, serviceId));
        return read.ok ? { disputes: read.value.value, source: read.value.source } : { error: `${read.error.message}. Disputes still resolve on their deadlines.` };
      }),
    [registry, serviceId, app.indexerHealth.state],
  );
  if (registry === undefined) return <NotDeployed contract="the service registry" network={app.networkName} />;
  if (!isServiceId(serviceId)) return <Notice tone="danger" title="That is not a service id">A service id is 3 to 64 lower-case letters, digits, dots, underscores or dashes.</Notice>;
  const book = app.contracts["tab-book"];
  const bond = app.contracts["tab-bond"];
  const assets = app.endpoints.network.assets;
  const isOwner = detail.state === "ready" && app.wallet.address !== undefined && app.wallet.address === detail.value.service.owner;
  const changes: Omit<ServiceChangesProps, "service" | "prices" | "assets"> | undefined = isOwner
    ? {
        timelockSecs: registryConfig.state === "ready" ? registryConfig.value.timelock_secs : undefined,
        floors: bookConfig.state === "ready" ? { settlement: bookConfig.value.min_settlement_window_secs, dispute: bookConfig.value.min_dispute_window_secs } : {},
        maxSettlementSecs: registryConfig.state === "ready" ? registryConfig.value.max_settlement_window_secs : undefined,
        onQueue: (msg, title) => void app.sign({ type: "execute", kind: "tab-registry", contract: registry, msg, funds: [], title }).then(reload),
      }
    : undefined;
  const bondExitProps: BondExitProps | undefined =
    isOwner && bond !== undefined
      ? {
          noticeSecs: bondConfig.state === "ready" ? bondConfig.value.notice_secs : undefined,
          // Present from tab-bond 0.4.0 on, the version that keeps a request counting toward credit for a while.
          creditGraceSecs: bondConfig.state === "ready" && typeof bondConfig.value.credit_grace_secs === "number" ? bondConfig.value.credit_grace_secs : undefined,
          onRequest: (msg) => void app.sign({ type: "execute", kind: "tab-bond", contract: bond, msg, funds: [], title: "Request a Bond withdrawal" }).then(reload),
          onCancel: (denom) => void app.sign({ type: "execute", kind: "tab-bond", contract: bond, msg: { cancel_withdraw: { service_id: serviceId, denom } }, funds: [], title: "Cancel a Bond withdrawal" }).then(reload),
          onWithdraw: (denom) => void app.sign({ type: "execute", kind: "tab-bond", contract: bond, msg: { withdraw: { service_id: serviceId, denom } }, funds: [], title: "Withdraw from the Bond" }).then(reload),
        }
      : undefined;
  const counterparty =
    book !== undefined && ownerGate.kind === "ready" && facts.state !== "idle"
      ? {
          blocked:
            facts.state === "loading"
              ? "Checking what ties you to this service."
              : facts.state === "error"
                ? `Could not check: ${facts.message}`
                : facts.value === undefined
                  ? undefined
                  : counterpartyBlocked(facts.value),
          onRemove: () =>
            void app
              .sign({ type: "execute", kind: "tab-book", contract: book, msg: { remove_counterparty: { denom: bondDenom, service_id: serviceId } }, funds: [], title: "Remove a counterparty" })
              .then(reloadFacts),
        }
      : undefined;
  const answers =
    detail.state === "ready" && app.wallet.address !== undefined && (app.wallet.address === detail.value.service.owner || app.wallet.address === detail.value.service.operator);
  const financeable = answers && detail.state === "ready" && detail.value.service.tier === "curated" && !detail.value.service.paused;
  return (
    <ServiceDetailView
      financing={<ServiceFinancing serviceId={serviceId} show={financeable} />}
      coverClaims={
        <CoverClaimsPanel
          serviceId={serviceId}
          ownerDid={detail.state === "ready" ? detail.value.service.owner_did : undefined}
          show={answers && detail.state === "ready" && detail.value.service.tier === "curated"}
        />
      }
      curationSilence={!app.features.bookKnown ? undefined : app.features.splitOnSilence ? "split" : "refund"}
      about={directory.entries.get(serviceId)}
      counterparty={counterparty}
      changes={changes}
      bondExit={bondExitProps}
      onCancel={(change) => void app.sign({ type: "execute", kind: "tab-registry", contract: registry, msg: { cancel_change: { change_id: change.id } }, funds: [], title: "Cancel a queued change" }).then(reload)}
      networkName={app.networkName}
      explorerUrl={app.explorerUrl}
      detail={detail}
      nowSeconds={app.heartbeat.latest === undefined ? undefined : Math.floor(app.heartbeat.latest.timeMs / 1000)}
      me={app.wallet.address}
      bondAmount={bondAmount}
      bondDenom={bondDenom}
      assets={assets}
      onBondAmount={setBondAmount}
      onBondDenom={setBondDenom}
      onRetry={reload}
      onDeposit={() => {
        const base = parseDisplayAmount(bondAmount, assets.find((a) => a.denom === bondDenom)?.decimals ?? 8);
        if (bond === undefined || base === undefined) return;
        void app.sign({ type: "execute", kind: "tab-bond", contract: bond, msg: { deposit: { service_id: serviceId } }, funds: [{ denom: bondDenom, amount: base.toString() }], title: "Add to the Bond" }).then(reload);
      }}
      onApply={(change) => void app.sign({ type: "execute", kind: "tab-registry", contract: registry, msg: { apply_change: { change_id: change.id } }, funds: [], title: "Apply a queued change" }).then(reload)}
      onPrune={(change) => void app.sign({ type: "execute", kind: "tab-registry", contract: registry, msg: { prune_change: { change_id: change.id } }, funds: [], title: "Prune an expired change" }).then(reload)}
      onAccept={(dispute) =>
        book === undefined
          ? undefined
          : void app.sign({ type: "execute", kind: "tab-book", contract: book, msg: { accept_dispute: { did: dispute.did, service_id: serviceId, denom: dispute.denom, seq: dispute.seq } }, funds: [], title: "Accept a dispute" }).then(reload)
      }
      onContest={(dispute, reason) => {
        if (book === undefined || reason.trim() === "") return;
        void app
          .sign({ type: "execute", kind: "tab-book", contract: book, msg: { contest_dispute: { did: dispute.did, service_id: serviceId, denom: dispute.denom, seq: dispute.seq, reason_hash: sha256Hex(reason.trim()) } }, funds: [], title: "Contest a dispute" })
          .then(reload);
      }}
    />
  );
}
