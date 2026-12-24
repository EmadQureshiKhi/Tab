/**
 * The four Tab tools, as functions, over `@tabai/chain`.
 *
 * The MCP protocol wiring lives next door in `server.ts`. This file is the
 * behaviour, separate so the tools run without a transport: the tests call
 * them directly over `@tabai/chain/testing`'s stand-in for the contracts and
 * validate every output against its declared schema.
 *
 * - `tab_discover` reads tab-registry (services, prices) and tab-bond (each
 *   service's Bond) and joins the endpoint directory, since the chain records
 *   no URL.
 * - `tab_call` calls a service's tool through its gateway with the Agent's
 *   signed claim; a `402` comes back as `LIMIT_EXCEEDED` with both figures, or,
 *   when a prepay ceiling is configured and the service offered it, is prepaid
 *   once.
 * - `tab_status` reads the person behind the Agent live: tab-book's owner,
 *   agent, authorisations, tabs, headroom, disputes and settlement history, and
 *   the owner's ME ID (status, KYC level, region, tier).
 * - `tab_settle` pays a tab from the Agent's own key when it holds enough, or
 *   hands the owner a link to the web app's settle screen, which explains the
 *   payment before the owner signs.
 *
 * There is no fifth tool. An agent cannot dispute, approve a round, add an
 * agent or touch the owner's key through this server.
 *
 * ## Nothing here throws, including into the transport
 *
 * Every entry point returns a value that validates against the tool's declared
 * output schema on every path. A failure is `error: { category, code, message }`
 * in the payload, with `ok: false` beside it for `tab_call` and `tab_settle`.
 */

import type { Result, TabError } from "@tabai/shared";
import { ok } from "@tabai/shared";
import { bookTakesRequestHashes, createMeClaimSigner, registryClaimTerms, timeNonces, type RequestHashCheck } from "../me/claims.js";
import { createMePrepayPayer } from "../me/prepay.js";
import { createMeStrategy } from "../me/strategy.js";
import { isNotFound, readMeId, TabBook, tierOf, type MeChainClient, type MeSigningClient, type TabBookContractTypes, type TabRegistryContractTypes, type TabBondContractTypes } from "@tabai/chain";

import { fail, notFoundError, tabError } from "../errors.js";
import { createTab402Client, type Tab402Fetch, type Tab402Response } from "../http/client-402.js";
import { TAB_HEADER } from "../http/headers.js";
import type { MeteringClaimSigner } from "../http/claim.js";
import { defaultLogger, type Logger } from "../logger.js";
import type { ServiceHeaderRequest } from "../payments/config.js";
import { loadTabConfig } from "../payments/config.js";
import { moduleStrategyRegistry, type StrategyRegistry } from "../payments/registry.js";
import { settlementUnavailable, type AssetRef, type PaymentStrategy, type SettleRequest } from "../payments/strategy.js";
import type { PaymentRequirements, PrepayPayer } from "../x402/wire.js";
import { assetStringOf, formatAsset, parseAsset } from "./assets.js";
import { createChainContext, type ChainContext, type McpChain, type McpSigning } from "./chain-context.js";
import { createServiceDirectory, type DirectoryEntry, type DirectoryFetch } from "./directory.js";
import { creditAdvice } from "../credit-advice.js";
import { agentServicesFix, atCapMessage, authoriseFix, readStatedFix, serviceAllowed, serviceNotAllowedMessage } from "./authorise.js";
import { judgeCall, type CallCheck } from "./check.js";
import { createBookVersionReader, type BookVersionReader } from "../me/book-version.js";
import { applyJsonDefaults, validateJsonValue } from "./json-schema.js";
import { asBoolean, asRecord, asDigitsOrNull, asString, field, isRecord } from "./json.js";
import { tabToolByName } from "./schemas.js";
import type { TabMcpSettings } from "./settings.js";
import { decideAutoSettle, type AutoSettleReason } from "../payments/auto-settle.js";

type ServiceInfo = TabRegistryContractTypes.ServiceInfo;
type ServicesResponse = TabRegistryContractTypes.ServicesResponse;
type PricesResponse = TabRegistryContractTypes.PricesResponse;
type LedgerResponse = TabBondContractTypes.LedgerResponse;
type OwnerResponse = TabBookContractTypes.OwnerResponse;
type TabsResponse = TabBookContractTypes.TabsResponse;
type AuthorisationsResponse = TabBookContractTypes.AuthorisationsResponse;
type DisputesResponse = TabBookContractTypes.DisputesResponse;
type HistoryResponse = TabBookContractTypes.HistoryResponse;

// ---------------------------------------------------------------- output types

/** The error block every output can carry. */
export interface TabToolError {
  readonly category: TabError["category"];
  readonly code: string;
  readonly message: string;
  readonly retryable: boolean;
  readonly requiredBaseUnits?: string;
  readonly headroomBaseUnits?: string;
  /** The exact command that fixes this refusal, when one does. */
  readonly fix?: string;
}

export interface DiscoveredTool {
  readonly tool: string;
  readonly asset: string;
  readonly priceBaseUnits: string;
  readonly description: string | null;
}

export interface DiscoveredBond {
  readonly asset: string;
  readonly depositedBaseUnits: string;
  readonly freeBaseUnits: string;
}

export interface DiscoveredService {
  readonly serviceId: string;
  readonly name: string | null;
  readonly description: string | null;
  readonly endpoint: string | null;
  readonly operator: string | null;
  readonly ownerDid: string | null;
  readonly tier: "permissionless" | "curated";
  readonly settlementWindowSecs: number;
  readonly disputeWindowSecs: number;
  readonly tools: readonly DiscoveredTool[];
  readonly bonds: readonly DiscoveredBond[];
}

export interface TabDiscoverOutput {
  readonly height?: number | null;
  readonly services: readonly DiscoveredService[];
  readonly error?: TabToolError;
}

/** The prepay receipt a call carries when it was paid up front instead of on credit. */
export interface TabCallPrepayBlock {
  readonly txHash: string;
  readonly network: string;
  readonly amountBaseUnits: string;
  readonly asset: string;
  readonly payTo: string;
  readonly ref: string;
}

export interface TabCallOutput {
  readonly ok: boolean;
  readonly result?: unknown;
  readonly charge?: { readonly amountBaseUnits: string; readonly asset: string; readonly tool: string };
  readonly tab?: { readonly openAmountBaseUnits: string; readonly headroomBaseUnits: string; readonly asset: string };
  readonly prepay?: TabCallPrepayBlock;
  /** The settlement this call sent on its own, when auto-settle is on and it fired. */
  readonly autoSettle?: TabSettleOutput & { readonly reason: AutoSettleReason };
  readonly error?: TabToolError;
}

export interface TabStatusPerson {
  readonly did: string;
  readonly main: string;
  readonly meId: "active" | "inactive" | "none" | "unreadable";
  readonly kycLevel: number | null;
  readonly region: string | null;
  readonly tier: "refused" | "verified" | "credit" | "unknown";
  readonly frozen: boolean;
  readonly delinquentTabs: number;
}

export interface TabStatusAgent {
  readonly address: string;
  readonly label: string | null;
  readonly expiry: number;
  readonly revoked: boolean;
  readonly caps: readonly { readonly asset: string; readonly maxBaseUnits: string; readonly spentBaseUnits: string }[];
  /** The services the owner lets this Agent use (tab-book 0.6.0 on); `null`: any. */
  readonly services: readonly string[] | null;
  readonly authorisations: readonly {
    readonly serviceId: string;
    readonly asset: string;
    readonly maxBaseUnits: string;
    readonly spentBaseUnits: string;
    readonly expiry: number;
  }[];
}

export interface TabStatusOutput {
  readonly agent: string | null;
  /** tab-book's cw2 version, or `null` when it could not be read. */
  readonly bookVersion?: string | null;
  readonly did: string | null;
  readonly height: number | null;
  readonly person: TabStatusPerson | null;
  readonly agentInfo: TabStatusAgent | null;
  readonly perAsset: readonly {
    readonly asset: string;
    readonly creditLimitBaseUnits: string;
    readonly openAmountBaseUnits: string;
    readonly headroomBaseUnits: string;
    readonly delinquent: boolean;
    readonly tabs: readonly {
      readonly serviceId: string;
      readonly openBaseUnits: string;
      readonly prepaidBaseUnits: string;
      readonly lastSeq: number;
      readonly settledSeq: number;
      readonly delinquentSeq: number | null;
    }[];
  }[];
  readonly openDisputes: number;
  readonly disputes: readonly {
    readonly serviceId: string;
    readonly asset: string;
    readonly seq: number;
    readonly amountBaseUnits: string;
    readonly status: string;
    readonly deadline: number;
  }[];
  readonly settlements: readonly {
    readonly serviceId: string;
    readonly asset: string;
    readonly amountBaseUnits: string;
    readonly onTime: boolean;
    readonly settledAt: number;
  }[];
  /** With `serviceId`: whether a call to it would be served now, and why not. */
  readonly check?: CallCheck;
  readonly error?: TabToolError;
}

export interface TabSettleOutput {
  readonly ok: boolean;
  readonly outcome: "settled" | "dry_run" | "owner_link" | null;
  readonly dryRun: boolean;
  readonly txHash?: string | null;
  readonly chainId?: string | null;
  readonly amountBaseUnits: string;
  readonly dueBaseUnits?: string | null;
  readonly strategyId?: string | null;
  /** The address the money comes from: the agent's own on its key, `null` when a named strategy pays. */
  readonly payer?: string | null;
  readonly note?: string | null;
  readonly settledThroughSeq?: string | null;
  readonly settleLink?: string | null;
  readonly error?: TabToolError;
}

// ---------------------------------------------------------------- the toolset

export interface TabToolsetOptions {
  readonly settings: TabMcpSettings;
  /** A ready chain client (a test hands in the contracts' stand-in). Connected from settings when absent. */
  readonly chain?: McpChain;
  /** Builds the Agent's signing client over its key; a test hands in the stand-in's signer. */
  readonly signingFor?: (key: import("@tabai/chain").MeKey, chain: McpChain, feeGranter: string | undefined) => McpSigning;
  /** The `fetch` `tab_call` sends Service requests with. Defaults to the host's. */
  readonly fetchImpl?: Tab402Fetch<Tab402Response>;
  /** The `fetch` an http(s) service directory is read with. Defaults to the host's. */
  readonly directoryFetch?: DirectoryFetch;
  /** Where `tab_settle` resolves a named strategy. Filled from `tab.config` on first use when absent. */
  readonly strategies?: StrategyRegistry;
  /** The directory a relative `TAB_CONFIG` path resolves against when the deferred `tab.config` load runs. Defaults to the working directory. */
  readonly cwd?: string;
  readonly logger?: Logger;
  readonly now?: () => number;
}

/** The four tools, plus a dispatcher the MCP server calls by name. */
export interface TabToolset {
  discover(input: unknown): Promise<TabDiscoverOutput>;
  call(input: unknown): Promise<TabCallOutput>;
  status(input: unknown): Promise<TabStatusOutput>;
  settle(input: unknown): Promise<TabSettleOutput>;
  /** Dispatches by MCP tool name. `NOT_FOUND` for a name this package does not declare. */
  invoke(name: string, input: unknown): Promise<Result<unknown>>;
  /** The chain behind the tools, for `tab doctor`. */
  readonly context: ChainContext;
}

const errorOf = (error: TabError): TabToolError => {
  const details = asRecord(error.details);
  const required = asDigitsOrNull(details["requiredBaseUnits"]);
  const headroom = asDigitsOrNull(details["headroomBaseUnits"]);
  return {
    category: error.category,
    code: error.code,
    message: error.message,
    retryable: error.retryable,
    ...(required === null ? {} : { requiredBaseUnits: required }),
    ...(headroom === null ? {} : { headroomBaseUnits: headroom }),
  };
};

/** Validates a tool input against the schema that was published for it. */
function readInput<T>(toolName: string, raw: unknown): Result<T> {
  const declaration = tabToolByName(toolName);
  if (declaration === undefined) {
    return notFoundError("TOOL_UNKNOWN", `\`${toolName}\` is not a tool this server declares`, { details: { tool: toolName } });
  }
  const supplied = raw === undefined || raw === null ? {} : raw;
  return validateJsonValue<T>(declaration.inputSchema, applyJsonDefaults(declaration.inputSchema, supplied), `${toolName} input`, "INPUT_INVALID");
}

const SAFE = BigInt(Number.MAX_SAFE_INTEGER);

export function createTabToolset(options: TabToolsetOptions): TabToolset {
  const settings = options.settings;
  const logger = options.logger ?? defaultLogger;
  const now = options.now ?? (() => Date.now());
  const chainId = settings.network.chainId;
  const defaultDenom = settings.network.assets[0]?.denom ?? "umec";
  const context = createChainContext({
    settings,
    ...(options.chain === undefined ? {} : { chain: options.chain }),
    ...(options.signingFor === undefined ? {} : { signingFor: options.signingFor }),
  });
  const directory = createServiceDirectory({
    configured: settings.services,
    source: settings.serviceDirectory,
    ...(options.directoryFetch === undefined ? {} : { fetchImpl: options.directoryFetch }),
  });

  /**
   * The strategy registry, filled from the config file the operator named at
   * start, when one was. A strategy id is the model's to choose, so it only
   * ever picks among registered strategies; it never causes a file to load.
   */
  let loading: Promise<StrategyRegistry> | undefined;
  const strategiesFor = (): Promise<StrategyRegistry> => {
    if (options.strategies !== undefined) return Promise.resolve(options.strategies);
    loading ??= (async () => {
      const registry = moduleStrategyRegistry(logger);
      if (registry.list().length > 0 || settings.configPath === undefined) return registry;
      const loaded = await loadTabConfig({ ...(options.cwd === undefined ? {} : { cwd: options.cwd }), configPath: settings.configPath, registry, logger });
      if (!loaded.ok) logger.warn("tab.config could not be loaded, so no named strategy is registered", { code: loaded.error.code });
      return registry;
    })();
    return loading;
  };

  // ------------------------------------------------------------- signing, built once

  let claimSigner: Promise<Result<MeteringClaimSigner | undefined>> | undefined;
  /** Whether the book takes bound claims, once the Agent's own signer is built. */
  let bindCheck: RequestHashCheck | undefined;
  /** The configured claim signer, or one over the Agent's key, built once so its nonces keep rising. */
  const claimSignerOf = (): Promise<Result<MeteringClaimSigner | undefined>> => {
    claimSigner ??= (async (): Promise<Result<MeteringClaimSigner | undefined>> => {
      if (settings.claimSigner !== undefined) {
        try {
          return ok((await settings.claimSigner()) ?? undefined);
        } catch (error) {
          return fail("UPSTREAM", "CLAIM_SIGNER_FAILED", `the claim signer factory failed: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
      const key = await context.key();
      if (!key.ok) return key;
      if (key.value === undefined) return ok(undefined);
      const chain = await context.chain();
      if (!chain.ok) return chain;
      const book = context.contract("book");
      if (!book.ok) return book;
      const registry = context.contract("registry");
      if (!registry.ok) return registry;
      // Bound to the request only while the book's version takes it (0.6.0 on), read from the chain.
      bindCheck = bookTakesRequestHashes(chain.value as MeChainClient, book.value, { now });
      return ok(
        createMeClaimSigner({
          key: key.value,
          chainId,
          book: book.value,
          terms: registryClaimTerms({ chain: chain.value, registry: registry.value, defaultDenom, ttlMs: 15_000 }),
          nonces: timeNonces({ book: new TabBook(chain.value as MeChainClient, book.value), now }),
          bindRequests: bindCheck,
          now,
        }),
      );
    })().then((result) => {
      if (!result.ok) claimSigner = undefined;
      return result;
    });
    return claimSigner;
  };

  /** The configured prepay payer, or one over the Agent's key when a prepay ceiling is set. */
  const prepayPayerOf = async (): Promise<PrepayPayer | undefined> => {
    if (settings.prepay !== undefined) return safeFactory(settings.prepay, "prepay", logger);
    if (settings.prepayMax === undefined || settings.agentKey === undefined) return undefined;
    const signing = await context.signing();
    const book = await context.book();
    if (!signing.ok || !book.ok) {
      logger.warn("prepaying is configured but the agent cannot sign; the 402 stands", { code: !signing.ok ? signing.error.code : !book.ok ? book.error.code : "" });
      return undefined;
    }
    return createMePrepayPayer({ signing: signing.value as MeSigningClient, book: book.value, maxAmount: { [defaultDenom]: settings.prepayMax } });
  };

  // ------------------------------------------------------------- tab_discover

  const discover = async (raw: unknown): Promise<TabDiscoverOutput> => {
    const input = readInput<{ asset?: string; search?: string; limit: number }>("tab_discover", raw);
    if (!input.ok) return { services: [], error: errorOf(input.error) };
    let wanted: AssetRef | undefined;
    if (input.value.asset !== undefined) {
      const parsed = parseAsset(input.value.asset);
      if (!parsed.ok) return { services: [], error: errorOf(parsed.error) };
      wanted = parsed.value;
    }
    const registry = context.contract("registry");
    if (!registry.ok) return { services: [], error: errorOf(registry.error) };
    const chain = await context.chain();
    if (!chain.ok) return { services: [], error: errorOf(chain.error) };
    const listed = await directory.entries();
    const entries = listed.ok ? listed.value : new Map<string, DirectoryEntry>();
    if (!listed.ok) logger.warn("the service directory could not be read; endpoints are reported as null", { code: listed.error.code });

    const services: ServiceInfo[] = [];
    let startAfter: string | undefined;
    for (let page = 0; page < 10; page += 1) {
      const answer = await chain.value.smartQuery<ServicesResponse>(registry.value, {
        services: { limit: 100, ...(startAfter === undefined ? {} : { start_after: startAfter }) },
      });
      if (!answer.ok) return { services: [], error: errorOf(answer.error) };
      services.push(...answer.value.services);
      startAfter = answer.value.services.at(-1)?.service_id;
      if (answer.value.services.length < 100) break;
    }
    const height = await chain.value.getHeight();

    const needle = input.value.search?.toLowerCase();
    const found: DiscoveredService[] = [];
    for (const service of services) {
      const entry = entries.get(service.service_id);
      if (needle !== undefined && !`${service.service_id} ${entry?.name ?? ""} ${entry?.description ?? ""}`.toLowerCase().includes(needle)) continue;
      const prices = await chain.value.smartQuery<PricesResponse>(registry.value, { prices: { service_id: service.service_id, limit: 100 } });
      if (!prices.ok) return { services: [], error: errorOf(prices.error) };
      const tools: DiscoveredTool[] = prices.value.prices.map((price) => ({
        tool: price.tool,
        asset: formatAsset(chainId, price.denom),
        priceBaseUnits: price.unit_price,
        description: entry?.tools?.[price.tool] ?? null,
      }));
      if (wanted !== undefined && !tools.some((tool) => tool.asset === assetStringOf(wanted))) continue;
      const bonds: DiscoveredBond[] = [];
      const bond = context.contract("bond");
      if (bond.ok) {
        const ledger = await chain.value.smartQuery<LedgerResponse>(bond.value, { ledger: { service_id: service.service_id } });
        if (ledger.ok) {
          for (const position of ledger.value.positions) {
            bonds.push({ asset: formatAsset(chainId, position.denom), depositedBaseUnits: position.staked, freeBaseUnits: position.free });
          }
        } else {
          logger.warn("a service's Bond could not be read", { service: service.service_id, code: ledger.error.code });
        }
      }
      found.push({
        serviceId: service.service_id,
        name: entry?.name ?? null,
        description: entry?.description ?? null,
        endpoint: entry?.endpoint ?? null,
        operator: service.operator,
        ownerDid: service.owner_did,
        tier: service.tier,
        settlementWindowSecs: service.settlement_window_secs,
        disputeWindowSecs: service.dispute_window_secs,
        tools,
        bonds,
      });
      if (found.length >= input.value.limit) break;
    }
    return { height: height.ok ? height.value : null, services: found };
  };

  // ---------------------------------------------------------------- tab_call

  /**
   * `tab_call`, with auto-settle around it. With a policy, a call that left the
   * open amount at or past the threshold is followed by a settlement of the tab,
   * and a call the credit limit refused is settled for and made once more if
   * the settlement actually paid; a second refusal is returned as it is. One
   * tool call settles at most once: the repeat is never settled for again.
   */
  const call = async (raw: unknown, retried = false): Promise<TabCallOutput> => {
    const out = await callOnce(raw);
    const policy = settings.autoSettle;
    if (retried || policy === undefined || out.tab === undefined) return out;
    const declined = !out.ok && out.error?.code === "LIMIT_EXCEEDED";
    if (!out.ok && !declined) return out;
    const decision = decideAutoSettle(policy, { openAmount: BigInt(out.tab.openAmountBaseUnits), declined });
    if (!decision.settle) return out;
    const serviceId = typeof (raw as { serviceId?: unknown } | null)?.serviceId === "string" ? (raw as { serviceId: string }).serviceId : "";
    const settled = await settle({ serviceId, asset: out.tab.asset, mode: "agent" });
    const autoSettle = { reason: decision.reason, ...settled };
    if (declined && settled.outcome === "settled" && !retried) return { ...(await call(raw, true)), autoSettle };
    return { ...out, autoSettle };
  };

  /**
   * Calls to one service go out one at a time: each signs a nonce above the
   * last, and a gateway refuses a nonce below one it already accepted, so two
   * overlapping calls could otherwise refuse each other.
   */
  const lanes = new Map<string, Promise<unknown>>();
  const callOnce = async (raw: unknown): Promise<TabCallOutput> => {
    const lane = typeof (raw as { serviceId?: unknown } | null)?.serviceId === "string" ? (raw as { serviceId: string }).serviceId : "";
    const previous = lanes.get(lane) ?? Promise.resolve();
    const run = previous.then(
      () => callUnordered(raw),
      () => callUnordered(raw),
    );
    const settled = run.catch(() => undefined);
    lanes.set(lane, settled);
    void settled.then(() => {
      if (lanes.get(lane) === settled) lanes.delete(lane);
    });
    return run;
  };

  /** The refusals a `tab authorise` line fixes, unless the owner's services list leaves the service out. */
  const AUTHORISATION_CODES = new Set(["AUTHORISATION_MISSING", "AUTHORISATION_EXPIRED", "AUTHORISATION_EXCEEDED", "SERVICE_NOT_ALLOWED"]);

  /**
   * Adds to an authorisation refusal the exact `tab authorise` line that fixes
   * it: this service, this denom, up to the owner's cap on the agent. When the
   * authorisation already stands at the cap, no agent command helps: the owner
   * must raise the cap, and the message says so. A Tab server says all this in
   * its refusal; what it did not say is read from the book here.
   */
  const withAuthoriseFix = async (output: TabCallOutput, agent: string, serviceId: string, denom: string): Promise<TabCallOutput> => {
    const refused = output.error;
    if (output.ok || refused === undefined || !AUTHORISATION_CODES.has(refused.code)) return output;
    if (refused.message.includes("only the owner can raise it")) return output;
    const stated = readStatedFix(refused.message, serviceId, denom);
    const error = { ...refused, message: stated.message };
    const withFix = (fix: string): TabCallOutput => ({ ...output, error: { ...error, message: `${error.message}. Fix: run \`${fix}\` with this agent's key, then call again`, fix } });
    if (stated.fix !== undefined) return withFix(stated.fix);
    let cap: bigint | undefined;
    const book = await context.book();
    if (book.ok) {
      const info = await book.value.agent(agent);
      // The owner listed this agent's services and left this one out: no agent command helps.
      if (info.ok && info.value !== null && !serviceAllowed(info.value, serviceId)) {
        const listed = info.value.services ?? [];
        const fix = agentServicesFix(agent, listed, serviceId);
        return { ...output, error: { ...error, code: "SERVICE_NOT_ALLOWED", message: serviceNotAllowedMessage(agent, listed, serviceId), fix } };
      }
      if (error.code === "SERVICE_NOT_ALLOWED") return output;
      const entry = info.ok && info.value !== null ? info.value.caps.find((c) => c.denom === denom) : undefined;
      if (entry !== undefined) cap = BigInt(entry.max_spend);
      const chain = error.code === "AUTHORISATION_EXCEEDED" && cap !== undefined ? await context.chain() : undefined;
      if (chain !== undefined && cap !== undefined) {
        if (chain.ok) {
          const listed = await chain.value.smartQuery<AuthorisationsResponse>(book.value.address, { authorisations: { agent, limit: 100 } });
          const current = listed.ok ? listed.value.authorisations.find((a) => a.service_id === serviceId && a.denom === denom) : undefined;
          if (current !== undefined && BigInt(current.max) >= cap) {
            return { ...output, error: { ...error, message: `${error.message}. ${atCapMessage(cap, denom)}` } };
          }
        }
      }
    }
    return withFix(authoriseFix(serviceId, denom, cap ?? "<base units up to the owner's cap>"));
  };

  /**
   * Services that refused a claim bound to its request, until when (ms): their
   * claims go out plain meanwhile. A service on code from before bound claims
   * answers a bad signature, and one recording on tab-book 0.5.0 answers
   * `REQUEST_HASH_UNSUPPORTED` (or `BOOK_VERSION_UNREADABLE` while it cannot
   * read the book's version); a plain claim is what all of them take, and
   * tab-book 0.6.0 takes it too.
   */
  const plainUntil = new Map<string, number>();
  /** How long a service that refused a bound claim gets plain ones. */
  const PLAIN_FOR_MS = 600_000;
  const BINDING_REFUSALS = new Set(["REQUEST_HASH_UNSUPPORTED", "CLAIM_SIGNATURE_INVALID", "BOOK_VERSION_UNREADABLE"]);

  /**
   * `tab_call` once, and once more with a plain claim when the service refused
   * the bound one: a service may run code or a book client that cannot take
   * bound claims even while the book does, and a plain claim is what every
   * version takes, so a call never fails for binding alone. On
   * `REQUEST_HASH_UNSUPPORTED` the book's version is also read again (at most
   * once every 10 s), so the agent's own cached read follows the chain.
   */
  const callBound = async (raw: unknown): Promise<TabCallOutput> => {
    const serviceId = typeof (raw as { serviceId?: unknown } | null)?.serviceId === "string" ? (raw as { serviceId: string }).serviceId : "";
    const plain = (plainUntil.get(serviceId) ?? 0) > now();
    const first = await callAndMeter(raw, plain ? false : undefined);
    const code = first.output.error?.code;
    if (!first.bound || first.output.ok || code === undefined || !BINDING_REFUSALS.has(code)) return first.output;
    if (code === "REQUEST_HASH_UNSUPPORTED") await bindCheck?.reread();
    logger.warn("the service refused a claim bound to its request; calling it again with a plain claim", { serviceId, code });
    const second = (await callAndMeter(raw, false)).output;
    // Remembered only when the plain claim fared better: a wrong key fails both ways.
    if (second.ok || second.error?.code !== code) plainUntil.set(serviceId, now() + PLAIN_FOR_MS);
    return second;
  };

  const callUnordered = async (raw: unknown): Promise<TabCallOutput> => {
    const output = await callBound(raw);
    if (output.ok || output.error === undefined || !AUTHORISATION_CODES.has(output.error.code)) return output;
    const input = raw as { serviceId?: unknown; asset?: unknown };
    const agent = await context.agent();
    if (!agent.ok || agent.value === undefined || typeof input.serviceId !== "string") return output;
    const asset = typeof input.asset === "string" ? parseAsset(input.asset) : undefined;
    return withAuthoriseFix(output, agent.value, input.serviceId, asset?.ok === true ? asset.value.denom : defaultDenom);
  };

  /** An offer is paid only for the service and tool this agent called, at no more than the price the registry lists. */
  const offerCheck =
    (serviceId: string, tool: string) =>
    async (offer: PaymentRequirements): Promise<Result<void>> => {
      const refuse = (message: string) => ({ ok: false as const, error: tabError("AUTHORISATION", "PREPAY_OFFER_REFUSED", `${message}; nothing was paid`) });
      if (offer.extra.service_id !== serviceId) return refuse(`the offer pays ${offer.extra.service_id}, and the call was to ${serviceId}`);
      const chain = await context.chain();
      if (!chain.ok) return chain;
      const registry = context.contract("registry");
      if (!registry.ok) return registry;
      const listed = await chain.value.smartQuery<{ unit_price?: string | null }>(registry.value, { price: { service_id: serviceId, tool, denom: offer.asset } });
      if (!listed.ok) return listed;
      const unitPrice = listed.value.unit_price ?? undefined;
      if (unitPrice === undefined) return refuse(`the registry lists no price for ${tool} in ${offer.asset}`);
      const price = BigInt(unitPrice);
      if (BigInt(offer.amount) > price) return refuse(`the offer asks ${offer.amount} ${offer.asset} and the registry lists ${tool} at ${price.toString(10)}`);
      return ok(undefined);
    };

  /** One call; `bound` says whether its claim was bound to the request. `bindRequest: false` asks for a plain claim. */
  const callAndMeter = async (raw: unknown, bindRequest?: false): Promise<{ readonly output: TabCallOutput; readonly bound: boolean }> => {
    let bound = false;
    const output = await callAndMeterOnce(raw, bindRequest, (headers) => {
      bound = headers[TAB_HEADER.claimRequestHash] !== undefined;
    });
    return { output, bound };
  };

  const callAndMeterOnce = async (
    raw: unknown,
    bindRequest: false | undefined,
    onClaim: (headers: Readonly<Record<string, string>>) => void,
  ): Promise<TabCallOutput> => {
    const input = readInput<{ serviceId: string; tool: string; asset?: string; arguments?: Record<string, unknown>; timeoutMs: number }>("tab_call", raw);
    if (!input.ok) return { ok: false, error: errorOf(input.error) };
    const agentResult = await context.agent();
    if (!agentResult.ok) return { ok: false, error: errorOf(agentResult.error) };
    if (agentResult.value === undefined) return { ok: false, error: errorOf(agentUnconfigured()) };
    const agent = agentResult.value;

    const serviceId = input.value.serviceId;
    const listed = await directory.entries();
    if (!listed.ok) return { ok: false, error: errorOf(listed.error) };
    const entry = listed.value.get(serviceId);
    if (entry === undefined) {
      return {
        ok: false,
        error: errorOf(
          tabError("NOT_FOUND", "SERVICE_ENDPOINT_UNKNOWN", `no endpoint is listed for service ${serviceId}; the chain records no URL, so point TAB_SERVICE_DIRECTORY at the service's gateway directory or add it to tab.config`, {
            details: { serviceId, listed: [...listed.value.keys()].join(", ") },
          }),
        ),
      };
    }

    let asset: AssetRef | undefined;
    if (input.value.asset !== undefined) {
      const parsed = parseAsset(input.value.asset);
      if (!parsed.ok) return { ok: false, error: errorOf(parsed.error) };
      asset = parsed.value;
    }

    const signer = await claimSignerOf();
    if (!signer.ok) return { ok: false, error: errorOf(signer.error) };
    const prepayPayer = await prepayPayerOf();
    const url = `${entry.endpoint.replace(/\/+$/, "")}/meter/${encodeURIComponent(input.value.tool)}`;
    // The body is fixed before signing: a claim bound to its request hashes these exact bytes.
    const requestBody = JSON.stringify(input.value.arguments ?? {});
    const signClaim = () =>
      claimHeaders(signer.value, {
        agent,
        serviceId,
        tool: input.value.tool,
        units: 1,
        ...(asset === undefined ? {} : { denom: asset.denom }),
        method: "POST",
        url,
        body: requestBody,
        ...(bindRequest === false ? { bindRequest } : {}),
      });
    const client = createTab402Client({
      baseUrl: entry.endpoint,
      agent,
      // A prepaid call proves who asks with a claim of its own: the first one is used up by the 402.
      renewHeaders: signClaim,
      // The credit decision is the Service's, and this tool reports it rather than
      // arguing with it: a repeat would only meet the same refusal.
      maxRetries: 0,
      logger,
      now,
      ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
      ...(settings.strategyId === undefined ? {} : { strategyId: settings.strategyId }),
      ...(prepayPayer === undefined ? {} : { prepay: { payer: prepayPayer, check: offerCheck(serviceId, input.value.tool), network: settings.network.x402Network, ...(asset === undefined ? {} : { denom: asset.denom }) } }),
    });

    const request: ServiceHeaderRequest = { method: "POST", url, tool: input.value.tool, agent, serviceId };
    const supplied = await serviceHeaders(entry, request);
    if (!supplied.ok) return { ok: false, error: errorOf(supplied.error) };
    const claim = await signClaim();
    if (!claim.ok) return { ok: false, error: errorOf(claim.error) };
    onClaim(claim.value);

    const response = await client.fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...supplied.value, ...claim.value },
      body: requestBody,
      signal: timeoutSignal(input.value.timeoutMs),
    });

    const charge = client.charges().at(-1);
    const payment = client.payments().at(-1);
    const prepayBlock: TabCallPrepayBlock | undefined =
      payment === undefined
        ? undefined
        : {
            txHash: payment.txHash,
            network: payment.network,
            amountBaseUnits: payment.amount.toString(10),
            asset: formatAsset(chainId, payment.denom),
            payTo: payment.payTo,
            ref: payment.ref,
          };
    const chargeBlock = charge === undefined ? undefined : { amountBaseUnits: charge.amount.toString(10), asset: formatAsset(charge.asset.chainId, charge.asset.denom), tool: charge.tool };
    const tabBlock =
      charge === undefined
        ? undefined
        : { openAmountBaseUnits: charge.openAmount.toString(10), headroomBaseUnits: charge.headroom.toString(10), asset: formatAsset(charge.asset.chainId, charge.asset.denom) };

    if (!response.ok) {
      if (charge !== undefined && charge.outcome === "declined" && response.error.code === "LIMIT_EXCEEDED") {
        return {
          ok: false,
          ...(chargeBlock === undefined ? {} : { charge: chargeBlock }),
          ...(tabBlock === undefined ? {} : { tab: tabBlock }),
          error: {
            category: "LIMIT",
            code: "LIMIT_EXCEEDED",
            message: `this call needs ${charge.amount.toString(10)} base units and the person has ${charge.headroom.toString(10)} of headroom in the denom; ${creditAdvice({ open: charge.openAmount })}${charge.openAmount > 0n ? " (tab_settle pays, or gives the owner a link)" : ""}`,
            retryable: false,
            requiredBaseUnits: charge.amount.toString(10),
            headroomBaseUnits: charge.headroom.toString(10),
          },
        };
      }
      return { ok: false, ...(chargeBlock === undefined ? {} : { charge: chargeBlock }), ...(tabBlock === undefined ? {} : { tab: tabBlock }), error: errorOf(response.error) };
    }

    const status = response.value.status;
    const body = await readBody(response.value);
    if (status < 200 || status >= 300) {
      return {
        ok: false,
        ...(chargeBlock === undefined ? {} : { charge: chargeBlock }),
        ...(tabBlock === undefined ? {} : { tab: tabBlock }),
        ...(prepayBlock === undefined ? {} : { prepay: prepayBlock }),
        error: serviceRefusal(status, body, input.value.tool),
      };
    }
    return {
      ok: true,
      result: body,
      ...(chargeBlock === undefined ? {} : { charge: chargeBlock }),
      ...(tabBlock === undefined ? {} : { tab: tabBlock }),
      ...(prepayBlock === undefined ? {} : { prepay: prepayBlock }),
    };
  };

  // -------------------------------------------------------------- tab_status

  const status = async (raw: unknown): Promise<TabStatusOutput> => {
    const input = readInput<{ agent?: string; did?: string; asset?: string; historyLimit: number; serviceId?: string; tool?: string }>("tab_status", raw);
    const empty = (agent: string | null, did: string | null, error: TabError): TabStatusOutput => ({
      agent,
      did,
      height: null,
      person: null,
      agentInfo: null,
      perAsset: [],
      openDisputes: 0,
      disputes: [],
      settlements: [],
      error: errorOf(error),
    });
    if (!input.ok) return empty(settings.agent ?? null, null, input.error);
    let agent: string | null = input.value.agent ?? null;
    if (agent === null) {
      const configured = await context.agent();
      agent = configured.ok ? (configured.value ?? null) : null;
    }
    let assetFilter: AssetRef | undefined;
    if (input.value.asset !== undefined) {
      const parsed = parseAsset(input.value.asset);
      if (!parsed.ok) return empty(agent, null, parsed.error);
      assetFilter = parsed.value;
    }
    const bookAddress = context.contract("book");
    if (!bookAddress.ok) return empty(agent, null, bookAddress.error);
    const book = await context.book();
    if (!book.ok) return empty(agent, null, book.error);
    const chain = await context.chain();
    if (!chain.ok) return empty(agent, null, chain.error);
    const query = <T>(msg: unknown) => chain.value.smartQuery<T>(bookAddress.value, msg);
    const version = await bookVersionsOf(chain.value, bookAddress.value).capabilities();
    const bookVersion = version.ok ? version.value.version : null;

    // The Agent's key on the book, and the person behind it.
    let agentInfo: TabStatusAgent | null = null;
    let agentRecord: TabBookContractTypes.AgentInfo | null = null;
    let agentAuths: AuthorisationsResponse["authorisations"] = [];
    let did = input.value.did ?? settings.ownerDid ?? null;
    if (agent !== null) {
      const found = await book.value.agent(agent);
      if (!found.ok) return empty(agent, did, found.error);
      if (found.value !== null) {
        did ??= found.value.did;
        const auths = await query<AuthorisationsResponse>({ authorisations: { agent, limit: 100 } });
        if (!auths.ok) return empty(agent, did, auths.error);
        agentRecord = found.value;
        agentAuths = auths.value.authorisations;
        agentInfo = {
          address: found.value.address,
          label: found.value.label === "" ? null : found.value.label,
          expiry: found.value.expiry,
          revoked: found.value.revoked,
          caps: found.value.caps.map((cap) => ({ asset: formatAsset(chainId, cap.denom), maxBaseUnits: cap.max_spend, spentBaseUnits: cap.spent })),
          services: found.value.services === undefined || found.value.services === null ? null : [...found.value.services],
          authorisations: auths.value.authorisations.map((auth) => ({
            serviceId: auth.service_id,
            asset: formatAsset(chainId, auth.denom),
            maxBaseUnits: auth.max,
            spentBaseUnits: auth.spent,
            expiry: auth.expiry,
          })),
        };
      }
    }
    if (did === null) {
      const failed = empty(
        agent,
        null,
        agent === null
          ? agentUnconfigured()
          : tabError("NOT_FOUND", "AGENT_NOT_REGISTERED", `${agent} is not an agent on tab-book yet; its owner adds it from the Tab app with its address and public key`),
      );
      // Why a call is refused is still worth saying for an agent the book does not know.
      if (agent === null || input.value.serviceId === undefined) return { ...failed, bookVersion };
      const checked = await checkFor({ agent, agentRecord: null, auths: [], frozen: null, meId: null, tier: null, did: null, serviceId: input.value.serviceId, tool: input.value.tool, denom: assetFilter?.denom ?? defaultDenom, chain: chain.value });
      return { ...failed, bookVersion, ...(checked === undefined ? {} : { check: checked }) };
    }

    // The person: tab-book's owner record and the ME ID read live.
    const owner = await query<OwnerResponse>({ owner: { did } });
    if (!owner.ok && !isNotFound(owner.error)) return empty(agent, did, owner.error);
    let person: TabStatusPerson | null = null;
    if (owner.ok) {
      const meId = await readMeId(chain.value.config, owner.value.owner.main);
      const read: Pick<TabStatusPerson, "meId" | "kycLevel" | "region" | "tier"> = !meId.ok
        ? { meId: "unreadable", kycLevel: null, region: null, tier: "unknown" }
        : !meId.value.found
          ? { meId: "none", kycLevel: null, region: null, tier: "refused" }
          : {
              meId: meId.value.id.active ? "active" : "inactive",
              kycLevel: meId.value.id.kycLevel,
              region: meId.value.id.regionId === "" ? null : meId.value.id.regionId,
              tier: (["refused", "verified", "credit"] as const)[tierOf(meId.value.id)],
            };
      person = { did, main: owner.value.owner.main, ...read, frozen: owner.value.owner.frozen, delinquentTabs: owner.value.owner.delinquent_tabs };
    }

    const tabs = await query<TabsResponse>({ tabs: { did, limit: 100 } });
    if (!tabs.ok) return empty(agent, did, tabs.error);
    const denoms = new Set<string>([defaultDenom]);
    for (const tab of tabs.value.tabs) denoms.add(tab.denom);
    for (const cap of agentInfo?.caps ?? []) denoms.add(cap.asset.slice(cap.asset.indexOf(":") + 1));
    const perAsset: TabStatusOutput["perAsset"][number][] = [];
    const settlements: TabStatusOutput["settlements"][number][] = [];
    for (const denom of [...denoms].sort()) {
      if (assetFilter !== undefined && denom !== assetFilter.denom) continue;
      const headroom = await book.value.headroom(did, denom);
      if (!headroom.ok) return empty(agent, did, headroom.error);
      perAsset.push({
        asset: formatAsset(chainId, denom),
        creditLimitBaseUnits: headroom.value.limit,
        openAmountBaseUnits: headroom.value.open,
        headroomBaseUnits: headroom.value.headroom,
        delinquent: headroom.value.delinquent,
        tabs: tabs.value.tabs
          .filter((tab) => tab.denom === denom)
          .slice(0, Math.max(1, input.value.historyLimit))
          .map((tab) => ({
            serviceId: tab.service_id,
            openBaseUnits: tab.open,
            prepaidBaseUnits: tab.prepaid,
            lastSeq: tab.last_seq,
            settledSeq: tab.settled_seq,
            delinquentSeq: tab.delinquent_seq ?? null,
          })),
      });
      if (input.value.historyLimit > 0) {
        const history = await query<HistoryResponse>({ history: { did, denom, limit: 100 } });
        if (history.ok) {
          for (const entry of history.value.records) {
            settlements.push({
              serviceId: entry.record.service_id,
              asset: formatAsset(chainId, entry.record.denom),
              amountBaseUnits: entry.record.amount,
              onTime: entry.record.on_time,
              settledAt: entry.record.settled_at,
            });
          }
        } else {
          logger.warn("the settlement history could not be read", { code: history.error.code });
        }
      }
    }
    settlements.sort((a, b) => b.settledAt - a.settledAt);

    const disputes = await query<DisputesResponse>({ disputes: { did, limit: 100 } });
    if (!disputes.ok) return empty(agent, did, disputes.error);
    const listed = disputes.value.disputes.map((dispute) => ({
      serviceId: dispute.service_id,
      asset: formatAsset(chainId, dispute.denom),
      seq: dispute.seq,
      amountBaseUnits: dispute.amount,
      status: dispute.status,
      deadline: dispute.deadline,
    }));
    const height = await chain.value.getHeight();
    const check =
      agent === null || input.value.serviceId === undefined
        ? undefined
        : await checkFor({
            agent,
            agentRecord,
            auths: agentAuths,
            frozen: person === null ? null : person.frozen,
            meId: person === null ? null : person.meId,
            tier: person === null ? null : person.tier,
            did,
            serviceId: input.value.serviceId,
            tool: input.value.tool,
            denom: assetFilter?.denom ?? defaultDenom,
            chain: chain.value,
          });
    return {
      agent,
      bookVersion,
      did,
      height: height.ok ? height.value : null,
      person,
      agentInfo,
      perAsset,
      openDisputes: listed.filter((dispute) => dispute.status === "open" || dispute.status === "contested" || dispute.status === "escalated").length,
      disputes: listed.slice(0, Math.max(1, input.value.historyLimit) * 3),
      settlements: settlements.slice(0, input.value.historyLimit),
      ...(check === undefined ? {} : { check }),
    };
  };

  /** The book's version reader, one per book address, so its cached read is shared by every tool. */
  let versionReader: { readonly book: string; readonly reader: BookVersionReader } | undefined;
  const bookVersionsOf = (chain: McpChain, book: string): BookVersionReader => {
    if (versionReader?.book !== book) versionReader = { book, reader: createBookVersionReader({ chain: chain as Partial<Pick<MeChainClient, "rawQuery">>, book, now }) };
    return versionReader.reader;
  };

  /** The `check` block of `tab_status`: the facts read live, judged by `judgeCall`. Undefined when they cannot be read. */
  const checkFor = async (input: {
    readonly agent: string;
    readonly agentRecord: TabBookContractTypes.AgentInfo | null;
    readonly auths: AuthorisationsResponse["authorisations"];
    readonly frozen: boolean | null;
    readonly meId: TabStatusPerson["meId"] | null;
    readonly tier: TabStatusPerson["tier"] | null;
    readonly did: string | null;
    readonly serviceId: string;
    readonly tool: string | undefined;
    readonly denom: string;
    readonly chain: McpChain;
  }): Promise<CallCheck | undefined> => {
    const registry = context.contract("registry");
    const book = await context.book();
    if (!registry.ok || !book.ok) return undefined;
    const service = await input.chain.smartQuery<TabRegistryContractTypes.ServiceResponse>(registry.value, { service: { service_id: input.serviceId } });
    if (!service.ok && !isNotFound(service.error)) {
      logger.warn("the service could not be read for the check", { code: service.error.code });
      return undefined;
    }
    let price: bigint | null = null;
    if (input.tool !== undefined && service.ok) {
      const listed = await input.chain.smartQuery<{ unit_price?: string | null }>(registry.value, { price: { service_id: input.serviceId, tool: input.tool, denom: input.denom } });
      if (listed.ok && typeof listed.value.unit_price === "string") price = BigInt(listed.value.unit_price);
    }
    const headroom = input.did === null ? undefined : await book.value.headroom(input.did, input.denom);
    return judgeCall({
      agent: input.agent,
      agentInfo: input.agentRecord,
      authorisation: input.auths.find((auth) => auth.service_id === input.serviceId && auth.denom === input.denom),
      frozen: input.frozen,
      meId: input.meId,
      tier: input.tier,
      headroom: headroom?.ok === true ? { headroom: BigInt(headroom.value.headroom), limit: BigInt(headroom.value.limit), open: BigInt(headroom.value.open), delinquent: headroom.value.delinquent } : null,
      service: service.ok ? service.value.service : null,
      registry: registry.value,
      chainId,
      serviceId: input.serviceId,
      denom: input.denom,
      asset: formatAsset(chainId, input.denom),
      tool: input.tool ?? null,
      price,
      nowSeconds: Math.floor(now() / 1000),
    });
  };

  // -------------------------------------------------------------- tab_settle

  const settle = async (raw: unknown): Promise<TabSettleOutput> => {
    const input = readInput<{ serviceId: string; asset?: string; amountBaseUnits?: string; mode: "auto" | "agent" | "link"; strategyId?: string; dryRun: boolean }>(
      "tab_settle",
      raw,
    );
    const dryRun = input.ok ? input.value.dryRun : false;
    const failure = (error: TabError, amount = "0", extra: Partial<TabSettleOutput> = {}): TabSettleOutput => ({
      ok: false,
      outcome: null,
      dryRun,
      amountBaseUnits: amount,
      ...extra,
      error: errorOf(error),
    });
    if (!input.ok) return failure(input.error);
    const asset = parseAsset(input.value.asset ?? formatAsset(chainId, defaultDenom), "asset");
    if (!asset.ok) return failure(asset.error);
    if (asset.value.chainId !== chainId) {
      return failure(tabError("VALIDATION", "NETWORK_MISMATCH", `this server settles on ${chainId}, not ${asset.value.chainId}`));
    }
    const agentResult = await context.agent();
    if (!agentResult.ok) return failure(agentResult.error);
    if (agentResult.value === undefined) return failure(agentUnconfigured());
    const agent = agentResult.value;
    const book = await context.book();
    if (!book.ok) return failure(book.error);
    const serviceId = input.value.serviceId;
    const denom = asset.value.denom;

    // What is due, through every delivery recorded so far.
    const agentInfo = await book.value.agent(agent);
    if (!agentInfo.ok) return failure(agentInfo.error);
    if (agentInfo.value === null) return failure(tabError("NOT_FOUND", "AGENT_NOT_REGISTERED", `${agent} is not an agent on tab-book`));
    const did = agentInfo.value.did;
    const tab = await book.value.tab(did, serviceId, denom);
    if (!tab.ok) return failure(tab.error);
    if (tab.value === null || tab.value.last_seq <= tab.value.settled_seq) {
      return failure(tabError("CONFLICT", "NOTHING_DUE", `nothing is open on ${serviceId} in ${denom} for this agent's person`));
    }
    const through = tab.value.last_seq;
    const due = await book.value.due(did, serviceId, denom, through);
    if (!due.ok) return failure(due.error);
    const dueAmount = BigInt(due.value.due);
    const amountText = input.value.amountBaseUnits ?? dueAmount.toString(10);
    const amount = BigInt(amountText);
    if (amount !== dueAmount) {
      return failure(tabError("VALIDATION", "AMOUNT_NOT_DUE", `the tab takes exactly ${dueAmount} base units through delivery ${through}; ${amount} was offered`), amountText, {
        dueBaseUnits: dueAmount.toString(10),
      });
    }
    if (amount > SAFE * 1_000_000n) return failure(tabError("VALIDATION", "AMOUNT_TOO_LARGE", "the amount is not a plausible settlement"), amountText);

    const link = settings.appUrl === undefined
      ? undefined
      : `${settings.appUrl}/settle?${new URLSearchParams({ did, service: serviceId, denom, through: String(through), amount: amountText, chain: chainId }).toString()}`;
    const covers = `ME ID ${did}'s tab with ${serviceId} through delivery ${through}`;
    const ownerLink = (note: string): TabSettleOutput => {
      if (link === undefined) {
        return failure(tabError("VALIDATION", "APP_URL_UNCONFIGURED", "the owner must settle this tab, and no web app is configured to send them to; set NEXT_PUBLIC_APP_URL"), amountText, {
          dueBaseUnits: dueAmount.toString(10),
        });
      }
      return {
        ok: true,
        outcome: "owner_link",
        dryRun,
        txHash: null,
        chainId,
        amountBaseUnits: amountText,
        dueBaseUnits: dueAmount.toString(10),
        strategyId: null,
        note,
        settledThroughSeq: through.toString(10),
        settleLink: link,
      };
    };
    if (input.value.mode === "link") return ownerLink("Nothing was paid. Give settleLink to your owner: it opens Tab's settle screen, which explains the payment before they sign.");

    // A named strategy from tab.config settles instead of the Agent's own key.
    const named = input.value.strategyId ?? settings.strategyId;
    let strategy: PaymentStrategy;
    // Whose money it is: the agent's own, unless a strategy of the operator's pays from somewhere only it knows.
    let payer: string | null = null;
    if (named !== undefined) {
      const resolved = resolveStrategy(await strategiesFor(), named, asset.value);
      if (!resolved.ok) return failure(resolved.error, amountText);
      strategy = resolved.value;
    } else {
      const signing = await context.signing();
      if (!signing.ok) {
        if (input.value.mode === "auto" && (signing.error.code === "AGENT_KEY_UNCONFIGURED")) {
          return ownerLink("Nothing was paid: this agent holds no key that can pay. Give settleLink to your owner to review and sign.");
        }
        return failure(signing.error, amountText, { dueBaseUnits: dueAmount.toString(10), ...(link === undefined ? {} : { settleLink: link }) });
      }
      // Pays only from what the Agent holds: the amount, plus the fee unless a grant sponsors it.
      const chain = await context.chain();
      if (!chain.ok) return failure(chain.error, amountText);
      const balance = await chain.value.getBalance(signing.value.address, denom);
      if (!balance.ok) return failure(balance.error, amountText);
      const fee = settings.feeGranter === undefined && denom === settings.network.feeDenom ? settings.network.minFee * 3n : 0n;
      if (balance.value < amount + fee) {
        const short = `the agent holds ${balance.value} ${denom} and this needs ${amount + fee} with the fee`;
        if (input.value.mode === "auto") return ownerLink(`Nothing was paid: ${short}. Give settleLink to your owner to review and sign.`);
        return failure(tabError("LIMIT", "AGENT_FUNDS_SHORT", `${short}; use mode link to ask the owner`), amountText, {
          dueBaseUnits: dueAmount.toString(10),
          ...(link === undefined ? {} : { settleLink: link }),
        });
      }
      strategy = createMeStrategy({ signing: signing.value as MeSigningClient, book: book.value, now });
      payer = signing.value.address;
    }

    const paidBy = payer === null ? `The payment strategy ${strategy.id}` : `The agent ${payer}, from its own balance,`;
    const request: SettleRequest = { agent, serviceId, asset: asset.value, amount };
    if (dryRun) {
      const quote = await strategy.quote(request);
      if (!quote.ok) return failure(quote.error, amountText);
      return {
        ok: true,
        outcome: "dry_run",
        dryRun: true,
        txHash: null,
        chainId,
        amountBaseUnits: amountText,
        dueBaseUnits: dueAmount.toString(10),
        strategyId: strategy.id,
        payer,
        note: `${paidBy} would pay ${amountText} ${denom} for ${covers}: ${quote.value.feeNote ?? "no fee note"}.`,
        settledThroughSeq: through.toString(10),
        settleLink: link ?? null,
      };
    }
    const receipt = await strategy.settle(request);
    if (!receipt.ok) return failure(receipt.error, amountText, { dueBaseUnits: dueAmount.toString(10) });
    return {
      ok: true,
      outcome: "settled",
      dryRun: false,
      txHash: receipt.value.txHash,
      chainId: receipt.value.chainId,
      amountBaseUnits: receipt.value.amount.toString(10),
      dueBaseUnits: dueAmount.toString(10),
      strategyId: receipt.value.strategyId,
      payer,
      note: `${paidBy} paid ${receipt.value.amount} ${denom} for ${covers}.`,
      settledThroughSeq: receipt.value.settledThroughSeq === null ? null : receipt.value.settledThroughSeq.toString(10),
      settleLink: null,
    };
  };

  // -------------------------------------------------------------- dispatch

  const invoke = async (name: string, input: unknown): Promise<Result<unknown>> => {
    switch (name) {
      case "tab_discover":
        return ok(await discover(input));
      case "tab_call":
        return ok(await call(input));
      case "tab_status":
        return ok(await status(input));
      case "tab_settle":
        return ok(await settle(input));
      default:
        return notFoundError("TOOL_UNKNOWN", `\`${name}\` is not a tool this server declares`, { details: { tool: name } });
    }
  };

  return { discover, call, status, settle, invoke, context };
}

// ---------------------------------------------------------------- mapping

/**
 * The one setting no tool that touches a tab can proceed without: the Agent's
 * address, from `agent` in tab.config or `TAB_AGENT_ADDRESS`, or derived from
 * the Agent's own key when only the key is configured (`ChainContext.agent`).
 */
const agentUnconfigured = (): TabError =>
  tabError(
    "VALIDATION",
    "AGENT_UNCONFIGURED",
    "no Agent address is configured, so there is no tab to meter against; set `agent` in tab.config, TAB_AGENT_ADDRESS or TAB_AGENT_MNEMONIC_FILE, or pass it to this tool where the schema allows it",
  );

const SERVICE_CATEGORIES: readonly TabError["category"][] = [
  "VALIDATION",
  "AUTHORISATION",
  "NOT_FOUND",
  "LIMIT",
  "CHAIN",
  "UPSTREAM",
  "CONFLICT",
  "UNAVAILABLE",
  "INTERNAL",
];

/** The most of a Service's own words that reach the model in an error. */
const MAX_REASON = 300;

/**
 * What a Service's refusal means, in this package's vocabulary.
 *
 * A Service that speaks Tab answers `{ error: { category, code, message } }` in
 * the same vocabulary, and that is passed through unchanged: a model told
 * `METERING_CLAIM_MISSING` can act on it, where a flattened "the Service
 * answered 403" leaves it guessing. A Service that answers something else has
 * its status mapped, with the sentence it gave where most APIs put one
 * (`{ error: "..." }`, `{ message: "..." }`), since that is what says how to ask
 * again.
 */
function serviceRefusal(status: number, body: unknown, tool: string): TabToolError {
  const declared = field(body, "error");
  if (isRecord(declared)) {
    const category = asString(declared["category"], "");
    if ((SERVICE_CATEGORIES as readonly string[]).includes(category)) {
      return {
        category: category as TabError["category"],
        code: asString(declared["code"], "SERVICE_REFUSED"),
        message: asString(declared["message"], `the service answered ${status} for ${tool}`),
        retryable: asBoolean(declared["retryable"], status >= 500),
      };
    }
  }
  const category: TabError["category"] =
    status === 401 || status === 403
      ? "AUTHORISATION"
      : status === 402
        ? "LIMIT"
        : status === 404
          ? "NOT_FOUND"
          : status === 409
            ? "CONFLICT"
            : status === 408 || status === 429 || status === 503 || status === 504
              ? "UNAVAILABLE"
              : status >= 500
                ? "UPSTREAM"
                : "VALIDATION";
  const said = [declared, field(declared, "message"), field(body, "message"), field(body, "detail")].find((each): each is string => typeof each === "string" && each.trim() !== "");
  const words = said?.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]+/g, " ").trim().slice(0, MAX_REASON);
  return {
    category,
    code: "SERVICE_REFUSED",
    message: `the service answered ${status} for ${tool}${words === undefined ? "" : `: ${words}`}`,
    retryable: status >= 500 || status === 408 || status === 429,
  };
}

/** Calls a signer factory from a config, without letting it throw into a tool. */
async function safeFactory<T>(factory: () => T | undefined | Promise<T | undefined>, what: string, logger: Logger): Promise<T | undefined> {
  try {
    return (await factory()) ?? undefined;
  } catch (error) {
    logger.warn(`the ${what} factory threw, so it is treated as declining`, {
      message: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

/**
 * The claim headers for one call. No signer means no claim headers: the call
 * goes out unsigned and a Tab gateway refuses it by name, which tells a model
 * more than a refusal invented here.
 */
async function claimHeaders(
  signer: MeteringClaimSigner | undefined,
  request: Parameters<MeteringClaimSigner>[0],
): Promise<Result<Readonly<Record<string, string>>>> {
  if (signer === undefined) return ok({});
  try {
    return await signer(request);
  } catch (error) {
    return fail("UPSTREAM", "CLAIM_SIGNER_FAILED", "the claim signer failed, so the call was not sent", {
      cause: { code: "SIGNER_THREW", message: error instanceof Error ? error.message : String(error) },
    });
  }
}

/**
 * The headers one Service requires for one call.
 *
 * A provider is consumer code, so it is called inside a `catch`: a config file
 * that throws becomes a failed tool call carrying the reason, not an unhandled
 * rejection that takes the transport with it.
 */
async function serviceHeaders(
  entry: DirectoryEntry,
  request: ServiceHeaderRequest,
): Promise<Result<Readonly<Record<string, string>>>> {
  const declared = entry.headers;
  if (declared === undefined) return ok({});
  if (typeof declared !== "function") return ok(declared);
  try {
    return ok(await declared(request));
  } catch (error) {
    return fail(
      "UPSTREAM",
      "SERVICE_HEADERS_FAILED",
      `the header provider configured for service ${request.serviceId} failed, so the call was not sent`,
      {
        details: { serviceId: request.serviceId },
        cause: { code: "PROVIDER_THREW", message: error instanceof Error ? error.message : String(error) },
      },
    );
  }
}

/** Reads the body of whatever the Service answered, without assuming a `Response`. */
async function readBody(response: Tab402Response): Promise<unknown> {
  const candidate = response as { json?: unknown; text?: unknown; body?: unknown };
  if (typeof candidate.json === "function") {
    try {
      return await (candidate.json as () => Promise<unknown>)();
    } catch {
      // fall through to text
    }
  }
  if (typeof candidate.text === "function") {
    try {
      return await (candidate.text as () => Promise<string>)();
    } catch {
      return null;
    }
  }
  return candidate.body ?? null;
}

/** An abort signal for one call, described structurally because there are no DOM types here. */
function timeoutSignal(ms: number): unknown {
  const ctor = (globalThis as { AbortSignal?: { timeout?: (ms: number) => unknown } }).AbortSignal;
  return typeof ctor?.timeout === "function" ? ctor.timeout(ms) : undefined;
}

function resolveStrategy(
  registry: StrategyRegistry,
  strategyId: string | undefined,
  asset: AssetRef,
): Result<PaymentStrategy> {
  if (registry.list().length === 0 && strategyId === undefined) {
    return settlementUnavailable("Register a PaymentStrategy for this denom in tab.config to settle from here.");
  }
  const resolved: Result<PaymentStrategy> = registry.resolve({
    ...(strategyId === undefined ? {} : { strategyId }),
    asset,
  });
  if (resolved.ok) return resolved;
  const cause = resolved.error;
  return fail(
    cause.category,
    cause.code,
    `${cause.message}; tab_settle settles through a payment strategy, so one must be registered for ${assetStringOf(asset)} before a settlement can be built`,
    { details: { asset: assetStringOf(asset), ...(strategyId === undefined ? {} : { strategyId }) } },
  );
}
