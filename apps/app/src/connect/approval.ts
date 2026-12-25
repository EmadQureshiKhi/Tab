/**
 * What the approval page knows and decides, without a screen: whether a request
 * is what it says it is, what is on chain about whoever asks and whoever is
 * asked, and the exact message an approval signs.
 *
 * A request is shown only after its signature was checked and the chain says
 * that its signer operates the service it names. Everything the page then says
 * about the service comes from the chain and not from the request.
 */

import {
  APP_LABEL,
  connectKeyBytes,
  endedByWebsite,
  isOwnMachine,
  planEnd,
  planLabel,
  readPlanLabel,
  verifyAddAgentConsent,
  verifyConnectOrigin,
  verifyConnectRequest,
  addressOf,
  type ConnectRequest,
  type PlanEvery,
  type PlanTerms,
  type TabBondContractTypes as Bond,
  type TabBookContractTypes as Book,
  type TabRegistryContractTypes as Registry,
} from "@tabai/chain";
import { fromHex, toBase64 } from "@trytabai/explain";
import { err, ok, parseDisplayAmount, UINT128_MAX, type MeAsset, type Result, type TabError } from "@tabai/shared";

import { isNotFoundError } from "../chain/reads";
import { listAgents, type Query } from "../screens/owner";
import { agentServicesOf } from "../screens/v2";
import type { RelayedRequest, Relay, Site } from "./calls";

/** Why a request cannot be approved, whoever asks. */
export interface Refusal {
  readonly title: string;
  readonly text: string;
}

const refuse = (title: string, text: string): { readonly ok: false; readonly error: Refusal } => ({ ok: false, error: { title, text } });

export type Checked<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly error: Refusal };

export interface CheckedRequest {
  readonly request: ConnectRequest;
  readonly pubkey: Uint8Array;
  /** The key's address, which the approval puts on chain. */
  readonly address: string;
  /** The website the request says it comes from, as a browser names it; `null` when it names none. */
  readonly site: string | null;
}

/** A request as it was relayed, checked: its text, its signature, and that it is for this deployment and still good. */
export function checkRequest(relayed: RelayedRequest, on: { readonly chainId: string; readonly book: string }): Checked<CheckedRequest> {
  const invalid = refuse("This request is not valid", "It was not signed by whoever it names, or it was changed on its way. Nothing was approved. Start again on the website or in the tool that sent you here.");
  const [signer, signature] = [fromHex(relayed.publicKey), fromHex(relayed.signature)];
  const read = signer === undefined || signature === undefined ? undefined : verifyConnectRequest(relayed.payload, signer, signature);
  if (read?.ok !== true) return invalid;
  const request = read.value;
  const pubkey = connectKeyBytes(request.key);
  const address = pubkey === undefined ? undefined : addressOf("secp256k1", pubkey);
  if (pubkey === undefined || address?.ok !== true) return invalid;
  if (request.chainId !== on.chainId || request.book !== on.book) return refuse("This request is for another Tab", "It names contracts that are not the ones on this page, so it cannot be approved here.");
  if (relayed.status === "declined") return refuse("This request was turned down", "Nothing was approved. To approve after all, start again on the website or in the tool that sent you here.");
  if (relayed.status === "expired") return refuse("This request ran out", "A request is good for 15 minutes. Start again on the website or in the tool that sent you here.");
  const from = request.answerUrl ?? request.returnUrl;
  return { ok: true, value: { request, pubkey, address: address.value, site: from === null ? null : new URL(from).origin } };
}

export interface PriceLine {
  readonly tool: string;
  readonly unitPrice: string;
}

/** The service that asks, as the registry and its Bond have it. */
export interface Asker {
  readonly service: Registry.ServiceInfo;
  /** Its prices in the currency of the request. */
  readonly prices: readonly PriceLine[];
  /** Its free Bond in that currency. */
  readonly bond: bigint;
}

/** Reads who asks, or why this request may not be approved. */
export async function loadAsker(query: Query, contracts: { readonly registry: string; readonly bond: string | undefined; readonly reviewedOnly: boolean }, request: ConnectRequest): Promise<Result<Checked<Asker | null>>> {
  const { service: serviceId, plan } = request;
  if (serviceId === null) return contracts.reviewedOnly ? checkAgentServices(query, contracts.registry, request.services) : ok({ ok: true, value: null });
  const denom = request.caps[0]?.denom ?? "";
  const [listed, prices, bond] = await Promise.all([
    query<Registry.ServiceResponse>(contracts.registry, { service: { service_id: serviceId } }),
    listPrices(query, contracts.registry, serviceId),
    contracts.bond === undefined ? undefined : query<Bond.FreeResponse>(contracts.bond, { free: { service_id: serviceId, denom } }),
  ]);
  if (!listed.ok) return isNotFoundError(listed.error) ? ok(refuse(`There is no service ${serviceId}`, "The registry does not list it, so nothing can be approved for it.")) : listed;
  const { service } = listed.value;
  if (service.operator !== request.signer) return ok(refuse(`${serviceId} did not send this request`, "It is signed by a key that does not run this service, so Tab does not show it. Do not go on with whoever sent it to you."));
  if (contracts.reviewedOnly && service.tier !== "curated") return ok(refuse(`${serviceId} was not reviewed yet`, "On Mainnet, only services that Tab's curation has reviewed may ask people for this."));
  if (service.paused) return ok(refuse(`${serviceId} is paused`, "It can charge nobody until it is resumed, so there is nothing to approve now."));
  if (!prices.ok) return prices;
  if (bond !== undefined && !bond.ok && !isNotFoundError(bond.error)) return bond;
  const inDenom = prices.value.filter((price) => price.denom === denom);
  if (plan !== null && inDenom.find((price) => price.tool === plan.tool)?.unit_price !== plan.unitPrice) {
    return ok(refuse("The price changed", `${serviceId} asks for another price than its price list has now. Start again on its website.`));
  }
  if (inDenom.length === 0) return ok(refuse(`${serviceId} has no prices`, "Its price list has nothing in the currency it asks for, so it could charge nothing."));
  return ok({
    ok: true,
    value: { service, prices: inDenom.map(({ tool, unit_price }) => ({ tool, unitPrice: unit_price })), bond: bond?.ok === true ? BigInt(bond.value.free) : 0n },
  });
}

/** On Mainnet an agent names the services it buys from, each reviewed: a key good for any could be used for one that was not. */
async function checkAgentServices(query: Query, registry: string, services: readonly string[] | null): Promise<Result<Checked<null>>> {
  if (services === null) return ok(refuse("This agent does not say what it buys from", "On Mainnet, an agent has to name its services, and Tab's curation has to have reviewed each. Ask it for a new code with a list of them."));
  const listed = await Promise.all(services.map((id) => query<Registry.ServiceResponse>(registry, { service: { service_id: id } })));
  for (const [i, read] of listed.entries()) {
    if (!read.ok && !isNotFoundError(read.error)) return read;
    if (!read.ok || read.value.service.tier !== "curated") return ok(refuse(`${services[i]} was not reviewed yet`, "On Mainnet, an agent can ask only for services that Tab's curation has reviewed."));
  }
  return ok({ ok: true, value: null });
}

async function listPrices(query: Query, registry: string, serviceId: string): Promise<Result<Registry.Price[]>> {
  const out: Registry.Price[] = [];
  for (;;) {
    const last = out.at(-1);
    const page = await query<Registry.PricesResponse>(registry, { prices: { service_id: serviceId, limit: 100, ...(last === undefined ? {} : { start_after: { tool: last.tool, denom: last.denom } }) } });
    if (!page.ok) return page;
    out.push(...page.value.prices);
    if (page.value.prices.length < 100 || out.length >= 500) return ok(out);
  }
}

/** The most keys one person has at a time (tab-book's `MAX_LIVE_AGENTS`). */
export const MAX_LIVE_KEYS = 64;
/** What a Bond counts for toward a limit (tab-limit's `BOND_CAP_BPS`). */
const BOND_CAP_BPS = 9_500n;

export interface PersonCredit {
  readonly denom: string;
  /** What could be charged on credit once this is approved: what is left now, or for somebody who has none yet, what they start with. */
  readonly room: bigint;
  /** It is what they start with. */
  readonly starting: boolean;
  readonly delinquent: boolean;
}

/** What is on chain about the person and this request. */
export interface Asked {
  readonly credit: readonly PersonCredit[];
  /** Keys that were not stopped. The book counts one whose time is over until it is. */
  readonly liveKeys: number;
  /** The key as the book has it, once somebody approved it. */
  readonly taken: { readonly did: string; readonly over: boolean } | null;
}

export async function loadAsked(query: Query, book: string, did: string, checked: CheckedRequest, asker: Asker | null, now: number): Promise<Result<Asked>> {
  const [agents, taken, config, credit] = await Promise.all([
    listAgents(query, book, did),
    query<Book.AgentResponse>(book, { agent: { agent: checked.address } }),
    query<Book.ConfigResponse>(book, { config: {} }),
    Promise.all(
      checked.request.caps.map(async ({ denom }) => ({
        denom,
        limit: await query<Book.CreditLimitResponse>(book, { credit_limit: { did, denom } }),
        room: await query<Book.HeadroomResponse>(book, { headroom: { did, denom } }),
      })),
    ),
  ]);
  if (!agents.ok) return agents;
  if (!taken.ok && !isNotFoundError(taken.error)) return taken;
  if (!config.ok) return config;
  const rows: PersonCredit[] = [];
  for (const { denom, limit, room } of credit) {
    if (!limit.ok) return limit;
    if (!room.ok) return room;
    // The book goes by the limit it last worked out until it is asked to work it out again, which a website does when a charge needs it.
    const fresh = BigInt(limit.value.effective) - BigInt(room.value.open);
    const left = fresh > BigInt(room.value.headroom) ? fresh : BigInt(room.value.headroom);
    const terms = config.value.credit.find((entry) => entry.denom === denom)?.tier_two;
    // With no service authorised yet the book counts no credit at all; the first one gives the baseline, as far as its Bond carries it.
    const none = BigInt(limit.value.effective) === 0n && BigInt(room.value.open) === 0n && !room.value.delinquent;
    const carried = ((asker?.bond ?? 0n) * BOND_CAP_BPS) / 10_000n;
    const baseline = BigInt(terms?.baseline ?? "0");
    const start = carried < baseline ? carried : baseline;
    rows.push({ denom, room: none ? start : left, starting: none, delinquent: room.value.delinquent });
  }
  return ok({ credit: rows, liveKeys: agents.value.filter((agent) => !agent.revoked).length, taken: taken.ok ? { did: taken.value.agent.did, over: taken.value.agent.revoked || taken.value.agent.expiry <= now } : null });
}

/* ------------------------------------------------------------------ who may approve */

/** What stands between this person and approving. */
export interface Hold {
  readonly title: string;
  readonly text: string;
  /** Where it is put right. */
  readonly fix?: { readonly href: string; readonly label: string };
}

export interface Person {
  readonly kycLevel: number;
  readonly frozen: boolean;
}

/** Paying later needs KYC level 2: told before anything is signed, also to somebody who has yet to open a tab. */
export function levelHold(request: ConnectRequest, kycLevel: number): Hold | undefined {
  if (request.kind === "agent" || kycLevel >= 2) return undefined;
  return { title: "This needs Advanced Verification", text: "Paying later is open to people with KYC level 2 or higher. Finish Advanced Verification in ME Pass, then come back and approve.", fix: { href: "/identity", label: "See your ME ID" } };
}

/** Why this person cannot approve it now, or undefined. The contract, or the website's first charge, would refuse. */
export function holdOf(request: ConnectRequest, person: Person, asked: Asked): Hold | undefined {
  if (asked.taken?.over === true) return { title: "This was approved, and is over", text: "It was approved before and has been stopped since. Start again on the website or in the tool that sent you here." };
  const level = levelHold(request, person.kycLevel);
  if (level !== undefined) return level;
  if (person.frozen) return { title: "Your apps and agents are frozen", text: "Nothing can charge you until you unfreeze, and nothing new can be set up.", fix: { href: "/home", label: "Go to Home to unfreeze" } };
  if (asked.liveKeys >= MAX_LIVE_KEYS) return { title: `You have ${MAX_LIVE_KEYS} apps and agents`, text: "That is the most one person can have at a time, and one that has ended counts until you stop it. Stop one you no longer use.", fix: { href: "/agents", label: "See your apps and agents" } };
  return undefined;
}

/** What is worth knowing before approving, in the order it matters. */
export function cautionsOf(request: ConnectRequest, asker: Asker | null, asked: Asked, did: string, amount: (base: bigint, denom: string) => string): readonly string[] {
  const out: string[] = [];
  for (const { denom, room, starting, delinquent } of asked.credit) {
    if (delinquent) out.push("You have a tab that is overdue. Nothing new can be charged until you settle it.");
    else if (request.kind !== "agent" && asker !== null) {
      const least = request.plan === null ? asker.prices.map((price) => BigInt(price.unitPrice)).reduce((a, b) => (b < a ? b : a)) : BigInt(request.plan.unitPrice);
      if (room < least) {
        out.push(
          starting
            ? `Your credit here would start at ${amount(room, denom)}, which does not cover ${amount(least, denom)}. The service has to put up a larger Bond first.`
            : `You have ${amount(room, denom)} of credit left, which does not cover ${amount(least, denom)}. Settle a tab first, or the charge is refused.`,
        );
      }
    }
  }
  if (asker?.service.owner_did === did) out.push("This service is your own. That is fine for a test, and it does not raise your credit limit.");
  return [...new Set(out)];
}

/* ------------------------------------------------------------------ what is approved */

/** The plan's terms as its label carries them. */
export const termsOf = ({ plan }: ConnectRequest): PlanTerms | undefined =>
  plan === null ? undefined : { id: plan.id, denom: plan.denom, unitPrice: BigInt(plan.unitPrice), every: plan.every, payments: plan.payments };

/** When a plan's first payment is due, for an approval made at `now`. */
export const firstPayment = (request: ConnectRequest, now: number): number => Math.max(now, request.plan?.startsAt ?? 0);

/** A plan's periods count from the block its approval lands in, which is a little after it was read here. */
export const LANDING_SECS = 3_600;

/** What the person set, for a request that lets them. */
export interface Limits {
  /** Coins, as typed, by currency. */
  readonly caps: Readonly<Record<string, string>>;
  /** `YYYY-MM-DDTHH:MM`, UTC. */
  readonly until: string;
}

export interface Approve {
  readonly msg: { readonly add_agent: { agent: string; pubkey: string; caps: { denom: string; max_spend: string }[]; expiry: number; label: string; signature: string; services?: string[] } };
}

/** What an approval would put on chain: all but the key's consent. */
export interface ApprovalTerms {
  readonly caps: readonly { readonly denom: string; readonly max_spend: string }[];
  readonly expiry: number;
  readonly label: string;
  readonly services: readonly string[] | null;
}

export type LimitErrors = Partial<Record<"until" | `cap:${string}`, string>>;

/** The terms of an approval made at `now`, or what is wrong with what was typed. */
export function approvalTerms(request: ConnectRequest, limits: Limits, assets: readonly MeAsset[], now: number): { readonly terms: ApprovalTerms | undefined; readonly errors: LimitErrors } {
  const plan = termsOf(request);
  if (plan !== undefined && request.service !== null) {
    const label = planLabel(plan);
    if (label === undefined) return { terms: undefined, errors: {} };
    const expiry = planEnd(firstPayment(request, now), plan) + LANDING_SECS;
    return { terms: { caps: request.caps.map(({ denom, max }) => ({ denom, max_spend: max })), expiry, label, services: [request.service] }, errors: {} };
  }
  const errors: Record<string, string> = {};
  const caps: { denom: string; max_spend: string }[] = [];
  for (const { denom } of request.caps) {
    const asset = assets.find((entry) => entry.denom === denom);
    const typed = (limits.caps[denom] ?? "").trim();
    const base = asset === undefined ? undefined : parseDisplayAmount(typed, asset.decimals);
    if (base === undefined || base <= 0n || base > UINT128_MAX) errors[`cap:${denom}`] = `Type an amount in ${asset?.symbol ?? denom} above zero${asset === undefined ? "" : `, with at most ${asset.decimals} decimals`}.`;
    else caps.push({ denom, max_spend: base.toString() });
  }
  const until = /^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(limits.until) ? Date.parse(`${limits.until}:00Z`) / 1000 : Number.NaN;
  if (Number.isNaN(until)) errors["until"] = "Pick when it ends.";
  else if (until <= now) errors["until"] = "Pick a time in the future.";
  if (Object.keys(errors).length > 0) return { terms: undefined, errors };
  return { terms: { caps, expiry: until, label: request.name ?? APP_LABEL, services: request.service === null ? request.services : [request.service] }, errors: {} };
}

/** The exact message, once the key's holder consented. */
export function approvalMessage({ pubkey, address }: CheckedRequest, { caps, expiry, label, services }: ApprovalTerms, consent: Uint8Array): Approve["msg"] {
  return {
    add_agent: { agent: address, pubkey: toBase64(pubkey), caps: caps.map((cap) => ({ ...cap })), expiry, label, signature: toBase64(consent), ...(services === null ? {} : { services: [...services] }) },
  };
}

/* ------------------------------------------------------------------ what whoever asks signs */

/** The 64 bytes of a signature in hex, or undefined. */
function signatureOf(hex: string): Uint8Array | undefined {
  const bytes = fromHex(hex);
  return bytes?.length === 64 ? bytes : undefined;
}

/** How far a request's website can be asked: at its own address, not at all when it runs on this person's machine or names no address. */
export function reachOf({ request, site }: CheckedRequest): "asked" | "local" | "silent" | "none" {
  if (site === null) return "none";
  if (request.answerUrl !== null && request.ref !== null) return "asked";
  return isOwnMachine(new URL(site)) ? "local" : "silent";
}

/** Whether the request's own website answers at the address it names. */
export async function proveSite({ request, pubkey, site }: CheckedRequest, at: Site): Promise<boolean> {
  if (site === null || request.service === null) return false;
  const challenge = [...crypto.getRandomValues(new Uint8Array(24))].map((byte) => byte.toString(16).padStart(2, "0")).join("");
  const proof = await at.prove(challenge);
  const signature = proof.ok ? signatureOf(proof.value) : undefined;
  return signature !== undefined && verifyConnectOrigin({ chainId: request.chainId, origin: site, service: request.service, request: request.nonce, challenge }, pubkey, signature);
}

/**
 * Why it did not go on, in Tab's own words. What a website or the relay wrote is
 * never shown: the page would be saying it.
 */
export function troubleOf({ code }: Pick<TabError, "code">, name: string): string {
  if (code === "ALREADY_APPROVED") return `${name} says this request was approved a moment ago. This page is looking again.`;
  if (code === "CONNECT_REQUEST_EXPIRED" || code === "CONNECT_REQUEST_NOT_FOUND") return "This request ran out. Start again on the website or in the tool that sent you here.";
  if (code === "CONNECT_REQUEST_DECLINED") return "This request was turned down on another screen. Start again on the website or in the tool that sent you here.";
  if (code === "TOO_MANY_PEOPLE") return "Too many people opened this request. Start again on the website or in the tool that sent you here.";
  if (code === "RATE_LIMITED") return "Tab is busy. Wait a minute, then try again.";
  if (code === "NO_ANSWER") return `${name} did not answer. Keep its page or terminal open and try again.`;
  return "Tab could not reach everything it needs. Try again in a moment.";
}

/** How long the page waits for whoever asked to answer through the relay, and how often it looks. */
const ANSWER_WITHIN_MS = 120_000;
const LOOK_EVERY_MS = 2_000;

export interface ConsentDeps {
  readonly relay: Relay;
  /** The website's own server, when the request names one. */
  readonly at: Site | undefined;
  readonly wait: (ms: number) => Promise<void>;
  readonly stopped: () => boolean;
  /** Told when the direct way did not work, so the page can say what it waits for. */
  readonly onWaiting: () => void;
}

/**
 * The key's consent to be used for `did`, checked: from the website's server
 * directly, else through the relay, which reaches one on localhost and an agent.
 */
export async function askConsent(code: string, { request, pubkey }: CheckedRequest, did: string, { relay, at, wait, stopped, onWaiting }: ConsentDeps): Promise<Result<Uint8Array>> {
  const checked = (hex: string): Uint8Array | undefined => {
    const signature = signatureOf(hex);
    if (signature === undefined) return undefined;
    const valid = verifyAddAgentConsent({ chainId: request.chainId, book: request.book, ownerDid: did }, pubkey, signature);
    return valid.ok && valid.value ? signature : undefined;
  };
  if (at !== undefined) {
    const direct = await at.consent(did);
    const signature = direct.ok ? checked(direct.value) : undefined;
    if (signature !== undefined) return ok(signature);
    // It answered, and the answer is no: the relay would say the same.
    if (!direct.ok && ["ALREADY_APPROVED", "CONNECT_REQUEST_EXPIRED"].includes(direct.error.code)) return direct;
  }
  onWaiting();
  for (let waited = 0; ; waited += LOOK_EVERY_MS) {
    const person = waited === 0 ? await relay.ask(code, did) : await relay.person(code, did);
    if (stopped()) return err({ category: "CONFLICT", code: "STOPPED", message: "the page was left", retryable: true });
    if (person.ok) {
      const signature = person.value.signature === null ? undefined : checked(person.value.signature);
      if (signature !== undefined) return ok(signature);
    } else if (!person.error.retryable) return person;
    if (waited >= ANSWER_WITHIN_MS) return err({ category: "UNAVAILABLE", code: "NO_ANSWER", message: "nobody answered in time", retryable: true });
    await wait(LOOK_EVERY_MS);
  }
}

/* ------------------------------------------------------------------ approvals on the person's list */

export type AccessKind = "app" | "plan" | "agent";

/** One key a person lets charge them, as the list shows it. */
export interface Access {
  readonly kind: AccessKind;
  /** The website's service, the agent's name. */
  readonly title: string;
  readonly plan: PlanTerms | undefined;
}

/** What a key on chain is for: a website, a plan of one, or an agent of the person's own. */
export function accessOf(agent: Pick<Book.AgentInfo, "label"> & { readonly services?: readonly string[] | null }): Access {
  const services = agentServicesOf(agent);
  const only = services?.length === 1 ? services[0] : undefined;
  if (only !== undefined) {
    const plan = readPlanLabel(agent.label);
    if (plan !== undefined) return { kind: "plan", title: only, plan };
    if (agent.label === APP_LABEL) return { kind: "app", title: only, plan: undefined };
  }
  return { kind: "agent", title: agent.label === "" ? "Unnamed agent" : agent.label, plan: undefined };
}

export type AccessState = "active" | "revoked" | "expired" | "ended" | "used";

/** Where it stands; `authorisations` are the key's own, unread for a list that does not say which side ended it. */
export function accessState(agent: Book.AgentInfo, now: number | undefined, authorisations?: readonly Book.AuthorisationInfo[]): AccessState {
  if (agent.revoked) return "revoked";
  if (now !== undefined && agent.expiry <= now) return "expired";
  const { kind, title } = accessOf(agent);
  if (kind === "agent") return "active";
  if (now !== undefined && authorisations?.some((auth) => auth.service_id === title && endedByWebsite(auth.expiry, now)) === true) return "ended";
  return agent.caps.every((cap) => BigInt(cap.spent) >= BigInt(cap.max_spend)) ? "used" : "active";
}

/** One key on the person's list: the key, and for a live one of a website, what that website may charge with it. */
export interface AccessEntry {
  readonly agent: Book.AgentInfo;
  readonly authorisations?: readonly Book.AuthorisationInfo[];
}

/** The keys, each live one of a website with what it may charge, which says whether the website ended it. */
export async function accessEntries(query: Query, book: string, agents: readonly Book.AgentInfo[], now: number | undefined): Promise<readonly AccessEntry[]> {
  const entries: AccessEntry[] = [];
  // A few at a time: a person may have 64 of them.
  for (let from = 0; from < agents.length; from += 8) {
    entries.push(
      ...(await Promise.all(
        agents.slice(from, from + 8).map(async (agent) => {
          if (accessOf(agent).kind === "agent" || agent.revoked || (now !== undefined && agent.expiry <= now)) return { agent };
          const read = await query<Book.AuthorisationsResponse>(book, { authorisations: { agent: agent.address, limit: 100 } });
          return read.ok ? { agent, authorisations: read.value.authorisations } : { agent };
        }),
      )),
    );
  }
  return entries;
}

/**
 * Until when it may charge. A plan's key is good for a little longer than the
 * plan, in case its approval lands late: this is when the plan ends, as the
 * approval said, and once that is over, when the key is.
 */
export function accessEnd(agent: Pick<Book.AgentInfo, "label" | "expiry" | "added_at"> & { readonly services?: readonly string[] | null }, now: number | undefined): number {
  const { plan } = accessOf(agent);
  if (plan === undefined) return agent.expiry;
  const end = Math.min(agent.expiry, Math.max(planEnd(agent.added_at, plan), agent.expiry - LANDING_SECS));
  return now !== undefined && end <= now ? agent.expiry : end;
}

/** `month`, `30 days`, `90 seconds`: after "every". */
export function everyWords(every: PlanEvery): string {
  if (typeof every === "string") return every;
  for (const [secs, word] of [[86_400, "day"], [3_600, "hour"], [60, "minute"]] as const) {
    if (every % secs === 0) return every === secs ? word : `${every / secs} ${word}s`;
  }
  return `${every} seconds`;
}
