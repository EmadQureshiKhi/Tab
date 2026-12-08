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
import { err, ME_MAINNET, ME_TESTNET, ok, type MeNetwork, type Result, type TabError } from "@tabai/shared";

/** Read access to one network. */
export interface ChainReads {
  readonly network: MeNetwork;
  readonly config: MeChainConfig;
  /** One REST GET; any HTTP status is an answer, only a transport failure is an error. */
  rest(path: string): Promise<Result<{ readonly status: number; readonly body: unknown }>>;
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

/**
 * Whether a `/cosmos/tx/v1beta1/txs/<hash>` answer is the node saying the
 * transaction is in no block: HTTP 404, the SDK's NotFound code (5) or its
 * wording. Any other non-200 answer is a failed read, never "not found".
 */
export const txAbsent = (answer: { readonly status: number; readonly body: unknown }): boolean => {
  if (answer.status === 200) return false;
  const body = answer.body as { code?: unknown; message?: unknown } | null;
  return answer.status === 404 || body?.code === 5 || (typeof body?.message === "string" && /not found/i.test(body.message));
};

const base64Json = (value: unknown): string => Buffer.from(JSON.stringify(value), "utf8").toString("base64");

/** Reads over `config`, with `fetchImpl` for RPC (REST uses `config.fetch`). */
export function chainReads(config: MeChainConfig, fetchImpl?: FetchLike): ChainReads {
  const fetchRpc: FetchLike = fetchImpl ?? config.fetch ?? (globalThis.fetch as unknown as FetchLike);
  const rest: ChainReads["rest"] = async (path) => {
    try {
      return ok(await restGet(config, path, { timeoutMs: REST_TIMEOUT_MS, retry: { attempts: 2 } }));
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
    async smart(contract, query) {
      const answer = await rest(`/cosmwasm/wasm/v1/contract/${contract}/smart/${encodeURIComponent(base64Json(query))}`);
      if (!answer.ok) return answer;
      const body = answer.value.body as { data?: unknown; message?: unknown } | null;
      if (answer.value.status === 200 && body !== null && "data" in body) return ok(body.data);
      const message = typeof body?.message === "string" ? body.message : `HTTP ${answer.value.status}`;
      const refused = /query wasm contract failed: ([\s\S]*)$/.exec(message);
      if (refused !== null) {
        return err({
          category: "CHAIN",
          code: "CONTRACT_ERROR",
          message: `the contract refused the query: ${refused[1] ?? ""}`.slice(0, 500),
          retryable: false,
          details: { contract, contractMessage: (refused[1] ?? "").trim().slice(0, 400) },
        });
      }
      if (/no such contract/.test(message)) return err({ category: "NOT_FOUND", code: "CONTRACT_NOT_FOUND", message: `there is no contract at ${contract}`, retryable: false });
      return err(upstream("QUERY_FAILED", `the node could not run a query of ${contract}: ${message}`));
    },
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

/** A 64-digit hex transaction hash, upper-cased, or undefined. */
export function txHashOf(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim().replace(/^0x/i, "");
  return /^[0-9A-Fa-f]{64}$/.test(text) ? text.toUpperCase() : undefined;
}

/** Event attributes as a record (the last value of a repeated key wins). */
export function attributesOf(event: { readonly attributes?: readonly { readonly key?: unknown; readonly value?: unknown }[] }): Record<string, string> {
  const out: Record<string, string> = {};
  for (const attribute of event.attributes ?? []) {
    if (typeof attribute.key === "string") out[attribute.key] = typeof attribute.value === "string" ? attribute.value : "";
  }
  return out;
}

export interface ChainEvent {
  readonly type: string;
  readonly attributes: readonly { readonly key: string; readonly value: string }[];
}

/** The events of a REST `tx_response` or an RPC `tx_result`, checked loosely. */
export function eventsOf(value: unknown): readonly ChainEvent[] {
  const list = (value as { events?: unknown } | null)?.events;
  if (!Array.isArray(list)) return [];
  return list.flatMap((event): ChainEvent[] => {
    if (typeof event !== "object" || event === null || typeof (event as { type?: unknown }).type !== "string") return [];
    const attributes = Array.isArray((event as { attributes?: unknown }).attributes) ? ((event as { attributes: unknown[] }).attributes) : [];
    return [
      {
        type: (event as { type: string }).type,
        attributes: attributes.flatMap((a) =>
          typeof a === "object" && a !== null && typeof (a as { key?: unknown }).key === "string"
            ? [{ key: (a as { key: string }).key, value: typeof (a as { value?: unknown }).value === "string" ? (a as { value: string }).value : "" }]
            : [],
        ),
      },
    ];
  });
}
