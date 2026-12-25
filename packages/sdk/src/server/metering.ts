/**
 * The metering seam: what the post-paid plugin calls to record one metered
 * delivery, and how a rejection of that delivery becomes a `TabError`.
 *
 * Two things live here and they are deliberately separate. {@link TabBookClient}
 * is the interface the plugin depends on, so the plugin has no opinion about a
 * chain client, an RPC endpoint, a signer or a send queue. {@link DELIVERY_REJECTIONS}
 * is the mapping table from the `tab-book` contract's per-item rejection codes
 * to the `TabError` each one becomes, so every implementation of that interface
 * (the gateway, or a Service operator's own client) classifies a refusal the same
 * way rather than each inventing its own status codes.
 *
 * ## The rejection set follows the contract's check order
 *
 * `record_deliveries` checks each item in a fixed order and skips an item that
 * fails, naming the reason: the agent is live (not revoked or expired) and its
 * owner is not frozen; the owner's ME ID is active; the person is not
 * delinquent; the price equals the registry price; the claim is fresh and its
 * nonce higher; the signature is valid; the owner's cap and the authorisation
 * have room; and the person's credit limit covers the shortfall. The names and
 * numbers are the book's reject codes (`contracts/INTERFACES.md`, `codes.rs`),
 * exactly the 24 of them: a test holds this table to `@tabai/chain`'s
 * `REJECT_CODES`, which is generated from the contracts' own table. A sender
 * that is not the service's operator is not a rejection: the book refuses the
 * whole transaction, which a client reports as a failed transaction.
 *
 * ## Whose fault it is decides who sees it
 *
 * Each row carries a {@link RefusalDisposition}, and that field is the whole
 * policy of this module:
 *
 * - `refuse-request`: the refusal is the Agent's or its person's to fix. No
 *   headroom, a missing or spent authorisation, a revoked agent, an inactive ME
 *   ID, a delinquent person, a stale or badly signed claim. The Agent is told,
 *   with the figures it needs to act on.
 * - `deliver-anyway`: the refusal is the Service's to fix, or ours. An unknown
 *   service, a tool that is not in the price list, a price that moved under the
 *   call. The Agent did nothing, so the Agent's response is delivered and the
 *   Service is told through its own failure channel. A Service whose billing is
 *   broken eats the cost of the delivery; it does not hand the cost to the caller.
 *
 * `refuse-request` is about accruing, not gating: the plugin exists to record.
 *
 * ## Amounts
 *
 * Every amount here is an integer count of base units as a `bigint`. Nothing in
 * this module converts, scales, or rounds.
 */

import { REJECT_CODES } from "@tabai/chain";
import {
  httpStatusOf,
  type ErrorCategory,
  type MeAddress,
  type Result,
  type ServiceId,
  type TabError,
  type ToolName,
} from "@tabai/shared";
import { tabError } from "../errors.js";
import type { AssetRef } from "../payments/strategy.js";

/**
 * The Agent's signed claim for one call, exactly as the claim headers carried it.
 *
 * The bytes it signs and the signature scheme are fixed by the contracts; the
 * plugin only carries the claim to the {@link TabBookClient}, which verifies it
 * and submits it with the delivery.
 */
export interface MeteringClaim {
  /** Unix seconds the Agent issued the claim at. */
  readonly issuedAt: bigint;
  /** The per (agent, service) nonce, strictly rising. */
  readonly nonce: bigint;
  /** The signature, as the header carried it. */
  readonly signature: string;
  /** The delegate public key that signed, when it was not the Agent's own key. */
  readonly delegatePubkey?: string;
  /** The request hash the claim is bound to (64 lowercase hex digits), when it is (tab-book 0.6.0 on). */
  readonly requestHash?: string;
}

/** The one delivery a Service is charging for: one item of `record_deliveries`. */
export interface MeteredDelivery {
  /** The Agent's `me1...` address. */
  readonly agent: MeAddress;
  readonly serviceId: ServiceId;
  readonly asset: AssetRef;
  /** The priced tool, as named in the service's price list. */
  readonly tool: ToolName;
  /** Count of priced units. Zero is refused. */
  readonly units: number;
  /**
   * The unit price the Service quoted, in base units.
   *
   * Compared for exact equality against the registry price, so a price that
   * moved between the quote and the charge is refused `price_changed_mid_call`
   * rather than charging a figure the Agent never saw.
   */
  readonly expectedUnitPrice: bigint;
  readonly claim: MeteringClaim;
}

/** What recording the delivery returned. */
export interface DeliveryReceipt {
  /** `units * expectedUnitPrice`, in base units. */
  readonly charged: bigint;
  /** The delivery's number on the person's tab, when the client knows it. */
  readonly seq?: bigint;
  /** The open amount for this person, service and denom after the charge. */
  readonly openAfter: bigint;
  /** Credit headroom left for this person in this denom. */
  readonly headroomAfter: bigint;
  /** The transaction the delivery was recorded in, when the client already knows it. */
  readonly txHash?: string;
  /** Milliseconds since the epoch, on the recording client's clock. */
  readonly recordedAt: number;
}

/**
 * The two calls the post-paid plugin makes.
 *
 * Narrow on purpose: this is what lets a Service meter against the chain in
 * production and against a stub in a test without the plugin knowing the
 * difference. Both methods return a `Result` and neither throws. On a rejection,
 * `recordDelivery` returns the `TabError` {@link classifyDeliveryRejection}
 * produces, so the plugin reads the disposition off `details.disposition`.
 *
 * A gateway implementation checks headroom (minus its own pending queue), queues
 * the item and returns at once; the batch is flushed to `record_deliveries`
 * behind the response.
 */
export interface TabBookClient {
  recordDelivery(delivery: MeteredDelivery): Promise<Result<DeliveryReceipt>>;
  /**
   * The open amount for this person, service and denom, read without metering.
   *
   * Called on the refusal path alone, because the six charge headers go out as a
   * block or not at all and a limit refusal carries the headroom but not the open
   * amount.
   */
  openAmountOf(delivery: MeteredDelivery): Promise<Result<bigint>>;
}

/**
 * Whether a refusal changes what the caller receives.
 *
 * `refuse-request` replaces the handler's response. `deliver-anyway` does not:
 * the response goes out, and the Service learns about the refusal through
 * `onMeteringFailed`.
 */
export type RefusalDisposition = "refuse-request" | "deliver-anyway";

/** One row of the rejection mapping table. */
export interface RejectionMapping {
  /** The `TabError` category, which is also what fixes the HTTP status. */
  readonly category: ErrorCategory;
  /** Stable and machine-readable, for example `LIMIT_EXCEEDED`. */
  readonly code: string;
  readonly disposition: RefusalDisposition;
  readonly retryable: boolean;
  /** What the Agent, its person or the Service operator is supposed to do about it. */
  readonly action: string;
}

const agentFix = (category: ErrorCategory, code: string, action: string): RejectionMapping => ({
  category,
  code,
  disposition: "refuse-request",
  retryable: false,
  action,
});

const serviceFix = (category: ErrorCategory, code: string, action: string, retryable = false): RejectionMapping => ({
  category,
  code,
  disposition: "deliver-anyway",
  retryable,
  action,
});

/**
 * Every rejection a delivery can meet, and what each one becomes.
 *
 * The status each row maps to is not stored: it is `httpStatusOf(category)`, so
 * `LIMIT` is 402 and nothing else is.
 */
export const DELIVERY_REJECTIONS: Readonly<Record<string, RejectionMapping>> = {
  // --- the Agent's or its person's to fix: these replace the response --------

  /** The one 402. The person's credit in this denom has no room for this charge. */
  limit_exceeded: agentFix(
    "LIMIT",
    "LIMIT_EXCEEDED",
    "settle the open tab, or prepay this call, then repeat the request",
  ),
  agent_unknown: agentFix("AUTHORISATION", "AGENT_UNKNOWN", "the owner must add this agent key before it can be charged"),
  agent_revoked: agentFix("AUTHORISATION", "AGENT_REVOKED", "this agent key was revoked by its owner; a new key is a new agent"),
  agent_expired: agentFix("AUTHORISATION", "AGENT_EXPIRED", "the owner must extend this agent's expiry"),
  owner_frozen: agentFix("AUTHORISATION", "OWNER_FROZEN", "the owner froze every agent; only the owner can unfreeze"),
  owner_no_me_id: agentFix(
    "AUTHORISATION",
    "OWNER_NO_ME_ID",
    "the owner's main address holds no ME ID; open tabs stay payable, new charges are refused",
  ),
  owner_inactive: agentFix(
    "AUTHORISATION",
    "ME_ID_INACTIVE",
    "the owner's ME ID is not active; open tabs stay payable, new charges are refused",
  ),
  /**
   * The person missed a settlement window, so their credit is zero in every
   * denom for every agent until that delivery is settled. A 409 rather than a
   * 402: no headroom figure would make this request succeed.
   */
  person_delinquent: agentFix(
    "CONFLICT",
    "DELINQUENT",
    "settle the overdue delivery; the person's credit is zero for every agent until it is paid",
  ),
  claim_stale: agentFix("AUTHORISATION", "CLAIM_STALE", "sign a fresh claim; a claim is accepted for a short window only"),
  claim_from_future: agentFix("AUTHORISATION", "CLAIM_FROM_FUTURE", "sign the claim with the current time; the agent's clock is ahead of the chain"),
  nonce_not_increasing: agentFix(
    "AUTHORISATION",
    "NONCE_NOT_INCREASING",
    "sign the claim with a nonce above the last one recorded for this agent and service",
  ),
  delegate_unknown_or_expired: agentFix(
    "AUTHORISATION",
    "DELEGATE_UNKNOWN_OR_EXPIRED",
    "sign with the agent's own key, or name a delegate key the agent registered and has not let expire",
  ),
  signature_invalid: agentFix(
    "AUTHORISATION",
    "CLAIM_SIGNATURE_INVALID",
    "sign the claim with the agent's key or an unexpired delegate it named",
  ),
  cap_exceeded: agentFix("AUTHORISATION", "CAP_EXCEEDED", "the owner must raise this agent's spending cap in this denom"),
  authorisation_missing: agentFix(
    "AUTHORISATION",
    "AUTHORISATION_MISSING",
    "the Agent must authorise this service and denom before any delivery is metered",
  ),
  authorisation_expired: agentFix(
    "AUTHORISATION",
    "AUTHORISATION_EXPIRED",
    "the Agent must authorise this service again with a later expiry",
  ),
  authorisation_exceeded: agentFix(
    "AUTHORISATION",
    "AUTHORISATION_EXCEEDED",
    "the Agent must raise the maximum on its authorisation for this service",
  ),

  // --- the Service's to fix, or ours: the response is delivered anyway ------

  /** The registry price moved between the Service's quote and the charge. */
  price_changed_mid_call: serviceFix(
    "CONFLICT",
    "PRICE_CHANGED_MID_CALL",
    "re-quote from the registry price list and record the delivery again",
    true,
  ),
  price_unknown: serviceFix(
    "NOT_FOUND",
    "PRICE_UNKNOWN",
    "list the tool in the service's price list; a tool that is not listed cannot be charged",
  ),
  service_unknown: serviceFix("NOT_FOUND", "SERVICE_UNKNOWN", "register the service before metering into it"),
  denom_not_accepted: serviceFix("VALIDATION", "DENOM_NOT_ACCEPTED", "meter in a denom the service's price list accepts"),
  service_paused: serviceFix("UNAVAILABLE", "SERVICE_PAUSED", "wait until curation resumes the service in the registry"),
  /**
   * tab-book 0.6.0 on: the chain could not read the owner's ME ID for this
   * item, so the book recorded nothing and left the nonce unused. The work
   * was delivered; record it again while the claim is fresh.
   */
  owner_me_id_unreadable: serviceFix(
    "UNAVAILABLE",
    "ME_ID_UNREADABLE",
    "record the delivery again while its claim is fresh; the chain could not read the owner's ME ID this time",
    true,
  ),
  zero_units: serviceFix(
    "VALIDATION",
    "ZERO_UNITS",
    "price the delivery at one unit or more, or treat it as unbillable and record nothing",
  ),
};

/**
 * The book's reject code numbers, by name, in check order: `@tabai/chain`'s
 * table generated from the contracts. Events carry both; a client that only
 * kept the number reads the name back with {@link rejectionNameOf}.
 */
export const REJECT_CODE_NUMBERS: Readonly<Record<string, number>> = Object.fromEntries(
  REJECT_CODES.map((row) => [row.reason, row.code]),
);

/** The rejection name for a reject code number, or undefined for a number the book does not use. */
export const rejectionNameOf = (code: number): string | undefined => REJECT_CODES.find((row) => row.code === code)?.reason;

/** A rejection as a client reports it: the contract's name and any named values. */
export interface DecodedRejection {
  readonly name: string;
  readonly values?: Readonly<Record<string, unknown>>;
}

/**
 * Pulls a rejection out of whatever a client caught or returned.
 *
 * Reads `{ rejection: { name, values } }`, `{ code, values }` or `{ name, values }`
 * where the name is one this table knows, the book's event shape
 * `{ reason, code }`, or a bare reject code number as `code`, and yields
 * undefined rather than a guess for anything else.
 */
export function decodeRejection(thrown: unknown): DecodedRejection | undefined {
  if (typeof thrown !== "object" || thrown === null) return undefined;
  const candidate = thrown as {
    rejection?: { name?: unknown; values?: unknown } | null;
    code?: unknown;
    name?: unknown;
    reason?: unknown;
    values?: unknown;
  };
  const values = (raw: unknown): { values?: Readonly<Record<string, unknown>> } =>
    typeof raw === "object" && raw !== null && !Array.isArray(raw) ? { values: raw as Record<string, unknown> } : {};

  if (typeof candidate.reason === "string" && DELIVERY_REJECTIONS[candidate.reason] !== undefined) {
    return { name: candidate.reason, ...values(candidate.values) };
  }
  if (typeof candidate.code === "number") {
    const named = rejectionNameOf(candidate.code);
    if (named !== undefined) return { name: named, ...values(candidate.values) };
  }
  const rejection = candidate.rejection;
  if (rejection !== undefined && rejection !== null && typeof rejection.name === "string") {
    return { name: rejection.name, ...values(rejection.values) };
  }
  for (const key of [candidate.code, candidate.name]) {
    if (typeof key === "string" && DELIVERY_REJECTIONS[key] !== undefined) {
      return { name: key, ...values(candidate.values) };
    }
  }
  return undefined;
}

/** The mapping row for one rejection name, or undefined when the name is not one of them. */
export const rejectionMappingFor = (name: string): RejectionMapping | undefined => DELIVERY_REJECTIONS[name];

/**
 * Turns a delivery rejection into the `TabError` the plugin acts on.
 *
 * `details` always carries `rejection` and `disposition`, and carries each named
 * value the client reported (for `limit_exceeded`, `requested` and `headroom`).
 * That is how the plugin builds a 402 body naming the required amount and the
 * current headroom without a special case.
 *
 * A rejection this table does not name is `CHAIN`/`DELIVERY_REJECTED` with
 * `deliver-anyway`, because an unclassified refusal is not something to charge an
 * Agent for and not something to refuse a delivered response over either.
 */
export function classifyDeliveryRejection(thrown: unknown): TabError {
  const decoded = decodeRejection(thrown);
  const mapping = decoded === undefined ? undefined : rejectionMappingFor(decoded.name);
  const cause = causeFrom(thrown);
  const carriedCause = cause === undefined ? {} : { cause };

  if (decoded === undefined || mapping === undefined) {
    return tabError(
      "CHAIN",
      "DELIVERY_REJECTED",
      decoded === undefined
        ? "recording the delivery failed and the failure matched no known rejection"
        : `the delivery was rejected \`${decoded.name}\`, which is not a rejection this SDK version classifies`,
      {
        retryable: false,
        details: {
          disposition: "deliver-anyway",
          ...(decoded === undefined ? {} : { rejection: decoded.name }),
        },
        ...carriedCause,
      },
    );
  }

  return tabError(mapping.category, mapping.code, `the delivery was rejected \`${decoded.name}\`: ${mapping.action}`, {
    retryable: mapping.retryable,
    details: {
      rejection: decoded.name,
      disposition: mapping.disposition,
      ...renderValues(decoded.values),
    },
    ...carriedCause,
  });
}

/** The disposition carried on a classified error, defaulting to the safe one. */
export const dispositionOf = (error: TabError): RefusalDisposition =>
  error.details?.["disposition"] === "refuse-request" ? "refuse-request" : "deliver-anyway";

/** The HTTP status a refusal is served with, taken from its category alone. */
export const refusalStatusOf = (error: TabError): number => httpStatusOf(error);

/**
 * Reads one reported value off a classified error as a `bigint`.
 *
 * Values land in `details` as decimal strings, because `TabError.details` holds
 * no `bigint`. This reads one back, and returns undefined rather than `0n` when
 * it is absent: a headroom nobody reported is not a headroom of zero.
 */
export function detailAmount(error: TabError, name: string): bigint | undefined {
  const raw = error.details?.[name];
  if (typeof raw === "bigint") return raw;
  if (typeof raw === "number" && Number.isSafeInteger(raw)) return BigInt(raw);
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) return undefined;
  return BigInt(raw);
}

/** Renders reported values into `details`. */
function renderValues(values: Readonly<Record<string, unknown>> | undefined): Record<string, string | number | boolean> {
  if (values === undefined) return {};
  const named: Record<string, string | number | boolean> = {};
  for (const [name, value] of Object.entries(values)) {
    if (typeof value === "bigint") named[name] = value.toString(10);
    else if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") named[name] = value;
    else if (value !== undefined && value !== null) named[name] = String(value);
  }
  return named;
}

/** Narrows a caught value into the `cause` shape a `TabError` accepts. */
function causeFrom(thrown: unknown): { code: string; message: string } | undefined {
  if (thrown instanceof Error) return { code: thrown.name, message: thrown.message };
  if (typeof thrown === "object" && thrown !== null) {
    const candidate = thrown as { code?: unknown; message?: unknown };
    if (typeof candidate.message !== "string") return undefined;
    return { code: typeof candidate.code === "string" ? candidate.code : "UNKNOWN", message: candidate.message };
  }
  return undefined;
}
