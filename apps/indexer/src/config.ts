/**
 * Indexer configuration, read from the environment and checked in one place.
 *
 * {@link loadConfig} is a pure function of a plain map, so the tests drive it;
 * {@link readProcessEnvironment} reads each name on its own line, because
 * `scripts/env-check.mjs` finds reads statically and every read is declared in
 * `.env.example`. Errors name the variable, never its value.
 */

import { chainConfigFromEnv, type MeChainConfig } from "@tabai/chain";
import { isMeAddress, type MeNetwork } from "@tabai/shared";

import { DEFAULT_PER_MINUTE } from "./v1/limit.js";

export type EnvironmentMap = Readonly<Record<string, string | undefined>>;

/** The indexer's API port, from the project's port map. */
export const DEFAULT_INDEXER_PORT = 44_020;
export const DEFAULT_CHUNK_HEIGHTS = 500;
export const DEFAULT_POLL_INTERVAL_MS = 5_000;
export const DEFAULT_CONFIRMATIONS = 1;
/** The dearest `/v1` request costs this many points, so an allowance below it would close a route. */
const MIN_PER_MINUTE = 20;

/** The trusted contracts. Events from any other address are never read as Tab's. */
export interface ContractSet {
  readonly registry?: string | undefined;
  readonly bond?: string | undefined;
  readonly book?: string | undefined;
  readonly rounds?: string | undefined;
  readonly vault?: string | undefined;
}

export const contractAddresses = (contracts: ContractSet): string[] =>
  [contracts.registry, contracts.bond, contracts.book, contracts.rounds, contracts.vault].filter(
    (address): address is string => address !== undefined,
  );

export interface IndexerConfig {
  readonly databaseUrl: string;
  readonly host: string;
  readonly port: number;
  readonly chain: MeChainConfig;
  readonly contracts: ContractSet;
  /** The lowest instantiate height of the watched contracts; every search starts from a height. */
  readonly startHeight: number;
  /** Heights per batch. */
  readonly chunkHeights: number;
  /** How often to poll when no websocket wakes the loop. */
  readonly pollIntervalMs: number;
  /** Blocks to stay behind the head, so the node's transaction index has caught up. */
  readonly confirmations: number;
  /** Whether to open the websocket feed. */
  readonly live: boolean;
  /**
   * `loop` (the default): the process ingests on its own timer. `request`: it
   * ingests only when `POST /tick` asks, for hosts that give a process CPU only
   * while it answers a request (a scheduler then calls `/tick`).
   */
  readonly ingest: "loop" | "request";
  /** Guards `POST /tick`; required when `ingest` is `request`. Never logged. */
  readonly tickSecret: string | undefined;
  /** The public `/v1`: points one client may use a minute. */
  readonly apiPerMinute: number;
  /** Whether the last hop of `X-Forwarded-For` was written by a proxy of ours and names the caller. */
  readonly trustProxy: boolean;
  /** Webhooks, or undefined where they are off. */
  readonly webhooks: WebhookConfig | undefined;
}

export interface WebhookConfig {
  /** What every signing secret is derived from. Never logged. */
  readonly masterKey: string;
  /** This service's own public origin, which a signed request must name. */
  readonly audience: string;
  /** Development only: endpoints may be http, on any port, on this machine's loopback. */
  readonly allowLocal: boolean;
}

/** Thrown with the variable's name and never its value. */
export class ConfigError extends Error {
  readonly variable: string;

  constructor(variable: string, why: string) {
    super(`${variable} ${why}`);
    this.name = "ConfigError";
    this.variable = variable;
  }
}

function required(env: EnvironmentMap, name: string): string {
  const value = env[name]?.trim();
  if (value === undefined || value.length === 0) throw new ConfigError(name, "is required and is unset or empty");
  return value;
}

function integer(env: EnvironmentMap, name: string, fallback: number | undefined, minimum: number, maximum: number): number {
  const raw = env[name]?.trim();
  if (raw === undefined || raw.length === 0) {
    if (fallback === undefined) throw new ConfigError(name, "is required and is unset or empty");
    return fallback;
  }
  if (!/^\d+$/.test(raw)) throw new ConfigError(name, "must be a non-negative integer");
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new ConfigError(name, `must be between ${minimum} and ${maximum}`);
  return value;
}

function optionalContract(env: EnvironmentMap, name: string): string | undefined {
  const value = env[name]?.trim();
  if (value === undefined || value.length === 0) return undefined;
  if (!isMeAddress(value)) throw new ConfigError(name, "must be a bech32 me1... contract address");
  return value;
}

/** Reads the trusted contracts; at least one must be set, and no address twice. */
export function contractsFromEnv(env: EnvironmentMap): ContractSet {
  const contracts: ContractSet = {
    registry: optionalContract(env, "TAB_REGISTRY_ADDRESS"),
    bond: optionalContract(env, "TAB_BOND_ADDRESS"),
    book: optionalContract(env, "TAB_BOOK_ADDRESS"),
    rounds: optionalContract(env, "TAB_ROUNDS_ADDRESS"),
    vault: optionalContract(env, "TAB_VAULT_ADDRESS"),
  };
  const addresses = contractAddresses(contracts);
  if (addresses.length === 0) throw new ConfigError("TAB_BOOK_ADDRESS", "or another TAB_*_ADDRESS must name a contract to index");
  if (new Set(addresses).size !== addresses.length) throw new ConfigError("TAB_BOOK_ADDRESS", "and the other TAB_*_ADDRESS values must differ");
  return contracts;
}

function flag(env: EnvironmentMap, name: string): boolean {
  const value = env[name]?.trim();
  if (value !== undefined && value !== "" && value !== "0" && value !== "1") throw new ConfigError(name, "must be 0 or 1");
  return value === "1";
}

function webhooksFromEnv(env: EnvironmentMap, network: MeNetwork): WebhookConfig | undefined {
  const allowLocal = flag(env, "INDEXER_WEBHOOK_ALLOW_LOCAL");
  if (allowLocal && network.key === "mainnet") throw new ConfigError("INDEXER_WEBHOOK_ALLOW_LOCAL", "is for local development and is refused on mainnet");
  const masterKey = env["INDEXER_WEBHOOK_KEY"]?.trim() || undefined;
  if (masterKey === undefined) return undefined;
  if (masterKey.length < 32) throw new ConfigError("INDEXER_WEBHOOK_KEY", "must be at least 32 characters");
  const audience = required(env, "INDEXER_PUBLIC_URL");
  let url: URL | undefined;
  try {
    url = new URL(audience);
  } catch {
    url = undefined;
  }
  if (url === undefined || !/^https?:$/.test(url.protocol) || url.origin !== audience) {
    throw new ConfigError("INDEXER_PUBLIC_URL", "must be this service's origin, such as https://api.example, with no path and no trailing slash");
  }
  return { masterKey, audience, allowLocal };
}

/** Loads and checks the configuration, or throws a {@link ConfigError} naming the first bad variable. */
export function loadConfig(env: EnvironmentMap): IndexerConfig {
  const databaseUrl = required(env, "DATABASE_URL");
  if (!/^postgres(ql)?:\/\//.test(databaseUrl)) throw new ConfigError("DATABASE_URL", "must be a postgres:// URL");
  const chain = chainConfigFromEnv(env);
  if (!chain.ok) throw new ConfigError("ME_CHAIN_ID", chain.error.message);
  const live = env["INDEXER_LIVE"]?.trim();
  if (live !== undefined && live !== "" && live !== "0" && live !== "1") throw new ConfigError("INDEXER_LIVE", "must be 0 or 1");
  const ingest = env["INDEXER_INGEST"]?.trim() || "loop";
  if (ingest !== "loop" && ingest !== "request") throw new ConfigError("INDEXER_INGEST", "must be loop or request");
  const tickSecret = env["INDEXER_TICK_SECRET"]?.trim() || undefined;
  if (tickSecret !== undefined && tickSecret.length < 24) throw new ConfigError("INDEXER_TICK_SECRET", "must be at least 24 characters");
  if (ingest === "request" && tickSecret === undefined) throw new ConfigError("INDEXER_TICK_SECRET", "is required when INDEXER_INGEST is request");
  return {
    databaseUrl,
    host: env["INDEXER_HOST"]?.trim() || "127.0.0.1",
    port: integer(env, "INDEXER_PORT", DEFAULT_INDEXER_PORT, 1, 65_535),
    chain: chain.value,
    contracts: contractsFromEnv(env),
    startHeight: integer(env, "INDEXER_START_HEIGHT", undefined, 1, Number.MAX_SAFE_INTEGER),
    chunkHeights: integer(env, "INDEXER_CHUNK_HEIGHTS", DEFAULT_CHUNK_HEIGHTS, 1, 10_000),
    pollIntervalMs: integer(env, "INDEXER_POLL_MS", DEFAULT_POLL_INTERVAL_MS, 250, 600_000),
    confirmations: integer(env, "INDEXER_CONFIRMATIONS", DEFAULT_CONFIRMATIONS, 0, 100),
    live: live !== "0",
    ingest,
    tickSecret,
    apiPerMinute: integer(env, "INDEXER_API_PER_MINUTE", DEFAULT_PER_MINUTE, MIN_PER_MINUTE, 1_000_000),
    trustProxy: flag(env, "INDEXER_TRUST_PROXY"),
    webhooks: webhooksFromEnv(env, chain.value.network),
  };
}

/** The process environment, restricted to what the indexer reads. One name per line. */
export const readProcessEnvironment = (): EnvironmentMap => ({
  DATABASE_URL: process.env.DATABASE_URL,
  INDEXER_HOST: process.env.INDEXER_HOST,
  INDEXER_PORT: process.env.INDEXER_PORT,
  ME_CHAIN_ID: process.env.ME_CHAIN_ID,
  ME_RPC_URL: process.env.ME_RPC_URL,
  ME_REST_URL: process.env.ME_REST_URL,
  TAB_REGISTRY_ADDRESS: process.env.TAB_REGISTRY_ADDRESS,
  TAB_BOND_ADDRESS: process.env.TAB_BOND_ADDRESS,
  TAB_BOOK_ADDRESS: process.env.TAB_BOOK_ADDRESS,
  TAB_ROUNDS_ADDRESS: process.env.TAB_ROUNDS_ADDRESS,
  TAB_VAULT_ADDRESS: process.env.TAB_VAULT_ADDRESS,
  INDEXER_START_HEIGHT: process.env.INDEXER_START_HEIGHT,
  INDEXER_CHUNK_HEIGHTS: process.env.INDEXER_CHUNK_HEIGHTS,
  INDEXER_POLL_MS: process.env.INDEXER_POLL_MS,
  INDEXER_CONFIRMATIONS: process.env.INDEXER_CONFIRMATIONS,
  INDEXER_LIVE: process.env.INDEXER_LIVE,
  INDEXER_INGEST: process.env.INDEXER_INGEST,
  INDEXER_TICK_SECRET: process.env.INDEXER_TICK_SECRET,
  INDEXER_API_PER_MINUTE: process.env.INDEXER_API_PER_MINUTE,
  INDEXER_TRUST_PROXY: process.env.INDEXER_TRUST_PROXY,
  INDEXER_PUBLIC_URL: process.env.INDEXER_PUBLIC_URL,
  INDEXER_WEBHOOK_KEY: process.env.INDEXER_WEBHOOK_KEY,
  INDEXER_WEBHOOK_ALLOW_LOCAL: process.env.INDEXER_WEBHOOK_ALLOW_LOCAL,
});
