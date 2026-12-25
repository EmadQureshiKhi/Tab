/**
 * Why a metered call to one service would be refused now, from what the
 * chain says: the read behind `tab_status`'s `serviceId`.
 *
 * It walks the same ground the book's `record_deliveries` checks and a Tab
 * gateway checks before serving (the agent, its owner and ME ID, the
 * person's delinquency, the service in the registry, the owner's services
 * list, the cap, the authorisation and the headroom) and names every reason
 * that applies, each with the fix when one exists. It is read-only and
 * decides nothing: the book decides at record time. A gateway can also
 * refuse for its own reasons (a rate limit, a paused chain, a fee budget),
 * which say so in their own refusal.
 */

import type { TabBookContractTypes, TabRegistryContractTypes } from "@tabai/chain";

import { creditAdvice } from "../credit-advice.js";
import { agentServicesFix, atCapMessage, authoriseFix, serviceAllowed, serviceNotAllowedMessage, serviceUnknownMessage } from "./authorise.js";

/** One reason a call would be refused. */
export interface CallCheckReason {
  readonly code: string;
  readonly message: string;
  /** The command that fixes it, when one does; run by the person or operator named in the message. */
  readonly fix?: string;
}

/** What `tab_status` reports for `serviceId`. */
export interface CallCheck {
  readonly serviceId: string;
  readonly asset: string;
  readonly tool: string | null;
  readonly priceBaseUnits: string | null;
  /** Whether a call would be served on credit now, as far as the chain shows. */
  readonly wouldServe: boolean;
  readonly reasons: readonly CallCheckReason[];
}

/** The facts a check reads, gathered by the caller. */
export interface CallFacts {
  readonly agent: string;
  readonly agentInfo: TabBookContractTypes.AgentInfo | null;
  readonly authorisation: TabBookContractTypes.AuthorisationInfo | undefined;
  /** `null` when the book has no owner for the person. */
  readonly frozen: boolean | null;
  readonly meId: "active" | "inactive" | "none" | "unreadable" | null;
  readonly tier: "refused" | "verified" | "credit" | "unknown" | null;
  /** The person's credit in `denom`: the limit, what they owe across services, and what is left. */
  readonly headroom: { readonly headroom: bigint; readonly limit: bigint; readonly open: bigint; readonly delinquent: boolean } | null;
  /** The tab-registry these facts were read from, and its chain. */
  readonly registry: string;
  readonly chainId: string;
  /** `null` when the registry holds no such service. */
  readonly service: TabRegistryContractTypes.ServiceInfo | null;
  readonly serviceId: string;
  readonly denom: string;
  readonly asset: string;
  readonly tool: string | null;
  /** The registry price of `tool` in `denom`; `null` when none is listed or no tool was named. */
  readonly price: bigint | null;
  readonly nowSeconds: number;
}

/** Every reason the facts give for a refusal, in the book's check order. */
export function judgeCall(facts: CallFacts): CallCheck {
  const reasons: CallCheckReason[] = [];
  const add = (code: string, message: string, fix?: string) => reasons.push({ code, message, ...(fix === undefined ? {} : { fix }) });
  const { agentInfo, serviceId, denom } = facts;
  const need = facts.price ?? 1n;

  if (agentInfo === null) {
    add("AGENT_UNKNOWN", `${facts.agent} is not an agent on tab-book; its owner adds it in the Tab app with what tab agent new prints`);
  } else {
    if (agentInfo.revoked) add("AGENT_REVOKED", "this agent key was revoked by its owner; a new key is a new agent");
    else if (agentInfo.expiry <= facts.nowSeconds) add("AGENT_EXPIRED", "the agent's expiry has passed; only its owner can extend it, in the Tab app");
  }
  if (facts.frozen === true) add("OWNER_FROZEN", "the owner froze every agent; only the owner can unfreeze");
  if (facts.meId === "none") add("OWNER_NO_ME_ID", "the owner's main address holds no ME ID; open tabs stay payable, new charges are refused");
  else if (facts.meId === "inactive") add("ME_ID_INACTIVE", "the owner's ME ID is not active; open tabs stay payable, new charges are refused");
  else if (facts.meId === "unreadable") add("ME_ID_UNREADABLE", "the owner's ME ID could not be read just now; the book refuses only this person's calls while that lasts, so try again shortly");
  if (facts.headroom?.delinquent === true) add("DELINQUENT", "the person missed a settlement window: their credit is zero for every agent until the overdue delivery is settled (tab_settle)");

  if (facts.service === null) add("SERVICE_UNKNOWN", serviceUnknownMessage(serviceId, facts.registry, facts.chainId));
  else {
    if (facts.service.paused) add("SERVICE_PAUSED", `${serviceId} is paused in the registry; nothing is served or charged until curation resumes it`);
    if (!facts.service.collections.some((collection) => collection.denom === denom)) add("DENOM_NOT_ACCEPTED", `${serviceId} does not accept ${denom}`);
  }
  if (facts.tool !== null && facts.price === null && facts.service !== null) add("PRICE_UNKNOWN", `${serviceId} lists no price for ${facts.tool} in ${denom}`);

  if (agentInfo !== null) {
    if (!serviceAllowed(agentInfo, serviceId)) {
      const listed = agentInfo.services ?? [];
      add("SERVICE_NOT_ALLOWED", serviceNotAllowedMessage(facts.agent, listed, serviceId), agentServicesFix(facts.agent, listed, serviceId));
    }
    const cap = agentInfo.caps.find((entry) => entry.denom === denom);
    const capRoom = cap === undefined ? 0n : BigInt(cap.max_spend) - BigInt(cap.spent);
    if (cap === undefined) add("CAP_EXCEEDED", `the owner gave this agent no cap in ${denom}, so nothing can be charged in it; only the owner can set one, in the Tab app`);
    else if (capRoom < need) add("CAP_EXCEEDED", `the owner's cap on this agent has ${capRoom > 0n ? capRoom : 0n} ${denom} left; only the owner can raise it, in the Tab app`);
    const auth = facts.authorisation;
    const max = cap === undefined ? "<base units up to the owner's cap>" : BigInt(cap.max_spend);
    if (serviceAllowed(agentInfo, serviceId)) {
      if (auth === undefined) add("AUTHORISATION_MISSING", `this agent never authorised ${serviceId} in ${denom}`, authoriseFix(serviceId, denom, max));
      else if (auth.expiry <= facts.nowSeconds) add("AUTHORISATION_EXPIRED", `this agent's authorisation of ${serviceId} in ${denom} has expired`, authoriseFix(serviceId, denom, BigInt(auth.max) > BigInt(auth.spent) ? auth.max : max));
      else if (BigInt(auth.max) - BigInt(auth.spent) < need) {
        const left = `this agent's authorisation of ${serviceId} has ${BigInt(auth.max) - BigInt(auth.spent)} ${denom} of room left`;
        // One that stands at the owner's cap cannot be raised by the agent, so no command of its own is offered.
        if (cap !== undefined && BigInt(auth.max) >= BigInt(cap.max_spend)) add("AUTHORISATION_EXCEEDED", `${left}. ${atCapMessage(BigInt(cap.max_spend), denom)}`);
        else add("AUTHORISATION_EXCEEDED", left, authoriseFix(serviceId, denom, max));
      }
    }
  }
  if (facts.headroom !== null && !facts.headroom.delinquent && facts.headroom.headroom < need) {
    add(
      "LIMIT_EXCEEDED",
      facts.tier === "verified"
        ? "a person at KYC level 1 gets no credit; where a service takes prepaid calls, those are served (a 402 offers one)"
        : `the person has ${facts.headroom.headroom} ${denom} of headroom${facts.price === null ? "" : ` and this call costs ${facts.price}`}; ${creditAdvice({ ...facts.headroom, ...(facts.price === null ? {} : { price: facts.price }) })}`,
    );
  }
  return {
    serviceId,
    asset: facts.asset,
    tool: facts.tool,
    priceBaseUnits: facts.price === null ? null : facts.price.toString(10),
    wouldServe: reasons.length === 0,
    reasons,
  };
}
