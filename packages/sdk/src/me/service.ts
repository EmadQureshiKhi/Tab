/**
 * A Service that bills its callers from its own server, in one call.
 *
 * {@link connectMeService} joins the pieces a server needs to take calls on
 * credit without a Tab gateway in front of it: the post-paid plugin, an
 * admission that checks every call the way the book will, and a recorder that
 * sends one transaction at a time. It reads the service's prices from
 * tab-registry, so the server never states a price of its own, and it refuses to
 * start on anything that would leave every call unbilled: a service that is not
 * registered, a key that is not its operator's, a denom it does not take.
 *
 * Run one process per operator key. The admission and the line of transactions
 * live in this process's memory.
 */

import { keySigner, MeSigningClient } from "@tabai/chain";
import { isDenom, ok, type Result, type ToolName } from "@tabai/shared";

import { fail, validationError } from "../errors.js";
import { defaultLogger } from "../logger.js";
import { tabPostPaid, type MeteredRequest, type PostPaidPlugin, type TabPostPaidOptions } from "../server/post-paid.js";
import { createMeAdmission, type MeAdmissionOptions } from "./admission.js";
import { openMeService, readServicePrices, type OpenMeServiceOptions } from "./open-service.js";
import { createMeTabBookClient } from "./tab-book-client.js";

/** What a request uses: one unit of a tool, or several. */
export type ToolUse = string | { readonly tool: string; readonly units: number };

export interface MeServiceOptions
  extends Omit<OpenMeServiceOptions, "denoms">,
    Pick<TabPostPaidOptions, "release" | "billable" | "onCharge" | "onLimitExceeded" | "onRefused" | "onMeteringFailed" | "logger"> {
  /** What callers are charged in, `umec` unless named. */
  readonly denom?: string;
  /**
   * The tool a request uses, by its name in the registry's price list; nothing for
   * a request that is free. A tool the registry has no price for is refused, never
   * given away.
   */
  readonly toolOf: (request: MeteredRequest) => ToolUse | undefined | null;
  /** See {@link MeAdmissionOptions.bodyOf}. */
  readonly bodyOf?: MeAdmissionOptions["bodyOf"];
  /** Holds each transaction this long for more deliveries to join it; for `before-metering`. */
  readonly gatherMs?: number;
  /** A ready signing client over the operator's key. */
  readonly signing?: MeSigningClient;
}

/** A Service ready to take calls on credit. */
export interface MeService {
  /** For `expressTabPostPaid`, `honoTabPostPaid`, `withTabPostPaid`, or its own `execute`. */
  readonly plugin: PostPaidPlugin;
  /** The address that records the deliveries. */
  readonly operator: string;
  /** Unit prices by tool, as last read from tab-registry. */
  readonly prices: ReadonlyMap<string, bigint>;
  /** Resolves once every delivery handed over so far is recorded or refused. Await it, after the server stopped taking requests, before the process exits. */
  drained(): Promise<void>;
}

/** Connects to the network, checks that this key can bill for the service, and returns the plugin to mount. */
export async function connectMeService(options: MeServiceOptions): Promise<Result<MeService>> {
  const { serviceId } = options;
  const denom = options.denom ?? "umec";
  const logger = options.logger ?? defaultLogger;
  if (!isDenom(denom)) return validationError("DENOM_INVALID", `${JSON.stringify(denom)} is not a denom`);
  const opened = await openMeService({ ...options, denoms: [denom], logger });
  if (!opened.ok) return opened;
  const { chain, chainId, contracts, book, versions, terms, operator } = opened.value;
  const { address } = operator;
  const asset = opened.value.asset(denom);
  const read = await readServicePrices(chain, contracts.registry, serviceId);
  if (!read.ok) return read;
  const prices = new Map(read.value.filter((price) => price.denom === denom).map((price) => [price.tool, price.unitPrice]));
  if (prices.size === 0) return fail("NOT_FOUND", "PRICE_UNKNOWN", `${serviceId} lists no price in ${denom}: set one on tab-registry first`);

  // ---- the plugin
  const signing = options.signing ?? new MeSigningClient(chain, keySigner(operator));
  const clock = options.now === undefined ? {} : { now: options.now };
  const tabBook = createMeTabBookClient({ signing, book, versions, ...clock, ...(options.gatherMs === undefined ? {} : { gatherMs: options.gatherMs }) });
  const admission = createMeAdmission({
    chain,
    book,
    registry: contracts.registry,
    operator: address,
    terms,
    versions,
    recording: tabBook,
    onPrice(tool, unitPrice) {
      if (unitPrice === null) prices.delete(tool);
      else prices.set(tool, unitPrice);
    },
    ...(options.bodyOf === undefined ? {} : { bodyOf: options.bodyOf }),
    ...clock,
  });
  const { release, billable, onCharge, onLimitExceeded, onRefused, onMeteringFailed } = options;
  const plugin = tabPostPaid({
    serviceId,
    asset: { chainId, denom, symbol: asset.symbol, decimals: asset.decimals },
    tabBook,
    admission,
    priceOf(request) {
      const use = options.toolOf(request);
      if (use === undefined || use === null) return undefined;
      const { tool, units } = typeof use === "string" ? { tool: use, units: 1 } : use;
      const unitPrice = prices.get(tool);
      if (unitPrice === undefined) logger.error("a call used a tool tab-registry lists no price for, so it is refused", { serviceId, tool, denom });
      // One stands in for a price nobody has read: the admission asks the registry before anything is served, and refuses.
      return { tool: tool as ToolName, units, unitPrice: unitPrice ?? 1n };
    },
    logger,
    ...clock,
    ...(release === undefined ? {} : { release }),
    ...(billable === undefined ? {} : { billable }),
    ...(onCharge === undefined ? {} : { onCharge }),
    ...(onLimitExceeded === undefined ? {} : { onLimitExceeded }),
    ...(onRefused === undefined ? {} : { onRefused }),
    ...(onMeteringFailed === undefined ? {} : { onMeteringFailed }),
  });
  return ok({ plugin, operator: address, prices, drained: () => tabBook.drained() });
}
