/**
 * Gateway configuration, read from the environment and one services file.
 *
 * The gateway meters every service in its services file (by default Tab's own
 * paid services' `apps/services/services.json`) behind one port, with one operator
 * key, so one delivery queue sees every pending charge of a person across
 * those services and one sender owns the key's account sequence.
 *
 * ## Every read is written out one name at a time, deliberately
 *
 * `scripts/env-check.mjs` finds environment reads statically, so the names are
 * spelled out one per line and each is declared in `.env.example`.
 *
 * ## The operator key is not read here
 *
 * `main.ts` loads it through `@tabai/chain/node` from the `GATEWAY_OPERATOR`
 * prefix (`GATEWAY_OPERATOR_MNEMONIC_FILE`, `_MNEMONIC` or `_PRIVATE_KEY`); this
 * file only names the prefix. Nothing logs a key.
 *
 * ## Nothing throws
 *
 * A malformed value comes back as a `TabError` naming the variable or the file.
 */

import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { err, isDenom, isMeAddress, isServiceId, isToolName, networkFor, ok, ME_TESTNET, type MeNetwork, type Result } from "@tabai/shared";

/** The environment names this service reads. One name per line. */
export interface GatewayEnv {
  readonly ME_CHAIN_ID?: string | undefined;
  readonly ME_RPC_URL?: string | undefined;
  readonly ME_REST_URL?: string | undefined;
  readonly TAB_BOOK_ADDRESS?: string | undefined;
  readonly TAB_REGISTRY_ADDRESS?: string | undefined;
  readonly GATEWAY_PORT?: string | undefined;
  readonly GATEWAY_HOST?: string | undefined;
  readonly GATEWAY_PUBLIC_URL?: string | undefined;
  readonly GATEWAY_TRUST_PROXY?: string | undefined;
  readonly GATEWAY_SERVICES_FILE?: string | undefined;
  readonly GATEWAY_UPSTREAM_HOST?: string | undefined;
  readonly GATEWAY_DATA_DIR?: string | undefined;
  readonly GATEWAY_FLUSH_INTERVAL_MS?: string | undefined;
  readonly GATEWAY_FLUSH_MAX_ITEMS?: string | undefined;
  readonly DEMO_SERVICES_TOKEN?: string | undefined;
  readonly GATEWAY_FEE_BUDGET_UMEC_PER_DAY?: string | undefined;
}

/** The process environment, restricted to what the gateway reads. One name per line. */
export function processGatewayEnv(): GatewayEnv {
  return {
    ME_CHAIN_ID: process.env.ME_CHAIN_ID,
    ME_RPC_URL: process.env.ME_RPC_URL,
    ME_REST_URL: process.env.ME_REST_URL,
    TAB_BOOK_ADDRESS: process.env.TAB_BOOK_ADDRESS,
    TAB_REGISTRY_ADDRESS: process.env.TAB_REGISTRY_ADDRESS,
    GATEWAY_PORT: process.env.GATEWAY_PORT,
    GATEWAY_HOST: process.env.GATEWAY_HOST,
    GATEWAY_PUBLIC_URL: process.env.GATEWAY_PUBLIC_URL,
    GATEWAY_TRUST_PROXY: process.env.GATEWAY_TRUST_PROXY,
    GATEWAY_SERVICES_FILE: process.env.GATEWAY_SERVICES_FILE,
    GATEWAY_UPSTREAM_HOST: process.env.GATEWAY_UPSTREAM_HOST,
    GATEWAY_DATA_DIR: process.env.GATEWAY_DATA_DIR,
    GATEWAY_FLUSH_INTERVAL_MS: process.env.GATEWAY_FLUSH_INTERVAL_MS,
    GATEWAY_FLUSH_MAX_ITEMS: process.env.GATEWAY_FLUSH_MAX_ITEMS,
    DEMO_SERVICES_TOKEN: process.env.DEMO_SERVICES_TOKEN,
    GATEWAY_FEE_BUDGET_UMEC_PER_DAY: process.env.GATEWAY_FEE_BUDGET_UMEC_PER_DAY,
  };
}

/** The env prefix the operator key loads from. */
export const OPERATOR_KEY_PREFIX = "GATEWAY_OPERATOR";
/** The gateway's own port in the project's port map. */
export const DEFAULT_GATEWAY_PORT = 44010;
/** `record_deliveries` takes at most this many items. */
export const MAX_BATCH_ITEMS = 50;
/** The services file shipped with Tab's own services, relative to this module once built. */
export const DEFAULT_SERVICES_FILE = fileURLToPath(new URL("../../services/services.json", import.meta.url));

/** One priced tool of a service, as the services file states it for registration. */
export interface ToolConfig {
  readonly tool: string;
  /** Base units per call, the price the deploy step registers. The registry is the authority once registered. */
  readonly unitPrice: bigint;
  readonly description: string;
}

/** One service the gateway meters. */
export interface ServiceConfig {
  readonly serviceId: string;
  readonly name: string;
  readonly description: string;
  /** Where the work is done: `http://<upstream host>:<port>`. */
  readonly upstream: string;
  readonly tools: readonly ToolConfig[];
}

/** The services file, parsed and checked. */
export interface ServicesFile {
  readonly denom: string;
  readonly settlementWindowSecs: number;
  readonly disputeWindowSecs: number;
  readonly services: readonly (Omit<ServiceConfig, "upstream"> & { readonly port: number })[];
}

export interface GatewayConfig {
  readonly network: MeNetwork;
  readonly rpcUrl: string | undefined;
  readonly restUrl: string | undefined;
  /** The `tab-book` contract. Undefined until the contracts are deployed. */
  readonly tabBook: string | undefined;
  /** The `tab-registry` contract. Undefined until the contracts are deployed. */
  readonly tabRegistry: string | undefined;
  readonly port: number;
  readonly host: string;
  /** The base URL agents reach this gateway at, for the service directory. */
  readonly publicUrl: string;
  /** Behind a proxy that writes the last `X-Forwarded-For` hop: a client is then that hop, not the connection's address. */
  readonly trustProxy: boolean;
  readonly denom: string;
  readonly services: readonly ServiceConfig[];
  /** Where the prepay ledger lives. */
  readonly dataDir: string;
  readonly flushIntervalMs: number;
  readonly flushMaxItems: number;
  /** Sent to the services as `X-Tab-Gateway-Token` when set. */
  readonly upstreamToken: string | undefined;
  /**
   * The most the operator key may pay in fees per UTC day, in base units of
   * the fee denom, read back from the chain before every signature. Required
   * on mainnet; unset elsewhere, no budget applies.
   */
  readonly feeBudgetPerDay: bigint | undefined;
}

const invalid = (name: string, why: string): Result<never> =>
  err({ category: "VALIDATION", code: "GATEWAY_CONFIG_INVALID", message: `${name} ${why}`, retryable: false, details: { variable: name } });

const trimmed = (value: string | undefined): string | undefined => {
  const text = value?.trim();
  return text === undefined || text.length === 0 ? undefined : text;
};

function wholeNumber(raw: string | undefined, name: string, fallback: number, min: number, max: number): Result<number> {
  const value = trimmed(raw);
  if (value === undefined) return ok(fallback);
  if (!/^\d+$/.test(value)) return invalid(name, "must be a whole number");
  const parsed = Number(value);
  if (parsed < min || parsed > max) return invalid(name, `must be between ${min} and ${max}`);
  return ok(parsed);
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** Parses and checks a services file's JSON text. */
export function parseServicesFile(text: string, where: string): Result<ServicesFile> {
  const bad = (why: string): Result<never> =>
    err({ category: "VALIDATION", code: "SERVICES_FILE_INVALID", message: `${where}: ${why}`, retryable: false });
  let raw: unknown;
  try {
    raw = JSON.parse(text) as unknown;
  } catch {
    return bad("is not JSON");
  }
  if (!isRecord(raw)) return bad("must be an object");
  const denom = raw["denom"];
  if (typeof denom !== "string" || !isDenom(denom)) return bad("denom must be a bank denom such as umec");
  const settlementWindowSecs = raw["settlementWindowSecs"];
  const disputeWindowSecs = raw["disputeWindowSecs"];
  if (!Number.isSafeInteger(settlementWindowSecs) || !Number.isSafeInteger(disputeWindowSecs)) return bad("the windows must be whole seconds");
  if (!((disputeWindowSecs as number) > 0 && (disputeWindowSecs as number) <= (settlementWindowSecs as number))) {
    return bad("0 < disputeWindowSecs <= settlementWindowSecs must hold");
  }
  const list = raw["services"];
  if (!Array.isArray(list) || list.length === 0) return bad("services must list at least one service");
  const services: ServicesFile["services"][number][] = [];
  const seenPorts = new Set<number>();
  for (const [index, entry] of list.entries()) {
    if (!isRecord(entry)) return bad(`services[${index}] must be an object`);
    const { serviceId, name, description, port, tools } = entry;
    if (typeof serviceId !== "string" || !isServiceId(serviceId)) return bad(`services[${index}].serviceId is not a service id`);
    if (services.some((s) => s.serviceId === serviceId)) return bad(`${serviceId} is listed twice`);
    if (typeof name !== "string" || name.trim() === "") return bad(`${serviceId} needs a name`);
    if (typeof port !== "number" || !Number.isInteger(port) || port < 1 || port > 65_535 || seenPorts.has(port)) {
      return bad(`${serviceId} needs its own TCP port`);
    }
    seenPorts.add(port);
    if (!Array.isArray(tools) || tools.length === 0) return bad(`${serviceId} must price at least one tool`);
    const parsedTools: ToolConfig[] = [];
    for (const tool of tools) {
      if (!isRecord(tool) || typeof tool["tool"] !== "string" || !isToolName(tool["tool"])) return bad(`${serviceId} has a tool without a valid name`);
      const price = tool["unitPrice"];
      if (typeof price !== "string" || !/^[1-9][0-9]{0,38}$/.test(price)) return bad(`${serviceId} ${tool["tool"]} needs unitPrice as a positive decimal string`);
      parsedTools.push({ tool: tool["tool"], unitPrice: BigInt(price), description: typeof tool["description"] === "string" ? tool["description"] : "" });
    }
    services.push({ serviceId, name, description: typeof description === "string" ? description : "", port, tools: parsedTools });
  }
  return ok({ denom, settlementWindowSecs: settlementWindowSecs as number, disputeWindowSecs: disputeWindowSecs as number, services });
}

/** Reads a services file from disk. */
export function readServicesFile(path: string): Result<ServicesFile> {
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch {
    return err({ category: "VALIDATION", code: "SERVICES_FILE_UNREADABLE", message: `cannot read the services file ${path}`, retryable: false });
  }
  return parseServicesFile(text, path);
}

/**
 * Loads the configuration, or names the first variable that is wrong. The
 * services file is read through `readFile`, so a test passes its own.
 */
export function loadGatewayConfig(
  env: GatewayEnv = processGatewayEnv(),
  readFile: (path: string) => Result<ServicesFile> = readServicesFile,
): Result<GatewayConfig> {
  const chainId = trimmed(env.ME_CHAIN_ID) ?? ME_TESTNET.chainId;
  const network = networkFor(chainId);
  if (network === undefined) return invalid("ME_CHAIN_ID", "must be mechain_400-1 (testnet) or me-chain (mainnet)");

  const tabBook = trimmed(env.TAB_BOOK_ADDRESS);
  if (tabBook !== undefined && !isMeAddress(tabBook)) return invalid("TAB_BOOK_ADDRESS", "must be the bech32 me1 address of the tab-book contract");
  const tabRegistry = trimmed(env.TAB_REGISTRY_ADDRESS);
  if (tabRegistry !== undefined && !isMeAddress(tabRegistry)) return invalid("TAB_REGISTRY_ADDRESS", "must be the bech32 me1 address of the tab-registry contract");

  const file = readFile(trimmed(env.GATEWAY_SERVICES_FILE) ?? DEFAULT_SERVICES_FILE);
  if (!file.ok) return file;
  if (!network.assets.some((asset) => asset.denom === file.value.denom)) {
    return invalid("GATEWAY_SERVICES_FILE", `prices in ${file.value.denom}, which Tab does not settle in on ${network.chainId}`);
  }

  const port = wholeNumber(env.GATEWAY_PORT, "GATEWAY_PORT", DEFAULT_GATEWAY_PORT, 1, 65_535);
  if (!port.ok) return port;
  const flushIntervalMs = wholeNumber(env.GATEWAY_FLUSH_INTERVAL_MS, "GATEWAY_FLUSH_INTERVAL_MS", 10_000, 1_000, 60_000);
  if (!flushIntervalMs.ok) return flushIntervalMs;
  const flushMaxItems = wholeNumber(env.GATEWAY_FLUSH_MAX_ITEMS, "GATEWAY_FLUSH_MAX_ITEMS", 20, 1, MAX_BATCH_ITEMS);
  if (!flushMaxItems.ok) return flushMaxItems;

  const budgetText = trimmed(env.GATEWAY_FEE_BUDGET_UMEC_PER_DAY);
  if (budgetText !== undefined && !/^[1-9][0-9]{0,18}$/.test(budgetText)) {
    return invalid("GATEWAY_FEE_BUDGET_UMEC_PER_DAY", "must be a positive whole number of base units of the fee denom");
  }
  if (budgetText === undefined && network.key === "mainnet") {
    return invalid("GATEWAY_FEE_BUDGET_UMEC_PER_DAY", "is required on mainnet: set the most the operator key may pay in fees per UTC day");
  }

  const host = trimmed(env.GATEWAY_HOST) ?? "127.0.0.1";
  const publicUrl = (trimmed(env.GATEWAY_PUBLIC_URL) ?? `http://${host}:${port.value}`).replace(/\/+$/, "");
  if (!/^https?:\/\/[^\s/]+/.test(publicUrl)) return invalid("GATEWAY_PUBLIC_URL", "must be an http(s) URL");
  const trustProxy = trimmed(env.GATEWAY_TRUST_PROXY) ?? "0";
  if (trustProxy !== "0" && trustProxy !== "1") return invalid("GATEWAY_TRUST_PROXY", "must be 0 or 1");
  const upstreamHost = trimmed(env.GATEWAY_UPSTREAM_HOST) ?? "127.0.0.1";
  if (!/^[A-Za-z0-9.-]+$/.test(upstreamHost)) return invalid("GATEWAY_UPSTREAM_HOST", "must be a host name or address");

  return ok({
    network,
    rpcUrl: trimmed(env.ME_RPC_URL),
    restUrl: trimmed(env.ME_REST_URL),
    tabBook,
    tabRegistry,
    port: port.value,
    host,
    publicUrl,
    trustProxy: trustProxy === "1",
    denom: file.value.denom,
    services: file.value.services.map(({ port: servicePort, ...service }) => ({ ...service, upstream: `http://${upstreamHost}:${servicePort}` })),
    dataDir: trimmed(env.GATEWAY_DATA_DIR) ?? ".tab-gateway",
    flushIntervalMs: flushIntervalMs.value,
    flushMaxItems: flushMaxItems.value,
    upstreamToken: trimmed(env.DEMO_SERVICES_TOKEN),
    feeBudgetPerDay: budgetText === undefined ? undefined : BigInt(budgetText),
  });
}
