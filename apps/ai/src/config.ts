/**
 * AI service configuration, read from the environment and never from a literal.
 *
 * Every name is a direct member read off the process environment on its own
 * line, because `scripts/env-check.mjs` finds reads statically and every read
 * must be declared in the tracked `.env.example`. The Anthropic key is only
 * checked for presence here and handed to the SDK client; it is never logged
 * or echoed.
 */

import { err, isMeAddress, networkFor, ok, type MeNetwork, type Result } from "@tabai/shared";
import type { Deployment } from "@trytabai/explain";

export interface AiEnv {
  readonly AI_PORT?: string | undefined;
  readonly AI_HOST?: string | undefined;
  readonly ANTHROPIC_API_KEY?: string | undefined;
  readonly ME_CHAIN_ID?: string | undefined;
  readonly ME_REST_URL?: string | undefined;
  readonly TAB_BOOK_ADDRESS?: string | undefined;
  readonly TAB_REGISTRY_ADDRESS?: string | undefined;
  readonly TAB_BOND_ADDRESS?: string | undefined;
  readonly TAB_ROUNDS_ADDRESS?: string | undefined;
  readonly TAB_VAULT_ADDRESS?: string | undefined;
  readonly ME_RPC_URL?: string | undefined;
  readonly INDEXER_API_URL?: string | undefined;
  readonly AI_API_TOKEN?: string | undefined;
  readonly AI_ALLOWED_ORIGIN?: string | undefined;
  readonly NEXT_PUBLIC_APP_URL?: string | undefined;
  readonly AI_TRUST_PROXY?: string | undefined;
  readonly AI_RATE_LIMIT_DRAFT_PER_MINUTE?: string | undefined;
  readonly AI_RATE_LIMIT_EXPLAIN_PER_MINUTE?: string | undefined;
  readonly AI_DAILY_DRAFTS?: string | undefined;
  readonly AI_DAILY_EXPLANATIONS?: string | undefined;
}

/** The process environment, restricted to what the AI service reads. One name per line. */
export function processAiEnv(): AiEnv {
  return {
    AI_PORT: process.env.AI_PORT,
    AI_HOST: process.env.AI_HOST,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    ME_CHAIN_ID: process.env.ME_CHAIN_ID,
    ME_REST_URL: process.env.ME_REST_URL,
    TAB_BOOK_ADDRESS: process.env.TAB_BOOK_ADDRESS,
    TAB_REGISTRY_ADDRESS: process.env.TAB_REGISTRY_ADDRESS,
    TAB_BOND_ADDRESS: process.env.TAB_BOND_ADDRESS,
    TAB_ROUNDS_ADDRESS: process.env.TAB_ROUNDS_ADDRESS,
    TAB_VAULT_ADDRESS: process.env.TAB_VAULT_ADDRESS,
    ME_RPC_URL: process.env.ME_RPC_URL,
    INDEXER_API_URL: process.env.INDEXER_API_URL,
    AI_API_TOKEN: process.env.AI_API_TOKEN,
    AI_ALLOWED_ORIGIN: process.env.AI_ALLOWED_ORIGIN,
    NEXT_PUBLIC_APP_URL: process.env.NEXT_PUBLIC_APP_URL,
    AI_TRUST_PROXY: process.env.AI_TRUST_PROXY,
    AI_RATE_LIMIT_DRAFT_PER_MINUTE: process.env.AI_RATE_LIMIT_DRAFT_PER_MINUTE,
    AI_RATE_LIMIT_EXPLAIN_PER_MINUTE: process.env.AI_RATE_LIMIT_EXPLAIN_PER_MINUTE,
    AI_DAILY_DRAFTS: process.env.AI_DAILY_DRAFTS,
    AI_DAILY_EXPLANATIONS: process.env.AI_DAILY_EXPLANATIONS,
  };
}

/** The AI service port, from the project's port map. */
export const DEFAULT_AI_PORT = 44_040;
export const DEFAULT_AI_HOST = "127.0.0.1";

export interface AiConfig {
  readonly port: number;
  readonly host: string;
  readonly network: MeNetwork;
  /** Cosmos REST: the network's published endpoint unless `ME_REST_URL` overrides it. */
  readonly restUrl: string;
  /** Tab's contracts on this network; a missing one makes explanations of it refuse. */
  readonly deployment: Deployment;
  /** The Anthropic key, when set. Never logged. */
  readonly anthropicApiKey: string | undefined;
  /** CometBFT RPC for smart queries and the block time; the network's published one unless `ME_RPC_URL` overrides it. */
  readonly rpcUrl: string;
  /** The indexer read API, for "first payment to this person"; unknown without it. */
  readonly indexerUrl: string | undefined;
  /** The shared bearer token for `/draft` and `/explain`. Unset refuses them. Never logged. */
  readonly apiToken: string | undefined;
  /** The browser origins allowed to call (the web app's own), exactly. */
  readonly allowedOrigins: readonly string[];
  /** Read the client IP from the last `X-Forwarded-For` hop (behind one trusted proxy). */
  readonly trustProxy: boolean;
  readonly draftPerMinute: number;
  readonly explainPerMinute: number;
  /** The most drafts and explanations served in one UTC day, to everyone together. */
  readonly dailyDrafts: number;
  readonly dailyExplanations: number;
}

const invalid = (name: string, why: string): Result<never> =>
  err({
    category: "VALIDATION",
    code: "AI_CONFIG_INVALID",
    message: `${name} ${why}`,
    retryable: false,
    details: { variable: name },
  });

const blank = (value: string | undefined): string | undefined => {
  const trimmed = value?.trim();
  return trimmed === undefined || trimmed.length === 0 ? undefined : trimmed;
};

export function loadAiConfig(env: AiEnv): Result<AiConfig> {
  const chainId = blank(env.ME_CHAIN_ID) ?? "mechain_400-1";
  const network = networkFor(chainId);
  if (network === undefined) return invalid("ME_CHAIN_ID", "must be mechain_400-1 (testnet) or me-chain (mainnet)");

  const portText = blank(env.AI_PORT);
  const port = portText === undefined ? DEFAULT_AI_PORT : Number(portText);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) return invalid("AI_PORT", "must be a TCP port number");

  const restUrl = blank(env.ME_REST_URL) ?? network.restUrl;
  if (!/^https?:\/\/[^\s]+$/.test(restUrl)) return invalid("ME_REST_URL", "must be an http(s) URL");

  const deployment: Record<string, string> = {};
  for (const [kind, name, raw] of [
    ["tab-book", "TAB_BOOK_ADDRESS", env.TAB_BOOK_ADDRESS],
    ["tab-registry", "TAB_REGISTRY_ADDRESS", env.TAB_REGISTRY_ADDRESS],
    ["tab-bond", "TAB_BOND_ADDRESS", env.TAB_BOND_ADDRESS],
    ["tab-rounds", "TAB_ROUNDS_ADDRESS", env.TAB_ROUNDS_ADDRESS],
    // Phase two, testnet only.
    ["tab-vault", "TAB_VAULT_ADDRESS", env.TAB_VAULT_ADDRESS],
  ] as const) {
    const value = blank(raw);
    if (value === undefined) continue;
    if (!isMeAddress(value)) return invalid(name, "must be a bech32 me1... contract address");
    deployment[kind] = value;
  }

  const rpcUrl = blank(env.ME_RPC_URL) ?? network.rpcUrl;
  if (!/^https?:\/\/[^\s]+$/.test(rpcUrl)) return invalid("ME_RPC_URL", "must be an http(s) URL");
  const indexerUrl = blank(env.INDEXER_API_URL);
  if (indexerUrl !== undefined && !/^https?:\/\/[^\s]+$/.test(indexerUrl)) return invalid("INDEXER_API_URL", "must be an http(s) URL");

  const origins: string[] = [];
  for (const [name, raw] of [
    ["AI_ALLOWED_ORIGIN", env.AI_ALLOWED_ORIGIN],
    ["NEXT_PUBLIC_APP_URL", env.NEXT_PUBLIC_APP_URL],
  ] as const) {
    const value = blank(raw);
    if (value === undefined) continue;
    let origin: string;
    try {
      origin = new URL(value).origin;
    } catch {
      return invalid(name, "must be an http(s) URL");
    }
    if (!/^https?:/.test(origin)) return invalid(name, "must be an http(s) URL");
    if (!origins.includes(origin)) origins.push(origin);
    // AI_ALLOWED_ORIGIN, when set, is the allowlist; the app URL is only the default.
    if (name === "AI_ALLOWED_ORIGIN") break;
  }

  const countOf = (raw: string | undefined, name: string, fallback: number): Result<number> => {
    const text = blank(raw);
    if (text === undefined) return ok(fallback);
    const value = Number(text);
    return Number.isInteger(value) && value >= 1 && value <= 10_000 ? ok(value) : invalid(name, "must be a whole number from 1 to 10000");
  };
  const draftPerMinute = countOf(env.AI_RATE_LIMIT_DRAFT_PER_MINUTE, "AI_RATE_LIMIT_DRAFT_PER_MINUTE", 6);
  if (!draftPerMinute.ok) return draftPerMinute;
  const explainPerMinute = countOf(env.AI_RATE_LIMIT_EXPLAIN_PER_MINUTE, "AI_RATE_LIMIT_EXPLAIN_PER_MINUTE", 60);
  if (!explainPerMinute.ok) return explainPerMinute;
  const dailyDrafts = countOf(env.AI_DAILY_DRAFTS, "AI_DAILY_DRAFTS", 200);
  if (!dailyDrafts.ok) return dailyDrafts;
  const dailyExplanations = countOf(env.AI_DAILY_EXPLANATIONS, "AI_DAILY_EXPLANATIONS", 1_000);
  if (!dailyExplanations.ok) return dailyExplanations;
  const apiToken = blank(env.AI_API_TOKEN);
  if (apiToken !== undefined && apiToken.length < 24) return invalid("AI_API_TOKEN", "must be at least 24 characters");

  return ok({
    rpcUrl: rpcUrl.replace(/\/+$/, ""),
    indexerUrl,
    apiToken,
    allowedOrigins: origins,
    trustProxy: blank(env.AI_TRUST_PROXY) === "1",
    draftPerMinute: draftPerMinute.value,
    explainPerMinute: explainPerMinute.value,
    dailyDrafts: dailyDrafts.value,
    dailyExplanations: dailyExplanations.value,
    port,
    host: blank(env.AI_HOST) ?? DEFAULT_AI_HOST,
    network,
    restUrl: restUrl.replace(/\/+$/, ""),
    deployment: deployment as Deployment,
    anthropicApiKey: blank(env.ANTHROPIC_API_KEY),
  });
}
