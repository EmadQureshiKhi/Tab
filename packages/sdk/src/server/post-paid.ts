/**
 * The server-side post-paid plugin: it accrues, and on its own it never gates.
 *
 * ## The inversion, stated once
 *
 * The handler runs. The handler produces its response. The response goes out.
 * Only then is the delivered work metered onto the person's tab. Nothing in this
 * file awaits a payment, a settlement, or a chain write before a response is
 * released, because a plugin that did would be the prepay model this rail exists
 * to replace. Metering is a record of work already delivered.
 *
 * Two orderings ship, and the difference is exactly one `await`:
 *
 * | `release` | what happens | can this request see a 402? |
 * | --- | --- | --- |
 * | `after-metering` (default) | handler resolves, the delivery is recorded, then the response is released carrying its charge headers | yes |
 * | `before-metering` | handler resolves, the response is released, the delivery is recorded behind it | no, the response has already gone |
 *
 * `after-metering` is the default because a `limit_exceeded` refusal can only reach
 * the caller on the request that caused it, and the Agent needs that refusal to
 * know it should settle. What it holds the response for is a single credit record, not a
 * payment, and it holds it for nothing else: if metering fails for any reason
 * that is not the Agent's to fix, the handler's own response is delivered
 * unchanged. A Service whose billing is broken pays for the delivery. It does not
 * hand the cost to the caller.
 *
 * `before-metering` is there for a Service that will not accept even that much
 * latency, and it is the shape that makes the guarantee observable: the response
 * is returned while the metering promise is still pending.
 *
 * ## 402 is the exception, not the path
 *
 * The normal path is 200, delivery recorded, charge headers attached. `402`
 * happens on `limit_exceeded` alone (the person's credit in the denom has no
 * headroom for this charge), which is a credit decision and not a prepayment
 * demand. When it happens the body carries the required amount and the current
 * headroom, and the same figures go out as headers, so the 402 client in
 * `http/client-402.ts` reads a refusal with the identical parser it uses on a success.
 *
 * Other refusals also reach the Agent, because only the Agent or its person can
 * clear them: a missing, lapsed, or spent authorisation, a revoked agent, an
 * inactive ME ID or a bad claim (403), and a person marked delinquent (409).
 * None is a 402. Every other refusal in
 * `metering.ts`'s table is the Service's to fix and never changes what the caller
 * receives.
 *
 * ## Header contract
 *
 * The wire format is defined once, in `src/http/headers.ts`, and this plugin is
 * its emitting half: every header it writes goes through `formatChargeHeaders`,
 * which is the same module the 402 client parses with. So there is one definition
 * of `Tab-Charge-Amount`, one of `Tab-Charge-Asset`, and no second string-building
 * routine here to drift away from it. Three consequences are this side's to state:
 *
 * **The six charge headers are one all-or-nothing block.** `Tab-Charge-Amount`,
 * `Tab-Charge-Asset`, `Tab-Charge-Service`, `Tab-Charge-Tool`, `Tab-Open-Tab`, and
 * `Tab-Headroom` go out together or not at all, because a client cannot complete a
 * partial block by guessing and a missing header is not a zero. A response with
 * none of them is simply not a metered response.
 *
 * **A `402` carries the whole block, which is why the metering seam has a second
 * method.** `limit_exceeded` reports the requested amount and the headroom and
 * says nothing about the open amount, so the plugin reads it through
 * `TabBookClient.openAmountOf`, a read that is truthful precisely because the
 * refused delivery moved nothing. Where that read fails, the refusal goes
 * out with no charge headers rather than with an invented figure, and its body
 * still names the required amount and the headroom.
 *
 * **A 403 or 409 refusal carries no charge block.** Those rejections carry no
 * headroom figure, so there is no complete block to send. The body carries the
 * required amount, the reason, and the action.
 *
 * `Tab-Agent` and the four `Tab-Claim-*` headers are read from the request and
 * handed to the {@link TabBookClient} with the delivery. The contract verifies
 * the claim, item by item, so a stranger cannot put a charge on anyone's tab, and
 * metering is bounded by the on-chain authorisation and caps the Agent and its
 * owner set.
 *
 * ## Who is served at all
 *
 * Metering alone finds out after the work is done that a call cannot be billed:
 * a call with no claim is answered for free, and one with a made-up or repeated
 * claim costs the Service the work and a transaction fee. A Service open to
 * strangers therefore gives the plugin an {@link CallAdmission}, which is asked
 * before the handler runs; `connectMeService` makes one that checks a call the way
 * the book will. With it a priced call without a claim is refused, and so is one
 * whose price cannot be worked out; a request `priceOf` returns nothing for is
 * free and passes untouched, and nothing about how a delivered response is
 * metered changes. A caller that hung up while its call was being checked is
 * gone, and no work is done for it.
 */

import {
  isMeAddress,
  isToolName,
  type MeAddress,
  type Result,
  type ServiceId,
  type TabError,
  type ToolName,
} from "@tabai/shared";
import { defaultLogger, type Logger } from "../logger.js";
import { tabError } from "../errors.js";
import type { AssetRef } from "../payments/strategy.js";
import {
  TAB_HEADER,
  chargedAssetKey,
  formatChargeHeaders,
  type ChargeBlock,
  type ChargedAsset,
  type HeaderReader,
} from "../http/headers.js";
import {
  classifyDeliveryRejection,
  detailAmount,
  dispositionOf,
  refusalStatusOf,
  type DeliveryReceipt,
  type MeteredDelivery,
  type MeteringClaim,
  type TabBookClient,
} from "./metering.js";

/**
 * The request, reduced to what pricing and Agent identification need.
 *
 * Structural, and the body is not part of it. A web-standard `Request` satisfies
 * this as it stands, and the Express adapter builds one from `req` without
 * touching the stream, because buffering a request body to price it would take
 * the body away from the framework that owns it.
 */
export interface MeteredRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: HeaderReader;
  /** Whether the caller has hung up, where that can be known. */
  readonly signal?: { readonly aborted: boolean };
}

/**
 * The response, reduced to what the billability decision needs.
 *
 * A web-standard `Response` satisfies it, and so does an Express `res`, which is
 * why the metering core never mentions `Response` at all.
 */
export interface DeliveredResponse {
  readonly status: number;
}

/**
 * What the Service charges for this call.
 *
 * A deliberate superset of a bare `{ tool, units }`.
 * Each delivery carries an `expected_unit_price` and is refused
 * `price_changed_mid_call` when it disagrees with the registry price, so a
 * plugin that cannot state the price it quoted cannot record anything at all.
 * The field is required rather than optional for the same reason: there is no
 * sensible default, and a zero would be read as a free tool.
 */
export interface PriceQuote {
  /** The priced tool, as named in the service's price list. */
  readonly tool: ToolName;
  /** Count of priced units. A positive integer inside `uint32`. */
  readonly units: number;
  /** Base units per unit of `tool`, exactly as quoted to the Agent. */
  readonly unitPrice: bigint;
}

/** One recorded charge, as the Service's own logging and hooks see it. */
export interface MeteredCharge {
  readonly agent: MeAddress;
  readonly serviceId: ServiceId;
  readonly asset: AssetRef;
  /** The priced tool, and what `Tab-Charge-Tool` carries. */
  readonly tool: ToolName;
  readonly units: number;
  readonly unitPrice: bigint;
  /** `units * unitPrice`, as recorded. */
  readonly amount: bigint;
  readonly openAmountAfter: bigint;
  readonly headroomAfter: bigint;
  readonly txHash?: string;
  readonly recordedAt: number;
}

/** Why a request was not metered. Never an error: none of these is a failure. */
export type NotMeteredReason =
  /** No `Tab-Agent` header and no `agentOf`, so there is nobody to charge. */
  | "no-agent"
  /** `Tab-Agent` was present and was not a bech32 `me1` address. */
  | "agent-malformed"
  /** The request carried no complete signed claim, so nothing can be recorded for it. */
  | "claim-missing"
  /** `priceOf` returned nothing: the Service does not charge for this request. */
  | "not-priced"
  /** `priceOf` returned a quote that cannot be metered, such as zero units. */
  | "price-invalid"
  /** `billable` said this response is not a delivery, by default, any status at or above 400. */
  | "not-billable"
  /** The handler threw, so no delivery happened and nothing is charged for. */
  | "handler-failed";

export interface ChargedOutcome {
  readonly kind: "charged";
  readonly charge: MeteredCharge;
  readonly receipt: DeliveryReceipt;
  /** The `Tab-*` headers this charge puts on the response. */
  readonly headers: Readonly<Record<string, string>>;
}

export interface NotMeteredOutcome {
  readonly kind: "not-metered";
  readonly reason: NotMeteredReason;
  readonly detail: string;
}

/** One priced call that is about to be served, as its headers and `priceOf` describe it. */
export interface AdmissionCall {
  readonly request: MeteredRequest;
  /** What will be recorded if the call is served. */
  readonly delivery: MeteredDelivery;
}

/** A call that may be served. */
export interface Admitted {
  /** Called once when the call is over, recorded or not, so whatever was held for it can be let go. */
  done(): void;
  /**
   * Called when the caller hung up before any of the answer left. The call is not
   * over: its handler may still be at work, and what it answers is still recorded.
   */
  left?(): void;
}

/**
 * Decides whether a priced call is served, before the handler runs.
 *
 * An error refuses the call: its category fixes the status, as everywhere.
 * `requested`, `headroom` and `openAmount` in its details, base units as decimal
 * strings, go out in the refusal's body and as the charge headers of a 402.
 */
export interface CallAdmission {
  admit(call: AdmissionCall): Promise<Result<Admitted>>;
}

/** The body of a refusal. Amounts are decimal integer base-unit strings. */
export interface RefusalBody {
  readonly ok: false;
  readonly error: {
    readonly category: string;
    readonly code: string;
    readonly message: string;
    readonly retryable: boolean;
  };
  /** Absent only when the call was refused for not naming a usable one. */
  readonly agent?: MeAddress;
  readonly serviceId: ServiceId;
  readonly asset: string;
  readonly tool: string;
  /** Base units this call needed. Present on every refusal: it is the charge that was refused. */
  readonly requiredBaseUnits: string;
  /** Base units of headroom left. Present when the refusal reported one. */
  readonly headroomBaseUnits?: string;
  /** What the Agent has to do about it. */
  readonly action: string;
}

/** A refusal the Agent has to clear. The response is replaced by it. */
export interface RefusedOutcome {
  readonly kind: "refused";
  readonly error: TabError;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: RefusalBody;
  readonly context: RefusalContext;
}

/** Metering failed and the response is delivered anyway. */
export interface MeteringFailedOutcome {
  readonly kind: "failed";
  readonly error: TabError;
}

export type MeteringOutcome =
  | ChargedOutcome
  | NotMeteredOutcome
  | RefusedOutcome
  | MeteringFailedOutcome;

/** Everything a refusal handler needs to write its own response. */
export interface RefusalContext {
  readonly request: MeteredRequest;
  /** Absent only when the call was refused for not naming a usable one. */
  readonly agent?: MeAddress;
  readonly serviceId: ServiceId;
  readonly asset: AssetRef;
  readonly quote: PriceQuote;
  /** Base units this call needed: `units * unitPrice`. */
  readonly requiredBaseUnits: bigint;
  /** Base units of headroom the refusal reported, when it reported one. */
  readonly headroomBaseUnits?: bigint;
  readonly error: TabError;
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: RefusalBody;
}

/** A `limit_exceeded` refusal, where the headroom is always known. */
export interface LimitExceededContext extends RefusalContext {
  readonly headroomBaseUnits: bigint;
}

/** A metering failure the caller never sees. The Service does. */
export interface MeteringFailureContext {
  readonly request: MeteredRequest;
  readonly error: TabError;
  readonly agent?: MeAddress;
  readonly quote?: PriceQuote;
}

/** When the delivered response is released relative to the metering call. */
export type ReleaseOrder = "after-metering" | "before-metering";

export interface TabPostPaidOptions {
  readonly serviceId: ServiceId;
  readonly asset: AssetRef;
  /**
   * What this request costs, or nothing when the Service does not charge for it.
   *
   * Called after the handler has produced its response, and before it runs too when
   * there is an `admission`, with the method, URL, and headers of the request.
   * Consumer code, so a throw is caught and read as "not priced" rather than
   * allowed to take down a delivered response.
   */
  readonly priceOf: (request: MeteredRequest) => PriceQuote | undefined | null;
  readonly tabBook: TabBookClient;
  /**
   * Asked before the handler runs whether a priced call is served. Without one
   * every call is served, and what cannot be billed is given away.
   */
  readonly admission?: CallAdmission;
  /** Defaults to `after-metering`, the only ordering in which a 402 can reach this request. */
  readonly release?: ReleaseOrder;
  /**
   * Identifies the Agent. Defaults to the `Tab-Agent` request header.
   *
   * Supply this to identify the Agent some other way, a session or an API key
   * mapped to an address. The plugin does not authenticate it: the signed claim
   * does, checked by the contract and by a gateway before it serves.
   */
  readonly agentOf?: (request: MeteredRequest) => string | undefined | null;
  /**
   * Reads the Agent's signed claim. Defaults to the four `Tab-Claim-*` request
   * headers. A request without a complete claim is not metered.
   */
  readonly claimOf?: (request: MeteredRequest) => MeteringClaim | undefined | null;
  /**
   * Whether a response counts as a delivery worth charging for. Defaults to
   * `status < 400`.
   *
   * The policy this default states: an Agent is not charged for a response that
   * failed. A 5xx is the Service's fault and a 4xx delivered nothing the Agent
   * asked for. A Service that meters attempts rather than deliveries, a rate
   * limiter, say, overrides it.
   */
  readonly billable?: (response: DeliveredResponse, request: MeteredRequest) => boolean;
  readonly onCharge?: (charge: MeteredCharge) => void;
  /** Replaces the default 402. Called only for `limit_exceeded`. */
  readonly onLimitExceeded?: (context: LimitExceededContext) => Response;
  /** Replaces the default response for any other refusal the Agent must clear. */
  readonly onRefused?: (context: RefusalContext) => Response | undefined;
  /** Where a metering failure the caller never sees is reported; under `before-metering` that is every refusal by the book. */
  readonly onMeteringFailed?: (context: MeteringFailureContext) => void;
  readonly logger?: Logger;
  /** @deprecated Has no effect: `recordedAt` is the time the tab book's receipt gives. */
  readonly now?: () => number;
}

/**
 * What `execute` did.
 *
 * `delivered` is the ordinary outcome and covers every case in which the
 * handler's own response is what goes out: charged, not metered, and metering
 * failed. `metering` resolves when the recording finished, which under
 * `before-metering` is after the response was already returned.
 */
export type PostPaidExecution =
  | {
      readonly kind: "delivered";
      readonly response: Response;
      readonly metering: Promise<MeteringOutcome>;
    }
  | {
      readonly kind: "refused";
      readonly response: Response;
      readonly outcome: RefusedOutcome;
    }
  | {
      readonly kind: "handler-failed";
      readonly thrown: unknown;
      readonly error: TabError;
    };

/** The framework-free plugin the three adapters are thin wrappers over. */
export interface PostPaidPlugin {
  readonly serviceId: ServiceId;
  readonly asset: AssetRef;
  readonly release: ReleaseOrder;
  /**
   * Whether this call may be served; present when the plugin has an `admission`.
   * `execute` asks it by itself. A framework that writes its own response asks
   * first, serves only an admitted call, and calls `done` when that call is over.
   * Never rejects.
   */
  admit?(request: MeteredRequest): Promise<({ readonly kind: "admitted" } & Admitted) | RefusedOutcome>;
  /**
   * Records the delivery for a response the caller already holds, or is about to.
   * Under `before-metering` a refusal can no longer reach the caller, so every one
   * is reported through `onMeteringFailed`, and none comes back as `refused`.
   *
   * Never throws and never rejects, whatever a consumer callback or a
   * {@link TabBookClient} does.
   */
  meter(request: MeteredRequest, response: DeliveredResponse): Promise<MeteringOutcome>;
  /**
   * Asks the admission when there is one, runs the handler, then meters. The
   * handler is awaited to completion before any metering call is made, always.
   */
  execute(request: MeteredRequest, handler: () => Response | Promise<Response>): Promise<PostPaidExecution>;
  /** The `Tab-*` headers an outcome puts on a response. Empty when there are none. */
  headersFor(outcome: MeteringOutcome): Readonly<Record<string, string>>;
  /** The response a refusal is served with, through the consumer's override when there is one. */
  refusalResponseFor(outcome: RefusedOutcome): Response;
}

/**
 * Builds the plugin.
 *
 * Construction is total: it cannot fail and returns a {@link PostPaidPlugin}
 * rather than a `Result`. Everything fallible belongs to the call that meters,
 * because that is the only place a caller can do anything about it.
 */
export function tabPostPaid(options: TabPostPaidOptions): PostPaidPlugin {
  const logger = options.logger ?? defaultLogger;
  const release = options.release ?? "after-metering";
  const { serviceId, asset, tabBook, admission } = options;
  const billable = options.billable ?? ((response: DeliveredResponse) => response.status < 400);

  const notMetered = (reason: NotMeteredReason, detail: string): NotMeteredOutcome => ({
    kind: "not-metered",
    reason,
    detail,
  });

  const failed = (error: TabError, context: Omit<MeteringFailureContext, "error">): MeteringFailedOutcome => {
    logger.warn("post-paid metering failed and the response was delivered anyway", {
      serviceId,
      code: error.code,
      category: error.category,
      message: error.message,
    });
    call(() => options.onMeteringFailed?.({ ...context, error }), "onMeteringFailed", logger);
    return { kind: "failed", error };
  };

  const meter = async (
    request: MeteredRequest,
    response: DeliveredResponse,
  ): Promise<MeteringOutcome> => {
    const deliverable = call(() => billable(response, request), "billable", logger);
    if (!deliverable.ok) {
      return failed(
        tabError("INTERNAL", "BILLABLE_THREW", "the billable predicate threw, so nothing was metered", {
          cause: deliverable.cause,
        }),
        { request },
      );
    }
    if (deliverable.value !== true) {
      return notMetered(
        "not-billable",
        `status ${response.status} is not a delivery this Service charges for`,
      );
    }

    const agent = resolveAgent(request, options.agentOf, logger);
    if (agent.kind !== "ok") return notMetered(agent.kind, agent.detail);

    const quote = resolveQuote(request, options.priceOf, logger);
    if (quote.kind !== "ok") return notMetered(quote.kind, quote.detail);

    const claim = resolveClaim(request, options.claimOf, logger);
    if (claim.kind !== "ok") return notMetered(claim.kind, claim.detail);

    const required = BigInt(quote.value.units) * quote.value.unitPrice;
    const delivery: MeteredDelivery = {
      agent: agent.value,
      serviceId,
      asset,
      tool: quote.value.tool,
      units: quote.value.units,
      expectedUnitPrice: quote.value.unitPrice,
      claim: claim.value,
    };
    const recorded = await callAsync(
      () => tabBook.recordDelivery(delivery),
      "tabBook.recordDelivery",
      logger,
    );

    if (!recorded.ok) {
      // A `TabBookClient` is not supposed to throw. One that does is treated as a
      // rejection of unknown shape, which lands on `deliver-anyway`.
      return failed(classifyDeliveryRejection(recorded.thrown), {
        request,
        agent: agent.value,
        quote: quote.value,
      });
    }

    if (!recorded.value.ok) {
      const error = recorded.value.error;
      if (dispositionOf(error) !== "refuse-request" || release === "before-metering") {
        return failed(error, { request, agent: agent.value, quote: quote.value });
      }
      return refuse({
        request,
        agent: agent.value,
        asset,
        serviceId,
        quote: quote.value,
        required,
        error,
        // Read only where the refusal reports a headroom, because the charge block
        // needs both figures or neither. `limit_exceeded` is that case.
        openAmount:
          detailAmount(error, "headroom") === undefined
            ? undefined
            : await openAmountFor(delivery),
        logger,
      });
    }

    const receipt = recorded.value.value;
    const charge: MeteredCharge = {
      agent: agent.value,
      serviceId,
      asset,
      tool: quote.value.tool,
      units: quote.value.units,
      unitPrice: quote.value.unitPrice,
      amount: receipt.charged,
      openAmountAfter: receipt.openAfter,
      headroomAfter: receipt.headroomAfter,
      ...(receipt.txHash === undefined ? {} : { txHash: receipt.txHash }),
      recordedAt: receipt.recordedAt,
    };

    call(() => options.onCharge?.(charge), "onCharge", logger);

    return { kind: "charged", charge, receipt, headers: chargeHeaders(charge, logger) };
  };

  /**
   * The open amount the refusal reports, or undefined when it could not be read.
   *
   * A failed read costs the refusal its charge headers and nothing else: the body
   * still names the required amount and the headroom, and no figure is invented to
   * fill the block.
   */
  const openAmountFor = async (delivery: MeteredDelivery): Promise<bigint | undefined> => {
    const figure = await callAsync(() => tabBook.openAmountOf(delivery), "tabBook.openAmountOf", logger);
    if (!figure.ok) return undefined;
    if (!figure.value.ok) {
      logger.warn("post-paid could not read the open amount, so the refusal carries no charge headers", {
        serviceId,
        code: figure.value.error.code,
      });
      return undefined;
    }
    return figure.value.value;
  };

  const admitWith = async (gate: CallAdmission, request: MeteredRequest): ReturnType<NonNullable<PostPaidPlugin["admit"]>> => {
    const free = { kind: "admitted", done: () => undefined } as const;
    const quote = resolveQuote(request, options.priceOf, logger);
    if (quote.kind === "not-priced" && quote.threw === undefined) return free;
    if (quote.kind !== "ok") {
      // The number of units often comes from the request, so a caller could ask for none and be served free.
      return refuse({
        request,
        asset,
        serviceId,
        quote: { tool: "unpriced", units: 0, unitPrice: 0n },
        required: 0n,
        error: tabError("VALIDATION", "PRICE_INVALID", `this call cannot be priced, so it was not served; nothing was charged (${quote.detail})`),
        openAmount: undefined,
        logger,
      });
    }
    const required = BigInt(quote.value.units) * quote.value.unitPrice;
    const refusing = { request, asset, serviceId, quote: quote.value, required, logger };

    const agent = resolveAgent(request, options.agentOf, logger);
    const claim = resolveClaim(request, options.claimOf, logger);
    if (agent.kind !== "ok" || claim.kind !== "ok") {
      const malformed = agent.kind === "agent-malformed";
      const detail = agent.kind !== "ok" ? agent.detail : claim.kind !== "ok" ? claim.detail : "";
      return refuse({
        ...refusing,
        ...(agent.kind === "ok" ? { agent: agent.value } : {}),
        error: tabError(
          malformed ? "VALIDATION" : "AUTHORISATION",
          malformed ? "AGENT_MALFORMED" : "METERING_CLAIM_MISSING",
          `this call is billed to a tab and is served only with the agent's signed claim: ${detail}`,
        ),
        openAmount: undefined,
      });
    }

    const { tool, units, unitPrice } = quote.value;
    const delivery: MeteredDelivery = { agent: agent.value, serviceId, asset, tool, units, expectedUnitPrice: unitPrice, claim: claim.value };
    const asked = await callAsync(() => gate.admit({ request, delivery }), "admission.admit", logger);
    const decided = asked.ok
      ? asked.value
      : { ok: false as const, error: tabError("INTERNAL", "ADMISSION_FAILED", "this call could not be checked, so it was not served; nothing was charged", { retryable: true }) };
    if (!decided.ok) {
      return refuse({
        ...refusing,
        agent: agent.value,
        // What the call needs by the admission's own reading, when it read another price than ours.
        required: detailAmount(decided.error, "requested") ?? required,
        error: decided.error,
        openAmount: detailAmount(decided.error, "openAmount"),
      });
    }
    if (request.signal?.aborted === true) {
      call(() => decided.value.done(), "admission done", logger);
      return refuse({
        ...refusing,
        agent: agent.value,
        error: tabError("UNAVAILABLE", "CALLER_GONE", "the caller hung up while its call was being checked, so it was not served; nothing was charged"),
        openAmount: undefined,
      });
    }
    let over = false;
    return {
      kind: "admitted",
      left() {
        if (!over) call(() => decided.value.left?.(), "admission left", logger);
      },
      done() {
        if (over) return;
        over = true;
        call(() => decided.value.done(), "admission done", logger);
      },
    };
  };

  /**
   * The response a refusal is served with.
   *
   * The `?? 0n` below is unreachable in practice: `limit_exceeded` reports a
   * headroom, which is what put the figure on the context. It exists so
   * {@link LimitExceededContext} can promise a `bigint` rather than making every
   * consumer of the hook handle an absence that the rejection set does not produce.
   */
  const refusalResponseFor = (outcome: RefusedOutcome): Response => {
    const override =
      outcome.error.code === "LIMIT_EXCEEDED" && options.onLimitExceeded !== undefined
        ? call(
            () =>
              options.onLimitExceeded?.({
                ...outcome.context,
                headroomBaseUnits: outcome.context.headroomBaseUnits ?? 0n,
              }),
            "onLimitExceeded",
            logger,
          )
        : options.onRefused !== undefined
          ? call(() => options.onRefused?.(outcome.context), "onRefused", logger)
          : { ok: true as const, value: undefined };

    if (override.ok && override.value !== undefined) return override.value;
    return jsonResponse(outcome.status, outcome.headers, outcome.body);
  };

  const plugin: PostPaidPlugin = {
    serviceId,
    asset,
    release,

    ...(admission === undefined ? {} : { admit: (request: MeteredRequest) => admitWith(admission, request) }),

    meter,

    async execute(request, handler) {
      const admitted = await plugin.admit?.(request);
      if (admitted?.kind === "refused") {
        return { kind: "refused", response: refusalResponseFor(admitted), outcome: admitted };
      }
      const done = (): void => admitted?.done();

      // The handler runs to completion. Nothing above this line touches the
      // tab, and nothing below it runs until the response exists.
      let response: Response;
      try {
        response = await handler();
      } catch (thrown) {
        done();
        // No response means no delivery, and a delivery that did not happen is
        // not charged for. Deliberate, and not configurable.
        logger.debug("post-paid metered nothing because the handler failed", { serviceId });
        return {
          kind: "handler-failed",
          thrown,
          error: tabError("INTERNAL", "HANDLER_FAILED", "the handler failed, so no delivery was metered", {
            details: { metered: false },
            cause: causeOf(thrown),
          }),
        };
      }

      if (release === "before-metering") {
        // The response is handed back now. The metering promise is still pending,
        // and a caller with a host lifetime hook, `waitUntil`, `after`, passes
        // it there so the runtime does not tear down underneath it.
        return { kind: "delivered", response, metering: meter(request, response).finally(done) };
      }

      const outcome = await meter(request, response).finally(done);
      if (outcome.kind === "refused") {
        return { kind: "refused", response: refusalResponseFor(outcome), outcome };
      }
      return {
        kind: "delivered",
        response: attachHeaders(response, plugin.headersFor(outcome), logger),
        metering: Promise.resolve(outcome),
      };
    },

    headersFor(outcome) {
      if (outcome.kind === "charged") return outcome.headers;
      if (outcome.kind === "refused") return outcome.headers;
      return {};
    },

    refusalResponseFor,
  };

  return plugin;
}

/**
 * The six charge headers a recorded charge puts on the response.
 *
 * Formatted by `src/http/headers.ts`, which is also what the 402 client parses
 * with, so the two halves of the wire format cannot disagree. A block that will
 * not format is dropped rather than half-written, the client treats a partial
 * block as an error, and correctly.
 */
export function chargeHeaders(
  charge: MeteredCharge,
  logger: Logger = defaultLogger,
): Readonly<Record<string, string>> {
  return blockHeaders(
    {
      amount: charge.amount,
      asset: chargedAssetOf(charge.asset),
      serviceId: charge.serviceId,
      tool: charge.tool,
      openAmount: charge.openAmountAfter,
      headroom: charge.headroomAfter,
    },
    logger,
  );
}

/** The denom as the header contract carries it: a chain id and a denom. */
const chargedAssetOf = (asset: AssetRef): ChargedAsset => ({
  chainId: asset.chainId,
  denom: asset.denom,
});

/** Formats one charge block, or nothing at all if it would be malformed. */
function blockHeaders(block: ChargeBlock, logger: Logger): Readonly<Record<string, string>> {
  const formatted = formatChargeHeaders(block);
  if (formatted.ok) return formatted.value;
  logger.error("post-paid built a charge block that will not format, so no charge headers were sent", {
    code: formatted.error.code,
    message: formatted.error.message,
  });
  return {};
}

/**
 * Builds the refusal: its status, its headers, and its body.
 *
 * The status comes from the error's category and from nothing else, which is why
 * `LIMIT` is the only category that can produce a 402 here.
 *
 * The charge headers go out as the complete six-header block or not at all. That
 * needs both a headroom, which only `limit_exceeded` reports, and an open amount,
 * which no rejection carries and which the caller read through `openAmountOf`. Where
 * either is missing the block is dropped, and the body, which always names the
 * required amount, and names the headroom whenever the refusal reported one -
 * carries the refusal on its own.
 */
function refuse(input: {
  readonly request: MeteredRequest;
  readonly agent?: MeAddress;
  readonly serviceId: ServiceId;
  readonly asset: AssetRef;
  readonly quote: PriceQuote;
  readonly required: bigint;
  readonly error: TabError;
  /** The open amount as read on the refusal path, absent when it could not be read. */
  readonly openAmount: bigint | undefined;
  readonly logger: Logger;
}): RefusedOutcome {
  const { error, quote, required, openAmount } = input;
  const status = refusalStatusOf(error);
  const headroom = detailAmount(error, "headroom");

  const headers =
    headroom === undefined || openAmount === undefined
      ? {}
      : blockHeaders(
          {
            amount: required,
            asset: chargedAssetOf(input.asset),
            serviceId: input.serviceId,
            tool: quote.tool,
            openAmount,
            headroom,
          },
          input.logger,
        );

  const body: RefusalBody = {
    ok: false,
    error: {
      category: error.category,
      code: error.code,
      message: error.message,
      retryable: error.retryable,
    },
    ...(input.agent === undefined ? {} : { agent: input.agent }),
    serviceId: input.serviceId,
    asset: chargedAssetKey(chargedAssetOf(input.asset)),
    tool: quote.tool,
    requiredBaseUnits: required.toString(10),
    ...(headroom === undefined ? {} : { headroomBaseUnits: headroom.toString(10) }),
    action: actionOf(error),
  };

  const context: RefusalContext = {
    request: input.request,
    ...(input.agent === undefined ? {} : { agent: input.agent }),
    serviceId: input.serviceId,
    asset: input.asset,
    quote,
    requiredBaseUnits: required,
    ...(headroom === undefined ? {} : { headroomBaseUnits: headroom }),
    error,
    status,
    headers,
    body,
  };

  return { kind: "refused", error, status, headers, body, context };
}

/** A JSON response carrying the refusal, with its `Tab-*` headers. */
export function jsonResponse(
  status: number,
  headers: Readonly<Record<string, string>>,
  body: unknown,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...headers, "Content-Type": "application/json; charset=utf-8" },
  });
}

/**
 * Puts the charge headers on the delivered response.
 *
 * Mutation first, because that keeps the handler's own response object, and a
 * test asserting the delivered response is the handler's response is asserting
 * something worth keeping true. A `Response` that came back from `fetch` guards
 * its headers as immutable, so the fallback rebuilds it around the same body
 * stream rather than reading the body into memory.
 */
export function attachHeaders(
  response: Response,
  headers: Readonly<Record<string, string>>,
  logger: Logger = defaultLogger,
): Response {
  const entries = Object.entries(headers);
  if (entries.length === 0) return response;
  try {
    for (const [name, value] of entries) response.headers.set(name, value);
    return response;
  } catch {
    logger.debug("response headers were immutable, so the charge headers went onto a copy");
    const merged = new Headers(response.headers);
    for (const [name, value] of entries) merged.set(name, value);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers: merged,
    });
  }
}

/** The action text a refusal body carries, taken from the classified message. */
function actionOf(error: TabError): string {
  const separator = error.message.indexOf(": ");
  return separator === -1 ? error.message : error.message.slice(separator + 2);
}

/**
 * The largest nonce or issued-at a claim may carry: `2^53 - 1`. The book's
 * message carries both as JSON numbers, which hold whole numbers exactly only
 * up to there, so a larger value would be recorded rounded and refused as a
 * bad signature after the work was delivered.
 */
export const MAX_CLAIM_NUMBER = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * The Agent's signed claim from the `Tab-Claim-*` headers, or undefined
 * when any required one is missing or malformed (a request hash that is not
 * 64 lowercase hex digits too) (a nonce or issued-at above
 * {@link MAX_CLAIM_NUMBER} is malformed). The signature is carried as given;
 * verifying it is the contract's job and the gateway's.
 */
export function claimFromHeaders(headers: HeaderReader): MeteringClaim | undefined {
  const issuedAt = read(headers, TAB_HEADER.claimIssuedAt);
  const nonce = read(headers, TAB_HEADER.claimNonce);
  const signature = read(headers, TAB_HEADER.claimSignature);
  const delegate = read(headers, TAB_HEADER.claimDelegate);
  const requestHash = read(headers, TAB_HEADER.claimRequestHash);
  if (requestHash !== undefined && requestHash.length > 0 && !/^[0-9a-f]{64}$/.test(requestHash)) return undefined;
  if (issuedAt === undefined || !/^[0-9]{1,16}$/.test(issuedAt) || BigInt(issuedAt) > MAX_CLAIM_NUMBER) return undefined;
  if (nonce === undefined || !/^[0-9]{1,16}$/.test(nonce) || BigInt(nonce) > MAX_CLAIM_NUMBER) return undefined;
  if (signature === undefined || signature.length === 0) return undefined;
  return {
    issuedAt: BigInt(issuedAt),
    nonce: BigInt(nonce),
    signature,
    ...(delegate === undefined || delegate.length === 0 ? {} : { delegatePubkey: delegate }),
    ...(requestHash === undefined || requestHash.length === 0 ? {} : { requestHash }),
  };
}

/** Reads one header, tolerating a reader that throws or returns null. */
function read(headers: HeaderReader, name: string): string | undefined {
  try {
    const value = headers.get(name);
    return typeof value === "string" ? value.trim() : undefined;
  } catch {
    return undefined;
  }
}

/** `threw` marks a consumer callback that failed, as opposed to one that said no. */
type Resolved<T> = { kind: "ok"; value: T } | { kind: NotMeteredReason; detail: string; threw?: true };

/** The Agent to charge, from `agentOf` or from `Tab-Agent`. */
function resolveAgent(
  request: MeteredRequest,
  agentOf: TabPostPaidOptions["agentOf"],
  logger: Logger,
): Resolved<MeAddress> {
  let raw: string | undefined;
  if (agentOf !== undefined) {
    const supplied = call(() => agentOf(request), "agentOf", logger);
    if (!supplied.ok) return { kind: "no-agent", detail: "agentOf threw" };
    raw = supplied.value === null || supplied.value === undefined ? undefined : supplied.value.trim();
  } else {
    raw = read(request.headers, TAB_HEADER.agent);
  }

  if (raw === undefined || raw.length === 0) {
    return {
      kind: "no-agent",
      detail: `no ${TAB_HEADER.agent} header, so there is no Agent to charge`,
    };
  }
  if (!isMeAddress(raw)) {
    return {
      kind: "agent-malformed",
      detail: `${TAB_HEADER.agent} carried \`${raw}\`, which is not a bech32 me1 address`,
    };
  }
  return { kind: "ok", value: raw };
}

/** The Agent's claim, from `claimOf` or from the `Tab-Claim-*` headers. */
function resolveClaim(
  request: MeteredRequest,
  claimOf: TabPostPaidOptions["claimOf"],
  logger: Logger,
): Resolved<MeteringClaim> {
  const supplied =
    claimOf === undefined
      ? { ok: true as const, value: claimFromHeaders(request.headers) }
      : call(() => claimOf(request), "claimOf", logger);
  if (!supplied.ok) return { kind: "claim-missing", detail: "claimOf threw" };
  if (supplied.value === undefined || supplied.value === null) {
    return {
      kind: "claim-missing",
      detail: `the request carried no complete signed claim (${TAB_HEADER.claimIssuedAt}, ${TAB_HEADER.claimNonce}, ${TAB_HEADER.claimSignature})`,
    };
  }
  return { kind: "ok", value: supplied.value };
}

/** The price of this call, validated into something `recordDelivery` accepts. */
function resolveQuote(
  request: MeteredRequest,
  priceOf: TabPostPaidOptions["priceOf"],
  logger: Logger,
): Resolved<PriceQuote> {
  const quoted = call(() => priceOf(request), "priceOf", logger);
  if (!quoted.ok) return { kind: "not-priced", detail: "priceOf threw", threw: true };
  const quote = quoted.value;
  if (quote === undefined || quote === null) {
    return { kind: "not-priced", detail: "priceOf returned nothing, so this request is not charged for" };
  }
  if (!isToolName(quote.tool)) {
    return { kind: "price-invalid", detail: "quote.tool must be a tool name from the service's price list" };
  }
  if (!Number.isInteger(quote.units) || quote.units <= 0 || quote.units > 4_294_967_295) {
    return {
      kind: "price-invalid",
      detail: `quote.units must be a positive integer inside uint32, received ${String(quote.units)}`,
    };
  }
  if (typeof quote.unitPrice !== "bigint" || quote.unitPrice <= 0n) {
    return {
      kind: "price-invalid",
      detail: "quote.unitPrice must be a positive bigint count of base units, never a number",
    };
  }
  return { kind: "ok", value: quote };
}

type Called<T> = { ok: true; value: T } | { ok: false; cause: { code: string; message: string } };

/** Runs consumer code without letting it throw into the metering path. */
function call<T>(fn: () => T, what: string, logger: Logger): Called<T> {
  try {
    return { ok: true, value: fn() };
  } catch (thrown) {
    const cause = causeOf(thrown);
    logger.error(`post-paid ${what} threw and was ignored`, cause);
    return { ok: false, cause };
  }
}

type CalledAsync<T> = { ok: true; value: T } | { ok: false; thrown: unknown };

/** The asynchronous sibling, keeping a rejected promise out of the metering path. */
async function callAsync<T>(
  fn: () => Promise<T>,
  what: string,
  logger: Logger,
): Promise<CalledAsync<T>> {
  try {
    return { ok: true, value: await fn() };
  } catch (thrown) {
    logger.error(`post-paid ${what} threw and was treated as a rejection of unknown shape`, causeOf(thrown));
    return { ok: false, thrown };
  }
}

/** Narrows a caught value into the `cause` shape a `TabError` accepts. */
function causeOf(thrown: unknown): { code: string; message: string } {
  if (thrown instanceof Error) return { code: thrown.name, message: thrown.message };
  return { code: "UNKNOWN", message: String(thrown) };
}
