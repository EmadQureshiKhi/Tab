/**
 * Why nothing can be charged, in words for the customer: an app shows
 * `message` as it is, and acts on `code`.
 */

import type { ErrorCategory } from "@tabai/shared";

interface Row {
  readonly message: string;
  readonly category: ErrorCategory;
}
const row = (category: ErrorCategory, message: string): Row => ({ category, message });

export const CONNECT_REASONS = {
  NOT_CONNECTED: row("AUTHORISATION", "Tab is not connected yet."),

  // ---- it is over: only a new approval goes on
  STOPPED: row("AUTHORISATION", "This was stopped in Tab. Approve it again to go on."),
  ENDED_HERE: row("AUTHORISATION", "This was ended here. Approve it again to go on."),
  RAN_OUT: row("AUTHORISATION", "The time you approved is over. Approve it again to go on."),
  CAP_USED: row("AUTHORISATION", "The amount you approved is used up. Approve it again to go on."),
  PLAN_DONE: row("AUTHORISATION", "Every payment of this plan was made. Approve it again to go on."),

  LAST_GIVEN_BACK: row("AUTHORISATION", "Your last payment was given back to you, and it was the last of this plan. Approve it again to go on."),

  // ---- the customer can put it right in Tab
  ME_ID_LEVEL: row("AUTHORISATION", "Tab gives credit to an ME ID of level 2. Raise yours in ME Pass to go on."),
  ME_ID_INACTIVE: row("AUTHORISATION", "Your ME ID is not active, so nothing can be charged to it."),
  FROZEN: row("AUTHORISATION", "You froze your account in Tab. Unfreeze it there to go on."),
  OVERDUE: row("CONFLICT", "A charge in Tab is overdue. Settle it there to go on."),
  CREDIT_USED: row("LIMIT", "Your credit in Tab does not reach this now. Settle what is open there to go on."),
  CREDIT_TOO_SMALL: row("LIMIT", "This costs more than your credit in Tab, which grows as you use and settle it."),
  CAP_TOO_SMALL: row("AUTHORISATION", "This costs more than is left of what you approved. Raise it in Tab, or approve it again."),
  TAKEN_OFF: row("AUTHORISATION", "This site is no longer on the list of what this approval may be used for. Put it back in Tab, or approve it again."),
  TOO_MANY_SERVICES: row("CONFLICT", "Your Tab account has used 32 services, and it takes no more in this currency."),
  TERMS_CHANGED: row("AUTHORISATION", "The plan or its price is not what you approved any more. Approve it again to go on."),

  GIVEN_BACK: row("CONFLICT", "Your last payment was given back to you, so this is not paid for now. It goes on with the next payment, or at once if you approve it again."),

  // ---- nothing the customer can do
  FINISHING: row("UNAVAILABLE", "Tab is finishing your approval. This takes a few seconds."),
  ME_ID_UNREADABLE: row("UNAVAILABLE", "Your ME ID could not be read just now. Try again in a moment."),
  SERVICE_PAUSED: row("UNAVAILABLE", "Payments to this site are paused in Tab for now."),
  NOT_PRICED: row("NOT_FOUND", "This has no price in Tab, so it cannot be charged."),
} as const satisfies Readonly<Record<string, Row>>;

export type ConnectReasonCode = keyof typeof CONNECT_REASONS;

export interface ConnectReason {
  readonly code: ConnectReasonCode;
  readonly message: string;
}

export const reason = (code: ConnectReasonCode): ConnectReason => ({ code, message: CONNECT_REASONS[code].message });

/** The book's names for what it refused, as reasons a customer understands; anything else is the app's or Tab's to look at. */
export const REASON_OF_REJECTION: Readonly<Record<string, ConnectReasonCode>> = {
  agent_unknown: "NOT_CONNECTED",
  agent_revoked: "STOPPED",
  agent_expired: "RAN_OUT",
  owner_frozen: "FROZEN",
  owner_no_me_id: "ME_ID_INACTIVE",
  owner_inactive: "ME_ID_INACTIVE",
  owner_me_id_unreadable: "ME_ID_UNREADABLE",
  person_delinquent: "OVERDUE",
  cap_exceeded: "CAP_TOO_SMALL",
  limit_exceeded: "CREDIT_USED",
  service_paused: "SERVICE_PAUSED",
  price_unknown: "NOT_PRICED",
  // The key authorises again before the next charge.
  authorisation_missing: "FINISHING",
  authorisation_expired: "FINISHING",
  authorisation_exceeded: "FINISHING",
};
