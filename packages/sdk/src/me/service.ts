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

import { chainConfig, isNotFound, keySigner, MeChainClient, MeKey, MeSigningClient, TabBook, type NetworkChoice, type TabRegistryContractTypes as Registry } from "@tabai/chain";
import { loadKey, type KeySource } from "@tabai/chain/node";
import { assetFor, isDenom, isMeChainId, isServiceId, isToolName, ok, TAB_DEPLOYMENTS, type Result, type ToolName } from "@tabai/shared";

import { fail, validationError } from "../errors.js";
import { defaultLogger } from "../logger.js";
import { tabPostPaid, type MeteredRequest, type PostPaidPlugin, type TabPostPaidOptions } from "../server/post-paid.js";
import { createMeAdmission, type MeAdmissionOptions } from "./admission.js";
import { createBookVersionReader } from "./book-version.js";
import { createMeTabBookClient } from "./tab-book-client.js";

/** What a request uses: one unit of a tool, or several. */
export type ToolUse = string | { readonly tool: string; readonly units: number };

export interface MeServiceOptions extends Pick<TabPostPaidOptions, "release" | "billable" | "onCharge" | "onLimitExceeded" | "onRefused" | "onMeteringFailed" | "logger"> {
  /** The service's id on tab-registry. */
  readonly serviceId: string;
  /** The key of the service's operator, the only one the book takes deliveries from: `{ mnemonicFile }` or a loaded key. */
  readonly key: KeySource | MeKey;
  /** `testnet`, `mainnet` or a chain id. */
  readonly network: NetworkChoice;
  /** What callers are charged in, `umec` unless named. */
  readonly denom?: string;
  /**
   * The tool a request uses, by its name in the registry's price list; nothing for
   * a request that is free. A tool the registry has no price for is refused, never
   * given away.
   */
  readonly toolOf: (request: MeteredRequest) => ToolUse | undefined | null;
  /** Tab's own contracts on the network unless named; the two belong together. */
  readonly contracts?: { readonly book: string; readonly registry: string };
  readonly rpcUrl?: string;
  readonly restUrl?: string;
  /** See {@link MeAdmissionOptions.bodyOf}. */
  readonly bodyOf?: MeAdmissionOptions["bodyOf"];
  /** Holds each transaction this long for more deliveries to join it; for `before-metering`. */
  readonly gatherMs?: number;
  /** A ready chain client; skips connecting. */
  readonly chain?: MeChainClient;
  /** A ready signing client over the operator's key. */
  readonly signing?: MeSigningClient;
  /** Milliseconds since the epoch; injected in tests. */
  readonly now?: () => number;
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
  if (!isServiceId(serviceId)) return validationError("SERVICE_ID_INVALID", `${JSON.stringify(serviceId)} is not a service id`);
  if (!isDenom(denom)) return validationError("DENOM_INVALID", `${JSON.stringify(denom)} is not a denom`);

  const key = options.key instanceof MeKey ? ok(options.key) : await loadKey(options.key);
  if (!key.ok) return key;
  const operator = key.value.address;

  const config = chainConfig(options.network, { rpcUrl: options.rpcUrl, restUrl: options.restUrl });
  if (!config.ok) return config;
  const { chainId } = config.value.network;
  const asset = assetFor(config.value.network, denom);
  if (asset === undefined) return validationError("DENOM_INVALID", `${denom} is not one of Tab's assets on ${chainId}`);
  const contracts = options.contracts ?? (isMeChainId(chainId) ? TAB_DEPLOYMENTS[chainId] : undefined);
  if (contracts === undefined) return validationError("CONTRACTS_UNCONFIGURED", `name the tab-book and tab-registry to use on ${chainId}`);
  const connected = options.chain === undefined ? await MeChainClient.connect(config.value) : ok(options.chain);
  if (!connected.ok) return connected;
  const chain = connected.value;

  // ---- what would leave every call unbilled
  const book = new TabBook(chain, contracts.book);
  const versions = createBookVersionReader({ read: () => book.capabilities(), ...(options.now === undefined ? {} : { now: options.now }) });
  // None of these needs another's answer. The version is only read ahead, for the first call.
  const [terms, found, read, funds] = await Promise.all([
    book.config(),
    chain.smartQuery<Registry.ServiceResponse>(contracts.registry, { service: { service_id: serviceId } }),
    readPrices(chain, contracts.registry, serviceId, denom),
    chain.getBalance(operator, config.value.network.feeDenom),
    versions.capabilities(),
  ]);
  if (!terms.ok) return terms;
  if (terms.value.registry !== contracts.registry) {
    return validationError("CONTRACTS_MISMATCH", `the tab-book at ${contracts.book} reads its prices from ${terms.value.registry}, not from ${contracts.registry}: name a book and the registry it uses`);
  }
  if (!found.ok) {
    return isNotFound(found.error)
      ? fail("NOT_FOUND", "SERVICE_UNKNOWN", `${serviceId} is not registered on the tab-registry at ${contracts.registry} (${chainId}): register it there first, or name the contracts it is registered on in \`contracts\``)
      : found;
  }
  const { service } = found.value;
  if (service.operator !== operator) {
    return fail("AUTHORISATION", "OPERATOR_MISMATCH", `${serviceId} is operated by ${service.operator} and this key is ${operator}: the book takes deliveries only from the operator`);
  }
  if (!service.collections.some((collection) => collection.denom === denom)) {
    return validationError("DENOM_NOT_ACCEPTED", `${serviceId} takes ${service.collections.map((collection) => collection.denom).join(", ") || "no denom"}, not ${denom}`);
  }
  if (!read.ok) return read;
  const prices = read.value;
  if (prices.size === 0) return fail("NOT_FOUND", "PRICE_UNKNOWN", `${serviceId} lists no price in ${denom}: set one on tab-registry first`);
  if (service.paused) logger.warn("the service is paused on tab-registry: every priced call is refused until it is resumed", { serviceId });
  if (funds.ok && funds.value === 0n) logger.warn("the operator holds nothing to pay transaction fees with, so nothing can be recorded unless another account pays them", { operator });

  // ---- the plugin
  const signing = options.signing ?? new MeSigningClient(chain, keySigner(key.value));
  const clock = options.now === undefined ? {} : { now: options.now };
  const tabBook = createMeTabBookClient({ signing, book, versions, ...clock, ...(options.gatherMs === undefined ? {} : { gatherMs: options.gatherMs }) });
  const admission = createMeAdmission({
    chain,
    book,
    registry: contracts.registry,
    operator,
    terms: terms.value,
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
  return ok({ plugin, operator, prices, drained: () => tabBook.drained() });
}

/** Every price of a service in one denom. */
async function readPrices(chain: Pick<MeChainClient, "smartQuery">, registry: string, serviceId: string, denom: string): Promise<Result<Map<string, bigint>>> {
  const prices = new Map<string, bigint>();
  let after: Registry.PriceKey | undefined;
  for (;;) {
    const page: Result<Registry.PricesResponse> = await chain.smartQuery<Registry.PricesResponse>(registry, { prices: { service_id: serviceId, limit: 100, ...(after === undefined ? {} : { start_after: after }) } });
    if (!page.ok) return page;
    for (const price of page.value.prices) if (price.denom === denom && isToolName(price.tool)) prices.set(price.tool, BigInt(price.unit_price));
    const last = page.value.prices.at(-1);
    if (last === undefined || page.value.prices.length < 100) return ok(prices);
    after = { tool: last.tool, denom: last.denom };
  }
}
