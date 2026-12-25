/**
 * What a service's own server checks before it takes its first call: that the
 * service exists on the registry its book reads, and that this key is its
 * operator's. Anything else would leave every call unbilled, so it stops here.
 */

import { chainConfig, isNotFound, MeChainClient, MeKey, TabBook, type NetworkChoice, type TabBookContractTypes as Book, type TabRegistryContractTypes as Registry } from "@tabai/chain";
import { loadKey, type KeySource } from "@tabai/chain/node";
import { assetFor, isMeChainId, isServiceId, isToolName, ok, TAB_DEPLOYMENTS, type MeAsset, type MeChainId, type Result } from "@tabai/shared";

import { fail, validationError } from "../errors.js";
import { defaultLogger, type Logger } from "../logger.js";
import { createBookVersionReader, type BookVersionReader } from "./book-version.js";

export interface OpenMeServiceOptions {
  /** The service's id on tab-registry. */
  readonly serviceId: string;
  /** The key of the service's operator, the only one the book takes deliveries from: `{ mnemonicFile }` or a loaded key. */
  readonly key: KeySource | MeKey;
  /** `testnet`, `mainnet` or a chain id. */
  readonly network: NetworkChoice;
  /** The currencies it will charge in. */
  readonly denoms: readonly string[];
  /** Tab's own contracts on the network unless named; the two belong together. */
  readonly contracts?: { readonly book: string; readonly registry: string };
  readonly rpcUrl?: string;
  readonly restUrl?: string;
  /** A ready chain client; skips connecting. */
  readonly chain?: MeChainClient;
  readonly logger?: Logger;
  /** Milliseconds since the epoch; injected in tests. */
  readonly now?: () => number;
}

export interface OpenedMeService {
  readonly chain: MeChainClient;
  readonly chainId: MeChainId;
  readonly contracts: { readonly book: string; readonly registry: string };
  readonly book: TabBook;
  readonly versions: BookVersionReader;
  /** The book's config as read now. */
  readonly terms: Book.ConfigResponse;
  readonly operator: MeKey;
  /** What `denoms` names, by its denom. */
  readonly asset: (denom: string) => MeAsset;
  /** The service as the registry has it now. */
  readonly service: Registry.ServiceInfo;
}

/** Connects to the network and checks that this key can bill for the service. */
export async function openMeService(options: OpenMeServiceOptions): Promise<Result<OpenedMeService>> {
  const { serviceId, denoms } = options;
  const logger = options.logger ?? defaultLogger;
  if (!isServiceId(serviceId)) return validationError("SERVICE_ID_INVALID", `${JSON.stringify(serviceId)} is not a service id`);
  const key = options.key instanceof MeKey ? ok(options.key) : await loadKey(options.key);
  if (!key.ok) return key;
  const operator = key.value;

  const config = chainConfig(options.network, { rpcUrl: options.rpcUrl, restUrl: options.restUrl });
  if (!config.ok) return config;
  const { network } = config.value;
  const { chainId } = network;
  const unknown = denoms.find((denom) => assetFor(network, denom) === undefined);
  if (unknown !== undefined) return validationError("DENOM_INVALID", `${unknown} is not one of Tab's assets on ${chainId}`);
  const contracts = options.contracts ?? (isMeChainId(chainId) ? TAB_DEPLOYMENTS[chainId] : undefined);
  if (contracts === undefined || !isMeChainId(chainId)) return validationError("CONTRACTS_UNCONFIGURED", `name the tab-book and tab-registry to use on ${chainId}`);
  const connected = options.chain === undefined ? await MeChainClient.connect(config.value) : ok(options.chain);
  if (!connected.ok) return connected;
  const chain = connected.value;

  const book = new TabBook(chain, contracts.book);
  const versions = createBookVersionReader({ read: () => book.capabilities(), ...(options.now === undefined ? {} : { now: options.now }) });
  // None of these needs another's answer. The version is only read ahead, for the first call.
  const [terms, found, funds] = await Promise.all([
    book.config(),
    chain.smartQuery<Registry.ServiceResponse>(contracts.registry, { service: { service_id: serviceId } }),
    chain.getBalance(operator.address, network.feeDenom),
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
  if (service.operator !== operator.address) {
    return fail("AUTHORISATION", "OPERATOR_MISMATCH", `${serviceId} is operated by ${service.operator} and this key is ${operator.address}: the book takes deliveries only from the operator`);
  }
  const refused = denoms.find((denom) => !service.collections.some((collection) => collection.denom === denom));
  if (refused !== undefined) {
    return validationError("DENOM_NOT_ACCEPTED", `${serviceId} takes ${service.collections.map((collection) => collection.denom).join(", ") || "no denom"}, not ${refused}`);
  }
  if (service.paused) logger.warn("the service is paused on tab-registry: nothing can be charged until it is resumed", { serviceId });
  if (funds.ok && funds.value === 0n) logger.warn("the operator holds nothing to pay transaction fees with, so nothing can be recorded unless another account pays them", { operator: operator.address });
  return ok({ chain, chainId, contracts, book, versions, terms: terms.value, operator, asset: (denom) => assetFor(network, denom) as MeAsset, service });
}

export interface ServicePrice {
  readonly tool: string;
  readonly denom: string;
  /** Base units. */
  readonly unitPrice: bigint;
}

/** Every price a service lists. */
export async function readServicePrices(chain: Pick<MeChainClient, "smartQuery">, registry: string, serviceId: string): Promise<Result<readonly ServicePrice[]>> {
  const prices: ServicePrice[] = [];
  let after: Registry.PriceKey | undefined;
  for (;;) {
    const page: Result<Registry.PricesResponse> = await chain.smartQuery<Registry.PricesResponse>(registry, { prices: { service_id: serviceId, limit: 100, ...(after === undefined ? {} : { start_after: after }) } });
    if (!page.ok) return page;
    for (const price of page.value.prices) if (isToolName(price.tool)) prices.push({ tool: price.tool, denom: price.denom, unitPrice: BigInt(price.unit_price) });
    const last = page.value.prices.at(-1);
    if (last === undefined || page.value.prices.length < 100) return ok(prices);
    after = { tool: last.tool, denom: last.denom };
  }
}
