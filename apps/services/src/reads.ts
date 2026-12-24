/**
 * Read-only access to ME Network for the services: Cosmos REST, CometBFT RPC
 * (JSON-RPC over GET) and contract smart queries, for testnet and mainnet.
 *
 * Every tool answers for the network the caller names (`"network": "testnet"`
 * or `"mainnet"`), defaulting to the network the service runs on. Nothing
 * here signs or sends: the services only read.
 *
 * Every failure is a typed error. A node that answered "not found" is an
 * answer (`status` 404-like bodies are returned to the caller to judge), a
 * node that could not be reached is an error, never "nothing there".
 *
 * The gateway drops an upstream call after 20 s and charges nothing for it,
 * so every read here fits inside that: one REST read is at most two attempts
 * of {@link REST_TIMEOUT_MS}, one RPC read at most {@link RPC_TIMEOUT_MS}.
 */

import { chainConfig, restGet, type FetchLike, type MeChainConfig } from "@tabai/chain";
import { smartQuery } from "@trytabai/explain";
import { err, ME_MAINNET, ME_TESTNET, ok, type MeNetwork, type Result, type TabError } from "@tabai/shared";

/** Read access to one network. */
export interface ChainReads {
  readonly network: MeNetwork;
  readonly config: MeChainConfig;
  /** One REST GET, of the state at the end of block `height` when one is given; any HTTP status is an answer, only a transport failure is an error. */
  rest(path: string, options?: { readonly height?: number | undefined }): Promise<Result<{ readonly status: number; readonly body: unknown }>>;
  /** One REST GET that must answer 200. */
  restOk(path: string, what: string): Promise<Result<unknown>>;
  /** One JSON-RPC method over GET; `params` are sent quoted as CometBFT expects. */
  rpc(method: string, params?: Readonly<Record<string, string | number>>): Promise<Result<unknown>>;
  /** A contract smart query; a refusal carries the contract's text in `details.contractMessage`. */
  smart(contract: string, query: Record<string, unknown>): Promise<Result<unknown>>;
}

export const upstream = (code: string, message: string, retryable = true): TabError => ({ category: "UPSTREAM", code, message: message.slice(0, 500), retryable });
export const invalid = (code: string, message: string): TabError => ({ category: "VALIDATION", code, message, retryable: false });

/** One REST attempt; two attempts fit inside the gateway's 20 s with room for the tool's other reads. */
export const REST_TIMEOUT_MS = 6_000;
/** One RPC read (a `tx_search` can be slow on a busy node). */
export const RPC_TIMEOUT_MS = 10_000;

/** Reads over `config`, with `fetchImpl` for RPC (REST uses `config.fetch`). */
export function chainReads(config: MeChainConfig, fetchImpl?: FetchLike): ChainReads {
  const fetchRpc: FetchLike = fetchImpl ?? config.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const rest: ChainReads["rest"] = async (path, { height } = {}) => {
    try {
      return ok(await restGet(config, path, { height, timeoutMs: REST_TIMEOUT_MS, retry: { attempts: 2 } }));
    } catch (cause) {
      return err(upstream("CHAIN_UNREACHABLE", `${config.network.name} REST ${path.split("?")[0]} could not be read: ${cause instanceof Error ? cause.message : String(cause)}`));
    }
  };
  return {
    network: config.network,
    config,
    rest,
    async restOk(path, what) {
      const answer = await rest(path);
      if (!answer.ok) return answer;
      if (answer.value.status !== 200) {
        const message = (answer.value.body as { message?: unknown } | null)?.message;
        return err(upstream("CHAIN_READ_FAILED", `reading ${what} failed (HTTP ${answer.value.status}${typeof message === "string" ? `: ${message}` : ""})`));
      }
      return ok(answer.value.body);
    },
    async rpc(method, params = {}) {
      const query = Object.entries(params)
        .map(([key, value]) => `${key}=${encodeURIComponent(typeof value === "number" ? String(value) : `"${value}"`)}`)
        .join("&");
      const url = `${config.rpcUrl}/${method}${query === "" ? "" : `?${query}`}`;
      try {
        const response = await fetchRpc(url, { signal: AbortSignal.timeout(RPC_TIMEOUT_MS), headers: { accept: "application/json" } });
        const body = JSON.parse(await response.text()) as { result?: unknown; error?: { data?: unknown; message?: unknown } };
        if (body.error !== undefined) {
          const data = typeof body.error.data === "string" ? body.error.data : typeof body.error.message === "string" ? body.error.message : "error";
          return err({ category: "UPSTREAM", code: "RPC_ERROR", message: data.slice(0, 500), retryable: false });
        }
        return ok(body.result);
      } catch (cause) {
        return err(upstream("CHAIN_UNREACHABLE", `${config.network.name} RPC ${method} could not be read: ${cause instanceof Error ? cause.message : String(cause)}`));
      }
    },
    smart: (contract, query) => smartQuery({ network: config.network, rest }, contract, query),
  };
}

/** The reads for each network, built once; `pick` resolves a caller's `network` field. */
export interface NetworkReads {
  /** The network the service runs on. */
  readonly home: ChainReads;
  pick(choice: unknown): Result<ChainReads>;
}

export function networkReads(home: MeChainConfig, options: { readonly mainnet?: MeChainConfig; readonly testnet?: MeChainConfig; readonly fetch?: FetchLike } = {}): NetworkReads {
  const build = (config: MeChainConfig): ChainReads => chainReads(config, options.fetch);
  const homeReads = build(home);
  const other = (network: MeNetwork): MeChainConfig | undefined => {
    if (network.chainId === home.network.chainId) return home;
    const given = network.chainId === ME_MAINNET.chainId ? options.mainnet : options.testnet;
    if (given !== undefined) return given;
    const made = chainConfig(network, options.fetch === undefined ? {} : { fetch: options.fetch });
    return made.ok ? made.value : undefined;
  };
  const cache = new Map<string, ChainReads>([[home.network.chainId, homeReads]]);
  return {
    home: homeReads,
    pick(choice) {
      if (choice === undefined || choice === null || choice === "") return ok(homeReads);
      const network =
        choice === "testnet" || choice === ME_TESTNET.chainId ? ME_TESTNET : choice === "mainnet" || choice === ME_MAINNET.chainId ? ME_MAINNET : undefined;
      if (network === undefined) return err(invalid("NETWORK_UNKNOWN", 'network must be "testnet" or "mainnet"'));
      const cached = cache.get(network.chainId);
      if (cached !== undefined) return ok(cached);
      const config = other(network);
      if (config === undefined) return err(invalid("NETWORK_UNKNOWN", `no endpoints are known for ${network.name}`));
      const reads = build(config);
      cache.set(network.chainId, reads);
      return ok(reads);
    },
  };
}
