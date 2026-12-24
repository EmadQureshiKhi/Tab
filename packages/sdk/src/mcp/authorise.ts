/**
 * The agent's own `authorise` and `revoke_authorisation` on tab-book: which
 * services may bill it, in which denom, up to how much, until when.
 *
 * A service the agent never authorised cannot record a delivery against it
 * (reject codes 17 to 19), so this is a setup step the agent takes once per
 * service, signed with its own key. It is not an MCP tool: a model never
 * widens what may bill its person. `tab authorise` sends it.
 *
 * {@link planAuthorisation} reads, before anything is signed, what bounds the
 * authorisation: the owner's cap on this agent in the denom (an authorisation
 * above it could never be used, so it is refused here), the person's credit
 * limit and headroom, the service's registration, and any authorisation in
 * force. {@link authoriseFix} is the exact command line a refusal points to.
 *
 * Since tab-book 0.6.0 an owner may list the services an agent may use
 * (`services` on `add_agent` and `update_agent`); the book then refuses to
 * authorise any other (`ServiceNotAllowed`) and records nothing for it
 * (reject code 17, `authorisation_missing`). The plan refuses such a service
 * before anything is signed, naming the owner's fix instead of one the agent
 * cannot make.
 */

import { isNotFound, type MeChainClient, type TabBook, type TabBookContractTypes, type TabRegistryContractTypes } from "@tabai/chain";
import { isDenom, isServiceId, ok, type Result } from "@tabai/shared";

import { fail } from "../errors.js";
import type { ChainContext, McpSigning } from "./chain-context.js";

/** How long an authorisation lasts when nothing else is said. */
export const DEFAULT_AUTHORISE_EXPIRY = "30d";

/**
 * Reads an expiry: a duration from now (`90m`, `12h`, `30d`, `2w`, `3600s`),
 * a date or date-time (`2026-12-31`, `2026-12-31T18:00:00Z`), or Unix seconds.
 * Answers Unix seconds, which must lie in the future.
 */
export function parseExpiry(text: string, nowSeconds: number): Result<number> {
  const value = text.trim();
  const duration = /^(\d{1,6})([smhdw])$/.exec(value);
  let at: number | undefined;
  if (duration !== null) {
    const unit = { s: 1, m: 60, h: 3_600, d: 86_400, w: 604_800 }[duration[2] as "s" | "m" | "h" | "d" | "w"];
    at = nowSeconds + Number(duration[1]) * unit;
  } else if (/^\d{9,12}$/.test(value)) {
    at = Number(value);
  } else if (/^\d{4}-\d{2}-\d{2}([T ][\d:.]+(Z|[+-]\d{2}:?\d{2})?)?$/.test(value)) {
    const millis = Date.parse(value.length === 10 ? `${value}T23:59:59Z` : value);
    if (Number.isFinite(millis)) at = Math.floor(millis / 1000);
  }
  if (at === undefined) {
    return fail("VALIDATION", "EXPIRY_INVALID", `"${text}" is not an expiry; use a duration such as 30d or 12h, a date such as 2026-12-31, or Unix seconds`);
  }
  if (at <= nowSeconds) return fail("VALIDATION", "EXPIRY_PAST", "the expiry must be in the future");
  return ok(at);
}

/**
 * Whether an agent may be billed by `serviceId` under its owner's services
 * list (tab-book 0.6.0 on): no list, or `null`, means any service; a book
 * before 0.6.0 keeps no list and answers none.
 */
export function serviceAllowed(agent: Pick<TabBookContractTypes.AgentInfo, "services">, serviceId: string): boolean {
  const listed = agent.services;
  return listed === undefined || listed === null || listed.includes(serviceId);
}

/** The owner's command that lets `agent` be billed by `services` as well as those already listed. */
export function agentServicesFix(agent: string, listed: readonly string[], serviceId: string): string {
  return `tab agent update ${agent} --services ${[...listed, serviceId].join(",")}`;
}

/** What to say when the owner's list leaves `serviceId` out. */
export function serviceNotAllowedMessage(agent: string, listed: readonly string[], serviceId: string): string {
  return (
    `this agent's owner listed the services it may use (${listed.join(", ")}), and ${serviceId} is not one of them, ` +
    `so no authorisation by the agent can let it bill; only the owner can add it, in the Tab app or with ` +
    `\`${agentServicesFix(agent, listed, serviceId)}\` signed with the owner's key`
  );
}

/** What to say of a service the registry does not hold: which registry was asked is the first thing to check. */
export function serviceUnknownMessage(serviceId: string, registry: string, chainId: string): string {
  return `${serviceId} is not registered on the tab-registry at ${registry} (${chainId}); check the service id, the network, and TAB_REGISTRY_ADDRESS if it is set`;
}

/** What to say when an authorisation already stands at the owner's cap: no agent command helps. */
export function atCapMessage(cap: bigint, denom: string): string {
  return `The authorisation already stands at the owner's cap of ${cap} ${denom} on this agent, so only the owner can raise it (in the Tab app)`;
}

/** Splits the fix a Tab server puts at the end of its refusal from the rest, so it is said once. */
const STATED_FIX = /^(.*?)\. To fix it: (.*)$/s;

/** What a service's refusal says, without its fix, and that fix when it is exactly the line that authorises this service in this denom. */
export function readStatedFix(message: string, serviceId: string, denom: string): { readonly message: string; readonly fix?: string } {
  const [, said, line] = STATED_FIX.exec(message) ?? [];
  if (said === undefined || line === undefined) return { message };
  const max = / --max ([1-9][0-9]{0,38}) /.exec(line)?.[1];
  return max !== undefined && line === authoriseFix(serviceId, denom, max) ? { message: said, fix: line } : { message: said };
}

/** The command line that authorises `serviceId` up to `max` in `denom`. */
export function authoriseFix(serviceId: string, denom: string, max: bigint | string, expiry: string = DEFAULT_AUTHORISE_EXPIRY): string {
  return `tab authorise ${serviceId} --denom ${denom} --max ${max.toString()} --expiry ${expiry}`;
}

/** Everything that bounds one authorisation, read before it is signed. */
export interface AuthorisationPlan {
  readonly agent: string;
  readonly did: string;
  readonly serviceId: string;
  readonly denom: string;
  /** The owner's cap on this agent in the denom, and what it has spent. */
  readonly cap: { readonly max: bigint; readonly spent: bigint };
  /** The person's credit limit and headroom in the denom, as the book reports them now. */
  readonly limit: bigint;
  readonly headroom: bigint;
  /** The authorisation in force for this service and denom, if any. */
  readonly existing: TabBookContractTypes.AuthorisationInfo | undefined;
  /** Things worth saying that do not stop the authorisation. */
  readonly notes: readonly string[];
}

/** The live reads behind a plan. */
export interface AuthoriseReads {
  readonly chain: Pick<MeChainClient, "smartQuery" | "config">;
  readonly book: Pick<TabBook, "address" | "agent" | "headroom">;
  readonly registry: string;
}

/** Reads what bounds an authorisation of `serviceId` in `denom` for `agent`. */
export async function readAuthorisationBounds(reads: AuthoriseReads, agent: string, serviceId: string, denom: string): Promise<Result<AuthorisationPlan>> {
  if (!isServiceId(serviceId)) return fail("VALIDATION", "SERVICE_ID_INVALID", `${serviceId} is not a service id`);
  if (!isDenom(denom)) return fail("VALIDATION", "DENOM_INVALID", `${denom} is not a denom`);
  const info = await reads.book.agent(agent);
  if (!info.ok) return info;
  if (info.value === null) {
    return fail("NOT_FOUND", "AGENT_NOT_REGISTERED", `${agent} is not an agent on tab-book; its owner adds it first (tab agent new prints what they paste)`);
  }
  if (info.value.revoked) return fail("AUTHORISATION", "AGENT_REVOKED", "this agent key was revoked by its owner; a new key is a new agent");
  if (!serviceAllowed(info.value, serviceId)) {
    const listed = info.value.services ?? [];
    return fail("AUTHORISATION", "SERVICE_NOT_ALLOWED", serviceNotAllowedMessage(agent, listed, serviceId), {
      details: { services: listed.join(","), fix: agentServicesFix(agent, listed, serviceId) },
    });
  }
  const capEntry = info.value.caps.find((cap) => cap.denom === denom);
  if (capEntry === undefined) {
    return fail("AUTHORISATION", "CAP_MISSING", `the owner gave this agent no cap in ${denom}, so no service can bill it in ${denom}; the owner sets one in the Tab app`);
  }
  const service = await reads.chain.smartQuery<TabRegistryContractTypes.ServiceResponse>(reads.registry, { service: { service_id: serviceId } });
  if (!service.ok) {
    return isNotFound(service.error) ? fail("NOT_FOUND", "SERVICE_UNKNOWN", serviceUnknownMessage(serviceId, reads.registry, reads.chain.config.network.chainId)) : service;
  }
  if (!service.value.service.collections.some((collection) => collection.denom === denom)) {
    return fail("VALIDATION", "DENOM_NOT_ACCEPTED", `${serviceId} does not accept ${denom}`);
  }
  const headroom = await reads.book.headroom(info.value.did, denom);
  if (!headroom.ok) return headroom;
  const auths = await reads.chain.smartQuery<TabBookContractTypes.AuthorisationsResponse>(reads.book.address, { authorisations: { agent, limit: 100 } });
  if (!auths.ok) return auths;
  const existing = auths.value.authorisations.find((auth) => auth.service_id === serviceId && auth.denom === denom);
  const notes: string[] = [];
  if (headroom.value.delinquent) notes.push("the person is delinquent: nothing is served on credit until the overdue delivery is settled");
  if (BigInt(headroom.value.limit) === 0n) notes.push(`the person's credit limit in ${denom} is 0 now: it rests on the Bonds of the services their agents have authorised, so it can rise with this one. While it is 0, calls answer 402`);
  return ok({
    agent,
    did: info.value.did,
    serviceId,
    denom,
    cap: { max: BigInt(capEntry.max_spend), spent: BigInt(capEntry.spent) },
    limit: BigInt(headroom.value.limit),
    headroom: BigInt(headroom.value.headroom),
    existing,
    notes,
  });
}

/** Refuses an authorisation the owner's cap could never honour. */
export function checkAgainstCap(plan: AuthorisationPlan, max: bigint): Result<void> {
  if (max <= 0n) return fail("VALIDATION", "MAX_INVALID", "the maximum must be above zero; to stop a service billing, use --revoke");
  if (max > plan.cap.max) {
    return fail(
      "LIMIT",
      "AUTHORISE_ABOVE_CAP",
      `${max} ${plan.denom} is above the owner's cap of ${plan.cap.max} on this agent; authorise at most ${plan.cap.max}, or ask the owner to raise the cap`,
      { details: { capBaseUnits: plan.cap.max.toString(10), askedBaseUnits: max.toString(10) } },
    );
  }
  if (plan.existing !== undefined && max < BigInt(plan.existing.spent)) {
    return fail("VALIDATION", "MAX_BELOW_SPENT", `${plan.serviceId} has already billed ${plan.existing.spent} ${plan.denom} under this authorisation; the maximum is cumulative, so it must be at least that`);
  }
  return ok(undefined);
}

/** The Agent's signing client and the book address, for one authorise or revoke. */
export async function authoriseSigner(context: ChainContext): Promise<Result<{ readonly signing: McpSigning; readonly book: string }>> {
  const book = context.contract("book");
  if (!book.ok) return book;
  const signing = await context.signing();
  if (!signing.ok) return signing;
  return ok({ signing: signing.value, book: book.value });
}

/** Sends `authorise{service_id, denom, max, expiry}` with the Agent's key. */
export async function sendAuthorise(signer: { readonly signing: McpSigning; readonly book: string }, serviceId: string, denom: string, max: bigint, expiry: number) {
  return signer.signing.executeContract(signer.book, { authorise: { service_id: serviceId, denom, max: max.toString(10), expiry } });
}

/** Sends `revoke_authorisation{service_id, denom}` with the Agent's key. */
export async function sendRevokeAuthorisation(signer: { readonly signing: McpSigning; readonly book: string }, serviceId: string, denom: string) {
  return signer.signing.executeContract(signer.book, { revoke_authorisation: { service_id: serviceId, denom } });
}
