/**
 * The chain reads the gateway makes before it serves, over `@tabai/chain`.
 *
 * Agent liveness, the owner's freeze, authorisations, caps and headroom are
 * read live on every metered call, never cached: a revocation or a freeze must
 * stop the very next call. Only registry prices are cached, briefly, because a
 * price change waits a timelock of minutes and the book refuses a stale price
 * anyway (`price_changed_mid_call`), which also drops the cached entry.
 */

import { bookCapabilities, isNotFound, TabBook, type BookCapabilities, type MeChainClient, type TabBookContractTypes, type TabRegistryContractTypes } from "@tabai/chain";
import { BOOK_VERSION_TTL_MS, createBookVersionReader } from "@trytabai/sdk";
import { ok, type Result } from "@tabai/shared";

type AgentInfo = TabBookContractTypes.AgentInfo;
type AuthorisationInfo = TabBookContractTypes.AuthorisationInfo;
type AuthorisationsResponse = TabBookContractTypes.AuthorisationsResponse;
type HeadroomResponse = TabBookContractTypes.HeadroomResponse;
type OwnerResponse = TabBookContractTypes.OwnerResponse;
type BillingResponse = TabRegistryContractTypes.BillingResponse;

/**
 * The subset of the chain client the gateway reads through; without `rawQuery`
 * the book's version cannot be read and it is taken as one before 0.6.0.
 */
export type GatewayChain = Pick<MeChainClient, "smartQuery"> & Partial<Pick<MeChainClient, "rawQuery">>;

/** How long the book's version is reused: it changes only at a migration, which waits a timelock. */
export const CAPABILITIES_TTL_MS = BOOK_VERSION_TTL_MS;

/** What the book says about a person, for the pre-serve check. */
export interface OwnerState {
  readonly frozen: boolean;
  readonly delinquentTabs: number;
}

export interface GatewayReads {
  /** The book client the claim verifier reads agent keys and delegates through. */
  readonly book: TabBook;
  agent(agent: string): Promise<Result<AgentInfo | null>>;
  owner(did: string): Promise<Result<OwnerState | null>>;
  authorisations(agent: string): Promise<Result<readonly AuthorisationInfo[]>>;
  headroom(did: string, denom: string): Promise<Result<HeadroomResponse>>;
  nonce(agent: string, serviceId: string): Promise<Result<bigint>>;
  /** The registry's unit price, or `null` when the tool is not priced (or the service not registered). */
  price(serviceId: string, tool: string, denom: string): Promise<Result<bigint | null>>;
  /**
   * Whether the registry's last answer marked the service paused. Read from
   * the same cached `billing` answer as the price; the book refuses deliveries
   * of a paused service (`service_paused`), so the gateway refuses to serve it.
   */
  isPaused(serviceId: string): boolean;
  /**
   * The operator the registry's last answer named for the service, read from
   * the same cached `billing` answer as the price; `undefined` until a price
   * was read or when the service is not registered. The book fails a whole
   * `record_deliveries` whose sender is not every item's operator, so the
   * gateway refuses to serve a service registered under another key.
   */
  operatorOf(serviceId: string): string | undefined;
  /** Drops cached prices of a service, after the book refused one. */
  invalidatePrices(serviceId: string): void;
  /** Everything the registry says about one service, for the startup check. */
  billing(serviceId: string, denom: string, tools: readonly string[]): Promise<Result<BillingResponse>>;
  /** What the book does at its version, read from its cw2 record and reused for {@link CAPABILITIES_TTL_MS}. */
  capabilities(): Promise<Result<BookCapabilities>>;
  /**
   * The book's version read again (at most once every 10 s): for when a
   * caller sent what the cached version does not take, which is what a
   * migration that just applied looks like from here.
   */
  recheckCapabilities(): Promise<Result<BookCapabilities>>;
}

export interface GatewayReadsOptions {
  readonly chain: GatewayChain;
  readonly book: string;
  readonly registry: string;
  /** How long a registry price is reused. Default 15 s. */
  readonly priceTtlMs?: number;
  readonly now?: () => number;
}

export function createGatewayReads(options: GatewayReadsOptions): GatewayReads {
  const { chain } = options;
  const book = new TabBook(chain as MeChainClient, options.book);
  const ttl = options.priceTtlMs ?? 15_000;
  const now = options.now ?? Date.now;
  const prices = new Map<string, { readonly price: bigint | null; readonly at: number }>();
  const paused = new Map<string, boolean>();
  const operators = new Map<string, string>();
  // Without `rawQuery` the version cannot be read: taken as a book before 0.6.0, which takes no bound claims.
  const versions =
    typeof chain.rawQuery === "function"
      ? createBookVersionReader({ chain, book: options.book, now })
      : { capabilities: async () => ok(bookCapabilities("0.0.0")), reread: async () => ok(bookCapabilities("0.0.0")) };

  const billing = (serviceId: string, denom: string, tools: readonly string[]) =>
    chain.smartQuery<BillingResponse>(options.registry, { billing: { service_id: serviceId, denom, tools: [...tools] } });

  return {
    book,
    agent: (agent) => book.agent(agent),
    async owner(did) {
      const answer = await chain.smartQuery<OwnerResponse>(options.book, { owner: { did } });
      if (!answer.ok) return isNotFound(answer.error) ? ok(null) : answer;
      return ok({ frozen: answer.value.owner.frozen, delinquentTabs: answer.value.owner.delinquent_tabs });
    },
    async authorisations(agent) {
      const all: AuthorisationInfo[] = [];
      let startAfter: { service_id: string; denom: string } | undefined;
      for (let page = 0; page < 10; page += 1) {
        const answer = await chain.smartQuery<AuthorisationsResponse>(options.book, {
          authorisations: { agent, limit: 100, ...(startAfter === undefined ? {} : { start_after: startAfter }) },
        });
        if (!answer.ok) return answer;
        all.push(...answer.value.authorisations);
        const last = answer.value.authorisations.at(-1);
        if (answer.value.authorisations.length < 100 || last === undefined) break;
        startAfter = { service_id: last.service_id, denom: last.denom };
      }
      return ok(all);
    },
    headroom: (did, denom) => book.headroom(did, denom),
    nonce: (agent, serviceId) => book.nonce(agent, serviceId),
    async price(serviceId, tool, denom) {
      const key = `${serviceId} ${tool} ${denom}`;
      const cached = prices.get(key);
      if (cached !== undefined && now() - cached.at < ttl) return ok(cached.price);
      const answer = await billing(serviceId, denom, [tool]);
      if (!answer.ok) return answer;
      const service = answer.value.service;
      paused.set(serviceId, service !== null && service !== undefined && service.paused === true);
      if (service === null || service === undefined) operators.delete(serviceId);
      else operators.set(serviceId, service.operator);
      const listed = service === null || service === undefined ? undefined : answer.value.prices.find((p) => p.tool === tool)?.unit_price;
      const price = listed === undefined || listed === null ? null : BigInt(listed);
      prices.set(key, { price, at: now() });
      return ok(price);
    },
    isPaused: (serviceId) => paused.get(serviceId) === true,
    operatorOf: (serviceId) => operators.get(serviceId),
    invalidatePrices(serviceId) {
      for (const key of prices.keys()) if (key.startsWith(`${serviceId} `)) prices.delete(key);
      paused.delete(serviceId);
      operators.delete(serviceId);
    },
    billing,
    capabilities: () => versions.capabilities(),
    recheckCapabilities: () => versions.reread(),
  };
}
