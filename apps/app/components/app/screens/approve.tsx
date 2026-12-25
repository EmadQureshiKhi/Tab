"use client";

/**
 * Approve: a website or an agent asks to charge this person's tab, and they
 * say yes with one signature.
 *
 * The page stands on its own. It says who asks and what exactly is allowed,
 * finds the wallet and the ME ID in place, and lets a newcomer register
 * without leaving. What it says about a service is read from the chain; what
 * only the request says (an account name, a website, an agent's name) is shown
 * as that. Opening the page tells whoever asked that it was opened, and no more:
 * their ME ID is named only once they press Approve. Nobody is sent anywhere on
 * their own.
 */

import { useEffect, useMemo, useRef, useState, type FormEvent, type ReactNode } from "react";
import { endedByWebsite, planEnd, readConnectCode, showConnectCode, type TabBookContractTypes as Book } from "@tabai/chain";
import { formatBaseUnits, ok, type MeAsset, type Result } from "@tabai/shared";

import {
  approvalMessage,
  approvalTerms,
  askConsent,
  cautionsOf,
  checkRequest,
  everyWords,
  firstPayment,
  holdOf,
  levelHold,
  loadAsked,
  loadAsker,
  proveSite,
  reachOf,
  troubleOf,
  type Asked,
  type Asker,
  type Checked,
  type CheckedRequest,
  type Hold,
  type LimitErrors,
  type Limits,
} from "../../../src/connect/approval";
import { createRelay, createSite, type Relay, type Site } from "../../../src/connect/calls";
import { identityCard, type IdentityCard } from "../../../src/identity";
import { utcInputValue } from "../../../src/screens/agent-input";
import type { Query } from "../../../src/screens/owner";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { chainNowSeconds, useApp, type Loadable } from "../app-state";
import { ActionButton, Address, Amount, amountText, FactRow, Field, Loading, NotDeployed, Notice, Panel, ReadError, ScreenHeader, StateBadge, utcText } from "../kit";
import { OtherNetwork } from "../other-network";
import { useQuery } from "../owner-gate";
import { useRead } from "../use-read";
import { WalletChoice } from "../wallet-choice";
import { AgentFees } from "./agent-fees";
import { windowWords } from "./services";

/* ------------------------------------------------------------------ the page as it is drawn */

/** Whether the website of the request answered for it. One on this computer (`local`), or that names no address to ask at (`silent`), is not asked. */
export type Proof = "none" | "asking" | "confirmed" | "unconfirmed" | "local" | "silent";

/** Where the person stands. */
export type Standing =
  | { readonly at: "reading"; readonly what: string }
  | { readonly at: "error"; readonly message: string }
  | { readonly at: "wallet"; readonly choice: ReactNode }
  | { readonly at: "mepass" }
  | { readonly at: "no-id"; readonly card: IdentityCard }
  | { readonly at: "register"; readonly card: IdentityCard }
  /** `taken`: somebody else has it, so there is nothing left to turn down. */
  | { readonly at: "hold"; readonly hold: Hold; readonly taken?: boolean }
  | { readonly at: "able"; readonly did: string; readonly asked: Asked; readonly cautions: readonly string[] };

export type Stage =
  | { readonly at: "review"; readonly problem?: string }
  /** Waiting for whoever asked to consent; `through` the relay once its own server did not. */
  | { readonly at: "asking"; readonly through: boolean }
  | { readonly at: "signing" }
  | { readonly at: "finishing" }
  | { readonly at: "done"; readonly ready: boolean }
  | { readonly at: "declined" };

export interface ApproveViewProps {
  readonly networkName: string;
  readonly code: string;
  readonly checked: CheckedRequest;
  readonly asker: Asker | null;
  readonly assets: readonly MeAsset[];
  readonly now: number;
  readonly proof: Proof;
  readonly standing: Standing;
  readonly stage: Stage;
  readonly limits: Limits;
  readonly errors: LimitErrors;
  readonly onLimits: (limits: Limits) => void;
  readonly onRegister: () => void;
  readonly onApprove: () => void;
  readonly onDecline: () => void;
  readonly onRetry: () => void;
  /** Shown once an agent is approved: who pays its network fees. */
  readonly fees?: ReactNode;
}

/** Whoever asks, as the chain names it: a website may write any address in its request. */
const askerName = ({ request }: CheckedRequest): string => request.service ?? request.name ?? "It";

function Back({ checked, primary = false }: { readonly checked: CheckedRequest; readonly primary?: boolean }) {
  const { returnUrl } = checked.request;
  if (returnUrl === null) return null;
  return (
    <Button asChild variant={primary ? "customTallPrimary" : "customTallSecondary"} size="lg" className="h-auto min-h-10 w-full py-2 text-center whitespace-normal sm:w-auto">
      <a href={returnUrl} className="no-underline" data-testid="approve-back">
        Back to {new URL(returnUrl).host}
      </a>
    </Button>
  );
}

function ProofBadge({ proof }: { readonly proof: Proof }) {
  if (proof === "confirmed") return <StateBadge tone="settled">Confirmed</StateBadge>;
  if (proof === "asking") return <StateBadge tone="muted">Checking</StateBadge>;
  return <StateBadge tone="pending">Not confirmed</StateBadge>;
}

function WhoAsks({ code, checked, asker, proof }: Pick<ApproveViewProps, "code" | "checked" | "asker" | "proof">) {
  const { request, address, site } = checked;
  return (
    <Panel title="Who asks">
      <dl>
        {asker === null ? (
          <>
            <FactRow label="It calls itself">{request.name}</FactRow>
            <FactRow label="Its key">
              <Address address={address} full />
            </FactRow>
          </>
        ) : (
          <>
            <FactRow label="Service">
              <a href={`/services/${asker.service.service_id}`} target="_blank" rel="noreferrer" className="font-mono text-accent underline-offset-2 hover:underline">
                {asker.service.service_id}
              </a>
            </FactRow>
            {site === null ? null : (
              <FactRow label="Website">
                <span className="inline-flex flex-wrap items-center gap-2 sm:justify-end" data-testid="approve-site">
                  <span className="break-all">{new URL(site).host}</span>
                  <ProofBadge proof={proof} />
                </span>
              </FactRow>
            )}
            <FactRow label="Run by">A verified person, ME ID {asker.service.owner_did}</FactRow>
            <FactRow label="Reviewed by Tab">{asker.service.tier === "curated" ? "Yes" : "Not yet"}</FactRow>
            <FactRow label="Holds as a guarantee">
              <Amount base={asker.bond} denom={request.caps[0]?.denom ?? ""} />
            </FactRow>
          </>
        )}
        {asker === null ? null : (
          <FactRow label="Your account there">{request.account ?? <span className="text-status-pending">It did not say</span>}</FactRow>
        )}
        <FactRow label="Code">
          <span className="font-mono" data-testid="approve-code">
            {showConnectCode(code)}
          </span>
        </FactRow>
      </dl>
      {asker === null ? (
        <p className="text-sm text-status-pending" data-testid="approve-unnamed">
          Nobody checked this name: anybody can ask under any. Whoever sent you this code holds the key and spends with it.
        </p>
      ) : (
        <SiteDoubt proof={proof} host={site === null ? "The website" : new URL(site).host} />
      )}
      <p className="text-sm text-muted-foreground">
        {asker === null
          ? "Approve only if you started this yourself, a moment ago, and your terminal shows this code and this key."
          : request.account === null
            ? "Approve only if you started this yourself, a moment ago, and are signed in there as yourself: what you approve pays for the account that asked."
            : "Approve only if you started this yourself, a moment ago, and the account is yours."}
      </p>
    </Panel>
  );
}

/** What it means that nothing confirms the website of a request. */
function SiteDoubt({ proof, host }: { readonly proof: Proof; readonly host: string }) {
  const words = {
    unconfirmed: `${host} did not answer when Tab asked whether this came from it. Go on only if you came here from a page you trust.`,
    silent: `This names ${host} and no way to ask it, so nothing confirms that it came from there. Go on only if you came here from a page you trust.`,
    none: "This names no website, so nothing confirms where it came from. Go on only if you came here from a page you trust.",
    local: `${host} runs on somebody's own computer, where Tab does not look, so nothing confirms who asks. Go on only if you are trying it out yourself.`,
    asking: undefined,
    confirmed: undefined,
  }[proof];
  return words === undefined ? null : <p className="text-sm text-status-pending">{words}</p>;
}

const PRICES_SHOWN = 6;

function Terms(props: Pick<ApproveViewProps, "checked" | "asker" | "assets" | "now" | "limits" | "errors" | "onLimits"> & { readonly fixed: boolean }) {
  const { checked, asker, assets, now, limits, errors, fixed } = props;
  const { request } = checked;
  const { plan } = request;
  const name = askerName(checked);
  const settle =
    asker === null ? null : (
      <>
        <FactRow label="You settle">Within {windowWords(asker.service.settlement_window_secs)} of each charge</FactRow>
        <FactRow label="If a charge is wrong">Dispute it within {windowWords(asker.service.dispute_window_secs)}</FactRow>
      </>
    );
  if (plan !== null) {
    const first = firstPayment(request, now);
    const period = typeof plan.every === "string" ? plan.every : "period";
    return (
      <Panel title="What you allow">
        <dl data-testid="approve-plan">
          <FactRow label="Plan">{plan.id}</FactRow>
          <FactRow label="Price">
            <Amount base={plan.unitPrice} denom={plan.denom} strong /> every {everyWords(plan.every)}
          </FactRow>
          <FactRow label="Payments">{plan.payments === 1 ? "One" : `${plan.payments}, then it ends`}</FactRow>
          <FactRow label="First payment">{first > now ? utcText(first) : "Due as soon as you approve"}</FactRow>
          <FactRow label="Ends">{utcText(planEnd(first, plan))}</FactRow>
          <FactRow label="In all">
            <Amount base={request.caps[0]?.max ?? "0"} denom={plan.denom} strong />, and never more
          </FactRow>
          {settle}
        </dl>
        <p className="text-sm text-muted-foreground">
          {name} takes a payment as each {period} begins. Tab holds it to the total and the end date and not to the day, so the most it could ever take, even at once, is <Amount base={request.caps[0]?.max ?? "0"} denom={plan.denom} />. Stop it at any time in Apps: what it charged just before can still arrive for a few minutes, and nothing after that.
        </p>
        {first > now ? <p className="text-sm text-muted-foreground">You have paid until the first payment is due. Should that money be given back to you before you approve, it is due as soon as you do.</p> : null}
        <p className="text-sm text-muted-foreground">What you sign ends an hour after the last {period}, in case it reaches the chain late.</p>
      </Panel>
    );
  }
  return (
    <Panel title="What you allow">
      {asker === null ? (
        <p className="text-sm text-muted-foreground">
          The agent buys from {request.services === null ? "any service it chooses, reviewed by Tab or not," : "the services below"} and what it buys goes on your tab. It never holds your money.
        </p>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">What you use goes on your tab at these prices, and you settle it later.</p>
          <ul className="flex flex-col divide-y divide-border/60" aria-label="Prices">
            {asker.prices.slice(0, PRICES_SHOWN).map((price) => (
              <li key={price.tool} className="flex items-baseline justify-between gap-3 py-1.5 text-sm">
                <span className="min-w-0 font-mono break-all">{price.tool}</span>
                <Amount base={price.unitPrice} denom={request.caps[0]?.denom ?? ""} />
              </li>
            ))}
          </ul>
          {asker.prices.length <= PRICES_SHOWN ? null : (
            <a href={`/services/${asker.service.service_id}`} target="_blank" rel="noreferrer" className="text-sm text-accent underline-offset-2 hover:underline">
              All {asker.prices.length} prices
            </a>
          )}
        </>
      )}
      {request.caps.map(({ denom }) => {
        const asset = assets.find((entry) => entry.denom === denom);
        const id = `approve-cap-${denom}`;
        return (
          <Field key={denom} id={id} label={`The most it can ever charge you, in ${asset?.symbol ?? denom}`} error={errors[`cap:${denom}`]} hint="All its charges together. It could charge this at once, so set what you would trust it with. You can change it later.">
            <Input id={id} variant="numeric" inputMode="decimal" readOnly={fixed} value={limits.caps[denom] ?? ""} onChange={(event) => props.onLimits({ ...limits, caps: { ...limits.caps, [denom]: event.target.value } })} aria-invalid={errors[`cap:${denom}`] === undefined ? undefined : true} />
          </Field>
        );
      })}
      <Field id="approve-until" label="Until (UTC)" error={errors.until}>
        <Input id="approve-until" type="datetime-local" readOnly={fixed} value={limits.until} onChange={(event) => props.onLimits({ ...limits, until: event.target.value })} aria-invalid={errors.until === undefined ? undefined : true} />
      </Field>
      <dl>
        {asker === null ? (
          <FactRow label="May buy from">
            {request.services === null ? (
              "Any service"
            ) : (
              <span className="flex flex-wrap gap-x-2 font-mono sm:justify-end">
                {request.services.map((id) => (
                  <span key={id}>{id}</span>
                ))}
              </span>
            )}
          </FactRow>
        ) : (
          <FactRow label="Can be used by">{name} alone</FactRow>
        )}
        {settle}
      </dl>
      <p className="text-sm text-muted-foreground">Stop it at any time in Apps, with one signature.</p>
    </Panel>
  );
}

/** What the person does next, by where they stand. */
function NextStep(props: ApproveViewProps) {
  const { standing, stage, checked } = props;
  const name = askerName(checked);
  if (standing.at === "reading") return <Loading what={standing.what} />;
  if (standing.at === "error") return <ReadError what="what is on chain" message={standing.message} onRetry={props.onRetry} />;
  if (standing.at === "wallet") return standing.choice;
  if (standing.at === "mepass") {
    return (
      <Notice tone="pending" title="ME Pass signs on Mainnet, and this is on Testnet">
        Open this page in a browser with the Meta Earth Wallet extension or Keplr to approve it.
      </Notice>
    );
  }
  if (standing.at === "no-id") {
    return (
      <Notice tone="danger" title={standing.card.headline}>
        {standing.card.detail}
      </Notice>
    );
  }
  if (standing.at === "register") {
    return (
      <Panel title="First, open your tab" aside={<StateBadge tone="settled">Free</StateBadge>}>
        <p className="text-sm text-muted-foreground">
          {standing.card.headline} You have no tab yet. One signature opens it for your ME ID and moves no money; then you approve {name} with a second one.
        </p>
        <ActionButton onClick={props.onRegister} testId="approve-register">
          Open my tab
        </ActionButton>
      </Panel>
    );
  }
  if (standing.at === "hold") {
    const { hold } = standing;
    return (
      <Notice
        tone="danger"
        title={hold.title}
        action={
          hold.fix === undefined ? undefined : (
            <Button asChild variant="outline" size="sm">
              <a className="no-underline" href={hold.fix.href}>
                {hold.fix.label}
              </a>
            </Button>
          )
        }
      >
        {hold.text}
      </Notice>
    );
  }
  const busy = stage.at === "asking" || stage.at === "signing" || stage.at === "finishing";
  const credit = standing.asked.credit;
  return (
    <Panel title="Your side">
      <dl>
        <FactRow label="Your ME ID">{standing.did}</FactRow>
        {credit.map(({ denom, room, starting }) => (
          <FactRow key={denom} label={starting ? "Credit you start with" : "Credit you have left"}>
            <Amount base={room} denom={denom} />
          </FactRow>
        ))}
      </dl>
      {standing.cautions.map((caution) => (
        <p key={caution} className="text-sm text-status-pending" data-testid="approve-caution">
          {caution}
        </p>
      ))}
      {stage.at === "asking" && stage.through ? (
        <p role="status" className="text-sm text-muted-foreground">
          Waiting for {name} to answer. Keep its {checked.request.kind === "agent" ? "terminal" : "page"} open.
        </p>
      ) : null}
      {stage.at === "finishing" ? (
        <p role="status" className="text-sm text-muted-foreground">
          Approved on chain. {name} is setting itself up, which takes a few seconds.
        </p>
      ) : null}
      {stage.at === "review" && stage.problem !== undefined ? (
        <Notice tone="danger" title="Nothing was approved">
          {stage.problem}
        </Notice>
      ) : null}
      <ActionButton onClick={props.onApprove} busy={busy} busyLabel={stage.at === "signing" ? "Waiting for the signature" : stage.at === "finishing" ? "Finishing" : `Asking ${name}`} testId="approve-submit">
        Review and approve
      </ActionButton>
    </Panel>
  );
}

function titleOf({ request }: CheckedRequest): string {
  if (request.kind === "agent") return `Give an agent called “${request.name ?? ""}” a spending limit?`;
  if (request.plan !== null) return `Pay ${request.service ?? ""} ${amountText(request.plan.unitPrice, request.plan.denom)} every ${everyWords(request.plan.every)}?`;
  return `Let ${request.service ?? "it"} charge your tab?`;
}

export function ApproveView(props: ApproveViewProps) {
  const { networkName, checked, stage } = props;
  const name = askerName(checked);
  const agent = checked.request.kind === "agent";
  // The page turns into another one, and what was pressed is gone: a screen reader and the keyboard go on from its heading.
  const section = useRef<HTMLElement>(null);
  const over = stage.at === "declined" || stage.at === "done";
  useEffect(() => {
    const heading = over ? section.current?.querySelector("h1") : null;
    if (heading === null || heading === undefined) return;
    heading.tabIndex = -1;
    heading.focus();
  }, [over]);
  const { plan } = checked.request;
  if (stage.at === "declined") {
    return (
      <section ref={section} className="flex flex-col gap-6">
        <ScreenHeader eyebrow={networkName} title="Turned down" />
        <Notice tone="muted" title="Nothing was approved">
          {name} was told, and this request cannot be used any more. If you did not start it, there is nothing else to do.
        </Notice>
        <Back checked={checked} />
      </section>
    );
  }
  if (stage.at === "done") {
    return (
      <section ref={section} className="flex flex-col gap-6">
        <ScreenHeader eyebrow={networkName} title="Approved" />
        <Notice tone="settled" title={agent ? `${name} can use your tab` : stage.ready ? `${name} can charge your tab` : `${name} finishes the rest`} testId="approve-done">
          {agent
            ? "Your terminal goes on by itself in a few seconds."
            : stage.ready
              ? "If you started on another screen, it goes on there by itself."
              : "Your approval is on chain, and it has not picked it up yet. Go back to its page; it does so when you open it."}
        </Notice>
        {props.fees}
        <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
          <Back checked={checked} primary />
          <Button asChild variant="customTallSecondary" size="lg" className="h-auto min-h-10 w-full py-2 sm:w-auto">
            <a href="/agents" className="no-underline">
              See your apps and agents
            </a>
          </Button>
        </div>
      </section>
    );
  }
  return (
    <section className="flex flex-col gap-6">
      <ScreenHeader eyebrow={networkName} title={titleOf(checked)}>
        {plan !== null && firstPayment(checked.request, props.now) <= props.now ? "The first payment goes on your tab once you approve, and no money moves until you settle." : "Nothing is charged by approving, and no money moves now."} You sign once, and Tab shows you exactly what before you do.
      </ScreenHeader>
      <WhoAsks code={props.code} checked={checked} asker={props.asker} proof={props.proof} />
      <Terms checked={checked} asker={props.asker} assets={props.assets} now={props.now} limits={props.limits} errors={props.errors} onLimits={props.onLimits} fixed={stage.at !== "review"} />
      <NextStep {...props} />
      {stage.at === "review" && !(props.standing.at === "hold" && props.standing.taken === true) ? (
        <ActionButton variant="customTallSecondary" onClick={props.onDecline} testId="approve-decline">
          No, turn it down
        </ActionButton>
      ) : null}
    </section>
  );
}

/* ------------------------------------------------------------------ typing a code */

export function CodeForm({ label = "Open it" }: { readonly label?: string }) {
  const [wrong, setWrong] = useState(false);
  const submit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const typed = readConnectCode(String(new FormData(event.currentTarget).get("code") ?? ""));
    if (typed === undefined) setWrong(true);
    else window.location.assign(`/approve/${typed}`);
  };
  return (
    <form onSubmit={submit} noValidate className="flex flex-col gap-4 sm:max-w-sm">
      <Field id="approve-code" label="Code" error={wrong ? "A code has eight letters and digits, such as K7QF-2MXP." : undefined} hint="Eight letters and digits, from the website or the terminal that asked you.">
        <Input id="approve-code" name="code" variant="mono" autoComplete="off" autoCapitalize="characters" autoCorrect="off" spellCheck={false} placeholder="K7QF-2MXP" className="uppercase" aria-invalid={wrong || undefined} />
      </Field>
      <ActionButton type="submit" testId="approve-open">
        {label}
      </ActionButton>
    </form>
  );
}

export function ApproveCodeScreen() {
  const app = useApp();
  return (
    <section className="flex flex-col gap-6">
      <ScreenHeader eyebrow={app.networkName} title="Approve with a code">
        A website or an agent that wants to use your tab shows you a code. Type it here to see exactly what it asks for. Opening it approves nothing.
      </ScreenHeader>
      <Panel>
        <CodeForm />
      </Panel>
    </section>
  );
}

/* ------------------------------------------------------------------ the page at work */

interface Loaded {
  readonly checked: CheckedRequest;
  readonly asker: Asker | null;
}

/** Everything about the request that does not depend on who looks at it. `null`: no request has this code. */
async function loadRequest(relay: Relay, query: Query, code: string, on: { chainId: string; book: string; registry: string; bond: string | undefined; reviewedOnly: boolean }): Promise<Result<Checked<Loaded> | null>> {
  const relayed = await relay.read(code);
  if (!relayed.ok) return relayed.error.code === "CONNECT_REQUEST_NOT_FOUND" ? ok(null) : relayed;
  const checked = checkRequest(relayed.value, on);
  if (!checked.ok) return ok(checked);
  const asker = await loadAsker(query, on, checked.value.request);
  if (!asker.ok) return asker;
  return ok(asker.value.ok ? { ok: true, value: { checked: checked.value, asker: asker.value.value } } : asker.value);
}

export function ApproveScreen({ code: raw, chain }: { readonly code: string; readonly chain: string | undefined }) {
  const app = useApp();
  const query = useQuery();
  const code = readConnectCode(raw);
  const { "tab-book": book, "tab-registry": registry, "tab-bond": bond } = app.contracts;
  const relay = useMemo(() => (app.relayUrl === undefined ? undefined : createRelay(app.relayUrl)), [app.relayUrl]);
  const here = chain === undefined || chain === app.chainId;
  const can = code !== undefined && here && relay !== undefined && book !== undefined && registry !== undefined && app.features.agentServices;
  const [found, reload] = useRead(
    can,
    () => loadRequest(relay as Relay, query, code as string, { chainId: app.chainId, book: book as string, registry: registry as string, bond, reviewedOnly: app.network === "mainnet" }),
    [code, relay, query, book, registry, bond],
  );
  const page = (title: string, children: ReactNode) => (
    <section className="flex flex-col gap-6">
      <ScreenHeader eyebrow={app.networkName} title={title} />
      {children}
    </section>
  );
  const again = (
    <Panel title="Type the code again">
      <CodeForm />
    </Panel>
  );
  if (code === undefined) {
    return page(
      "Approve with a code",
      <>
        <Notice tone="danger" title="This is not a code">
          A code has eight letters and digits, such as K7QF-2MXP.
        </Notice>
        {again}
      </>,
    );
  }
  if (!here) return page("Approve", <OtherNetwork chain={chain} networkName={app.networkName}>Nothing was read or approved.</OtherNetwork>);
  if (book === undefined || registry === undefined) return page("Approve", <NotDeployed contract="the tab book" network={app.networkName} />);
  if (relay === undefined) {
    return page(
      "Approve",
      <Notice tone="muted" title="Requests cannot be opened here">
        This build of Tab has no relay for {app.networkName}.
      </Notice>,
    );
  }
  if (app.versions.state === "ready" && !app.features.agentServices) {
    return page(
      "Approve",
      app.versions.value.book === undefined ? (
        <ReadError what="Tab's contracts" message="ME Network did not say which version they are. Reload this page to try again." />
      ) : (
        <Notice tone="muted" title={`Not open on ${app.networkName} yet`}>
          Websites and agents can ask for an approval once version 2 of Tab&apos;s contracts is live here. It is on Testnet now.
        </Notice>
      ),
    );
  }
  if (found.state === "idle" || found.state === "loading") return page("Approve", <Loading what="the request" />);
  if (found.state === "error") return page("Approve", <ReadError what="the request" message={found.message} onRetry={reload} />);
  if (found.value === null) {
    return page(
      "Approve with a code",
      <>
        <Notice tone="danger" title="No request has this code">
          {showConnectCode(code)} was mistyped, ran out, or belongs to the other network. You are on {app.networkName}.
        </Notice>
        {again}
      </>,
    );
  }
  if (!found.value.ok) {
    const { title, text } = found.value.error;
    return page(
      "Approve",
      <Notice tone="danger" title={title} testId="approve-refused">
        {text}
      </Notice>,
    );
  }
  return <ApproveLoaded key={code} code={code} relay={relay} query={query} book={book} {...found.value.value} />;
}

const wait = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
/** How long the page watches the chain for a website that finishes without saying so. */
const FINISH_LOOKS = 15;
const FINISH_EVERY_MS = 3_000;

/** Whether the service was authorised by the approved key, which is the website's own last step. */
async function isSetUp(query: Query, book: string, { request, address }: CheckedRequest, now: () => number): Promise<boolean> {
  const read = await query<Book.AuthorisationsResponse>(book, { authorisations: { agent: address, limit: 100 } });
  return read.ok && read.value.authorisations.some((auth) => auth.service_id === request.service && auth.expiry > now() && !endedByWebsite(auth.expiry, now()));
}

function ApproveLoaded({ code, relay, query, book, checked, asker }: Loaded & { readonly code: string; readonly relay: Relay; readonly query: Query; readonly book: string }) {
  const app = useApp();
  const { request } = checked;
  const name = askerName(checked);
  const { assets } = app.endpoints.network;
  const now = chainNowSeconds(app.heartbeat) ?? Math.floor(Date.now() / 1000);
  const nowRef = useRef(now);
  nowRef.current = now;
  const left = useRef(false);
  useEffect(() => {
    left.current = false;
    return () => {
      left.current = true;
    };
  }, []);

  const at = useMemo<Site | undefined>(() => (request.answerUrl === null || request.ref === null ? undefined : createSite(request.answerUrl, request.ref)), [request]);
  const reach = reachOf(checked);
  const [proof, setProof] = useState<Proof>(reach === "asked" ? "asking" : reach);
  const proving = useRef<Promise<boolean> | undefined>(undefined);
  useEffect(() => {
    if (at === undefined) return;
    let stopped = false;
    proving.current = proveSite(checked, at);
    void proving.current.then((proved) => {
      if (!stopped) setProof(proved ? "confirmed" : "unconfirmed");
    });
    return () => {
      stopped = true;
    };
  }, [at, checked]);

  const [limits, setLimits] = useState<Limits>(() => ({
    caps: Object.fromEntries(request.caps.map(({ denom, max }) => [denom, formatBaseUnits(BigInt(max), assets.find((asset) => asset.denom === denom)?.decimals ?? 0)])),
    until: utcInputValue(nowRef.current + (request.lasts ?? 0)),
  }));
  const [stage, setStage] = useState<Stage>({ at: "review" });
  const { terms, errors } = approvalTerms(request, limits, assets, now);

  const did = app.wallet.status === "connected" && app.owner.state === "ready" ? app.owner.value?.did : undefined;
  const [asked, reloadAsked] = useRead(did !== undefined, () => loadAsked(query, book, did ?? "", checked, asker, nowRef.current), [did, book, checked, asker]);

  /** The website finishes its own side: told, where it can be, and seen on chain where it cannot. */
  const finish = async () => {
    if (request.kind === "agent") return setStage({ at: "done", ready: true });
    setStage({ at: "finishing" });
    const told = await at?.landed();
    let ready = told?.ok === true && told.value.state === "active";
    for (let look = 0; !ready && !left.current && look < FINISH_LOOKS; look += 1) {
      ready = await isSetUp(query, book, checked, () => nowRef.current);
      if (!ready) await wait(FINISH_EVERY_MS);
    }
    if (!left.current) setStage({ at: "done", ready });
  };

  // Approved already, by this person: a reload, or a page left before the website was told.
  const mine = asked.state === "ready" && asked.value.taken !== null && asked.value.taken.did === did && !asked.value.taken.over;
  const resumed = useRef(false);
  useEffect(() => {
    if (!mine || resumed.current || stage.at !== "review") return;
    resumed.current = true;
    void finish();
    // `finish` is rebuilt every render and runs once here.
  }, [mine, stage.at]);

  const lookAgain = () => {
    resumed.current = false;
    reloadAsked();
  };

  const approve = async () => {
    if (terms === undefined || did === undefined) return;
    resumed.current = true;
    setStage({ at: "asking", through: false });
    // Somebody quicker than the website's answer would sign without having read that it gave none.
    if (proof === "asking" && (await proving.current) === false) {
      if (!left.current) setStage({ at: "review", problem: `${checked.site === null ? name : new URL(checked.site).host} did not confirm that this came from it. Read what it says under Who asks, and press again only if you still want to go on.` });
      return;
    }
    if (left.current) return;
    const consent = await askConsent(code, checked, did, { relay, at, wait, stopped: () => left.current, onWaiting: () => setStage({ at: "asking", through: true }) });
    if (left.current) return;
    if (!consent.ok) {
      // Approved in another window meanwhile: this page then reads so, and goes on.
      lookAgain();
      return setStage({ at: "review", problem: troubleOf(consent.error, name) });
    }
    setStage({ at: "signing" });
    const outcome = await app.sign({
      type: "execute",
      kind: "tab-book",
      contract: book,
      msg: approvalMessage(checked, terms, consent.value),
      funds: [],
      title: request.kind === "agent" ? "Add the agent" : `Approve ${request.service}`,
    });
    const landed = outcome.status?.phase === "final" || outcome.status?.phase === "included";
    if (landed) return finish();
    // Not on chain as far as this page saw: somebody else may have been first, or it lands later. What is there now says which.
    lookAgain();
    const sent = outcome.status !== undefined && outcome.status.phase !== "failed";
    setStage({ at: "review", ...(sent ? { problem: "It was sent and is not on chain yet. This page goes on once it is; press again to look." } : outcome.error === undefined ? {} : { problem: outcome.error.message }) });
  };

  const decline = async () => {
    const declined = await relay.decline(code);
    const told = declined.ok || declined.error.code === "CONNECT_REQUEST_DECLINED";
    setStage(told ? { at: "declined" } : { at: "review", problem: troubleOf(declined.error, name) });
  };

  const standing = standingOf();
  if (stage.at === "review" && now >= request.expiresAt && !mine) {
    return (
      <section className="flex flex-col gap-6">
        <ScreenHeader eyebrow={app.networkName} title="This request ran out" />
        <Notice tone="muted" title="Nothing was approved">
          A request is good for 15 minutes. Start again on the website or in the tool that sent you here.
        </Notice>
        <Back checked={checked} />
      </section>
    );
  }
  return (
    <ApproveView
      networkName={app.networkName}
      code={code}
      checked={checked}
      asker={asker}
      assets={assets}
      now={now}
      proof={proof}
      standing={standing}
      stage={stage}
      limits={limits}
      errors={errors}
      onLimits={setLimits}
      onRegister={() => void app.sign({ type: "execute", kind: "tab-book", contract: book, msg: { register_owner: {} }, funds: [], title: "Open your tab" })}
      onApprove={() => void approve()}
      onDecline={() => void decline()}
      onRetry={() => {
        app.refreshIdentity();
        reloadAsked();
      }}
      fees={request.kind === "agent" && app.wallet.address !== undefined ? <AgentFees agent={checked.address} book={book} owner={app.wallet.address} query={query} /> : undefined}
    />
  );

  function standingOf(): Standing {
    const { wallet, identity, owner, network } = app;
    if (wallet.status !== "connected") {
      if (!app.walletSettled && wallet.status !== "error") return { at: "reading", what: "your wallet" };
      return { at: "wallet", choice: <WalletChoice none={`On a phone, open Tab inside ME Pass, choose Apps, then Enter a code, and type ${showConnectCode(code)}. On a computer, install the Meta Earth Wallet extension or Keplr, then reload this page.`} /> };
    }
    if (wallet.signer?.kind === "mepass" && network === "testnet") return { at: "mepass" };
    const failed = [identity, owner, asked].find((read): read is Extract<Loadable<never>, { state: "error" }> => read.state === "error");
    if (failed !== undefined) return { at: "error", message: failed.message };
    if (identity.state !== "ready" || owner.state !== "ready") return { at: "reading", what: "your ME ID" };
    const card = identityCard(identity.value);
    if (!card.canRegister) return { at: "no-id", card };
    if (owner.value === null) {
      const level = levelHold(request, card.kycLevel ?? 0);
      return level === undefined ? { at: "register", card } : { at: "hold", hold: level };
    }
    if (asked.state !== "ready") return { at: "reading", what: "your tab" };
    if (asked.value.taken !== null && asked.value.taken.did !== owner.value.did) {
      return { at: "hold", taken: true, hold: { title: "Somebody else approved this", text: "Another ME ID approved it first, and only one can. Start again on the website or in the tool that sent you here." } };
    }
    const hold = holdOf(request, { kycLevel: card.kycLevel ?? 0, frozen: owner.value.frozen }, asked.value);
    if (hold !== undefined) return { at: "hold", hold };
    return { at: "able", did: owner.value.did, asked: asked.value, cautions: cautionsOf(request, asker, asked.value, owner.value.did, amountText) };
  }
}
