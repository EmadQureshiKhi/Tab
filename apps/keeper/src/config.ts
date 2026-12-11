/**
 * Keeper configuration, read from the environment and checked in one place.
 *
 * The signing key is named by the `KEEPER` prefix of `@tabai/chain/node`
 * (`KEEPER_MNEMONIC_FILE`, `KEEPER_MNEMONIC` or `KEEPER_PRIVATE_KEY`, exactly
 * one); this module only records which source is set, never its value.
 * Every name is read on its own line, because `scripts/env-check.mjs` finds
 * reads statically and every read is declared in `.env.example`.
 */

import { chainConfigFromEnv, keySourceFromEnv, type MeChainConfig } from "@tabai/chain/node";
import { isMeAddress } from "@tabai/shared";

export type KeeperEnv = Readonly<Record<string, string | undefined>>;

export const DEFAULT_KEEPER_PORT = 44_030;

export interface KeeperConfig {
  readonly chain: MeChainConfig;
  readonly book: string;
  readonly rounds: string | undefined;
  /** Tab Vault (phase two, testnet only); unset, the vault stage does not run. */
  readonly vault: string | undefined;
  /** tab-bond, for `release_vaults` of replaced vaults. */
  readonly bond: string | undefined;
  readonly indexerUrl: string;
  readonly host: string;
  readonly port: number;
  /** Between ticks of the serve loop. */
  readonly tickMs: number;
  /** Whether a key is configured (its source is read only when the keeper starts). */
  readonly hasKey: boolean;
  /** `false` simulates every action and sends nothing. */
  readonly broadcast: boolean;
  readonly sharedSecret: string | undefined;
  /** Wall-clock seconds without a new block before the chain is reported paused. */
  readonly stallSecs: number;
  /** A gap between consecutive blocks longer than this is a halt. */
  readonly haltGapSecs: number;
  /** How far back a halt still matters: the longest settlement window. */
  readonly haltLookbackSecs: number;
  /** Most transactions one tick sends. */
  readonly maxSends: number;
  /** Most `refresh_limit` transactions one tick sends. */
  readonly maxRefreshes: number;
  /** Least gain, in basis points of the cached limit, worth a refresh. */
  readonly refreshMinGainBps: number;
  /** Refresh anyway when the open total is within this share of the cached limit, in basis points. */
  readonly refreshHeadroomMarginBps: number;
  /** Least block time between two refreshes of one person in one denom. */
  readonly refreshMinIntervalSecs: number;
  /** Least block time between two claims of one skipped or refused Merkle leaf. */
  readonly claimRetrySecs: number;
  /** How long a broadcast whose outcome is unknown holds every other send. */
  readonly pendingHoldSecs: number;
  /** Least block time between two retries of one held vault hook. */
  readonly vaultRetryIntervalSecs: number;
  /**
   * Settle due tabs for people who gave this keeper's key a settlement grant
   * (authz on tab-book), within the grant. Off unless `KEEPER_DELEGATED_SETTLE=1`.
   */
  readonly delegatedSettle: boolean;
  /** A granted tab is settled once its oldest unsettled delivery is within this many seconds of its settle_by. */
  readonly delegatedSettleMarginSecs: number;
  /**
   * The most the keeper's key may pay in fees per UTC day, in base units of
   * the fee denom, read back from the chain before every signature. Required
   * to broadcast on mainnet; unset elsewhere, no budget applies.
   */
  readonly feeBudgetPerDay: bigint | undefined;
}

export class ConfigError extends Error {
  readonly variable: string;

  constructor(variable: string, why: string) {
    super(`${variable} ${why}`);
    this.name = "ConfigError";
    this.variable = variable;
  }
}

function integer(env: KeeperEnv, name: string, fallback: number, minimum: number, maximum: number): number {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) throw new ConfigError(name, "must be a non-negative integer");
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) throw new ConfigError(name, `must be between ${minimum} and ${maximum}`);
  return value;
}

function contract(env: KeeperEnv, name: string, required: boolean): string | undefined {
  const value = env[name]?.trim();
  if (value === undefined || value === "") {
    if (required) throw new ConfigError(name, "is required and is unset or empty");
    return undefined;
  }
  if (!isMeAddress(value)) throw new ConfigError(name, "must be a bech32 me1... contract address");
  return value;
}

export function loadConfig(env: KeeperEnv): KeeperConfig {
  const chain = chainConfigFromEnv(env);
  if (!chain.ok) throw new ConfigError("ME_CHAIN_ID", chain.error.message);
  const indexerUrl = env["INDEXER_API_URL"]?.trim().replace(/\/+$/, "");
  if (indexerUrl === undefined || indexerUrl === "") throw new ConfigError("INDEXER_API_URL", "is required and is unset or empty");
  if (!/^https?:\/\/[^\s]+$/.test(indexerUrl)) throw new ConfigError("INDEXER_API_URL", "must be an http(s) URL");
  const key = keySourceFromEnv(env, "KEEPER");
  if (!key.ok) throw new ConfigError("KEEPER_MNEMONIC_FILE", key.error.message);
  const broadcastRaw = env["KEEPER_BROADCAST"]?.trim();
  if (broadcastRaw !== undefined && broadcastRaw !== "" && broadcastRaw !== "0" && broadcastRaw !== "1") {
    throw new ConfigError("KEEPER_BROADCAST", "must be 0 or 1");
  }
  const hasKey = key.value !== undefined;
  const broadcast = broadcastRaw === undefined || broadcastRaw === "" ? hasKey : broadcastRaw === "1";
  if (broadcast && !hasKey) throw new ConfigError("KEEPER_BROADCAST", "is 1 but no KEEPER_MNEMONIC_FILE, KEEPER_MNEMONIC or KEEPER_PRIVATE_KEY is set");
  const secret = env["KEEPER_SHARED_SECRET"]?.trim();
  const delegatedRaw = env["KEEPER_DELEGATED_SETTLE"]?.trim();
  if (delegatedRaw !== undefined && delegatedRaw !== "" && delegatedRaw !== "0" && delegatedRaw !== "1") {
    throw new ConfigError("KEEPER_DELEGATED_SETTLE", "must be 0 or 1");
  }
  const delegatedSettle = delegatedRaw === "1";
  if (delegatedSettle && !hasKey) throw new ConfigError("KEEPER_DELEGATED_SETTLE", "is 1 but no keeper key is set: grants are held by the keeper's address");
  const feeBudgetPerDay = feeBudget(env, "KEEPER_FEE_BUDGET_UMEC_PER_DAY");
  if (broadcast && feeBudgetPerDay === undefined && chain.value.network.key === "mainnet") {
    throw new ConfigError("KEEPER_FEE_BUDGET_UMEC_PER_DAY", "is required to broadcast on mainnet: set the most the keeper's key may pay in fees per UTC day");
  }
  return {
    chain: chain.value,
    book: contract(env, "TAB_BOOK_ADDRESS", true) as string,
    rounds: contract(env, "TAB_ROUNDS_ADDRESS", false),
    vault: contract(env, "TAB_VAULT_ADDRESS", false),
    bond: contract(env, "TAB_BOND_ADDRESS", false),
    indexerUrl,
    host: env["KEEPER_HOST"]?.trim() || "127.0.0.1",
    port: integer(env, "KEEPER_PORT", DEFAULT_KEEPER_PORT, 1, 65_535),
    tickMs: integer(env, "KEEPER_TICK_MS", 30_000, 1_000, 3_600_000),
    hasKey,
    broadcast,
    sharedSecret: secret === undefined || secret === "" ? undefined : secret,
    stallSecs: integer(env, "KEEPER_STALL_SECS", 60, 10, 86_400),
    haltGapSecs: integer(env, "KEEPER_HALT_GAP_SECS", 600, 30, 86_400),
    haltLookbackSecs: integer(env, "KEEPER_HALT_LOOKBACK_SECS", 86_400, 60, 30 * 86_400),
    maxSends: integer(env, "KEEPER_MAX_SENDS", 20, 1, 500),
    maxRefreshes: integer(env, "KEEPER_MAX_REFRESHES", 5, 0, 100),
    refreshMinGainBps: integer(env, "KEEPER_REFRESH_MIN_GAIN_BPS", 100, 0, 10_000),
    refreshHeadroomMarginBps: integer(env, "KEEPER_REFRESH_HEADROOM_MARGIN_BPS", 1_000, 0, 10_000),
    refreshMinIntervalSecs: integer(env, "KEEPER_REFRESH_MIN_INTERVAL_SECS", 300, 0, 86_400),
    claimRetrySecs: integer(env, "KEEPER_CLAIM_RETRY_SECS", 1_800, 60, 7 * 86_400),
    pendingHoldSecs: integer(env, "KEEPER_PENDING_HOLD_SECS", 600, 30, 86_400),
    vaultRetryIntervalSecs: integer(env, "KEEPER_VAULT_RETRY_INTERVAL_SECS", 600, 0, 86_400),
    delegatedSettle,
    delegatedSettleMarginSecs: integer(env, "KEEPER_DELEGATED_SETTLE_MARGIN_SECS", 120, 0, 30 * 86_400),
    feeBudgetPerDay,
  };
}

/** A positive whole number of base units, or undefined when unset. */
function feeBudget(env: KeeperEnv, name: string): bigint | undefined {
  const raw = env[name]?.trim();
  if (raw === undefined || raw === "") return undefined;
  if (!/^[1-9][0-9]{0,18}$/.test(raw)) throw new ConfigError(name, "must be a positive whole number of base units of the fee denom");
  return BigInt(raw);
}

/** The process environment, restricted to what the keeper reads. One name per line. */
export const processEnv = (): KeeperEnv => ({
  ME_CHAIN_ID: process.env.ME_CHAIN_ID,
  ME_RPC_URL: process.env.ME_RPC_URL,
  ME_REST_URL: process.env.ME_REST_URL,
  TAB_BOOK_ADDRESS: process.env.TAB_BOOK_ADDRESS,
  TAB_ROUNDS_ADDRESS: process.env.TAB_ROUNDS_ADDRESS,
  TAB_VAULT_ADDRESS: process.env.TAB_VAULT_ADDRESS,
  TAB_BOND_ADDRESS: process.env.TAB_BOND_ADDRESS,
  INDEXER_API_URL: process.env.INDEXER_API_URL,
  KEEPER_HOST: process.env.KEEPER_HOST,
  KEEPER_PORT: process.env.KEEPER_PORT,
  KEEPER_TICK_MS: process.env.KEEPER_TICK_MS,
  KEEPER_BROADCAST: process.env.KEEPER_BROADCAST,
  KEEPER_SHARED_SECRET: process.env.KEEPER_SHARED_SECRET,
  KEEPER_STALL_SECS: process.env.KEEPER_STALL_SECS,
  KEEPER_HALT_GAP_SECS: process.env.KEEPER_HALT_GAP_SECS,
  KEEPER_HALT_LOOKBACK_SECS: process.env.KEEPER_HALT_LOOKBACK_SECS,
  KEEPER_MAX_SENDS: process.env.KEEPER_MAX_SENDS,
  KEEPER_MAX_REFRESHES: process.env.KEEPER_MAX_REFRESHES,
  KEEPER_REFRESH_MIN_GAIN_BPS: process.env.KEEPER_REFRESH_MIN_GAIN_BPS,
  KEEPER_REFRESH_HEADROOM_MARGIN_BPS: process.env.KEEPER_REFRESH_HEADROOM_MARGIN_BPS,
  KEEPER_REFRESH_MIN_INTERVAL_SECS: process.env.KEEPER_REFRESH_MIN_INTERVAL_SECS,
  KEEPER_CLAIM_RETRY_SECS: process.env.KEEPER_CLAIM_RETRY_SECS,
  KEEPER_PENDING_HOLD_SECS: process.env.KEEPER_PENDING_HOLD_SECS,
  KEEPER_VAULT_RETRY_INTERVAL_SECS: process.env.KEEPER_VAULT_RETRY_INTERVAL_SECS,
  KEEPER_DELEGATED_SETTLE: process.env.KEEPER_DELEGATED_SETTLE,
  KEEPER_DELEGATED_SETTLE_MARGIN_SECS: process.env.KEEPER_DELEGATED_SETTLE_MARGIN_SECS,
  KEEPER_FEE_BUDGET_UMEC_PER_DAY: process.env.KEEPER_FEE_BUDGET_UMEC_PER_DAY,
  KEEPER_MNEMONIC_FILE: process.env.KEEPER_MNEMONIC_FILE,
  KEEPER_MNEMONIC: process.env.KEEPER_MNEMONIC,
  KEEPER_PRIVATE_KEY: process.env.KEEPER_PRIVATE_KEY,
});
