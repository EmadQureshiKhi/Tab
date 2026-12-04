/**
 * Which ME network to talk to, and through which endpoints.
 *
 * The networks themselves (chain ids, published endpoints, denoms, fee floor)
 * come from `@tabai/shared`. This module only resolves a choice of network and
 * optional endpoint overrides into one checked {@link MeChainConfig}.
 *
 * Mainnet's published RPC and REST are plain HTTP on a bare IP, so a page served
 * over HTTPS cannot call them directly; it passes the base URLs of a proxy that
 * forwards to them as `rpcUrl` and `restUrl`.
 */

import { ME_MAINNET, ME_TESTNET, networkFor, ok, type MeNetwork, type Result } from "@tabai/shared";

import { invalidInput } from "./errors.js";

/** A fetch implementation; injected in tests, the global one otherwise. */
export type FetchLike = (input: string, init?: { signal?: AbortSignal; method?: string; headers?: Record<string, string>; body?: string }) => Promise<{
  readonly status: number;
  text(): Promise<string>;
}>;

/** One network and the endpoints to reach it by. */
export interface MeChainConfig {
  readonly network: MeNetwork;
  /** CometBFT RPC base URL, without a trailing slash. */
  readonly rpcUrl: string;
  /** Cosmos REST base URL, without a trailing slash. */
  readonly restUrl: string;
  /** The fetch REST reads go through. Defaults to the global `fetch`. */
  readonly fetch?: FetchLike;
}

/** Endpoint overrides, for a proxy or a private node. */
export interface EndpointOverrides {
  readonly rpcUrl?: string | undefined;
  readonly restUrl?: string | undefined;
  readonly fetch?: FetchLike | undefined;
}

/** A network by its key (`testnet`, `mainnet`), its chain id, or as an object. */
export type NetworkChoice = MeNetwork | "testnet" | "mainnet" | string;

function pickNetwork(choice: NetworkChoice): MeNetwork | undefined {
  if (typeof choice !== "string") return choice;
  if (choice === "testnet") return ME_TESTNET;
  if (choice === "mainnet") return ME_MAINNET;
  return networkFor(choice);
}

/** Checks an http(s) base URL and drops a trailing slash. */
export function normaliseBaseUrl(value: string, label: string): Result<string> {
  let parsed: URL;
  try {
    parsed = new URL(value.trim());
  } catch {
    return invalidInput(`${label} must be an absolute http or https URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    return invalidInput(`${label} must use http or https`);
  }
  if (parsed.search !== "" || parsed.hash !== "") return invalidInput(`${label} must not carry a query or fragment`);
  return ok(parsed.toString().replace(/\/+$/, ""));
}

/** Resolves a network and optional endpoint overrides. */
export function chainConfig(choice: NetworkChoice, overrides: EndpointOverrides = {}): Result<MeChainConfig> {
  const network = pickNetwork(choice);
  if (network === undefined) {
    return invalidInput(`unknown ME network ${JSON.stringify(choice)}; use testnet, mainnet, ${ME_TESTNET.chainId} or ${ME_MAINNET.chainId}`);
  }
  const rpc = normaliseBaseUrl(overrides.rpcUrl?.trim() || network.rpcUrl, "rpcUrl");
  if (!rpc.ok) return rpc;
  const rest = normaliseBaseUrl(overrides.restUrl?.trim() || network.restUrl, "restUrl");
  if (!rest.ok) return rest;
  return ok({
    network,
    rpcUrl: rpc.value,
    restUrl: rest.value,
    ...(overrides.fetch === undefined ? {} : { fetch: overrides.fetch }),
  });
}

/**
 * The network named by `ME_CHAIN_ID` (default testnet), with `ME_RPC_URL` and
 * `ME_REST_URL` as overrides. The environment is passed in, so this runs in a
 * browser bundle as well as in Node.
 */
export function chainConfigFromEnv(env: Readonly<Record<string, string | undefined>>): Result<MeChainConfig> {
  return chainConfig(env["ME_CHAIN_ID"]?.trim() || ME_TESTNET.chainId, {
    rpcUrl: env["ME_RPC_URL"],
    restUrl: env["ME_REST_URL"],
  });
}
