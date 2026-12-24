/**
 * Whether a call would be billed, asked before it is served: the
 * {@link CallAdmission} for a Service that bills through tab-book itself.
 *
 * The book decides at record time, after the work is done, and a call it will
 * not record is a call given away. So this checks what the book will check:
 *
 * 1. the claim was signed just now, so whatever date its agent chose there is time
 *    left for the work and a block or two, and it is of a kind the book takes at
 *    its version;
 * 2. it is signed by the agent, or by a delegate the agent named, over this
 *    service, tool, price and number of units. Its nonce then has its place in
 *    the order the agent's calls are recorded in, so calls made at once may
 *    arrive in any order, and a claim is served once however often it is sent;
 * 3. the price is the registry's, the claim is bound to this request (when the
 *    caller bound it and `bodyOf` is given), and the book has not seen the nonce;
 * 4. the agent, its owner and the owner's ME ID may be billed, and the owner's
 *    cap, the agent's authorisation and the person's credit (with what they have
 *    prepaid here) have room for it on top of the calls still being served.
 *
 * What it cannot see is another process: two servers of one service each keep
 * their own list of nonces and of calls being served. The book still records a
 * claim once and refuses what is over a limit, so what gets past two servers is
 * served and not billed, never billed twice.
 */

import { toHex } from "@cosmjs/encoding";
import { isNotFound, readMeId, registryPrice, tierOf, type MeChainClient, type MeIdLookup, type TabBook, type TabBookContractTypes as Book, type TabRegistryContractTypes as Registry } from "@tabai/chain";
import { ok, type ErrorCategory, type Result, type TabError } from "@tabai/shared";

import { fail, tabError } from "../errors.js";
import { judgeCall } from "../mcp/check.js";
import { DELIVERY_REJECTIONS, type MeteredDelivery } from "../server/metering.js";
import type { AdmissionCall, Admitted, CallAdmission, MeteredRequest } from "../server/post-paid.js";
import type { BookVersionReader } from "./book-version.js";
import { claimWireBytes, createMeClaimVerifier, requestHashOf } from "./claims.js";
import { bookVersionUnreadable, requestHashUnsupported, type MeTabBookClient } from "./tab-book-client.js";

/** The book's window when its config does not name one. */
const DEFAULT_CLAIM_AGE_SECS = 300;
/** How far ahead of this server's clock a claim may be: half of the minute the book allows, because a block's time is some seconds behind. */
const MAX_FUTURE_SECS = 30;
/**
 * How old a claim may be when its call arrives. The rest of its window, less the
 * margin below, is what every call is sure to have for its work: were older ones
 * taken, a caller could choose a date that runs out before the work is done.
 */
const MAX_ARRIVAL_SECS = 60;
/** The end of a claim's window that is kept for its transaction alone. */
const SEND_MARGIN_SECS = 30;
/** How far a block's time can be behind this server's clock: a claim that ran out longer ago is taken by no block. */
const BLOCK_LAG_SECS = 60;
const CONFIG_TTL_MS = 300_000;
/** The most reads at once for callers who have not shown yet that they are the agent they name. */
const MAX_UNPROVEN_READS = 20;

export interface MeAdmissionOptions {
  readonly chain: Pick<MeChainClient, "smartQuery" | "config">;
  readonly book: Pick<TabBook, "address" | "agent" | "delegates" | "headroom" | "tab" | "nonce" | "config">;
  /** tab-registry's address. */
  readonly registry: string;
  /** The address that will record the deliveries. The book takes them only from the service's operator. */
  readonly operator: string;
  /** The book's config as the caller has just read it, so that the first call does not wait for it. */
  readonly terms?: Pick<Book.ConfigResponse, "claim_max_age_secs">;
  /** What the book takes at its version, so a bound claim it cannot take is refused before the work and not after. */
  readonly versions?: Pick<BookVersionReader, "capabilities">;
  /** Records what is served. Its nonces are kept there, and calls are refused while it is failing. */
  readonly recording: Pick<MeTabBookClient, "failing" | "expect">;
  /**
   * Reads a request's body, so a claim bound to its request is compared with the
   * request it came with, as this server sees it: method, path and query, body.
   * Without it the binding is covered by the signature and not compared, which is
   * the safe choice behind a proxy that rewrites paths.
   */
  readonly bodyOf?: (request: MeteredRequest) => Promise<Uint8Array | string | undefined> | Uint8Array | string | undefined;
  /** Told each unit price read from the registry, `null` when the tool is not listed. */
  readonly onPrice?: (tool: string, unitPrice: bigint | null) => void;
  readonly readId?: (address: string) => Promise<Result<MeIdLookup>>;
  /** Milliseconds since the epoch; injected in tests. */
  readonly now?: () => number;
}

/** A call that was admitted and is not over yet. */
interface Serving {
  readonly agent: string;
  readonly did: string;
  readonly serviceId: string;
  readonly denom: string;
  readonly nonce: bigint;
  readonly amount: bigint;
  /** When its claim runs out, in Unix seconds. */
  readonly expires: number;
  /** Set when its caller hung up. A later call may be recorded before it then, so the book's nonce no longer says that it is over. */
  left: boolean;
}

/** The category of each reason `judgeCall` gives, from the table that sets the statuses of refused deliveries. */
const CATEGORIES: ReadonlyMap<string, ErrorCategory> = new Map(Object.values(DELIVERY_REJECTIONS).map((row) => [row.code, row.category]));

export function createMeAdmission(options: MeAdmissionOptions): CallAdmission {
  const { chain, book, registry, operator, recording } = options;
  const now = options.now ?? Date.now;
  const seconds = (): number => Math.floor(now() / 1000);
  const readId = options.readId ?? ((address: string) => readMeId(chain.config, address));
  const serving = new Set<Serving>();

  // Reads that calls share while one is on its way. Besides sparing the node, this keeps calls
  // that arrive together in the order they arrived up to the moment they take their place.
  const startAge = options.terms?.claim_max_age_secs;
  let maxAge: { readonly secs: number; readonly at: number } | undefined = typeof startAge === "number" ? { secs: startAge, at: now() } : undefined;
  let readingAge: Promise<number> | undefined;
  const agents = new Map<string, Book.AgentInfo>();
  const unproven = new Map<string, Promise<Result<unknown>>>();

  const readAge = async (): Promise<number> => {
    const config = await book.config();
    const secs = config.ok ? config.value.claim_max_age_secs : undefined;
    if (typeof secs !== "number") return maxAge?.secs ?? DEFAULT_CLAIM_AGE_SECS;
    maxAge = { secs, at: now() };
    return secs;
  };
  const claimAge = async (): Promise<number> => {
    if (maxAge !== undefined && now() - maxAge.at < CONFIG_TTL_MS) return maxAge.secs;
    readingAge ??= readAge().finally(() => (readingAge = undefined));
    return readingAge;
  };

  /**
   * A read for a caller whose signature has not been checked, or did not hold.
   * Anybody can cause one, so calls share the one that is on its way and only a
   * few are made at once: a flood of them costs the node little, and does not
   * reach the agents this server knows.
   */
  const readUnproven = <T>(what: string, read: () => Promise<Result<T>>): Promise<Result<T>> => {
    const reading = unproven.get(what) as Promise<Result<T>> | undefined;
    if (reading !== undefined) return reading;
    if (unproven.size >= MAX_UNPROVEN_READS) {
      return Promise.resolve(fail("UNAVAILABLE", "TOO_MANY_CHECKS", "this service is checking too many callers it does not know at once, so this call was not served; nothing was charged, try again in a moment", { retryable: true, retryAfterMs: 1_000 }));
    }
    const started = read().finally(() => unproven.delete(what));
    unproven.set(what, started);
    return started;
  };

  /** An agent's key and person, which never change, from the first time it was read. Its expiry and whether it was revoked do change: `judge` reads those. */
  const identityOf = async (agent: string): Promise<Result<Book.AgentInfo | null>> => {
    const known = agents.get(agent);
    if (known !== undefined) return ok(known);
    const read = await readUnproven(`agent ${agent}`, () => book.agent(agent));
    if (!read.ok || read.value === null) return read;
    const identity = { ...read.value, revoked: false, expiry: Number.MAX_SAFE_INTEGER };
    agents.set(agent, identity);
    return ok(identity);
  };

  /** A read that failed says nothing about the caller: refuse for now, and say it may be tried again. */
  const unread = (error: TabError): Result<never> => ({ ok: false, error: { ...error, retryable: true } });

  const admit = async ({ request, delivery }: AdmissionCall): Promise<Result<Admitted>> => {
    const { agent, serviceId, claim, tool, units, expectedUnitPrice: unitPrice } = delivery;
    const { denom, chainId } = delivery.asset;
    if (recording.failing()) {
      return fail("UNAVAILABLE", "RECORDING_FAILING", "this service could not record its last calls on chain, so it takes none on credit for a minute; nothing was charged", { retryable: true, retryAfterMs: 60_000 });
    }

    // ---- the claim
    // Both are kept for minutes, and are read at once when they are read.
    const reading = claim.requestHash === undefined ? undefined : options.versions?.capabilities();
    const age = await claimAge();
    // A short window keeps at least half of itself for the work.
    const arrival = Math.min(MAX_ARRIVAL_SECS, Math.floor(age / 4));
    const sending = Math.min(SEND_MARGIN_SECS, Math.floor(age / 4));
    const arrived = seconds();
    if (claim.issuedAt < BigInt(arrived - arrival)) return fail("AUTHORISATION", "CLAIM_STALE", `the claim is more than ${arrival} seconds old, so it might run out before the work is done: sign a fresh one for every call, and set the agent's clock`);
    if (claim.issuedAt > BigInt(arrived + MAX_FUTURE_SECS)) return fail("AUTHORISATION", "CLAIM_FROM_FUTURE", `the claim is dated more than ${MAX_FUTURE_SECS} seconds ahead: set the agent's clock`);
    const expires = Number(claim.issuedAt) + age;
    const wire = claimWireBytes(claim);
    if (!wire.ok) return wire;
    const version = await reading;
    if (version !== undefined) {
      if (!version.ok) return { ok: false, error: bookVersionUnreadable(version.error.message) };
      if (!version.value.requestHashes) return { ok: false, error: requestHashUnsupported(version.value.version) };
    }

    const identity = await identityOf(agent);
    if (!identity.ok) return unread(identity.error);
    if (identity.value === null) return fail("AUTHORISATION", "AGENT_UNKNOWN", "the owner must add this agent key before it can be charged");
    const { did } = identity.value;
    const verifier = createMeClaimVerifier({ book: { address: book.address, agent: () => Promise.resolve(identity), delegates: (address) => readUnproven(`delegates ${address}`, () => book.delegates(address)) }, chainId, nowSeconds: seconds });
    const verified = await verifier.verify({ ...claim, agent, serviceId, denom, tool, units, unitPrice });
    if (!verified.ok) {
      if (verified.error.category !== "AUTHORISATION") return unread(verified.error);
      // An agent that signed a new price this server has not read yet is told the price, not that its signature is wrong.
      const price = await readUnproven(`price ${tool} ${units} ${unitPrice}`, () => priceOf(tool, denom, units, unitPrice, serviceId));
      if (!price.ok) return price;
      return verified.error.code === "CLAIM_SIGNATURE_INVALID"
        ? fail("AUTHORISATION", "CLAIM_SIGNATURE_INVALID", `the claim is not signed over this call: sign ${units} of ${tool} at ${unitPrice} ${denom} for ${serviceId}, with the agent's key or an unexpired delegate it named`, {
            details: { tool, units, unitPrice: unitPrice.toString(10), denom },
          })
        : verified;
    }
    const place = recording.expect({ agent, serviceId, nonce: claim.nonce }, { recordBy: expires - sending, finishBy: arrived - arrival + age - sending });
    if (!place.ok) return place;
    let call: Serving | undefined;
    try {
      const judged = await judge(request, delivery, did, expires);
      if (!judged.ok) return judged;
      call = judged.value;
    } finally {
      if (call === undefined) place.value.withdraw();
    }
    const admitted = call;
    return ok({
      // The agent's later calls no longer wait for this one. What is held for it stays: its handler may still be at work.
      left() {
        admitted.left = true;
        place.value.left();
      },
      done() {
        serving.delete(admitted);
        place.value.done();
      },
    });
  };

  /** The registry's price, as a refusal when it is not the one this call was priced at. */
  const priceOf = async (tool: string, denom: string, units: number, unitPrice: bigint, serviceId: string): Promise<Result<void>> => {
    const price = await registryPrice(chain, registry, serviceId, tool, denom);
    if (!price.ok && !isNotFound(price.error)) return unread(price.error);
    const listed = price.ok ? price.value : null;
    options.onPrice?.(tool, listed);
    if (listed === null) return fail("NOT_FOUND", "PRICE_UNKNOWN", `${serviceId} lists no price for ${tool} in ${denom} on tab-registry, so this call cannot be billed; nothing was served or charged`, { details: { requested: "0" } });
    if (listed === unitPrice) return ok(undefined);
    return fail("CONFLICT", "PRICE_CHANGED_MID_CALL", `the price of ${tool} is ${listed} ${denom} now: sign that, and call again`, {
      retryable: true,
      details: { requested: (BigInt(units) * listed).toString(10), unitPrice: listed.toString(10), denom },
    });
  };

  /** Everything that is read live, for a claim whose signature is good. An admitted call counts against its limits from here on. */
  const judge = async (request: MeteredRequest, delivery: MeteredDelivery, did: string, expires: number): Promise<Result<Serving>> => {
    const { agent, serviceId, claim, tool, units, expectedUnitPrice: unitPrice } = delivery;
    const { denom, chainId } = delivery.asset;
    const amount = BigInt(units) * unitPrice;
    if (options.bodyOf !== undefined && claim.requestHash !== undefined) {
      const hash = requestHashOf(request.method, request.url, await options.bodyOf(request));
      if (!hash.ok) return hash;
      if (toHex(hash.value) !== claim.requestHash.toLowerCase()) return fail("AUTHORISATION", "REQUEST_HASH_MISMATCH", "the claim is bound to another request: sign the method, path, query and body that are sent");
    }

    // What can no longer be recorded is held for no longer: a handler whose caller left may never end.
    for (const call of serving) if (call.expires + BLOCK_LAG_SECS < seconds()) serving.delete(call);
    const pair = `${agent} ${serviceId}`;
    // A call being served may have been recorded already, and the figures read further down then count it.
    // Its nonce is read before them, so it is left out here only when they are sure to.
    const same = [...serving].filter((call) => call.did === did && call.denom === denom);
    const pairs = [...new Set([pair, ...same.map((call) => `${call.agent} ${call.serviceId}`)])];
    // The owner is read here for the address of their ME ID, which is then read beside the figures.
    const [price, owner, ...lasts] = await Promise.all([
      priceOf(tool, denom, units, unitPrice, serviceId),
      chain.smartQuery<Book.OwnerResponse>(book.address, { owner: { did } }),
      ...pairs.map((each) => {
        const [ofAgent, ofService] = each.split(" ") as [string, string];
        return book.nonce(ofAgent, ofService);
      }),
    ]);
    if (!price.ok) return price;
    if (!owner.ok) return unread(owner.error);
    const nonces = new Map<string, bigint>();
    for (const [at, last] of lasts.entries()) {
      if (!last.ok) return unread(last.error);
      nonces.set(pairs[at] as string, last.value);
    }
    const last = nonces.get(pair) ?? 0n;
    if (claim.nonce <= last) return fail("AUTHORISATION", "NONCE_NOT_INCREASING", `the claim's nonce ${claim.nonce} is not above ${last}, the last one the book recorded for this service: a claim pays for one call, so sign a new one`);

    const [agentInfo, id, auth, headroom, tab, service] = await Promise.all([
      book.agent(agent),
      readId(owner.value.owner.main),
      findAuthorisation(chain, book.address, agent, serviceId, denom),
      book.headroom(did, denom),
      book.tab(did, serviceId, denom),
      chain.smartQuery<Registry.ServiceResponse>(registry, { service: { service_id: serviceId } }),
    ]);
    if (!agentInfo.ok) return unread(agentInfo.error);
    if (!auth.ok) return unread(auth.error);
    if (!headroom.ok) return unread(headroom.error);
    if (!tab.ok) return unread(tab.error);
    if (!service.ok && !isNotFound(service.error)) return unread(service.error);
    if (!id.ok) return unread(tabError("UNAVAILABLE", "ME_ID_UNREADABLE", "the owner's ME ID could not be read just now, so this call was not served; try again"));

    if (service.ok && service.value.service.operator !== operator) {
      return fail("UNAVAILABLE", "OPERATOR_CHANGED", `${serviceId} is operated by another key on tab-registry now, so this server cannot bill for it; nothing was served or charged`);
    }

    // From here to the end nothing is awaited, so two calls at once cannot both take the last of the room.
    // Counted: every call the figures above may have been read without. That is each one whose nonce the
    // book had not seen before they were read, each one admitted since, and each one whose caller left.
    const uncounted = [
      ...same.filter((call) => call.left || call.nonce > (nonces.get(`${call.agent} ${call.serviceId}`) ?? 0n)),
      ...[...serving].filter((call) => call.did === did && call.denom === denom && !same.includes(call)),
    ];
    const pending = (counts: (call: Serving) => boolean): bigint => uncounted.reduce((sum, call) => (counts(call) ? sum + call.amount : sum), 0n);
    const ofAgent = pending((call) => call.agent === agent);
    const ofPair = pending((call) => call.agent === agent && call.serviceId === serviceId);
    const onTab = pending((call) => call.serviceId === serviceId);
    const prepaid = tab.value === null ? 0n : BigInt(tab.value.prepaid);
    const room = BigInt(headroom.value.headroom) + prepaid - pending(() => true);
    const judged = judgeCall({
      agent,
      agentInfo: agentInfo.value === null ? null : { ...agentInfo.value, caps: agentInfo.value.caps.map((cap) => (cap.denom === denom ? { ...cap, spent: (BigInt(cap.spent) + ofAgent).toString(10) } : cap)) },
      authorisation: auth.value === undefined ? undefined : { ...auth.value, spent: (BigInt(auth.value.spent) + ofPair).toString(10) },
      frozen: owner.value.owner.frozen,
      meId: !id.value.found ? "none" : id.value.id.active ? "active" : "inactive",
      tier: !id.value.found ? "refused" : (["refused", "verified", "credit"] as const)[tierOf(id.value.id)],
      headroom: { headroom: room > 0n ? room : 0n, delinquent: headroom.value.delinquent },
      service: service.ok ? service.value.service : null,
      serviceId,
      denom,
      asset: `${chainId}:${denom}`,
      tool,
      price: amount,
      nowSeconds: seconds(),
    });
    const [reason] = judged.reasons;
    if (reason?.code === "LIMIT_EXCEEDED") {
      const left = room > 0n ? room : 0n;
      const open = (tab.value === null ? 0n : BigInt(tab.value.open)) + onTab;
      const why = id.value.found && tierOf(id.value.id) === 1 ? "an owner whose ME ID is at KYC level 1 gets no credit" : `the person has ${left} ${denom} of credit left and this call costs ${amount}`;
      return fail("LIMIT", "LIMIT_EXCEEDED", `${why}: settle what is open, then call again`, { details: { requested: amount.toString(10), headroom: left.toString(10), openAmount: open.toString(10) } });
    }
    if (reason !== undefined) {
      return fail(CATEGORIES.get(reason.code) ?? "AUTHORISATION", reason.code, reason.fix === undefined ? reason.message : `${reason.message}. To fix it: ${reason.fix}`);
    }

    const call: Serving = { agent, did, serviceId, denom, nonce: claim.nonce, amount, expires, left: false };
    serving.add(call);
    return ok(call);
  };

  return { admit };
}

/** The agent's authorisation of one service in one denom, `undefined` when there is none. */
async function findAuthorisation(chain: Pick<MeChainClient, "smartQuery">, book: string, agent: string, serviceId: string, denom: string): Promise<Result<Book.AuthorisationInfo | undefined>> {
  let after: { readonly service_id: string; readonly denom: string } | undefined;
  for (;;) {
    const page: Result<Book.AuthorisationsResponse> = await chain.smartQuery<Book.AuthorisationsResponse>(book, { authorisations: { agent, limit: 100, ...(after === undefined ? {} : { start_after: after }) } });
    if (!page.ok) return page;
    const { authorisations } = page.value;
    const found = authorisations.find((entry) => entry.service_id === serviceId && entry.denom === denom);
    const last = authorisations.at(-1);
    if (found !== undefined || last === undefined || authorisations.length < 100) return ok(found);
    after = { service_id: last.service_id, denom: last.denom };
  }
}
