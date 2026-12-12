/**
 * Contract addresses per network: one typed config.
 *
 * Two sources, in this order:
 * 1. `NEXT_PUBLIC_<CONTRACT>_<NETWORK>`, read on the server at request time,
 *    so a deployment can point at new addresses without a rebuild:
 *    process.env.NEXT_PUBLIC_TAB_BOOK_TESTNET, process.env.NEXT_PUBLIC_TAB_REGISTRY_TESTNET,
 *    process.env.NEXT_PUBLIC_TAB_BOND_TESTNET, process.env.NEXT_PUBLIC_TAB_ROUNDS_TESTNET,
 *    process.env.NEXT_PUBLIC_TAB_PROBE_TESTNET, process.env.NEXT_PUBLIC_TAB_VAULT_TESTNET,
 *    process.env.NEXT_PUBLIC_TAB_BOOK_MAINNET,
 *    process.env.NEXT_PUBLIC_TAB_REGISTRY_MAINNET, process.env.NEXT_PUBLIC_TAB_BOND_MAINNET,
 *    process.env.NEXT_PUBLIC_TAB_ROUNDS_MAINNET, process.env.NEXT_PUBLIC_TAB_PROBE_MAINNET,
 *    process.env.NEXT_PUBLIC_TAB_VAULT_MAINNET (Tab Vault is phase two, testnet only: leave it unset).
 * 2. `deployments.ts`, generated from the deploy records.
 *
 * A value that is not a valid `me1` address is ignored rather than trusted, and
 * a kind with no address is "not deployed on this network": every screen that
 * needs it says so instead of showing anything.
 */

import { isMeAddress } from "@tabai/shared";

import { APP_CONTRACT_KINDS, type AppContractKind, type ContractAddresses } from "./contract-kinds";
import { DEPLOYMENTS } from "./deployments";

export type NetworkKey = "testnet" | "mainnet";

const ENV_PART: Readonly<Record<AppContractKind, string>> = {
  "tab-book": "TAB_BOOK",
  "tab-registry": "TAB_REGISTRY",
  "tab-bond": "TAB_BOND",
  "tab-rounds": "TAB_ROUNDS",
  "tab-vault": "TAB_VAULT",
  probe: "TAB_PROBE",
};

/** The environment variable that overrides `kind` on `network`. */
export const contractEnvName = (kind: AppContractKind, network: NetworkKey): string =>
  `NEXT_PUBLIC_${ENV_PART[kind]}_${network.toUpperCase()}`;

/** Every override name, for the docs and the tests. */
export const CONTRACT_ENV_NAMES: readonly string[] = (["testnet", "mainnet"] as const).flatMap((network) =>
  APP_CONTRACT_KINDS.map((kind) => contractEnvName(kind, network)),
);

/** Resolves the addresses for one network from an environment record and the generated table. */
export function resolveContracts(
  network: NetworkKey,
  env: Readonly<Record<string, string | undefined>>,
  generated: Readonly<Record<NetworkKey, ContractAddresses>> = DEPLOYMENTS,
): ContractAddresses {
  const out: ContractAddresses = {};
  for (const kind of APP_CONTRACT_KINDS) {
    const override = env[contractEnvName(kind, network)]?.trim();
    const candidate = override !== undefined && override !== "" ? override : generated[network][kind];
    if (candidate !== undefined && isMeAddress(candidate)) out[kind] = candidate;
  }
  return out;
}

/** The same, from the server's own environment. */
export function serverContracts(network: NetworkKey): ContractAddresses {
  const env: Readonly<Record<string, string | undefined>> = process.env;
  return resolveContracts(network, env);
}

/** Whether Tab is live on a network: its tab book, which every owner screen reads, is deployed there. */
export function tabLive(contracts: ContractAddresses): boolean {
  return contracts["tab-book"] !== undefined;
}

/**
 * Whether this server can reach the AI service for `network`: it knows that
 * network's service and holds its token (process.env.AI_API_TOKEN).
 */
export function aiConfigured(network: NetworkKey, env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return aiServiceUrl(network, env) !== undefined && (env["AI_API_TOKEN"]?.trim() ?? "") !== "";
}

/**
 * Where the AI service for a network lives (process.env.NEXT_PUBLIC_AI_URL_TESTNET,
 * process.env.NEXT_PUBLIC_AI_URL_MAINNET), or `undefined` when the deployment
 * has none. Each service reads one network's chain, so a draft for Mainnet
 * never goes to the Testnet one. The app reaches it through its own `/api/ai`
 * routes, so the browser never needs the service to allow its origin.
 */
export function aiServiceUrl(network: NetworkKey, env: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
  const raw = env[`NEXT_PUBLIC_AI_URL_${network.toUpperCase()}`]?.trim();
  if (raw === undefined || raw === "") return undefined;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.toString().replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}

/**
 * The indexer's read API for a network (process.env.NEXT_PUBLIC_INDEXER_URL_TESTNET,
 * process.env.NEXT_PUBLIC_INDEXER_URL_MAINNET), read on the server at request
 * time, or `undefined` when the deployment has none. The browser reaches it
 * through this app's `/api/indexer/<network>` route, so the indexer needs no
 * CORS and its address can change without a rebuild.
 */
export function indexerUrl(network: NetworkKey, env: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
  const raw = env[`NEXT_PUBLIC_INDEXER_URL_${network.toUpperCase()}`]?.trim();
  if (raw === undefined || raw === "") return undefined;
  try {
    const url = new URL(raw);
    if (url.protocol !== "http:" && url.protocol !== "https:") return undefined;
    return url.toString().replace(/\/+$/, "");
  } catch {
    return undefined;
  }
}
