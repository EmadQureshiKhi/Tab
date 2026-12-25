/**
 * Tab Connect: a customer approves a website once, in Tab, with a cap and an end
 * date, and the website charges that approval: by use, or a fixed amount each
 * period.
 *
 * {@link createTabConnect} is the server's side. It keeps no database: every
 * customer's key is made from one secret, and what each has approved is read from
 * the chain. The customer pays later, sees every charge in Tab, and can stop the
 * website there at any time.
 *
 * Run one process per operator key, as for everything that records deliveries.
 */

import { randomBytes } from "node:crypto";

import {
  accountName,
  CONNECT_LASTS_SECS,
  connectKeyBytes,
  connectUrlProblem,
  isPlanEvery,
  isPlanId,
  keySigner,
  MAX_PLAN_PAYMENTS,
  type MeKey,
  MeSigningClient,
  planLabel,
  readConnectRequest,
  sameTerms,
  showConnectCode,
  signAddAgentConsent,
  signConnectOrigin,
  signConnectRequest,
  writeConnectRequest,
  type ConnectRequest,
  type PlanEvery,
  type PlanTerms,
} from "@tabai/chain";
import { isToolName, networkFor, ok, parseDisplayAmount, UINT128_MAX, type MeAsset, type Result } from "@tabai/shared";
import { toBase64, toHex } from "@cosmjs/encoding";

import type { ApiFetch } from "../api/fetch.js";
import { fail, validationError } from "../errors.js";
import { sha256Hex } from "../hash.js";
import { defaultLogger } from "../logger.js";
import { openMeService, type OpenMeServiceOptions } from "../me/open-service.js";
import { createMeTabBookClient } from "../me/tab-book-client.js";

import { createApprovals, type Approval, type Circumstances, type Newest, type Standing } from "./approvals.js";
import { createCharges, reasonIn, refusedFor, unheard, type Charge, type Owed, type Recorded } from "./charges.js";
import { createCustomerKeys, customerProblem, type RequestNote } from "./keys.js";
import { createPlanTimes, nextPayment, paidUpTo, periodDue, planConnection, planOf, type PlanTime } from "./plans.js";
import { reason, type ConnectReason } from "./reasons.js";
import { createConnectRelay, type RelayRequest } from "./relay.js";

/** Tab's own app, where people approve. */
export const TAB_APP_URL = "https://tabai.tech";

/** What charging by use may come to. */
export interface UsageOptions {
  /** The most an approval may ever be charged unless the customer picks another figure: coins, as text (`"0.5"`). */
  readonly cap: string;
  /** `umec` or `uusdt`. */
  readonly denom: string;
  /** How long an approval lasts unless the customer picks another end: `"90d"`, `"12h"`. */
  readonly lasts: string;
}

/** A fixed amount each period: the price is the tool's in the registry. */
export interface PlanOptions {
  /** The tool of the service's price list that one period is charged as. */
  readonly tool: string;
  readonly denom: string;
  /**
   * `day`, `week`, `month`, `year`, or a number of seconds. Never change it on a
   * plan somebody has: add a plan with another id, and keep this one for them.
   * Nobody has approved a plan at its new pace, and what they paid was for the old one.
   */
  readonly every: PlanEvery;
  /** How many payments one approval covers, 120 at most. */
  readonly payments: number;
}

export interface TabConnectOptions extends Omit<OpenMeServiceOptions, "denoms"> {
  /**
   * 32 random bytes or more (`openssl rand -hex 32`). Every customer's key is
   * made from it: keep it out of your code, and never change it.
   */
  readonly secret: string | Uint8Array;
  /** Where your site is, such as `https://shop.example`; `http://localhost:3000` while you build it. */
  readonly siteUrl: string;
  /** Where the handler is mounted on it. Defaults to `/tab`. */
  readonly path?: string;
  /** Charging by use. */
  readonly usage?: UsageOptions;
  /** Plans, by an id of up to 20 lower-case letters, digits, `-` and `_`. */
  readonly plans?: Readonly<Record<string, PlanOptions>>;
  /** Tab's app unless named. */
  readonly appUrl?: string;
  /** Tab's own data API on the network unless named. */
  readonly relayUrl?: string;
  /** Reaches the relay; the host's own `fetch` unless given. */
  readonly fetchImpl?: ApiFetch;
  /** A ready signing client over the operator's key. */
  readonly signing?: MeSigningClient;
  /** Signs as a customer key, whose fees `feeGranter` pays. */
  readonly signingFor?: (key: MeKey, feeGranter: string) => MeSigningClient;
  /** Waits; injected in tests. */
  readonly wait?: (ms: number) => Promise<void>;
}

/** Which connection of a customer: without a plan, the one that is charged by use. */
export interface Which {
  readonly plan?: string | undefined;
}

export type ConnectionState = "none" | "finishing" | "active" | "blocked" | "ended";

/** What a customer has approved, as the chain has it now. */
export interface Connection {
  /**
   * `none`: never approved. `finishing`: approved, and usable in a few seconds.
   * `active`. `blocked`: nothing can be charged until the customer, or Tab, puts
   * something right. `ended`: only a new approval goes on.
   */
  readonly state: ConnectionState;
  /** Why it is not active, in words for the customer. */
  readonly reason: ConnectReason | null;
  readonly plan: string | null;
  /** The customer's key on chain, as Tab lists it; `null` when nothing was approved. */
  readonly key: string | null;
  /** The ME ID that pays. */
  readonly did: string | null;
  readonly denom: string;
  /** Base units. */
  readonly cap: bigint;
  readonly spent: bigint;
  /** When the approval runs out, in Unix seconds. */
  readonly until: number | null;
  /** For a plan, through when it was paid. */
  readonly paidThrough: number | null;
}

/** Whether a customer has what a plan gives. */
export interface Subscription {
  /** Whether they have paid for now. It stays true to the end of what was paid, also once they cancelled, unless the payment was given back after a dispute. */
  readonly active: boolean;
  /** Unix seconds; `null` when nothing was ever paid. */
  readonly paidThrough: number | null;
  /** When the next payment falls due; `null` when none will. */
  readonly nextPayment: number | null;
  /** Why it is not active, or why the period now due was not paid. */
  readonly reason: ConnectReason | null;
  /** The payment this call made. */
  readonly charge: Charge | null;
  readonly connection: Connection;
}

/** A request to connect, waiting for the customer. */
export interface ConnectInvitation {
  /** What the customer can type in Tab: `K7QF-2MXP`. */
  readonly code: string;
  /** Where it opens in Tab. */
  readonly url: string;
  /** Unix seconds. */
  readonly expiresAt: number;
  /** What {@link TabConnect.progress} takes to say how it is doing. Only your server can read it, so the customer's page can hold it. */
  readonly ticket: string;
}

/** How a request to connect is doing. */
export interface InvitationProgress {
  /** `approved`: its approval is on chain; {@link TabConnect.connection} says whether it can be used yet. */
  readonly status: "open" | "approved" | "declined" | "expired";
  /** Whether the customer has it on their screen. */
  readonly opened: boolean;
}

/** What is offered, at the registry's prices now. */
export type Offer =
  | { readonly plan: null; readonly denom: string; readonly cap: bigint; readonly lasts: number }
  | { readonly plan: string; readonly denom: string; readonly unitPrice: bigint; readonly every: PlanEvery; readonly payments: number };

export interface TabConnect {
  readonly chainId: string;
  readonly serviceId: string;
  /** What this server was set up with, for the handler and the button. */
  readonly site: { readonly origin: string; readonly path: string; readonly appUrl: string; readonly plans: readonly string[]; readonly usage: boolean };
  readonly asset: (denom: string) => MeAsset;

  offer(which?: Which): Promise<Result<Offer>>;
  /**
   * Makes a request the customer can approve in Tab, or gives them the one that
   * is still open. One who is connected already is refused, unless `again` says
   * that a new approval is wanted, for a higher cap or a later end; the old one
   * ends once the new one stands. `account` is shown to whoever approves: name
   * it by what is theirs alone, such as a confirmed email address.
   */
  invite(customer: string, options?: Which & { readonly account?: string | undefined; readonly again?: boolean | undefined }): Promise<Result<ConnectInvitation>>;
  /** Looks at a request once, by its ticket, and answers whoever wants to approve it. Call it every few seconds while the customer is at it. */
  progress(customer: string, ticket: string): Promise<Result<InvitationProgress>>;

  /** What a customer has approved. `wait` waits for an approval to be finished instead of answering `finishing`. */
  connection(customer: string, options?: Which & { readonly wait?: boolean | undefined }): Promise<Result<Connection>>;
  /** Whether `units` of a tool would be charged now, and why not. The book has the last word when it is charged. */
  check(customer: string, use: { readonly tool: string; readonly units?: number }): Promise<Result<{ readonly chargeable: boolean; readonly amount: bigint; readonly reason: ConnectReason | null }>>;
  /**
   * Charges by use. `id` is your own for this charge, an order number for one:
   * asked for again with it, nothing is charged twice, so when the answer is
   * lost, ask again.
   */
  charge(customer: string, use: { readonly tool: string; readonly units?: number; readonly id: string }): Promise<Result<Charge>>;
  /** Whether a customer has paid for a plan now. Charges the period when it is due, once. */
  subscription(customer: string, plan: string): Promise<Result<Subscription>>;
  /**
   * What this customer was charged and is not settled yet, and by when it has to
   * be, so you can remind them; `null` when nobody approved. They settle in Tab.
   */
  owed(customer: string, which?: Which): Promise<Result<Owed | null>>;
  /** Ends an approval from this side. What was charged stays to be settled; what was paid for stays paid. */
  end(customer: string, which?: Which): Promise<Result<Connection>>;

  /** The consent of a request's key for the person who wants to approve it. For the handler. */
  consent(sealed: string, did: string): Promise<Result<{ readonly signature: string }>>;
  /** Shows that a request came from this site. For the handler. */
  prove(sealed: string, challenge: string): Result<{ readonly signature: string }>;
  /** Told by Tab's page that an approval has landed: finishes it. For the handler. */
  landed(sealed: string): Promise<Result<Connection>>;

  /** Resolves once everything this server has begun is done. Await it before the process exits. */
  drained(): Promise<void>;
}

const REQUEST_SECS = 900;
const FRESH_MS = 60_000;
/** A request with less left than this is not given to anybody again. */
const REUSED_SECS = 300;
/** As many ME IDs as Tab lets look at one request: whoever comes later needs another. */
const REQUEST_PEOPLE = 5;
/** How many requests one customer may have made anew in a while: Tab allows a website only so many. */
const ASKS = { most: 5, secs: 300 } as const;
const DURATION = /^([1-9][0-9]{0,5})([smhdw])$/;
const UNIT_SECS = { s: 1, m: 60, h: 3_600, d: 86_400, w: 604_800 } as const;
const USAGE = "usage";
const MAX_CHARGE_ID_BYTES = 200;

/** What a connection is set up to charge. */
interface Terms {
  readonly plan: string | null;
  readonly connection: string;
  readonly denom: string;
}

const secondsOf = (text: string): number | undefined => {
  const [, count, unit] = DURATION.exec(text) ?? [];
  return count === undefined ? undefined : Number(count) * UNIT_SECS[unit as keyof typeof UNIT_SECS];
};

/** Reads and checks the options that need no chain. */
function readSetup(options: TabConnectOptions, chainId: string, assetOf: (denom: string) => MeAsset | undefined) {
  const wrong = (message: string): Result<never> => validationError("CONNECT_OPTIONS_INVALID", message);
  let site: URL;
  let app: URL;
  try {
    [site, app] = [new URL(options.siteUrl), new URL(options.appUrl ?? TAB_APP_URL)];
  } catch {
    return wrong("siteUrl is your site's address, such as https://shop.example or http://localhost:3000");
  }
  if (site.pathname !== "/" || site.search !== "" || site.hash !== "") return wrong(`siteUrl is an origin alone, such as ${site.origin}; where the handler is mounted goes in \`path\``);
  const returns = connectUrlProblem("returnUrl", `${site.origin}/`, chainId);
  if (returns !== undefined) return wrong(returns.replace("returnUrl", "siteUrl"));
  const path = options.path ?? "/tab";
  if (!/^(\/[A-Za-z0-9._~-]+)+$/.test(path)) return wrong("path is where the handler is mounted, such as /tab or /api/tab");

  const { usage } = options;
  const plans = Object.entries(options.plans ?? {});
  if (usage === undefined && plans.length === 0) return wrong("name what customers approve: `usage`, `plans`, or both");
  let use: { readonly denom: string; readonly cap: bigint; readonly lasts: number } | undefined;
  if (usage !== undefined) {
    const asset = assetOf(usage.denom);
    const cap = asset === undefined || typeof usage.cap !== "string" ? undefined : parseDisplayAmount(usage.cap, asset.decimals);
    if (asset === undefined) return wrong(`usage.denom is umec or uusdt, where the network has it, not ${JSON.stringify(usage.denom)}`);
    if (cap === undefined || cap <= 0n || cap > UINT128_MAX) return wrong('usage.cap is an amount in coins above zero, as text, such as "0.5"');
    const lasts = secondsOf(usage.lasts);
    if (lasts === undefined || lasts < CONNECT_LASTS_SECS.min || lasts > CONNECT_LASTS_SECS.max) return wrong('usage.lasts is how long an approval lasts, such as "90d": five minutes at least, 366 days at most');
    use = { denom: usage.denom, cap, lasts };
  }
  for (const [id, plan] of plans) {
    if (!isPlanId(id)) return wrong(`${JSON.stringify(id)} is no plan id: up to 20 lower-case letters, digits, - and _`);
    if (assetOf(plan.denom) === undefined) return wrong(`the denom of plan ${id} is umec or uusdt, where the network has it`);
    if (!isToolName(plan.tool)) return wrong(`the tool of plan ${id} is one of your service's price list`);
    if (!isPlanEvery(plan.every)) return wrong(`plan ${id} is paid every day, week, month or year, or every so many seconds from 60 to a year`);
    if (!Number.isSafeInteger(plan.payments) || plan.payments < 1 || plan.payments > MAX_PLAN_PAYMENTS) return wrong(`plan ${id} has 1 to ${MAX_PLAN_PAYMENTS} payments`);
  }
  // Tab's page can only call an address on the internet; the relay carries the answers of any other.
  const answerUrl = `${site.origin}${path}/answer`;
  return ok({ origin: site.origin, appOrigin: app.origin, path, use, plans: new Map(plans), answerUrl: connectUrlProblem("answerUrl", answerUrl, chainId) === undefined ? answerUrl : null });
}

/** Connects to the network, checks that this server can charge for the service, and returns its side of Tab Connect. */
export async function createTabConnect(options: TabConnectOptions): Promise<Result<TabConnect>> {
  const logger = options.logger ?? defaultLogger;
  const now = options.now ?? Date.now;
  const seconds = (): number => Math.floor(now() / 1000);
  const wait = options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const denoms = [...new Set([...(options.usage === undefined ? [] : [options.usage.denom]), ...Object.values(options.plans ?? {}).map((plan) => plan.denom)])];
  const service = await openMeService({ ...options, denoms, logger });
  if (!service.ok) return service;
  const opened = service.value;
  const { chainId, book, operator, chain } = opened;
  const serviceId = options.serviceId;

  const setup = readSetup(options, chainId, (denom) => (denoms.includes(denom) ? opened.asset(denom) : undefined));
  if (!setup.ok) return setup;
  const { origin, appOrigin, path, use, plans, answerUrl } = setup.value;
  const version = await opened.versions.capabilities();
  if (!version.ok) return version;
  if (!version.value.agentServices || !version.value.requestHashes) {
    return fail("UNAVAILABLE", "BOOK_TOO_OLD", `Tab Connect needs tab-book 0.6.0 or later, where a customer can limit a key to one service, and the one on ${chainId} is ${version.value.version}`);
  }
  const keys = createCustomerKeys(options.secret, { chainId, book: book.address, serviceId });
  if (!keys.ok) return keys;
  const { keyOf, seal, open, sealTicket, openTicket, chargeMark } = keys.value;

  const signing = options.signing ?? new MeSigningClient(chain, keySigner(operator));
  const signingFor = options.signingFor ?? ((key: MeKey, feeGranter: string) => new MeSigningClient(chain, keySigner(key), { feeGranter }));
  const recorder = createMeTabBookClient({ signing, book, versions: opened.versions, now });
  const approvals = createApprovals({ opened, keys: keys.value, signing, signingFor, seconds, wait, logger });
  const charges = createCharges({ opened, recorder, seconds, wait });
  const times = createPlanTimes({ approvals, book, charges, serviceId, seconds });
  const network = networkFor(chainId)?.key;
  const relay = createConnectRelay({
    ...(options.relayUrl === undefined ? { network: network === "mainnet" ? "mainnet" : "testnet" } : { baseUrl: options.relayUrl }),
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });

  /** What this server does without anybody waiting for it. */
  const background = new Set<Promise<unknown>>();
  const inBackground = <T>(work: Promise<T>): Promise<T> => {
    background.add(work);
    const forget = (): void => void background.delete(work);
    work.then(forget, forget);
    return work;
  };

  // ---- what is asked for

  const termsOf = (customer: string, { plan }: Which): Result<Terms> => {
    const wrong = customerProblem(customer);
    if (wrong !== undefined) return validationError("CUSTOMER_INVALID", wrong);
    if (plan === undefined) return use === undefined ? validationError("PLAN_MISSING", `this server charges by plan only: ${[...plans.keys()].join(", ")}`) : ok({ plan: null, connection: USAGE, denom: use.denom });
    const found = plans.get(plan);
    return found === undefined ? validationError("PLAN_UNKNOWN", `there is no plan ${JSON.stringify(plan)}`) : ok({ plan, connection: planConnection(plan, found.every), denom: found.denom });
  };

  /** A plan at the registry's price now. */
  const planTerms = async (id: string): Promise<Result<PlanTerms>> => {
    const { tool, denom, every, payments } = plans.get(id) as PlanOptions;
    const price = await charges.priceOf(tool, denom);
    if (!price.ok) return price;
    if (price.value === undefined) return refusedFor(reason("NOT_PRICED"), { tool, denom });
    return ok({ id, denom, unitPrice: price.value, every, payments });
  };

  const offer = async (which: Which = {}): Promise<Result<Offer>> => {
    const terms = termsOf("anybody", which);
    if (!terms.ok) return terms;
    if (terms.value.plan === null) return ok({ plan: null, ...(use as NonNullable<typeof use>) });
    const plan = await planTerms(terms.value.plan);
    if (!plan.ok) return plan;
    const { id, ...rest } = plan.value;
    return ok({ plan: id, ...rest });
  };

  // ---- where a connection stands

  interface Seen {
    readonly newest: Newest;
    readonly standing: Standing | undefined;
    readonly time: PlanTime | undefined;
    /** What {@link described} goes by, when it was read beside the rest. */
    readonly ahead?: Ahead | undefined;
  }
  interface Ahead {
    readonly around: Promise<Circumstances>;
    readonly offered: Promise<Result<PlanTerms>> | undefined;
  }

  /** Paid subscriptions as last answered, by customer and plan. */
  const paid = new Map<string, { readonly at: number; readonly answer: Subscription }>();
  const paidId = (customer: string, plan: string): string => JSON.stringify([customer, plan]);

  /** Where an approval stands. `whole`: with everything it takes to say whether it can be charged, read side by side. */
  const look = async (customer: string, terms: Terms, whole = false): Promise<Result<Seen>> => {
    const offered = whole && terms.plan !== null ? unheard(planTerms(terms.plan)) : undefined;
    const newest = await approvals.newest(customer, terms.connection);
    if (!newest.ok) return newest;
    const { approval } = newest.value;
    if (approval === undefined) return ok({ newest: newest.value, standing: undefined, time: undefined });
    const ahead: Ahead | undefined = whole && !approval.info.revoked && approval.info.expiry > seconds() ? { around: unheard(approvals.circumstances(approval.info.did, terms.denom)), offered } : undefined;
    const standingRead = approvals.standingOf(approval, terms.denom);
    if (terms.plan === null) {
      const standing = await standingRead;
      return standing.ok ? ok({ newest: newest.value, standing: standing.value, time: undefined, ahead }) : standing;
    }
    // Approved anew: what was answered of the approval before it is out of date.
    const answered = paidId(customer, terms.plan);
    if (paid.get(answered)?.answer.connection.key !== approval.info.address) paid.delete(answered);
    const nonce = standingRead.then((standing) => (standing.ok ? ok(standing.value.nonce) : standing));
    const [standing, time] = await Promise.all([standingRead, times.of(approval, (plans.get(terms.plan) as PlanOptions).every, nonce)]);
    if (!standing.ok) return standing;
    if (!time.ok) return time;
    // A plan that was paid to its end has used up its cap, and says so in its own words.
    const done = time.value.terms !== undefined && time.value.paid >= time.value.terms.payments;
    const over = done && (standing.value.phase === "on" || standing.value.reason?.code === "CAP_USED");
    return ok({ newest: newest.value, standing: over ? { ...standing.value, phase: "over", reason: reason(time.value.givenBack ? "LAST_GIVEN_BACK" : "PLAN_DONE") } : standing.value, time: time.value, ahead });
  };

  const viewOf = (terms: Terms, { standing, time }: Seen, state: ConnectionState, why: ConnectReason | null): Connection => ({
    state,
    reason: why,
    plan: terms.plan,
    key: standing?.approval.info.address ?? null,
    did: standing?.approval.info.did ?? null,
    denom: terms.denom,
    cap: standing?.cap ?? 0n,
    spent: standing?.spent ?? 0n,
    until: standing?.approval.info.expiry ?? null,
    paidThrough: time === undefined || time.paidThrough === 0 ? null : time.paidThrough,
  });

  /** The first thing that stands in the way of charging `amount` under a live approval, or null. */
  const inTheWay = async (standing: Standing, amount: bigint, around?: Promise<Circumstances>): Promise<Result<ConnectReason | null>> => {
    if (standing.reason !== null) return ok(standing.reason);
    if (standing.cap - standing.spent < amount) return ok(reason("CAP_TOO_SMALL"));
    return around === undefined ? approvals.hindrance(standing.approval.info.did, standing.denom, amount) : approvals.hindranceIn(await around, amount);
  };

  /** Whether the key has yet to authorise the service: a node that is a block behind may not have shown it the approval. */
  const unfinished = ({ standing }: Seen): boolean => standing?.phase === "on" && standing.behind === "everything";

  /** Has the key authorise the service when it has yet to. Nobody can be charged before that. */
  const finished = async (customer: string, terms: Terms, seen: Seen): Promise<Result<Seen>> => {
    const { standing } = seen;
    if (standing?.phase !== "on" || standing.behind === "nothing") return ok(seen);
    const done = await inBackground(approvals.finish(standing));
    if (!done.ok) {
      const refusal = String(done.error.details?.["contractMessage"] ?? "");
      if (/at most \d+ counterparties/.test(refusal)) return refusedFor(reason("TOO_MANY_SERVICES"));
      // The book says why it authorises nothing for this person; its reasons are the ones that stand in the way of a charge.
      const why = refusal === "" ? ok(null) : await approvals.hindrance(standing.approval.info.did, standing.denom, 0n);
      if (why.ok && why.value !== null) return refusedFor(why.value);
      // Only the raise failed: what was authorised before still stands.
      return standing.behind === "raise" ? ok(seen) : done;
    }
    return look(customer, terms);
  };

  const connection = async (customer: string, asked: Which & { readonly wait?: boolean | undefined } = {}): Promise<Result<Connection>> => {
    const terms = termsOf(customer, asked);
    if (!terms.ok) return terms;
    let seen = await look(customer, terms.value, true);
    if (!seen.ok) return seen;
    const { standing } = seen.value;
    if (standing === undefined) return ok(viewOf(terms.value, seen.value, "none", null));
    if (standing.phase === "on" && standing.behind !== "nothing") {
      if (asked.wait === true) {
        const done = await finished(customer, terms.value, seen.value);
        if (!done.ok) {
          const why = reasonIn(done.error);
          return why === undefined ? ok(viewOf(terms.value, seen.value, "finishing", reason("FINISHING"))) : ok(viewOf(terms.value, seen.value, "blocked", why));
        }
        seen = done;
        if (unfinished(seen.value)) return ok(viewOf(terms.value, seen.value, "finishing", reason("FINISHING")));
      } else {
        void inBackground(approvals.finish(standing));
        if (standing.behind === "everything") return ok(viewOf(terms.value, seen.value, "finishing", reason("FINISHING")));
      }
    }
    return described(terms.value, seen.value);
  };

  /** A connection in full, once nothing is left to finish. */
  const described = async (terms: Terms, seen: Seen): Promise<Result<Connection>> => {
    const standing = seen.standing as Standing;
    if (standing.phase === "over") return ok(viewOf(terms, seen, "ended", standing.reason));
    let amount = 1n;
    if (terms.plan !== null) {
      const plan = await (seen.ahead?.offered ?? planTerms(terms.plan));
      if (!plan.ok) return plan;
      if (!sameTerms(seen.time?.terms, plan.value)) return ok(viewOf(terms, seen, "blocked", reason("TERMS_CHANGED")));
      if (periodDue(seen.time as PlanTime, plan.value, seconds()) !== null) amount = plan.value.unitPrice;
    }
    const why = await inTheWay(standing, amount, seen.ahead?.around);
    if (!why.ok) return why;
    const stands = why.value ?? (seen.time?.givenBack === true ? reason("GIVEN_BACK") : null);
    return ok(viewOf(terms, seen, stands === null ? "active" : "blocked", stands));
  };

  // ---- asking to connect

  /** The request each customer was given last, for each of their connections: pressed again, they get the same one while it is open. */
  const inviting = new Map<string, { readonly wanted: string; readonly code: string; readonly invitation: ConnectInvitation }>();
  /** When each customer had requests made anew. */
  const asks = new Map<string, readonly number[]>();

  const asksLately = (customer: string): readonly number[] => (asks.get(customer) ?? []).filter((at) => at > seconds() - ASKS.secs);

  const invite: TabConnect["invite"] = async (customer, asked = {}) => {
    const terms = termsOf(customer, asked);
    if (!terms.ok) return terms;
    const seen = await look(customer, terms.value);
    if (!seen.ok) return seen;
    const offered = await offer(asked);
    if (!offered.ok) return offered;
    const { standing, time, newest } = seen.value;
    if (standing !== undefined && standing.phase !== "over" && asked.again !== true) {
      const changed = offered.value.plan !== null && !sameTerms(time?.terms, { id: offered.value.plan, ...offered.value });
      if (!changed && standing.reason?.code !== "TAKEN_OFF" && time?.givenBack !== true) return fail("CONFLICT", "ALREADY_CONNECTED", "this customer has approved this already; to ask for a new approval, say `again: true`");
    }

    const { connection } = terms.value;
    const generation = newest.nextGeneration;
    const { key, readKey } = keyOf({ customer, connection, generation });
    const account = accountName(asked.account ?? "");
    const request = JSON.stringify([customer, connection]);
    const startsAt = time !== undefined && time.paidThrough > seconds() ? time.paidThrough : null;
    const wanted = JSON.stringify([generation, account, offered.value, startsAt], (_, item: unknown) => (typeof item === "bigint" ? item.toString(10) : item));
    const before = inviting.get(request);
    if (before?.wanted === wanted && before.invitation.expiresAt > seconds() + REUSED_SECS) {
      const still = await relay.read(before.code, readKey);
      if (still.ok && still.value.status === "open" && (still.value.people ?? []).length < REQUEST_PEOPLE) return ok(before.invitation);
    }
    if (asksLately(customer).length >= ASKS.most) {
      return fail("UNAVAILABLE", "ASKED_TOO_OFTEN", "You asked for many codes in a short time. Wait five minutes, then try again.", { retryable: true });
    }

    const issuedAt = seconds();
    const expiresAt = issuedAt + REQUEST_SECS;
    const nonce = randomBytes(16).toString("base64url");
    const what: Pick<ConnectRequest, "kind" | "caps" | "lasts" | "plan"> =
      offered.value.plan === null
        ? { kind: "app", caps: [{ denom: offered.value.denom, max: offered.value.cap.toString(10) }], lasts: offered.value.lasts, plan: null }
        : {
            kind: "plan",
            caps: [{ denom: offered.value.denom, max: (offered.value.unitPrice * BigInt(offered.value.payments)).toString(10) }],
            lasts: null,
            plan: {
              id: offered.value.plan,
              tool: (plans.get(offered.value.plan) as PlanOptions).tool,
              unitPrice: offered.value.unitPrice.toString(10),
              denom: offered.value.denom,
              every: offered.value.every,
              payments: offered.value.payments,
              startsAt,
            },
          };
    if (offered.value.plan !== null && planLabel({ id: offered.value.plan, ...offered.value }) === undefined) {
      return validationError("PLAN_UNLABELLED", `the terms of plan ${offered.value.plan} do not fit on chain: give it a shorter id, or a price with fewer digits`);
    }
    const payload = writeConnectRequest({
      chainId,
      book: book.address,
      ...what,
      signer: operator.address,
      service: serviceId,
      services: null,
      key: toBase64(key.pubkey),
      name: null,
      account,
      answerUrl,
      returnUrl: `${origin}/`,
      ref: seal({ customer, connection, generation, nonce, expiresAt }),
      issuedAt,
      expiresAt,
      nonce,
    });
    if (!payload.ok) return payload;
    const signature = signConnectRequest(payload.value, operator);
    if (!signature.ok) return signature;
    const left = await relay.create({ payload: payload.value, publicKey: toHex(operator.pubkey), signature: toHex(signature.value), readKeyHash: sha256Hex(readKey) });
    if (!left.ok) {
      return left.error.code === "RATE_LIMITED" ? fail("UNAVAILABLE", "TAB_BUSY", "Many people are connecting here right now. Try again in a minute.", { retryable: true, cause: left.error }) : left;
    }
    const code = showConnectCode(left.value.code);
    const ticket = sealTicket({ customer, connection, generation, code: left.value.code, expiresAt: left.value.expiresAt });
    const invitation: ConnectInvitation = { code, url: `${appOrigin}/approve/${code}?chain=${encodeURIComponent(chainId)}`, expiresAt: left.value.expiresAt, ticket };
    if (asks.size >= 10_000) asks.clear();
    asks.set(customer, [...asksLately(customer), seconds()]);
    if (inviting.size >= 10_000) inviting.clear();
    inviting.set(request, { wanted, code: left.value.code, invitation });
    return ok(invitation);
  };

  const consentOf = (key: MeKey, did: string): Result<string> => {
    const signature = signAddAgentConsent({ chainId, book: book.address, ownerDid: did }, key);
    return signature.ok ? ok(toHex(signature.value)) : signature;
  };

  const progress: TabConnect["progress"] = async (customer, sealed) => {
    // The relay is asked about requests of this customer's own and no others: whoever makes codes up would use up what it lets this server ask.
    const ticket = openTicket(sealed);
    if (ticket === undefined || ticket.customer !== customer) return validationError("TICKET_INVALID", "this is not a request that was made for this customer");
    const { connection, generation, code, expiresAt } = ticket;
    const newest = await approvals.newest(customer, connection);
    if (!newest.ok) return newest;
    if (newest.value.nextGeneration > generation) return ok({ status: "approved", opened: true });
    if (expiresAt + REQUEST_SECS <= seconds()) return ok({ status: "expired", opened: false });
    const { key, readKey } = keyOf({ customer, connection, generation });
    const seen: Result<RelayRequest> = await relay.read(code, readKey);
    if (!seen.ok) return seen.error.code === "CONNECT_REQUEST_NOT_FOUND" ? ok({ status: "expired", opened: false }) : seen;
    const request = readConnectRequest(seen.value.payload);
    if (seen.value.status === "open" && request.ok && request.value.key === toBase64(key.pubkey)) {
      for (const person of seen.value.people ?? []) {
        if (person.signature !== null) continue;
        const signature = consentOf(key, person.did);
        const given = signature.ok ? await relay.consent(code, person.did, signature.value, readKey) : signature;
        if (!given.ok) logger.warn("the relay did not take a consent; it is given again with the next look", { code: given.error.code });
      }
    }
    return ok({ status: seen.value.status, opened: seen.value.opened });
  };

  // ---- what Tab's page asks this server

  /** The request a sealed note is of, while it can still be approved. */
  const noted = (sealed: string): Result<RequestNote> => {
    const note = open(sealed);
    if (note === undefined) return fail("AUTHORISATION", "NOTE_INVALID", "this request was not made by this site");
    return note.expiresAt <= seconds() ? fail("CONFLICT", "CONNECT_REQUEST_EXPIRED", "this request ran out; ask for a new one") : ok(note);
  };

  const consent: TabConnect["consent"] = async (sealed, did) => {
    const note = noted(sealed);
    if (!note.ok) return note;
    const taken = await approvals.read(note.value.customer, note.value.connection, note.value.generation);
    if (!taken.ok) return taken;
    if (taken.value !== undefined) return fail("CONFLICT", "ALREADY_APPROVED", "this request was approved already");
    const signature = consentOf(keyOf(note.value).key, did);
    return signature.ok ? ok({ signature: signature.value }) : signature;
  };

  const prove: TabConnect["prove"] = (sealed, challenge) => {
    const note = noted(sealed);
    if (!note.ok) return note;
    const signature = signConnectOrigin({ chainId, origin, service: serviceId, request: note.value.nonce, challenge }, keyOf(note.value).key);
    return signature.ok ? ok({ signature: toHex(signature.value) }) : signature;
  };

  const landed: TabConnect["landed"] = async (sealed) => {
    // It may have been approved in its last second, so a request that ran out just now still counts.
    const note = open(sealed);
    if (note === undefined || note.expiresAt + REQUEST_SECS <= seconds()) return fail("AUTHORISATION", "NOTE_INVALID", "this request was not made by this site, or is over");
    return connection(note.customer, { plan: planOf(note.connection), wait: true });
  };

  // ---- charging

  /** A live approval, finished, or the refusal the customer is shown. */
  const chargeable = async (customer: string, terms: Terms, seen: Seen): Promise<Result<Seen & { readonly standing: Standing }>> => {
    if (seen.standing === undefined) return refusedFor(reason("NOT_CONNECTED"));
    const done = await finished(customer, terms, seen);
    if (!done.ok) return done;
    const { standing } = done.value;
    if (standing === undefined || unfinished(done.value)) return refusedFor(reason("FINISHING"));
    return standing.reason === null ? ok({ ...done.value, standing }) : refusedFor(standing.reason);
  };

  const useProblem = (tool: string, units: number): string | undefined => {
    if (!isToolName(tool)) return `${JSON.stringify(tool)} is not a tool of a price list`;
    return Number.isSafeInteger(units) && units >= 1 ? undefined : "units is a whole number of at least 1";
  };

  const check: TabConnect["check"] = async (customer, { tool, units = 1 }) => {
    const terms = termsOf(customer, {});
    if (!terms.ok) return terms;
    const wrong = useProblem(tool, units);
    if (wrong !== undefined) return validationError("CHARGE_INVALID", wrong);
    const price = await charges.priceOf(tool, terms.value.denom);
    if (!price.ok) return price;
    const amount = (price.value ?? 0n) * BigInt(units);
    const no = (why: ConnectReason) => ok({ chargeable: false, amount, reason: why });
    if (price.value === undefined) return no(reason("NOT_PRICED"));
    const seen = await look(customer, terms.value);
    if (!seen.ok) return seen;
    const live = await chargeable(customer, terms.value, seen.value);
    if (!live.ok) {
      const why = reasonIn(live.error);
      return why === undefined ? live : no(why);
    }
    const why = await inTheWay(live.value.standing, amount);
    if (!why.ok) return why;
    return why.value === null ? ok({ chargeable: true, amount, reason: null }) : no(why.value);
  };

  /**
   * The keys the book refused last. A refusal is a transaction the operator pays
   * for, so what stands in the way of these is read before anything is sent for
   * them again: somebody who tries over and over costs nothing more.
   */
  const refusedLast = new Set<string>();
  const keepOutcome = (key: string, outcome: Result<unknown>): void => {
    if (outcome.ok) refusedLast.delete(key);
    else if (reasonIn(outcome.error) !== undefined) {
      if (refusedLast.size >= 10_000) refusedLast.clear();
      refusedLast.add(key);
    }
  };

  const charging = new Map<string, Promise<Result<Charge>>>();
  const leftOf = ({ standing }: Seen): bigint => (standing === undefined ? 0n : standing.cap - standing.spent);

  const charge: TabConnect["charge"] = async (customer, { tool, units = 1, id }) => {
    const terms = termsOf(customer, {});
    if (!terms.ok) return terms;
    const wrong = useProblem(tool, units) ?? (typeof id !== "string" || id === "" || Buffer.byteLength(id) > MAX_CHARGE_ID_BYTES ? `id is your own for this charge, as text of up to ${MAX_CHARGE_ID_BYTES} bytes` : undefined);
    if (wrong !== undefined) return validationError("CHARGE_INVALID", wrong);
    // Two calls with one id are one charge. One that asks for something else under it waits, and is then told so.
    const same = JSON.stringify([customer, id]);
    const before = charging.get(same);
    if (before !== undefined) {
      const first = await before;
      if (first.ok && first.value.tool === tool && first.value.units === units) return ok({ ...first.value, before: true });
      if (!first.ok) return first;
    }
    const take = async (seen: Seen): Promise<Result<Charge>> => {
      const live = await chargeable(customer, terms.value, seen);
      if (!live.ok) return reasonIn(live.error) === undefined ? live : ((await chargedBefore(customer, terms.value, seen, tool, units, id)) ?? live);
      const { standing } = live.value;
      const { info, key } = standing.approval;
      const people = await approvals.peopleBefore(customer, key.connection, key.generation);
      if (!people.ok) return people;
      const once = (look?: (amount: bigint) => Promise<Result<ConnectReason | null>>): Promise<Result<Charge>> =>
        charges.once({ key: key.key, did: info.did, denom: terms.value.denom, people: people.value, left: standing.cap - standing.spent, nonce: standing.nonce }, tool, units, chargeMark(customer, id), look);
      let charged = await once(refusedLast.has(info.address) ? (amount) => inTheWay(standing, amount) : undefined);
      if (!charged.ok && (await creditRaised(charged, standing, tool, units))) charged = await once();
      keepOutcome(info.address, charged);
      return charged.ok ? charged : explained(charged, standing, tool, units);
    };
    const doing = (async (): Promise<Result<Charge>> => {
      const seen = await look(customer, terms.value);
      if (!seen.ok) return seen;
      const answer = await take(seen.value);
      if (answer.ok || !["CAP_USED", "CAP_TOO_SMALL"].includes(reasonIn(answer.error)?.code ?? "")) return answer;
      // The customer may have raised it a moment ago, and the node that was asked did not know yet.
      const again = await look(customer, terms.value);
      return again.ok && leftOf(again.value) > leftOf(seen.value) ? take(again.value) : answer;
    })().finally(() => charging.delete(same));
    charging.set(same, doing);
    return inBackground(doing);
  };

  /**
   * What was charged under this id while it could be. An approval that is used
   * up, stopped or held refuses the next charge, and not the one that is on the
   * tab already.
   */
  const chargedBefore = async (customer: string, { connection, denom }: Terms, { newest, standing }: Seen, tool: string, units: number, id: string): Promise<Result<Charge> | undefined> => {
    if (standing === undefined) return undefined;
    const people = await approvals.peopleBefore(customer, connection, newest.nextGeneration);
    if (!people.ok) return people;
    return charges.already({ agent: standing.approval.info.address, nonce: standing.nonce }, people.value, denom, tool, units, chargeMark(customer, id));
  };

  /** Whether a charge refused for credit may go through now, the customer's limit being raised to what it is worth today. */
  const creditRaised = async (refused: Result<unknown>, { approval, denom }: Standing, tool: string, units: number): Promise<boolean> => {
    if (refused.ok || reasonIn(refused.error)?.code !== "CREDIT_USED") return false;
    const price = await charges.priceOf(tool, denom);
    if (!price.ok || price.value === undefined) return false;
    const raised = await approvals.raiseLimit(approval.info.did, denom, price.value * BigInt(units));
    if (!raised.ok) logger.warn("a customer's credit limit could not be raised", { code: raised.error.code, message: raised.error.message });
    return raised.ok && raised.value;
  };

  /** A refusal for credit says whether settling helps: it does only when something is open. */
  const explained = async (refused: Result<never>, standing: Standing, tool: string, units: number): Promise<Result<never>> => {
    if (refused.ok || refused.error.code !== "CREDIT_USED") return refused;
    const price = await charges.priceOf(tool, standing.denom);
    const why = await approvals.hindrance(standing.approval.info.did, standing.denom, (price.ok ? (price.value ?? 1n) : 1n) * BigInt(units));
    return why.ok && why.value !== null ? refusedFor(why.value) : refused;
  };

  // ---- plans

  const paying = new Map<string, Promise<Result<Subscription>>>();

  const subscription: TabConnect["subscription"] = async (customer, plan) => {
    const terms = termsOf(customer, { plan });
    if (!terms.ok) return terms;
    const id = paidId(customer, plan);
    const known = paid.get(id);
    // What was paid stays paid, so a customer who opens page after page is not looked up for each.
    if (known !== undefined && now() - known.at < FRESH_MS && (known.answer.paidThrough ?? 0) > seconds()) return ok({ ...known.answer, charge: null });
    const before = paying.get(id);
    if (before !== undefined) return before;
    const doing = pay(customer, terms.value)
      .then((answer) => {
        if (paid.size >= 10_000) paid.clear();
        if (answer.ok && answer.value.active) paid.set(id, { at: now(), answer: answer.value });
        else paid.delete(id);
        return answer;
      })
      .finally(() => paying.delete(id));
    paying.set(id, doing);
    return inBackground(doing);
  };

  /** Where a plan stands, after charging the period that is due. */
  const pay = async (customer: string, terms: Terms, attempt = 1): Promise<Result<Subscription>> => {
    const looked = await look(customer, terms, true);
    if (!looked.ok) return looked;
    let seen = looked.value;
    const answer = (why: ConnectReason | null, made: Charge | null, view: Connection): Result<Subscription> => {
      const active = (view.paidThrough ?? 0) > seconds();
      const goesOn = seen.time !== undefined && view.state !== "ended" && view.state !== "none" && why?.code !== "TERMS_CHANGED";
      return ok({ active, paidThrough: view.paidThrough, nextPayment: goesOn ? nextPayment(seen.time as PlanTime, seconds()) : null, reason: why, charge: made, connection: view });
    };
    if (seen.standing === undefined) return answer(reason("NOT_CONNECTED"), null, viewOf(terms, seen, "none", null));

    const offered = await (seen.ahead?.offered ?? planTerms(terms.plan as string));
    if (!offered.ok) return offered;
    const done = await finished(customer, terms, seen);
    if (!done.ok) {
      const why = reasonIn(done.error);
      return why === undefined ? done : answer(why, null, viewOf(terms, seen, "blocked", why));
    }
    seen = done.value;
    if (unfinished(seen)) return answer(reason("FINISHING"), null, viewOf(terms, seen, "finishing", reason("FINISHING")));
    const standing = seen.standing as Standing;
    const period = standing.phase === "on" ? periodDue(seen.time as PlanTime, offered.value, seconds()) : null;
    if (period === null) {
      const view = await described(terms, seen);
      return view.ok ? answer(view.value.reason, null, view.value) : view;
    }

    const { info, key } = standing.approval;
    const { tool } = plans.get(terms.plan as string) as PlanOptions;
    if (refusedLast.has(info.address)) {
      const still = await inTheWay(standing, offered.value.unitPrice);
      if (!still.ok) return still;
      if (still.value !== null) return answer(still.value, null, viewOf(terms, seen, "blocked", still.value));
    }
    const once = (): Promise<Recorded> => charges.record({ key: key.key, did: info.did, denom: terms.denom, tool, units: 1, unitPrice: offered.value.unitPrice, nonce: BigInt(period) });
    let outcome = await once();
    if (outcome.kind === "refused" && (await creditRaised(outcome.answer, standing, tool, 1))) outcome = await once();
    if (outcome.kind === "charged") keepOutcome(info.address, ok(undefined));
    if (outcome.kind === "refused") keepOutcome(info.address, outcome.answer);
    if (outcome.kind === "charged") {
      const after = await look(customer, terms);
      const time = paidUpTo(seen.time as PlanTime, period);
      seen = { ...(after.ok ? after.value : seen), time };
      return answer(null, outcome.charge, viewOf(terms, seen, seen.standing?.phase === "over" ? "ended" : "active", seen.standing?.reason ?? null));
    }
    if (outcome.kind === "overtaken" || outcome.kind === "repriced") {
      // Paid by another server a moment ago, or the price is changing: look again.
      if (attempt === 3) return fail("UNAVAILABLE", "CHARGE_BUSY", "this plan is being charged by another server at the same moment, or its price is changing: ask again", { retryable: true });
      await wait(2_000);
      return pay(customer, terms, attempt + 1);
    }
    const explainedRefusal = await explained(outcome.answer, standing, tool, 1);
    const why = explainedRefusal.ok ? undefined : reasonIn(explainedRefusal.error);
    return why === undefined ? explainedRefusal : answer(why, null, viewOf(terms, seen, "blocked", why));
  };

  const owed: TabConnect["owed"] = async (customer, which = {}) => {
    const terms = termsOf(customer, which);
    if (!terms.ok) return terms;
    const newest = await approvals.newest(customer, terms.value.connection);
    if (!newest.ok) return newest;
    const { approval, nextGeneration } = newest.value;
    if (approval === undefined) return ok(null);
    // Somebody else may have approved it before, and what they were charged then is on their tab.
    const people = await approvals.peopleBefore(customer, terms.value.connection, nextGeneration);
    if (!people.ok) return people;
    // Of this customer's own keys alone: the same person may have approved somebody else's account here, which is not this one's to know.
    const { connection } = terms.value;
    const own = Array.from({ length: nextGeneration - 1 }, (_, index) => keyOf({ customer, connection, generation: index + 1 }).key.address);
    return charges.owed(approval.info.did, people.value, terms.value.denom, new Set(own));
  };

  const end: TabConnect["end"] = async (customer, which = {}) => {
    const terms = termsOf(customer, which);
    if (!terms.ok) return terms;
    if (which.plan !== undefined) paid.delete(paidId(customer, which.plan));
    const seen = await look(customer, terms.value);
    if (!seen.ok) return seen;
    const { standing } = seen.value;
    if (standing === undefined) return ok(viewOf(terms.value, seen.value, "none", null));
    // One that is used up can have room again after a refund, or when the customer raises it.
    if (standing.phase === "over" && standing.reason?.code !== "CAP_USED") return ok(viewOf(terms.value, seen.value, "ended", standing.reason));
    const ended = await inBackground(approvals.end(standing));
    return ended.ok ? ok(viewOf(terms.value, seen.value, "ended", reason("ENDED_HERE"))) : ended;
  };

  return ok({
    chainId,
    serviceId,
    site: { origin, path, appUrl: appOrigin, plans: [...plans.keys()], usage: use !== undefined },
    asset: opened.asset,
    offer,
    invite,
    progress,
    connection,
    check,
    charge,
    subscription,
    owed,
    end,
    consent,
    prove,
    landed,
    async drained() {
      while (background.size > 0) await Promise.allSettled(background);
      await recorder.drained();
    },
  });
}
