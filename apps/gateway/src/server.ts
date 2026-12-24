/**
 * The metering gateway: one Hono app in front of several services.
 *
 * `POST /<serviceId>/meter/<tool>` is a metered call. The order is the product:
 *
 * 1. the tool's price is read from the registry (the agent signed that price);
 * 2. the agent's claim is read, checked fresh against the chain's clock, and
 *    its signature verified against the agent's key in the book;
 * 3. the person's state is read live: the owner not frozen and not delinquent,
 *    the agent's authorisation of this service and its owner's cap with room,
 *    and the credit headroom minus what this gateway already promised and has
 *    not yet recorded; the claim's nonce is then accepted only above every one
 *    seen for this agent and service, and is used up whatever the answer;
 * 4. no headroom is a `402` with the six charge headers (`Tab-Charge-Amount`,
 *    `-Asset`, `-Service`, `-Tool`, `Tab-Open-Tab`, `Tab-Headroom`) and an x402
 *    `PAYMENT-REQUIRED` offer to prepay this one call to tab-book;
 * 5. otherwise the charge is reserved, the service does the work, and the
 *    delivery is written to disk and queued for the next batched
 *    `record_deliveries` (or the reservation is dropped when the service
 *    failed: nothing delivered, nothing charged). Only then does the response
 *    leave, with the charge headers, so a call its caller has the result of is
 *    still billed when the gateway dies the next moment (`journal.ts`).
 *
 * A claim bound to its request (`Tab-Claim-Request-Hash`, tab-book 0.6.0 on)
 * is served only when the book takes bound claims and the hash is that of this
 * request's method, path with query and body; the hash is recorded with the
 * delivery. A claim without one is served as before.
 *
 * A request carrying `PAYMENT-SIGNATURE` is a prepaid call: the proof names a
 * ref this gateway offered, the request carries a fresh claim signed by the
 * agent the offer was made to, the `tab_prepaid` event is checked on chain, the
 * durable ledger accepts the ref once, and the call is served without touching
 * the tab.
 *
 * `GET /services` is the directory an agent reads for endpoints (the chain
 * records no URL); `GET /<serviceId>/healthz`, `/healthz` and `/status` answer
 * without a signature.
 */

import { randomUUID } from "node:crypto";
import { isIP } from "node:net";

import { Hono, type Context, type MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";

import { requestHash } from "@tabai/chain";
import {
  TAB_HEADER,
  X402_HEADER,
  X402_SCHEME_EXACT,
  X402_VERSION,
  claimWireBytes,
  classifyDeliveryRejection,
  formatChargeHeaders,
  paymentRequiredHeaders,
  paymentResponseHeaders,
  readPrepayProof,
  type PaymentRequirements,
  type MeteringClaim,
  type PrepayVerifier,
  type VerifiableMeClaim,
} from "@trytabai/sdk";
import { clientBlock, httpStatusOf, type MeNetwork, type Result, type TabError } from "@tabai/shared";

import { checkFreshness, readClaim, type NonceGuard } from "./authorisation.js";
import type { ChainClock, ClaimWindow } from "./clock.js";
import type { ServiceConfig, ToolConfig } from "./config.js";
import type { DenyList } from "./deny.js";
import { JOURNAL_RETRY_MS } from "./journal.js";
import type { PrepayLedger } from "./ledger.js";
import type { Logger } from "./log.js";
import { createMinuteLimiter, type MinuteLimiter } from "./limiter.js";
import type { DeliveryQueue, QueuedDelivery } from "./queue.js";
import type { GatewayReads } from "./reads.js";

/** Verifies a claim's signature against the agent's (or a delegate's) key in the book. */
export interface ClaimVerifier {
  verify(claim: VerifiableMeClaim): Promise<Result<{ readonly signer: "agent" | "delegate" }>>;
}

/** Does the work of one tool: the gateway calls it only after the charge is reserved. */
export type Deliver = (service: ServiceConfig, tool: string, body: string) => Promise<Response>;

export interface GatewayPrepay {
  /** The tab-book a `prepay` goes to. */
  readonly tabBook: string;
  readonly verifier: PrepayVerifier;
  readonly ledger: PrepayLedger;
  /** Mints a single-use ref. Defaults to `x402:` and 32 random hex digits. */
  readonly newRef?: () => string;
  /** Seconds an offer is meant to stay open. Default 300. */
  readonly maxTimeoutSeconds?: number;
}

export interface GatewayOptions {
  readonly network: MeNetwork;
  readonly denom: string;
  readonly services: readonly ServiceConfig[];
  /** The base URL agents reach this gateway at. */
  readonly publicUrl: string;
  readonly reads: GatewayReads;
  readonly verifier: ClaimVerifier;
  readonly queue: DeliveryQueue;
  readonly clock: ChainClock;
  readonly window: ClaimWindow;
  readonly nonces: NonceGuard;
  readonly deny: DenyList;
  readonly log: Logger;
  readonly prepay?: GatewayPrepay;
  readonly deliver?: Deliver;
  /** Sent to the services as `X-Tab-Gateway-Token`. */
  readonly upstreamToken?: string;
  /**
   * The key that records deliveries. A service the registry lists under
   * another operator is refused up front: the book fails a whole
   * `record_deliveries` whose sender is not every item's operator, so serving
   * it would only put work in the queue that can never be recorded.
   */
  readonly operator?: string;
  /** Extra figures for `/status`. */
  readonly status?: () => Record<string, unknown>;
  /**
   * The operator key's daily fee budget, when one applies (mainnet). While a
   * flush would not fit in what is left today, metered calls are refused, so
   * the gateway never serves work it cannot record.
   */
  readonly feeBudget?: GatewayFeeBudget;
  /** Requests a minute from one client address, before anything is read for it. Default {@link CLIENT_CALLS_PER_MINUTE}. */
  readonly clientLimiter?: MinuteLimiter;
  /** Signed calls a minute from one agent. Default {@link AGENT_CALLS_PER_MINUTE}. */
  readonly agentLimiter?: MinuteLimiter;
  /** Whether a proxy in front writes the last `X-Forwarded-For` hop, so that hop is the client. Default false: the header is ignored. */
  readonly trustProxy?: boolean;
}

/** What the gateway reads of the operator key's daily fee budget. */
export interface GatewayFeeBudget {
  hasRoomFor(reserve: bigint): boolean;
}

/**
 * The fee one flush may take, in umec: a `record_deliveries` of 50 items
 * used 5,355,577 gas on testnet, 139,246 umec at 0.02 umec a gas with the 1.3
 * adjustment. Metered calls stop while less than this is left today.
 */
export const FLUSH_FEE_RESERVE = 150_000n;

/** Generous for agents sharing an address, and far below what it takes to wear out the node. */
export const CLIENT_CALLS_PER_MINUTE = 600;
export const AGENT_CALLS_PER_MINUTE = 120;

/** The largest request body taken, in bytes: the most Tab's services accept (`apps/services`). */
export const MAX_BODY_BYTES = 256 * 1024;

/**
 * The address a request came from: the socket's peer or, behind a trusted
 * proxy, the last `X-Forwarded-For` hop, the one that proxy wrote. The hops
 * before it are whatever the caller sent and are never read. An IPv6 client is
 * its /64.
 */
function clientOf(c: Context, trustProxy: boolean): string {
  if (trustProxy) {
    const last = (c.req.header("x-forwarded-for") ?? "").split(",").at(-1)?.trim() ?? "";
    if (isIP(last) !== 0) return clientBlock(last);
  }
  return clientBlock((c.env as { incoming?: { socket?: { remoteAddress?: string } } } | undefined)?.incoming?.socket?.remoteAddress ?? "unknown");
}

export const GATEWAY_TOKEN_HEADER = "X-Tab-Gateway-Token";

const json = (status: number, body: unknown, headers: Readonly<Record<string, string>> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { ...headers, "Content-Type": "application/json; charset=utf-8" } });

const fail = (error: TabError, extra: Record<string, unknown> = {}): Response =>
  json(httpStatusOf(error), { ok: false, error: { category: error.category, code: error.code, message: error.message, retryable: error.retryable, ...(error.details === undefined ? {} : { details: error.details }) }, ...extra });

const tabError = (category: TabError["category"], code: string, message: string, extra: Partial<TabError> = {}): TabError => ({
  category,
  code,
  message,
  retryable: false,
  ...extra,
});

/** A refusal in the book's own vocabulary, so the gateway and the book name it the same. */
const rejection = (name: string, values: Record<string, unknown> = {}): TabError => classifyDeliveryRejection({ rejection: { name, values } });

/** The longest a service may take to answer; a claim is served only with this much of its life to spare. */
export const SERVICE_TIMEOUT_MS = 20_000;

/** Calls a service's tool over HTTP: `POST <upstream>/<tool>` with the caller's body. */
export function httpDeliver(token: string | undefined, fetchImpl: typeof fetch = fetch, timeoutMs = SERVICE_TIMEOUT_MS): Deliver {
  return async (service, tool, body) => {
    const response = await fetchImpl(`${service.upstream}/${encodeURIComponent(tool)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json", ...(token === undefined ? {} : { [GATEWAY_TOKEN_HEADER]: token }) },
      body,
      signal: AbortSignal.timeout(timeoutMs),
    });
    return new Response(await response.arrayBuffer(), {
      status: response.status,
      headers: { "Content-Type": response.headers.get("content-type") ?? "application/json; charset=utf-8" },
    });
  };
}

/** Milliseconds from now to the next 00:00 UTC, when a daily fee budget starts again. */
const msUntilUtcMidnight = (now = Date.now()): number => 86_400_000 - (now % 86_400_000);

/** A fresh single-use prepay ref inside the book's ref grammar. */
const defaultRef = (): string => `x402:${randomUUID().replaceAll("-", "")}`;

export function createGatewayApp(options: GatewayOptions): Hono {
  const app = new Hono();
  const { reads, queue, log, denom } = options;
  const byId = new Map(options.services.map((service) => [service.serviceId, service]));
  const deliver = options.deliver ?? httpDeliver(options.upstreamToken);
  const asset = { chainId: options.network.chainId, denom };
  const assetKey = `${options.network.chainId}:${denom}`;

  /** Calls the service, turning a throw into a 502 the caller is not charged for. */
  const callService = async (service: ServiceConfig, tool: string, body: string): Promise<Response> => {
    try {
      return await deliver(service, tool, body);
    } catch (error) {
      log.warn("upstream_failed", { service: service.serviceId, tool, reason: error instanceof Error ? error.name : "unknown" });
      return fail(tabError("UPSTREAM", "SERVICE_UNAVAILABLE", `${service.serviceId} did not answer; nothing was charged`, { retryable: true }));
    }
  };

  // ------------------------------------------------------------- unmetered routes

  app.get("/", (c) =>
    c.json({
      service: "tab-gateway",
      description: "Metering for Tab services on ME Network: a metered call is delivered first and charged to the person's tab afterwards, in batches.",
      network: options.network.chainId,
      asset: assetKey,
      services: options.services.map((service) => service.serviceId),
      prepay: options.prepay === undefined ? "off" : "a 402 offers to prepay that one call; repeat it with PAYMENT-SIGNATURE",
      routes: ["/health", "/healthz", "/status", "/services", "/<serviceId>/health", "/<serviceId>/healthz", "POST /<serviceId>/meter/<tool> (signed by the agent, or prepaid)"],
    }),
  );

  // `/health` is the same answer: some hosts (Cloud Run's front end) answer `/healthz` themselves.
  const health = (c: Context) => c.json({ status: "ok", services: options.services.length });
  app.get("/health", health);
  app.get("/healthz", health);

  app.get("/status", (c) =>
    c.json({
      queued: queue.size(),
      recording: queue.failing() ? "failing" : "ok",
      chainClockOffsetSeconds: options.clock.offsetSeconds(),
      denied: options.deny.size(),
      ...(options.status?.() ?? {}),
    }),
  );

  app.get("/services", async (c) => {
    const services = await Promise.all(
      options.services.map(async (service) => ({
        serviceId: service.serviceId,
        name: service.name,
        description: service.description,
        endpoint: `${options.publicUrl}/${service.serviceId}`,
        tools: await Promise.all(
          service.tools.map(async (tool) => {
            const price = await reads.price(service.serviceId, tool.tool, denom);
            return {
              tool: tool.tool,
              description: tool.description,
              asset: assetKey,
              registryPriceBaseUnits: price.ok && price.value !== null ? price.value.toString(10) : null,
              registered: price.ok ? price.value !== null : null,
            };
          }),
        ),
      })),
    );
    return c.json({ network: options.network.chainId, services });
  });

  // `/<serviceId>/health` is the same answer, for hosts that intercept `/healthz`.
  const serviceHealth = async (c: Context) => {
    const service = byId.get(c.req.param("serviceId") ?? "");
    if (service === undefined) return fail(tabError("NOT_FOUND", "SERVICE_UNKNOWN", "this gateway meters no such service"));
    return c.json({ status: "ok", serviceId: service.serviceId, tools: service.tools.map((tool) => tool.tool) });
  };
  app.get("/:serviceId/healthz", serviceHealth);
  app.get("/:serviceId/health", serviceHealth);

  // ------------------------------------------------------------- the metered route

  const clientLimiter = options.clientLimiter ?? createMinuteLimiter(CLIENT_CALLS_PER_MINUTE);
  const agentLimiter = options.agentLimiter ?? createMinuteLimiter(AGENT_CALLS_PER_MINUTE);
  const tooMany = (who: string, waitSeconds: number): Response =>
    json(
      429,
      { ok: false, error: { category: "UNAVAILABLE", code: "RATE_LIMITED", message: `${who} sent too many calls this minute; nothing was charged`, retryable: true, retryAfterMs: waitSeconds * 1000 } },
      { "Retry-After": String(waitSeconds) },
    );

  const unreadable = tabError("VALIDATION", "BODY_UNREADABLE", "the request body could not be read; nothing was charged");
  const tooLarge = (): Response =>
    json(413, { ok: false, error: { category: "VALIDATION", code: "BODY_TOO_LARGE", message: `the body is larger than ${MAX_BODY_BYTES} bytes; nothing was charged`, retryable: false } });
  const readCapped = bodyLimit({ maxSize: MAX_BODY_BYTES, onError: tooLarge });

  const withinLimit: MiddlewareHandler = async (c, next) => {
    const wait = clientLimiter.take(clientOf(c, options.trustProxy ?? false));
    return wait > 0 ? tooMany("this address", wait) : next();
  };
  const withinSize: MiddlewareHandler = async (c, next) => {
    // Refused on what it states, before the body is touched: the server closes a connection it stopped
    // reading half way, and the agent's next call may be on it by then. Node.js reads no more than was stated.
    const stated = c.req.header("transfer-encoding") === undefined ? c.req.header("content-length") : undefined;
    if (stated !== undefined) return Number(stated) > MAX_BODY_BYTES ? tooLarge() : next();
    try {
      return await readCapped(c, next);
    } catch {
      // The caller went away before the end of it. What the route throws never gets here: it ends in `onError`.
      return fail(unreadable);
    }
  };
  app.post("/:serviceId/meter/:tool", withinLimit, withinSize, async (c) => {
    const service = byId.get(c.req.param("serviceId"));
    if (service === undefined) return fail(tabError("NOT_FOUND", "SERVICE_UNKNOWN", "this gateway meters no such service"));
    const tool = service.tools.find((entry) => entry.tool === c.req.param("tool"));
    if (tool === undefined) return fail(tabError("NOT_FOUND", "TOOL_NOT_PRICED", `${c.req.param("tool")} is not a priced tool of ${service.serviceId}`));

    const price = await reads.price(service.serviceId, tool.tool, denom);
    if (!price.ok) return fail({ ...price.error, retryable: true });
    if (price.value === null) {
      return fail(
        tabError("UNAVAILABLE", "SERVICE_NOT_REGISTERED", `${service.serviceId} lists no registry price for ${tool.tool} in ${denom} yet, so nothing can be metered`, { retryable: true }),
      );
    }
    if (reads.isPaused(service.serviceId)) {
      return fail(tabError("UNAVAILABLE", "SERVICE_PAUSED", `${service.serviceId} is paused in the registry; nothing is served or charged until it resumes`, { retryable: true }));
    }
    if (c.req.header(X402_HEADER.paymentSignature) !== undefined) return servePrepaid(c, service, tool, price.value);
    const registered = reads.operatorOf(service.serviceId);
    if (options.operator !== undefined && registered !== undefined && registered !== options.operator) {
      return fail(
        tabError("UNAVAILABLE", "SERVICE_OPERATOR_MISMATCH", `${service.serviceId} is registered with ${registered} as its operator, not this gateway's key; nothing is served or charged until the registration names this key`, {
          retryable: true,
        }),
      );
    }
    return serveMetered(c, service, tool, price.value);
  });

  /** The request body, read before anything is reserved so a body that cannot be read charges nothing. */
  const readBody = async (c: Context): Promise<Result<string>> => {
    try {
      return { ok: true, value: await c.req.text() };
    } catch {
      return { ok: false, error: unreadable };
    }
  };

  /**
   * A claim bound to its request must be bound to this one, and the book must
   * take bound claims: a book before 0.6.0 would fail the whole batch it went
   * in. A claim without a request hash passes as before.
   */
  const checkBinding = async (c: Context, claim: MeteringClaim): Promise<Result<void>> => {
    if (claim.requestHash === undefined) return { ok: true, value: undefined };
    let caps = await reads.capabilities();
    // A signed bound claim where the cached version takes none: the book may
    // have just migrated, so it is read again before the claim is refused.
    if (caps.ok && !caps.value.requestHashes) caps = await reads.recheckCapabilities();
    if (!caps.ok) {
      return {
        ok: false,
        error: tabError(
          "UNAVAILABLE",
          "BOOK_VERSION_UNREADABLE",
          `this gateway could not read its tab-book's version just now, so it cannot check a claim bound to a request: call again, or sign the claim without ${TAB_HEADER.claimRequestHash}`,
          { retryable: true, cause: { code: caps.error.code, message: caps.error.message } },
        ),
      };
    }
    if (!caps.value.requestHashes) {
      return {
        ok: false,
        error: tabError(
          "VALIDATION",
          "REQUEST_HASH_UNSUPPORTED",
          `this gateway records on tab-book ${caps.value.version}, which takes no claims bound to a request; sign the claim without ${TAB_HEADER.claimRequestHash}`,
        ),
      };
    }
    let body: Uint8Array;
    try {
      body = new Uint8Array(await c.req.arrayBuffer());
    } catch {
      return { ok: false, error: unreadable };
    }
    const url = new URL(c.req.url);
    const hash = requestHash({ method: c.req.method, path: `${url.pathname}${url.search}`, body });
    if (!hash.ok || Buffer.from(hash.value).toString("hex") !== claim.requestHash) {
      return {
        ok: false,
        error: tabError(
          "AUTHORISATION",
          "CLAIM_REQUEST_MISMATCH",
          `the claim is bound to another request: ${TAB_HEADER.claimRequestHash} is not the hash of this method, path and body; sign the claim for this request`,
        ),
      };
    }
    return { ok: true, value: undefined };
  };

  // ------------------------------------------------------------- post-paid

  const serveMetered = async (c: Context, service: ServiceConfig, tool: ToolConfig, unitPrice: bigint): Promise<Response> => {
    if (options.feeBudget !== undefined && !options.feeBudget.hasRoomFor(FLUSH_FEE_RESERVE)) {
      return fail(
        tabError(
          "UNAVAILABLE",
          "FEE_BUDGET_EXHAUSTED",
          "This gateway cannot confirm room in today's fee budget for recording deliveries (spent, or not yet read from the chain), so it takes no calls on credit for now; nothing was charged. A spent budget opens again at 00:00 UTC",
          { retryable: true, retryAfterMs: Math.min(60_000, msUntilUtcMidnight()) },
        ),
      );
    }
    if (options.clock.paused()) {
      return fail(
        tabError("UNAVAILABLE", "CHAIN_PAUSED", "ME Network paused: no block has arrived for minutes, so nothing can be recorded and nothing is served on credit; try again once blocks resume", {
          retryable: true,
          retryAfterMs: 30_000,
        }),
      );
    }
    if (queue.failing()) {
      return fail(
        tabError("UNAVAILABLE", "RECORDING_FAILING", "this gateway could not record its last calls on chain, so it takes none on credit for a minute; nothing was charged", { retryable: true, retryAfterMs: 60_000 }),
      );
    }
    if (!queue.keeping()) {
      return fail(
        tabError("UNAVAILABLE", "CALLS_NOT_KEPT", "this gateway cannot write down the calls it serves right now, so it takes none on credit for a few seconds; nothing was charged", {
          retryable: true,
          retryAfterMs: JOURNAL_RETRY_MS,
        }),
      );
    }
    const read = readClaim(c.req.raw.headers);
    if (!read.ok) return fail(read.error);
    const { agent, claim } = read.value;
    const fresh = checkFreshness(claim.issuedAt, options.clock.nowSeconds(), options.window);
    if (!fresh.ok) return fail(fresh.error);
    const wire = claimWireBytes(claim);
    if (!wire.ok) return fail(wire.error);
    const denied = options.deny.check(agent, undefined);
    if (denied !== undefined) return fail(rejection(denied));

    const units = 1;
    const amount = BigInt(units) * unitPrice;
    const [seeded, verified] = await Promise.all([
      options.nonces.seed(agent, service.serviceId),
      options.verifier.verify({ ...claim, agent, serviceId: service.serviceId, denom, tool: tool.tool, units, unitPrice }),
    ]);
    if (!seeded.ok) return fail({ ...seeded.error, retryable: true });
    if (!verified.ok) {
      const details = verified.error.code === "CLAIM_SIGNATURE_INVALID" ? { unitPrice: unitPrice.toString(10), denom, tool: tool.tool } : {};
      return fail({
        ...verified.error,
        ...(verified.error.code === "CLAIM_SIGNATURE_INVALID"
          ? { message: `${verified.error.message}; the gateway checked it at the registry price ${unitPrice.toString(10)} ${denom}, so sign that price` }
          : {}),
        details: { ...verified.error.details, ...details },
      });
    }
    // The signature covers any request hash, so only now is the body read to
    // check it: a stranger's claim never makes the gateway buffer a body.
    const bound = await checkBinding(c, claim);
    if (!bound.ok) return fail(bound.error);
    // Counted only once the signature holds, so nobody can use up another agent's calls.
    const agentWait = agentLimiter.take(agent);
    if (agentWait > 0) return tooMany("this agent", agentWait);
    // The body is read here, before the chain reads below: those size the
    // reservation and must be fresh when it is made, and a body that cannot
    // be read must leave nothing reserved.
    const body = await readBody(c);
    if (!body.ok) return fail(body.error);

    const agentInfo = await reads.agent(agent);
    if (!agentInfo.ok) return fail({ ...agentInfo.error, retryable: true });
    if (agentInfo.value === null) return fail(rejection("agent_unknown"));
    // tab-book 0.6.0 records nothing for a service outside the agent's list (reject code 17),
    // and no authorisation by the agent can change that: only its owner can.
    const allowed = agentInfo.value.services;
    if (allowed !== undefined && allowed !== null && !allowed.includes(service.serviceId)) {
      return fail(
        tabError(
          "AUTHORISATION",
          "SERVICE_NOT_ALLOWED",
          `this agent's owner listed the services it may use (${allowed.join(", ")}), and ${service.serviceId} is not one of them; only the owner can add it, so nothing was served or charged`,
          { details: { rejection: "authorisation_missing", services: allowed.join(",") } },
        ),
      );
    }
    const did = agentInfo.value.did;
    const personDenied = options.deny.check(agent, did);
    if (personDenied !== undefined) return fail(rejection(personDenied));

    // A batch already sent may be in a block the reads below will see, while it
    // still sits in the queue until its confirmation comes back. Its items are
    // on chain once the book's nonce for their (agent, service) has reached
    // theirs; read that first, so the headroom read after it already counts
    // them, and leave them out of pending instead of counting them twice.
    const landed = new Set<QueuedDelivery>();
    const flying = queue.inFlight((item) => item.did === did && item.denom === denom);
    for (const pair of new Set(flying.map((item) => `${item.agent} ${item.serviceId}`))) {
      const [pairAgent, pairService] = pair.split(" ") as [string, string];
      const onChain = await reads.book.nonce(pairAgent, pairService);
      if (!onChain.ok) return fail({ ...onChain.error, retryable: true });
      for (const item of flying) if (item.agent === pairAgent && item.serviceId === pairService && item.nonce <= onChain.value) landed.add(item);
    }
    const waiting = (item: QueuedDelivery): boolean => !landed.has(item);

    const [owner, auths, headroom, tab] = await Promise.all([
      reads.owner(did),
      reads.authorisations(agent),
      reads.headroom(did, denom),
      reads.book.tab(did, service.serviceId, denom),
    ]);
    if (!owner.ok) return fail({ ...owner.error, retryable: true });
    if (!auths.ok) return fail({ ...auths.error, retryable: true });
    if (!headroom.ok) return fail({ ...headroom.error, retryable: true });
    if (!tab.ok) return fail({ ...tab.error, retryable: true });
    if (owner.value === null || owner.value.frozen) return fail(rejection("owner_frozen"));
    if (headroom.value.delinquent) return fail(rejection("person_delinquent"));

    // From here to the reservation nothing awaits, so the pending figures cannot
    // move between the check and the reservation.
    const now = options.clock.nowSeconds();
    const cap = agentInfo.value.caps.find((entry) => entry.denom === denom);
    const capPending = queue.pending((item) => waiting(item) && item.agent === agent && item.denom === denom);
    if (cap === undefined || BigInt(cap.spent) + capPending + amount > BigInt(cap.max_spend)) return fail(rejection("cap_exceeded"));
    const auth = auths.value.find((entry) => entry.service_id === service.serviceId && entry.denom === denom);
    if (auth === undefined) return fail(rejection("authorisation_missing"), { serviceId: service.serviceId, denom });
    if (auth.expiry <= now) return fail(rejection("authorisation_expired"));
    const authPending = queue.pending((item) => waiting(item) && item.agent === agent && item.serviceId === service.serviceId && item.denom === denom);
    if (BigInt(auth.spent) + authPending + amount > BigInt(auth.max)) return fail(rejection("authorisation_exceeded"));

    const personPending = queue.pending((item) => waiting(item) && item.did === did && item.denom === denom);
    const available = BigInt(headroom.value.headroom) - personPending;
    const tabPrepaid = tab.value === null ? 0n : BigInt(tab.value.prepaid) - queue.pending((item) => waiting(item) && item.did === did && item.serviceId === service.serviceId && item.denom === denom);
    const fromPrepaid = tabPrepaid > 0n ? (tabPrepaid < amount ? tabPrepaid : amount) : 0n;
    const openOnTab = (tab.value === null ? 0n : BigInt(tab.value.open)) + queue.pending((item) => waiting(item) && item.did === did && item.serviceId === service.serviceId && item.denom === denom);
    // Used up before the answer, whatever it is: a claim answered with a 402 cannot be sent
    // again for another round of chain reads and another offer.
    const nonce = options.nonces.accept(agent, service.serviceId, claim.nonce);
    if (!nonce.ok) return fail(nonce.error);
    if (amount - fromPrepaid > available) {
      return limitExceeded(c, service, tool, agent, amount, openOnTab, available > 0n ? available : 0n);
    }
    const reservation = queue.reserve({
      agent,
      did,
      serviceId: service.serviceId,
      denom,
      tool: tool.tool,
      units,
      unitPrice,
      amount,
      issuedAt: claim.issuedAt,
      nonce: claim.nonce,
      signature: wire.value.signature,
      ...(wire.value.delegatePubkey === undefined ? {} : { delegatePubkey: wire.value.delegatePubkey }),
      ...(wire.value.requestHash === undefined ? {} : { requestHash: wire.value.requestHash }),
    });

    const response = await callService(service, tool.tool, body.value);
    if (response.status >= 400) {
      queue.release(reservation);
      log.info("not_charged", { service: service.serviceId, tool: tool.tool, agent, status: response.status });
      return response;
    }
    const kept = await queue.commit(reservation);
    if (!kept.ok) {
      log.error("call_not_kept", { service: service.serviceId, tool: tool.tool, agent, nonce: claim.nonce.toString(10) });
      return fail(kept.error);
    }
    const headroomAfter = available - (amount - fromPrepaid);
    const headers = formatChargeHeaders({
      amount,
      asset,
      serviceId: service.serviceId,
      tool: tool.tool,
      openAmount: openOnTab + amount,
      headroom: headroomAfter > 0n ? headroomAfter : 0n,
    });
    if (headers.ok) for (const [name, value] of Object.entries(headers.value)) response.headers.set(name, value);
    log.info("served", { service: service.serviceId, tool: tool.tool, agent, did, amount: amount.toString(10), nonce: claim.nonce.toString(10) });
    return response;
  };

  /** The 402: the charge block, and an offer to prepay this call when prepay is on. */
  const limitExceeded = async (
    c: Context,
    service: ServiceConfig,
    tool: ToolConfig,
    agent: string,
    amount: bigint,
    openOnTab: bigint,
    headroom: bigint,
  ): Promise<Response> => {
    const error = rejection("limit_exceeded", { requested: amount, headroom });
    const headers: Record<string, string> = {};
    const block = formatChargeHeaders({ amount, asset, serviceId: service.serviceId, tool: tool.tool, openAmount: openOnTab, headroom });
    if (block.ok) Object.assign(headers, block.value);
    const prepay = options.prepay;
    if (prepay !== undefined) {
      const offer: PaymentRequirements = {
        scheme: X402_SCHEME_EXACT,
        network: options.network.x402Network,
        asset: denom,
        amount: amount.toString(10),
        payTo: prepay.tabBook,
        maxTimeoutSeconds: prepay.maxTimeoutSeconds ?? 300,
        extra: { service_id: service.serviceId, ref: (prepay.newRef ?? defaultRef)() },
      };
      try {
        await prepay.ledger.issue({
          ref: offer.extra.ref,
          serviceId: service.serviceId,
          tool: tool.tool,
          denom,
          amount: offer.amount,
          payTo: offer.payTo,
          network: offer.network,
          at: Date.now(),
          agent,
        });
        const required = paymentRequiredHeaders({
          x402Version: X402_VERSION,
          error: error.message,
          resource: { url: c.req.url, description: `One ${tool.tool} call on ${service.serviceId}. Served on credit; this offer prepays this one call.` },
          accepts: [offer],
        });
        if (required.ok) Object.assign(headers, required.value);
      } catch {
        log.error("ledger_write_failed", { stage: "offer", service: service.serviceId });
      }
    }
    log.info("limit_exceeded", { service: service.serviceId, tool: tool.tool, agent, required: amount.toString(10), headroom: headroom.toString(10) });
    return json(402, {
      ok: false,
      error: { category: error.category, code: error.code, message: error.message, retryable: error.retryable },
      agent,
      serviceId: service.serviceId,
      asset: assetKey,
      tool: tool.tool,
      requiredBaseUnits: amount.toString(10),
      headroomBaseUnits: headroom.toString(10),
      action: "settle the open tab, or prepay this call, then repeat the request",
    }, headers);
  };

  // ------------------------------------------------------------- prepaid

  /** That this request carries a fresh claim for this call signed by `agent` (or its delegate); the claim is used up. */
  const claimedBy = async (c: Context, agent: string, service: ServiceConfig, tool: ToolConfig, unitPrice: bigint): Promise<Result<void>> => {
    const read = readClaim(c.req.raw.headers);
    if (!read.ok) {
      return { ok: false, error: tabError("AUTHORISATION", "PREPAY_CLAIM_REQUIRED", "a prepaid call carries a fresh claim signed by the agent the offer was made to, beside the payment proof; sign the call again and repeat it") };
    }
    const { claim } = read.value;
    if (read.value.agent !== agent) return { ok: false, error: tabError("AUTHORISATION", "PREPAY_NOT_YOURS", "this offer was made to another agent") };
    const fresh = checkFreshness(claim.issuedAt, options.clock.nowSeconds(), options.window);
    if (!fresh.ok) return fresh;
    const [seeded, verified] = await Promise.all([
      options.nonces.seed(agent, service.serviceId),
      options.verifier.verify({ ...claim, agent, serviceId: service.serviceId, denom, tool: tool.tool, units: 1, unitPrice }),
    ]);
    if (!seeded.ok) return { ok: false, error: { ...seeded.error, retryable: true } };
    if (!verified.ok) return verified;
    const bound = await checkBinding(c, claim);
    if (!bound.ok) return bound;
    return options.nonces.accept(agent, service.serviceId, claim.nonce);
  };

  const servePrepaid = async (c: Context, service: ServiceConfig, tool: ToolConfig, unitPrice: bigint): Promise<Response> => {
    const prepay = options.prepay;
    if (prepay === undefined) return fail(tabError("VALIDATION", "PREPAY_UNSUPPORTED", "this gateway makes no prepaid offers"));
    const proof = readPrepayProof(c.req.raw.headers);
    if (!proof.ok) return fail(proof.error);
    if (proof.value === undefined) return fail(tabError("VALIDATION", "PREPAY_PROOF_MISSING", `${X402_HEADER.paymentSignature} is empty`));
    const record = prepay.ledger.offer(proof.value.ref);
    if (record === undefined) {
      return fail(tabError("VALIDATION", "PREPAY_REF_UNKNOWN", "the proof names a ref this gateway never offered; ask again for a 402 offer"));
    }
    if (record.serviceId !== service.serviceId || record.tool !== tool.tool || BigInt(record.amount) < unitPrice) {
      return fail(tabError("VALIDATION", "PREPAY_REF_MISMATCH", `ref ${record.ref} was offered for ${record.tool} on ${record.serviceId} at ${record.amount} ${record.denom}, not for this call`));
    }
    // The ref and the transaction are public once the payment is in a block, so they alone prove nothing
    // about who is asking: the call is the agent's that was offered it, shown by a fresh claim it signed.
    if (record.agent !== undefined) {
      const asked = await claimedBy(c, record.agent, service, tool, unitPrice);
      if (!asked.ok) return fail(asked.error);
    }
    const offer: PaymentRequirements = {
      scheme: X402_SCHEME_EXACT,
      network: record.network as PaymentRequirements["network"],
      asset: record.denom,
      amount: record.amount,
      payTo: record.payTo,
      maxTimeoutSeconds: prepay.maxTimeoutSeconds ?? 300,
      extra: { service_id: record.serviceId, ref: record.ref },
    };
    const body = await readBody(c);
    if (!body.ok) return fail(body.error);
    let verified: Awaited<ReturnType<PrepayVerifier["verify"]>>;
    try {
      verified = await prepay.verifier.verify(proof.value, offer);
    } catch {
      log.error("ledger_write_failed", { stage: "paid", service: service.serviceId });
      return fail(tabError("UNAVAILABLE", "PREPAY_LEDGER_UNAVAILABLE", "the gateway could not record the payment durably, so it did not serve; repeat the same proof shortly", { retryable: true }));
    }
    if (!verified.ok) {
      const spent = verified.error.code === "PREPAY_REF_SPENT" && prepay.ledger.state(record.ref) !== "served";
      return fail(spent ? { ...verified.error, message: "this prepay ref is being served for another request right now, or was paid by another transaction" } : verified.error);
    }

    const response = await callService(service, tool.tool, body.value);
    if (response.status >= 400) {
      prepay.ledger.release(record.ref);
      log.info("prepaid_not_served", { service: service.serviceId, tool: tool.tool, ref: record.ref, status: response.status });
      return response;
    }
    try {
      await prepay.ledger.served(record.ref);
    } catch {
      log.error("ledger_write_failed", { stage: "served", service: service.serviceId, ref: record.ref });
    }
    const receipt = paymentResponseHeaders({ success: true, network: proof.value.network, txHash: proof.value.txHash, ref: record.ref });
    if (receipt.ok) for (const [name, value] of Object.entries(receipt.value)) response.headers.set(name, value);
    log.info("served_prepaid", { service: service.serviceId, tool: tool.tool, payer: verified.value.payer, ref: record.ref, tx: proof.value.txHash });
    return response;
  };

  app.notFound(() => fail(tabError("NOT_FOUND", "ROUTE_NOT_FOUND", "no such route; metered calls are POST /<serviceId>/meter/<tool>")));
  app.onError((cause) => {
    log.error("unhandled", { name: cause.name });
    return fail(tabError("INTERNAL", "INTERNAL", "the gateway failed on this request; nothing was charged", { retryable: true }));
  });
  return app;
}
