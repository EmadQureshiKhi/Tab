/**
 * Where the transaction explainer reads chain facts: one GET against a ME
 * Network REST endpoint, and the reads built on it (a contract's answer, a
 * contract's stored version, a person's ME ID).
 *
 * A node that answered "not found" gave an answer, which the explainer
 * judges; a node that could not be reached is an error and is worded as
 * "could not be read", never as "nothing there".
 */

import { err, HEIGHT_HEADER, isMeAddress, ok, type MeNetwork, type Result } from "@tabai/shared";

import { fromBase64, toBase64, utf8Bytes } from "../bytes.js";
import { meIdFromRest, type MeIdLookup, type MeIdReader } from "../me-id.js";
import type { ChainReader, ContractVersionInfo } from "../queries.js";

/** One REST answer: the HTTP status and the parsed JSON body (or the raw text). */
export interface RestAnswer {
  readonly status: number;
  readonly body: unknown;
}

export interface ReadOptions {
  /** The block whose state to read. The latest when left out. */
  readonly height?: number | undefined;
}

/** Read access to one network. {@link restSource} makes one; a host with its own client can pass its own. */
export interface ChainSource {
  readonly network: MeNetwork;
  /**
   * GETs `path` (starting with `/`) from the network's Cosmos REST API. Any HTTP status is an answer; only a transport failure is an error.
   * With `height`, the state at the end of that block, which a node gives for the header `HEIGHT_HEADER`. A source that ignores it makes a past call read as if it were sent today.
   */
  rest(path: string, options?: ReadOptions): Promise<Result<RestAnswer>>;
}

/** The part of `fetch` this package uses. */
export type FetchLike = (url: string, init: { readonly headers: Record<string, string>; readonly signal: AbortSignal }) => Promise<{ readonly status: number; text(): Promise<string> }>;

export interface RestSourceOptions {
  /** The REST endpoint, when not the network's public one. A page served over HTTPS needs one for mainnet, whose public endpoint is plain HTTP. */
  readonly url?: string;
  readonly fetch?: FetchLike;
  /** Per attempt; 8 seconds by default. */
  readonly timeoutMs?: number;
}

const unread = (message: string): Result<never> => err({ category: "UPSTREAM", code: "CHAIN_UNREACHABLE", message: message.slice(0, 500), retryable: true });

/** Reads over HTTP with `fetch`: two attempts, then an error. */
export function restSource(network: MeNetwork, options: RestSourceOptions = {}): ChainSource {
  const base = (options.url ?? network.restUrl).replace(/\/+$/, "");
  const timeoutMs = options.timeoutMs ?? 8_000;
  return {
    network,
    async rest(path, { height } = {}) {
      const headers = { accept: "application/json", ...(height === undefined ? {} : { [HEIGHT_HEADER]: String(height) }) };
      const get = options.fetch ?? (globalThis.fetch as unknown as FetchLike);
      let failure = "";
      for (let attempt = 0; attempt < 2; attempt += 1) {
        try {
          const response = await get(`${base}${path}`, { headers, signal: AbortSignal.timeout(timeoutMs) });
          const raw = await response.text();
          let body: unknown = raw;
          let parsed = true;
          try {
            body = JSON.parse(raw) as unknown;
          } catch {
            parsed = false;
          }
          // A proxy or a rate limiter speaking for the node, not the node's own answer.
          const notTheNode = [429, 502, 503, 504].includes(response.status) || (response.status >= 500 && !parsed);
          if (!notTheNode) return ok({ status: response.status, body });
          failure = `HTTP ${response.status}`;
        } catch (cause) {
          failure = cause instanceof Error ? cause.message : String(cause);
        }
      }
      return unread(`${network.name} could not be read (${path.split("?")[0]}): ${failure}`);
    },
  };
}

/** Reads one explanation may make; a message with thousands of inner messages must not become thousands of reads. */
export const MAX_READS = 150;

/** `source`, asking each path at each height once and at most `limit` paths in all. */
export function boundedSource(source: ChainSource, limit: number = MAX_READS): ChainSource {
  const asked = new Map<string, Promise<Result<RestAnswer>>>();
  return {
    network: source.network,
    async rest(path, options = {}) {
      const key = `${options.height ?? ""}${path}`;
      const known = asked.get(key);
      if (known !== undefined) return known;
      // A message that leaves out an id or an address gives nothing to ask for.
      if (/\/(?:\/|\?|$)|[?&][^=]+=(?:&|$)/.test(path)) return unread("not read: the message does not name what to read");
      if (asked.size >= limit) return unread(`not read: one explanation makes at most ${limit} chain reads`);
      const answer = source.rest(path, options).catch((cause: unknown) => unread(cause instanceof Error ? cause.message : String(cause)));
      asked.set(key, answer);
      return answer;
    },
  };
}

/** A source for facts no block shows. */
export const unseen = (network: MeNetwork, why: string): ChainSource => ({ network, rest: async () => unread(`not read: ${why}`) });

/** `source` as it stood at the end of block `height`. */
export const atHeight = (source: ChainSource, height: number): ChainSource => ({ network: source.network, rest: (path) => source.rest(path, { height }) });

/** A contract's answer to a smart query; a refusal carries the contract's own words. */
export async function smartQuery(source: ChainSource, contract: string, query: Record<string, unknown>): Promise<Result<unknown>> {
  // URL-safe: the node has no route for a query whose base64 has a slash in it, escaped or not.
  const encoded = toBase64(utf8Bytes(JSON.stringify(query))).replace(/\+/g, "-").replace(/\//g, "_");
  const answer = await source.rest(`/cosmwasm/wasm/v1/contract/${encodeURIComponent(contract)}/smart/${encodeURIComponent(encoded)}`);
  if (!answer.ok) return answer;
  const body = answer.value.body as { data?: unknown; message?: unknown } | null;
  if (answer.value.status === 200 && typeof body === "object" && body !== null && "data" in body) return ok(body.data);
  const message = typeof body?.message === "string" ? body.message : `HTTP ${answer.value.status}`;
  const refused = /query wasm contract failed: ([\s\S]*)$/.exec(message);
  if (refused !== null) {
    const words = (refused[1] ?? "").trim();
    return err({ category: "CHAIN", code: "CONTRACT_ERROR", message: `the contract refused the query: ${words}`.slice(0, 500), retryable: false, details: { contract, contractMessage: words.slice(0, 400) } });
  }
  if (/no such contract/.test(message)) return err({ category: "NOT_FOUND", code: "CONTRACT_NOT_FOUND", message: `there is no contract at ${contract}`, retryable: false });
  return err({ category: "UPSTREAM", code: "QUERY_FAILED", message: `the node could not run a query of ${contract}: ${message}`.slice(0, 500), retryable: true });
}

/**
 * The name and version a contract stores under the raw key `contract_info`
 * (cw2), or `null` when it stores none. The node answers `{"data": null}` for
 * a key that is not there; any other answer without base64 data is an error.
 */
async function storedVersion(source: ChainSource, contract: string): Promise<Result<ContractVersionInfo | null>> {
  const answer = await source.rest(`/cosmwasm/wasm/v1/contract/${encodeURIComponent(contract)}/raw/${encodeURIComponent(toBase64(utf8Bytes("contract_info")))}`);
  if (!answer.ok) return answer;
  const body = answer.value.body as { data?: unknown } | null;
  if (answer.value.status === 200 && typeof body === "object" && body !== null && "data" in body) {
    if (body.data === null || body.data === "") return ok(null);
    const bytes = typeof body.data === "string" ? fromBase64(body.data) : undefined;
    try {
      const info = JSON.parse(new TextDecoder().decode(bytes)) as { contract?: unknown; version?: unknown };
      if (typeof info.contract === "string" && typeof info.version === "string") return ok({ contract: info.contract, version: info.version });
    } catch {
      // Reported below.
    }
  }
  return err({ category: "UPSTREAM", code: "READ_FAILED", message: `the stored version of ${contract} could not be read (HTTP ${answer.value.status})`, retryable: true });
}

/** What `explain` needs of the chain, over a source. */
export const chainReaderOf = (source: ChainSource): ChainReader => ({
  smart: (contract, query) => smartQuery(source, contract, query),
  contractVersion: (contract) => storedVersion(source, contract),
});

/** ME ID reads over a source: a record, "no ME ID", or an error; an outage is never "no ME ID". */
export const meIdReaderOf = (source: ChainSource): MeIdReader => ({
  async read(address: string): Promise<Result<MeIdLookup>> {
    if (!isMeAddress(address)) return err({ category: "VALIDATION", code: "ADDRESS_INVALID", message: `${address} is not a valid me1 address`, retryable: false });
    const answer = await source.rest(`/metaearth/did/did?address=${encodeURIComponent(address)}`);
    return answer.ok ? meIdFromRest(answer.value.status, answer.value.body, address) : answer;
  },
});
