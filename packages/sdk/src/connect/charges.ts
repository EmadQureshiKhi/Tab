/**
 * Charging a customer key: the key signs a claim, and the operator records it in
 * the same line of transactions as everything else it records.
 *
 * What a website asks for twice is charged once. Each charge by use carries a
 * mark made of the website's own id for it, and tab-book keeps the mark with the
 * delivery. A charge is signed with the nonce that follows the last one on chain,
 * and the deliveries are searched for its mark in the state that nonce was read
 * from: anything charged since takes the nonce, so the claim is refused and the
 * search is made again. One whose fate is unknown keeps its nonce when it is
 * asked for again, so that at most one of the two is ever taken. This holds over
 * restarts, lost answers and nodes that are a block apart.
 *
 * Several charges of one customer made at once go together, one nonce after
 * another. Two servers doing that for the same customer and the same id at the
 * same moment is the one thing it does not cover: run one process per operator.
 */

import { toBase64, toHex } from "@cosmjs/encoding";
import { isNotFound, registryPrice, settleBy, signClaim, toSettle, type MeKey, type TabBookContractTypes as Book } from "@tabai/chain";
import { ok, type MeAddress, type Result, type ServiceId, type ToolName } from "@tabai/shared";

import { fail, tabError } from "../errors.js";
import type { OpenedMeService } from "../me/open-service.js";
import type { MeTabBookClient } from "../me/tab-book-client.js";
import type { MeteredDelivery } from "../server/metering.js";
import { CONNECT_REASONS, reason, REASON_OF_REJECTION, type ConnectReason, type ConnectReasonCode } from "./reasons.js";

/** One charge as it stands on the customer's tab. */
export interface Charge {
  readonly tool: string;
  readonly units: number;
  readonly denom: string;
  /** Base units. */
  readonly amount: bigint;
  /** The ME ID that pays. */
  readonly did: string;
  /** Its number on that person's tab with this service; `null` when the chain could not be read back. */
  readonly seq: number | null;
  /** The transaction, when this call sent it. */
  readonly txHash: string | null;
  /** Whether it had been charged before this call. */
  readonly before: boolean;
  /** Whether it was given back to the customer since, after a dispute. It is not charged again under the same id. */
  readonly givenBack: boolean;
}

/** What a customer was charged and is not settled yet. The person who pays may have more on their tab with this service: other accounts and plans of theirs are not counted here. */
export interface Owed {
  /** The ME ID that approved last. What somebody else was charged while they were the one who approved is counted too. */
  readonly did: string;
  readonly denom: string;
  /** Base units; 0 when nothing is owed. */
  readonly amount: bigint;
  /** When the first of it has to be settled by, in Unix seconds. After that it can be marked overdue on chain, and then nobody can charge this person until it is paid. */
  readonly settleBy: number | null;
  readonly overdue: boolean;
}

/** How many of the newest charges on a tab are searched for an id. */
const SEARCHED = 200;
const PAGE = 100;
/** How many pages of unsettled charges are added up: more than anybody's credit holds at any price worth charging. */
const OWED_PAGES = 20;
const TRIES = 4;
const RETRY_MS = 2_000;
/** What is older than this was read from no node that is only behind. */
const SEEN_BY_ALL_SECS = 300;

/** The refusal of a charge, with the reason in it for the customer. */
export const refusedFor = (why: ConnectReason, details: Readonly<Record<string, string | number | boolean>> = {}): Result<never> =>
  fail(CONNECT_REASONS[why.code].category, why.code, why.message, { retryable: CONNECT_REASONS[why.code].category === "UNAVAILABLE", details: { reason: why.code, ...details } });

/** The reason in an error made by {@link refusedFor}. */
export function reasonIn(error: { readonly details?: Readonly<Record<string, unknown>> | undefined }): ConnectReason | undefined {
  const code = error.details?.["reason"];
  return typeof code === "string" && Object.hasOwn(CONNECT_REASONS, code) ? reason(code as ConnectReasonCode) : undefined;
}

/** A read that was begun before anybody knew that it is needed: when it fails and nobody asks, that is nobody's error. */
export function unheard<T>(reading: Promise<T>): Promise<T> {
  reading.catch(() => undefined);
  return reading;
}

export interface ChargesContext {
  readonly opened: OpenedMeService;
  readonly recorder: Pick<MeTabBookClient, "recordDelivery">;
  readonly seconds: () => number;
  readonly wait: (ms: number) => Promise<void>;
}

/** The approval a charge is made under. */
export interface Charged {
  readonly key: MeKey;
  readonly did: string;
  readonly denom: string;
  /** Everybody a charge of this customer may be on the tab of. */
  readonly people: ReadonlySet<string>;
  /** What is left of what they approved. */
  readonly left: bigint;
  /** What had been charged to the key when that was read. */
  readonly known: Known;
}

/** What a key had spent, and its last nonce, when they were read: a node that has less is behind. */
export interface Known {
  readonly spent: bigint;
  readonly nonce: bigint;
}

/** What one claim says. */
export interface Claimed {
  readonly key: MeKey;
  readonly did: string;
  readonly denom: string;
  readonly tool: string;
  readonly units: number;
  readonly unitPrice: bigint;
  readonly nonce: bigint;
  readonly requestHash?: Uint8Array;
}

export type Recorded =
  | { readonly kind: "charged"; readonly charge: Charge }
  /** The book has taken this nonce, or a later one, already. */
  | { readonly kind: "overtaken" }
  /** The registry's price is another one. */
  | { readonly kind: "repriced" }
  /** It may be charged or not. */
  | { readonly kind: "unknown"; readonly answer: Result<never> }
  | { readonly kind: "refused"; readonly answer: Result<never> };

export function createCharges({ opened, recorder, seconds, wait }: ChargesContext) {
  const { book, chain, chainId, contracts, service } = opened;
  const serviceId = service.service_id as ServiceId;

  /** The registry's price now, or undefined when the tool has none. */
  const priceOf = async (tool: string, denom: string): Promise<Result<bigint | undefined>> => {
    const price = await registryPrice(chain, contracts.registry, serviceId, tool, denom);
    return price.ok ? ok(price.value ?? undefined) : price;
  };

  /** Signs one claim and has it recorded. */
  const record = async ({ key, did, denom, tool, units, unitPrice, nonce, requestHash }: Claimed): Promise<Recorded> => {
    const issuedAt = BigInt(seconds());
    const signature = signClaim(
      { chainId, book: book.address, serviceId, agent: key.address, denom, tool, units: BigInt(units), unitPrice, issuedAt, nonce, ...(requestHash === undefined ? {} : { requestHash }) },
      key,
    );
    if (!signature.ok) return { kind: "refused", answer: signature };
    const asset = opened.asset(denom);
    const delivery: MeteredDelivery = {
      agent: key.address as MeAddress,
      serviceId,
      asset: { chainId, denom, symbol: asset.symbol, decimals: asset.decimals },
      tool: tool as ToolName,
      units,
      expectedUnitPrice: unitPrice,
      claim: { issuedAt, nonce, signature: toBase64(signature.value), ...(requestHash === undefined ? {} : { requestHash: toHex(requestHash) }) },
    };
    const outcome = await recorder.recordDelivery(delivery);
    const amount = BigInt(units) * unitPrice;
    const charge = (seq: number | null, txHash: string | null): Recorded => ({ kind: "charged", charge: { tool, units, denom, amount, did, seq, txHash, before: false, givenBack: false } });
    if (outcome.ok) return charge(outcome.value.seq === undefined ? null : Number(outcome.value.seq), outcome.value.txHash ?? null);

    const { error } = outcome;
    const { details = {} } = error;
    if (error.code === "DELIVERY_RECORDED_FIGURES_UNREAD") return charge(Number(details["seq"]), String(details["txHash"]));
    const rejection = String(details["rejection"] ?? "");
    if (rejection === "nonce_not_increasing") return { kind: "overtaken" };
    if (rejection === "price_changed_mid_call") return { kind: "repriced" };
    const why = REASON_OF_REJECTION[rejection];
    if (why !== undefined) return { kind: "refused", answer: refusedFor(reason(why), { rejection }) };
    if (rejection !== "") return { kind: "refused", answer: outcome };
    return {
      kind: "unknown",
      answer: {
        ok: false,
        error: tabError("UNAVAILABLE", "CHARGE_UNCONFIRMED", `whether this was charged is not known yet: ask for it again with the same id, which never charges twice (${error.message})`, {
          retryable: true,
          details: { cause: error.code },
          cause: { code: error.code, message: error.message },
        }),
      },
    };
  };

  /** What one tab holds of charges with an id, as far as it was read. */
  interface Searched {
    /** Every delivery up to this one was read, or is too old to be searched. */
    through: number;
    readonly byHash: Map<string, Book.Delivery>;
  }
  const tabs = new Map<string, Searched>();

  /** Looks for a charge among the newest on the person's tab, as it was at `height`. */
  const find = async (did: string, denom: string, mark: string, height: number): Promise<Result<Book.Delivery | undefined>> => {
    const id = `${did} ${denom}`;
    if (tabs.size >= 2_000 && !tabs.has(id)) tabs.clear();
    const known = tabs.get(id) ?? { through: 0, byHash: new Map<string, Book.Delivery>() };
    tabs.set(id, known);
    const tab = await chain.smartQueryAt<Book.TabResponse>(book.address, { tab: { did, service_id: serviceId, denom } }, height);
    if (!tab.ok) return isNotFound(tab.error) ? ok(undefined) : tab;
    const last = tab.value.tab.last_seq;
    let after = Math.max(known.through, last - SEARCHED);
    while (after < last) {
      const page = await chain.smartQueryAt<Book.DeliveriesResponse>(book.address, { deliveries: { did, service_id: serviceId, denom, start_after: after, limit: PAGE } }, height);
      if (!page.ok) return page;
      for (const delivery of page.value.deliveries) {
        if (typeof delivery.request_hash === "string") known.byHash.set(delivery.request_hash.toLowerCase(), delivery);
        after = Math.max(after, delivery.seq);
      }
      if (page.value.deliveries.length === 0) break;
      known.through = Math.max(known.through, after);
    }
    for (const [old, delivery] of known.byHash) if (delivery.seq <= known.through - SEARCHED) known.byHash.delete(old);
    return ok(known.byHash.get(mark));
  };

  /** What was charged with this mark on the tab of any of these people, as of `height`. */
  const before = async (people: ReadonlySet<string>, denom: string, tool: string, units: number, mark: Uint8Array, height: number): Promise<Result<Charge> | undefined> => {
    const founds = await Promise.all(Array.from(people, async (person) => ({ person, found: await find(person, denom, toHex(mark), height) })));
    for (const { person, found } of founds) {
      if (!found.ok) return found;
      if (found.value === undefined) continue;
      const { seq, amount } = found.value;
      if (found.value.tool !== tool || found.value.units !== units) {
        return fail("CONFLICT", "CHARGE_ID_USED", `this id was charged before for ${found.value.units} of ${found.value.tool}; every charge needs an id of its own`, { details: { tool: found.value.tool, units: found.value.units, seq } });
      }
      // What was read of it before is as it was then: a dispute may have ended since.
      const now = await chain.smartQueryAt<Book.DeliveriesResponse>(book.address, { deliveries: { did: person, service_id: serviceId, denom, start_after: seq - 1, limit: 1 } }, height);
      if (!now.ok) return now;
      return ok({ tool, units, denom, amount: BigInt(amount), did: person, seq, txHash: null, before: true, givenBack: now.value.deliveries[0]?.state === "refunded" });
    }
    return undefined;
  };

  /** The charges on a tab after `after`, a page of them. */
  const deliveriesAfter = (did: string, denom: string, after: number, limit = PAGE) =>
    chain.smartQuery<Book.DeliveriesResponse>(book.address, { deliveries: { did, service_id: serviceId, denom, start_after: after, limit } });

  const behind = (): Result<never> => fail("UNAVAILABLE", "NODE_BEHIND", "the node is behind what was read before: ask again in a moment, with the same id", { retryable: true });

  /** Whether everything a key is known to have spent is on the tab as of `height`, so that a charge which is not found there was never made. */
  const allThere = async (agent: string, denom: string, spent: bigint, height: number): Promise<Result<boolean>> => {
    const read = await chain.smartQueryAt<Book.AgentResponse>(book.address, { agent: { agent } }, height);
    if (!read.ok) return isNotFound(read.error) ? ok(false) : read;
    return ok(BigInt(read.value.agent.caps.find((cap) => cap.denom === denom)?.spent ?? 0) >= spent);
  };

  /** What was charged with this mark, looked for no earlier than where the key had what is `known` of it. */
  const already = async ({ agent, known }: { readonly agent: string; readonly known: Known }, people: ReadonlySet<string>, denom: string, tool: string, units: number, mark: Uint8Array): Promise<Result<Charge> | undefined> => {
    for (let attempt = 1; ; attempt += 1) {
      const height = await chain.getHeight();
      if (!height.ok) return height;
      const [read, found] = await Promise.all([
        chain.smartQueryAt<Book.NonceResponse>(book.address, { nonce: { agent, service_id: serviceId } }, height.value),
        before(people, denom, tool, units, mark, height.value),
      ]);
      if (found !== undefined) return found;
      if (!read.ok) return read;
      if (BigInt(read.value.nonce) >= known.nonce) {
        const there = await allThere(agent, denom, known.spent, height.value);
        if (!there.ok) return there;
        if (there.value) return undefined;
      }
      if (attempt >= TRIES) return behind();
      await wait(RETRY_MS);
    }
  };

  /** What `keys` were charged on one person's tab and is not settled yet. */
  const unsettled = async (did: string, denom: string, keys: ReadonlySet<string>): Promise<Result<readonly Book.Delivery[]>> => {
    const found = await chain.smartQuery<Book.TabResponse>(book.address, { tab: { did, service_id: serviceId, denom } });
    if (!found.ok) return isNotFound(found.error) ? ok([]) : found;
    const { tab } = found.value;
    if (BigInt(tab.open) === 0n) return ok([]);
    // Deliveries are numbered without a gap, so every page is asked for at once. One that is settled meanwhile says so and counts for nothing.
    const pages = await Promise.all(
      Array.from({ length: Math.min(OWED_PAGES, Math.ceil((tab.last_seq - tab.settled_seq) / PAGE)) }, (_, index) =>
        deliveriesAfter(did, denom, tab.settled_seq + index * PAGE),
      ),
    );
    const own: Book.Delivery[] = [];
    for (const page of pages) {
      if (!page.ok) return page;
      own.push(...page.value.deliveries.filter((delivery) => keys.has(delivery.agent)));
    }
    return ok(own);
  };

  /** What `keys` were charged and is not settled yet, on the tab of `did`, who approved last, and of whoever approved before. */
  const owed = async (did: string, people: ReadonlySet<string>, denom: string, keys: ReadonlySet<string>): Promise<Result<Owed>> => {
    const own: Book.Delivery[] = [];
    for (const one of await Promise.all(Array.from(new Set([did, ...people]), (person) => unsettled(person, denom, keys)))) {
      if (!one.ok) return one;
      own.push(...one.value);
    }
    const by = settleBy(own) ?? null;
    return ok({ did, denom, amount: toSettle(own), settleBy: by, overdue: by !== null && by < seconds() });
  };

  /** The key each refunded charge on a tab was made with, and when, which never changes. */
  const refundedWith = new Map<string, { readonly agent: string; readonly at: number }>();
  /** When the charge of a key that fell due then was given back: nothing changes that either. */
  const givenBack = new Map<string, number>();
  /** The refunded charges after which their key was charged again. */
  const followed = new Set<string>();
  const forget = (known: { readonly size: number; clear(): void }): void => (known.size >= 10_000 ? known.clear() : undefined);

  /** Every charge of this service that a dispute gave back to this person. */
  const refundsOf = async (did: string): Promise<Result<readonly Book.DisputeInfo[]>> => {
    const refunds: Book.DisputeInfo[] = [];
    let after = { service_id: serviceId as string, denom: "", seq: 0 };
    for (;;) {
      const page = await chain.smartQuery<Book.DisputesResponse>(book.address, { disputes: { did, start_after: after, limit: PAGE } });
      if (!page.ok) return page;
      const here = page.value.disputes.filter((dispute) => dispute.service_id === serviceId);
      refunds.push(...here.filter(({ status }) => status === "refunded"));
      const last = here.at(-1);
      if (last === undefined || page.value.disputes.length < PAGE || here.length < page.value.disputes.length) break;
      after = { service_id: serviceId, denom: last.denom, seq: last.seq };
    }
    return ok(refunds);
  };

  /**
   * When the last charge of a key was given back after a dispute, in Unix
   * seconds; `null` when it was not. `from` is when that charge fell due.
   */
  const givenBackAt = async ({ did, agent, from }: { readonly did: string; readonly agent: string; readonly from: number }, reading = refundsOf(did)): Promise<Result<number | null>> => {
    const charge = `${agent} ${from}`;
    const known = givenBack.get(charge);
    if (known !== undefined) return ok(known);
    const read = await reading;
    if (!read.ok) return read;
    // A block's time may be up to a minute behind the clock that said the charge was due.
    const since = from - 60;
    const refunds = read.value.filter(({ opened_at }) => opened_at >= since);
    // The person may have had many others refunded, by use or to other keys: whose each was is read once.
    const placeOf = ({ denom, seq }: Book.DisputeInfo): string => `${did} ${denom} ${seq}`;
    const unread = refunds.filter((refund) => !refundedWith.has(placeOf(refund)));
    for (let at = 0; at < unread.length; at += 10) {
      const deliveries = await Promise.all(unread.slice(at, at + 10).map(async (refund) => ({ refund, page: await deliveriesAfter(did, refund.denom, refund.seq - 1, 1) })));
      for (const { refund, page } of deliveries) {
        if (!page.ok) return page;
        const delivery = page.value.deliveries[0];
        forget(refundedWith);
        if (delivery?.seq === refund.seq) refundedWith.set(placeOf(refund), delivery);
      }
    }
    // Only the key's newest one can be its last charge. One that was made before is of a period before, however late it was given back.
    const own = refunds
      .filter((refund) => {
        const made = refundedWith.get(placeOf(refund));
        return made?.agent === agent && made.at >= since;
      })
      .at(-1);
    if (own === undefined || followed.has(placeOf(own))) return ok(null);
    for (let last = own.seq; ; ) {
      const page = await deliveriesAfter(did, own.denom, last);
      if (!page.ok) return page;
      const { deliveries } = page.value;
      if (deliveries.some((delivery) => delivery.agent === agent)) {
        forget(followed);
        followed.add(placeOf(own));
        return ok(null);
      }
      last = deliveries.at(-1)?.seq ?? last;
      if (deliveries.length < PAGE) break;
    }
    const at = own.resolved_at ?? seconds();
    // A node that is behind may not have shown the charge that came after it: it is kept once every node has.
    if ((refundedWith.get(placeOf(own))?.at ?? 0) >= from && at + SEEN_BY_ALL_SECS < seconds()) {
      forget(givenBack);
      givenBack.set(charge, at);
    }
    return ok(at);
  };

  /** The nonces of a key that are taken or about to be. */
  interface Line {
    last: bigint;
    waiting: number;
    /** The nonces of charges whose fate is unknown, by their mark. */
    readonly doubt: Map<string, bigint>;
  }
  const lines = new Map<string, Line>();

  /** Charges by use, once for each `mark`. `inTheWay` is asked, once, before anything is sent. */
  const once = async ({ key, did, denom, people, left, known }: Charged, tool: string, units: number, mark: Uint8Array, inTheWay?: (amount: bigint) => Promise<Result<ConnectReason | null>>): Promise<Result<Charge>> => {
    const hash = toHex(mark);
    if (lines.size >= 10_000) for (const [address, idle] of lines) if (idle.waiting === 0 && idle.doubt.size === 0) lines.delete(address);
    const line = lines.get(key.address) ?? { last: 0n, waiting: 0, doubt: new Map<string, bigint>() };
    lines.set(key.address, line);

    let asked = inTheWay === undefined;
    for (let attempt = 1; ; attempt += 1) {
      const height = await chain.getHeight();
      if (!height.ok) return height;
      const [read, price, found] = await Promise.all([
        chain.smartQueryAt<Book.NonceResponse>(book.address, { nonce: { agent: key.address, service_id: serviceId } }, height.value),
        priceOf(tool, denom),
        before(new Set([did, ...people]), denom, tool, units, mark, height.value),
      ]);
      if (!read.ok) return read;
      if (found !== undefined) {
        if (found.ok) line.doubt.delete(hash);
        return found;
      }
      // This may have been charged already, where this node has not looked yet.
      let late = BigInt(read.value.nonce) < known.nonce;
      if (!late) {
        if (!price.ok) return price;
        if (price.value === undefined) return refusedFor(reason("NOT_PRICED"), { tool, denom });
        if (price.value * BigInt(units) > left) {
          const there = await allThere(key.address, denom, known.spent, height.value);
          if (!there.ok) return there;
          // The book would say the same, after a transaction and a block.
          if (there.value) return refusedFor(reason("CAP_TOO_SMALL"));
          late = true;
        }
      }
      if (late || !price.ok || price.value === undefined) {
        if (attempt >= TRIES) return behind();
        await wait(RETRY_MS);
        continue;
      }
      if (!asked && inTheWay !== undefined) {
        asked = true;
        const why = await inTheWay(price.value * BigInt(units));
        if (!why.ok) return why;
        if (why.value !== null) return refusedFor(why.value);
        // What was read is a moment old now, and other charges may have gone through in it.
        continue;
      }

      // From here to the hand-over nothing is awaited, so charges made at once take their nonces, and their places, in one order.
      const taken = BigInt(read.value.nonce);
      for (const [doubted, nonce] of line.doubt) if (nonce <= taken) line.doubt.delete(doubted);
      let nonce = line.doubt.get(hash);
      if (nonce === undefined) {
        nonce = (line.waiting > 0 && line.last > taken ? line.last : taken) + 1n;
        line.last = nonce;
      }
      line.waiting += 1;
      const outcome = await record({ key, did, denom, tool, units, unitPrice: price.value, nonce, requestHash: mark }).finally(() => (line.waiting -= 1));
      if (outcome.kind === "charged") return ok(outcome.charge);
      if (outcome.kind === "unknown") {
        line.doubt.set(hash, nonce);
        return outcome.answer;
      }
      if (outcome.kind === "refused") return outcome.answer;
      if (attempt >= TRIES) return fail("UNAVAILABLE", "CHARGE_BUSY", "this customer is being charged by another server at the same moment, or the price is changing: ask again with the same id", { retryable: true });
      await wait(RETRY_MS);
    }
  };

  return { priceOf, record, once, already, owed, refundsOf, givenBackAt };
}

export type Charges = ReturnType<typeof createCharges>;
