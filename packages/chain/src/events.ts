/**
 * Tab's contract events, read from a transaction.
 *
 * Every state change in Tab's contracts emits one custom event `tab_<name>`,
 * which wasmd shows as `wasm-tab_<name>` with `_contract_address` first and
 * then the attributes listed in `contracts/EVENTS.md`, every one always present
 * and `none` for an absent value. {@link TAB_EVENTS} is generated from that file.
 *
 * Any contract can emit an event with any name, so a reader must say which
 * contract addresses it trusts: an event from any other address is ignored,
 * never read as Tab's. One transaction can hold many events of one type (a
 * batch records many deliveries), so every reader returns a list.
 */

import { TAB_EVENTS, type TabEventAttribute, type TabEventName } from "./generated/events.js";

/** A chain event as cosmjs and CometBFT report it. */
export interface RawEvent {
  readonly type: string;
  readonly attributes: readonly { readonly key: string; readonly value: string }[];
}

/** One Tab event: its name, the contract that emitted it, and its attributes (`none` read as `null`). */
export interface TabEvent<N extends TabEventName = TabEventName> {
  readonly name: N;
  readonly contract: string;
  readonly attributes: Readonly<Record<TabEventAttribute<N>, string | null>>;
}

/** The `wasm-` event type of a Tab event. */
export const tabEventType = (name: TabEventName): string => `wasm-tab_${name}`;

const isTabEventName = (value: string): value is TabEventName => Object.hasOwn(TAB_EVENTS, value);

/** Why an event that claims to be Tab's could not be read as one. */
export interface EventProblem {
  readonly type: string;
  readonly contract: string | undefined;
  readonly problem: string;
}

/**
 * Reads every Tab event emitted by one of `contracts`.
 *
 * An event from a trusted contract that lacks a listed attribute is reported
 * in `problems`, not returned, so a format change is seen rather than read as
 * empty values.
 */
export function readTabEvents(
  events: readonly RawEvent[],
  contracts: Iterable<string>,
): { readonly events: readonly TabEvent[]; readonly problems: readonly EventProblem[] } {
  const trusted = new Set(contracts);
  const found: TabEvent[] = [];
  const problems: EventProblem[] = [];
  for (const event of events) {
    if (!event.type.startsWith("wasm-tab_")) continue;
    const name = event.type.slice("wasm-tab_".length);
    const contract = event.attributes.find((attribute) => attribute.key === "_contract_address")?.value;
    if (contract === undefined || !trusted.has(contract)) continue;
    if (!isTabEventName(name)) {
      problems.push({ type: event.type, contract, problem: "not an event this package knows" });
      continue;
    }
    const values: Record<string, string | null> = {};
    const missing: string[] = [];
    for (const key of TAB_EVENTS[name].attributes) {
      const attribute = event.attributes.find((candidate) => candidate.key === key);
      if (attribute === undefined) missing.push(key);
      else values[key] = attribute.value === "none" ? null : attribute.value;
    }
    if (missing.length > 0) {
      problems.push({ type: event.type, contract, problem: `missing ${missing.join(", ")}` });
      continue;
    }
    found.push({ name, contract, attributes: values } as TabEvent);
  }
  return { events: found, problems };
}

/** The events of one name, typed. */
export function eventsNamed<N extends TabEventName>(events: readonly TabEvent[], name: N): TabEvent<N>[] {
  return events.filter((event): event is TabEvent<N> => event.name === name);
}

// ---------------------------------------------------------------- typed money events
//
// The typed readers below (`deliveryRecorded`, `deliveryRejected`, `settled`,
// `prepaid`) throw rather than return a Result: an event from a trusted Tab
// contract whose attribute is missing or malformed is a broken contract, not a
// condition a caller can act on, so they throw `Error` naming the attribute.
// Callers wrap them where a Result is wanted.

const integer = (value: string | null, label: string): bigint => {
  if (value === null || !/^[0-9]+$/.test(value)) throw new Error(`event attribute ${label} is not a whole number: ${String(value)}`);
  return BigInt(value);
};

const safeInteger = (value: string | null, label: string): number => {
  const parsed = integer(value, label);
  if (parsed > BigInt(Number.MAX_SAFE_INTEGER)) throw new Error(`event attribute ${label} is above 2^53 - 1`);
  return Number(parsed);
};

const text = (value: string | null, label: string): string => {
  if (value === null) throw new Error(`event attribute ${label} is none`);
  return value;
};

/** `tab_delivery_recorded`, typed. */
export interface DeliveryRecorded {
  readonly contract: string;
  readonly index: number;
  readonly did: string;
  readonly agent: string;
  readonly serviceId: string;
  readonly denom: string;
  readonly seq: bigint;
  readonly tool: string;
  readonly units: bigint;
  readonly unitPrice: bigint;
  readonly amount: bigint;
  readonly fromPrepaid: bigint;
  readonly nonce: bigint;
  readonly claimHash: string;
}

/** Reads a `tab_delivery_recorded` event. Throws `Error` on a malformed attribute (see above). */
export function deliveryRecorded(event: TabEvent<"delivery_recorded">): DeliveryRecorded {
  const a = event.attributes;
  return {
    contract: event.contract,
    index: safeInteger(a.index, "index"),
    did: text(a.did, "did"),
    agent: text(a.agent, "agent"),
    serviceId: text(a.service_id, "service_id"),
    denom: text(a.denom, "denom"),
    seq: integer(a.seq, "seq"),
    tool: text(a.tool, "tool"),
    units: integer(a.units, "units"),
    unitPrice: integer(a.unit_price, "unit_price"),
    amount: integer(a.amount, "amount"),
    fromPrepaid: integer(a.from_prepaid, "from_prepaid"),
    nonce: integer(a.nonce, "nonce"),
    claimHash: text(a.claim_hash, "claim_hash"),
  };
}

/** `tab_delivery_rejected`, typed. `agent` and `serviceId` are as the item gave them, unvalidated. */
export interface DeliveryRejected {
  readonly contract: string;
  readonly index: number;
  readonly code: number;
  readonly reason: string;
  readonly agent: string | null;
  readonly serviceId: string | null;
}

/** Reads a `tab_delivery_rejected` event. Throws `Error` on a malformed attribute (see above). */
export function deliveryRejected(event: TabEvent<"delivery_rejected">): DeliveryRejected {
  const a = event.attributes;
  return {
    contract: event.contract,
    index: safeInteger(a.index, "index"),
    code: safeInteger(a.code, "code"),
    reason: text(a.reason, "reason"),
    agent: a.agent,
    serviceId: a.service_id,
  };
}

/** `tab_settled`, typed. */
export interface Settled {
  readonly contract: string;
  readonly did: string;
  readonly serviceId: string;
  readonly denom: string;
  readonly fromSeq: bigint;
  readonly throughSeq: bigint;
  readonly due: bigint;
  readonly toService: bigint;
  readonly fee: bigint;
  readonly toVault: bigint;
  readonly toPrepaid: bigint;
  readonly onTime: boolean;
  readonly payer: string;
}

/** Reads a `tab_settled` event. Throws `Error` on a malformed attribute (see above). */
export function settled(event: TabEvent<"settled">): Settled {
  const a = event.attributes;
  if (a.on_time !== "true" && a.on_time !== "false") throw new Error(`event attribute on_time is not a boolean: ${String(a.on_time)}`);
  return {
    contract: event.contract,
    did: text(a.did, "did"),
    serviceId: text(a.service_id, "service_id"),
    denom: text(a.denom, "denom"),
    fromSeq: integer(a.from_seq, "from_seq"),
    throughSeq: integer(a.through_seq, "through_seq"),
    due: integer(a.due, "due"),
    toService: integer(a.to_service, "to_service"),
    fee: integer(a.fee, "fee"),
    toVault: integer(a.to_vault, "to_vault"),
    toPrepaid: integer(a.to_prepaid, "to_prepaid"),
    onTime: a.on_time === "true",
    payer: text(a.payer, "payer"),
  };
}

/** `tab_prepaid`, typed. */
export interface Prepaid {
  readonly contract: string;
  readonly ref: string;
  readonly payer: string;
  readonly serviceId: string;
  readonly denom: string;
  readonly amount: bigint;
  readonly fee: bigint;
}

/** Reads a `tab_prepaid` event. Throws `Error` on a malformed attribute (see above). */
export function prepaid(event: TabEvent<"prepaid">): Prepaid {
  const a = event.attributes;
  return {
    contract: event.contract,
    ref: text(a.ref, "ref"),
    payer: text(a.payer, "payer"),
    serviceId: text(a.service_id, "service_id"),
    denom: text(a.denom, "denom"),
    amount: integer(a.amount, "amount"),
    fee: integer(a.fee, "fee"),
  };
}
