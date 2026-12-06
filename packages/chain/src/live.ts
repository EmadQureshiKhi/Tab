/**
 * The CometBFT websocket, as a feed of new blocks and of transactions that
 * executed Tab's contracts.
 *
 * One connection carries a `tm.event='NewBlockHeader'` subscription and one
 * `tm.event='Tx' AND execute._contract_address='<contract>'` subscription per
 * contract, up to the node's default of five subscriptions per client. It
 * speaks JSON-RPC over the platform `WebSocket` (Node 22 and browsers), or a
 * constructor passed in.
 *
 * A subscriber treats the feed as a wake-up and a view of the tip, never as
 * the record: separate subscriptions are not ordered against each other, and
 * a dropped connection loses whatever it was carrying, so the record comes
 * from bounded `tx_search` reads (see `indexing.ts`).
 */

import { isMeAddress, ok, type Result } from "@tabai/shared";

import { invalidInput, readFailed } from "./errors.js";
import type { BlockStamp } from "./indexing.js";

/** Most subscriptions one client may hold on a default CometBFT node. */
export const MAX_SUBSCRIPTIONS = 5;

export interface LiveTx {
  readonly contract: string;
  readonly height: number;
  /** 64 upper-case hex digits. */
  readonly hash: string;
}

export interface LiveHandlers {
  onBlock(block: BlockStamp): void;
  onTx(tx: LiveTx): void;
  /** The connection or a subscription failed; the feed is dead and must be reopened. Called once. */
  onError(error: Error): void;
}

export interface LiveFeed {
  /** The contracts whose transactions this feed carries (the first four configured). */
  readonly contracts: readonly string[];
  close(): void;
}

/** The part of a WebSocket the feed uses. */
export interface SocketLike {
  onopen: ((event: unknown) => void) | null;
  onmessage: ((event: { readonly data: unknown }) => void) | null;
  onerror: ((event: unknown) => void) | null;
  onclose: ((event: unknown) => void) | null;
  send(data: string): void;
  close(): void;
}

export type SocketFactory = (url: string) => SocketLike;

export interface LiveOptions {
  /** Builds the socket; the platform `WebSocket` by default. */
  readonly socket?: SocketFactory;
  /** How long the connection and every subscription may take to be acknowledged. Default 15 s. */
  readonly openTimeoutMs?: number;
}

/** `https://host` to `wss://host/websocket`, `http` to `ws`. */
export function websocketUrl(rpcUrl: string): Result<string> {
  let url: URL;
  try {
    url = new URL(rpcUrl);
  } catch {
    return invalidInput(`${rpcUrl} is not a URL`);
  }
  if (url.protocol === "https:") url.protocol = "wss:";
  else if (url.protocol === "http:") url.protocol = "ws:";
  else if (url.protocol !== "ws:" && url.protocol !== "wss:") return invalidInput(`${rpcUrl} is not an http, https, ws or wss URL`);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/websocket`.replace(/\/websocket\/websocket$/, "/websocket");
  return ok(url.toString());
}

const platformSocket = (): SocketFactory | undefined => {
  const ctor = (globalThis as { WebSocket?: new (url: string) => SocketLike }).WebSocket;
  return ctor === undefined ? undefined : (url) => new ctor(url);
};

interface RpcMessage {
  readonly id?: unknown;
  readonly error?: { readonly message?: string; readonly data?: string };
  readonly result?: {
    readonly query?: string;
    readonly data?: { readonly type?: string; readonly value?: Record<string, any> };
    readonly events?: Record<string, readonly string[]>;
  };
}

const seconds = (rfc3339: unknown): number => {
  const parsed = typeof rfc3339 === "string" ? Date.parse(rfc3339) : Number.NaN;
  return Number.isNaN(parsed) ? 0 : Math.floor(parsed / 1000);
};

/** Opens the feed: resolves once the socket is open and every subscription acknowledged. */
export function openLiveFeed(rpcUrl: string, contracts: readonly string[], handlers: LiveHandlers, options: LiveOptions = {}): Promise<Result<LiveFeed>> {
  for (const contract of contracts) if (!isMeAddress(contract)) return Promise.resolve(invalidInput(`${contract} is not a me1 contract address`));
  const endpoint = websocketUrl(rpcUrl);
  if (!endpoint.ok) return Promise.resolve(endpoint);
  const url = endpoint.value;
  const factory = options.socket ?? platformSocket();
  if (factory === undefined) return Promise.resolve(invalidInput("this runtime has no WebSocket; run on Node 22 or later, or pass a socket factory"));
  const watched = contracts.slice(0, MAX_SUBSCRIPTIONS - 1);
  const queries = new Map<number, { readonly query: string; readonly contract: string | null }>([
    [1, { query: "tm.event='NewBlockHeader'", contract: null }],
    ...watched.map((contract, index) => [index + 2, { query: `tm.event='Tx' AND execute._contract_address='${contract}'`, contract }] as const),
  ]);

  return new Promise((resolve) => {
    let socket: SocketLike;
    try {
      socket = factory(url);
    } catch (error) {
      resolve(readFailed(`the websocket at ${url}`, error));
      return;
    }
    let settled = false;
    let dead = false;
    const pending = new Set(queries.keys());
    const timer = setTimeout(() => fail(new Error(`the websocket at ${url} did not open and subscribe in time`)), options.openTimeoutMs ?? 15_000);

    const feed: LiveFeed = {
      contracts: watched,
      close: () => {
        dead = true;
        clearTimeout(timer);
        try {
          socket.close();
        } catch {
          // Closing anyway.
        }
      },
    };

    function fail(error: Error): void {
      if (dead) return;
      dead = true;
      clearTimeout(timer);
      try {
        socket.close();
      } catch {
        // Already closed.
      }
      if (!settled) {
        settled = true;
        resolve(readFailed(`the websocket at ${url}`, error));
      } else {
        handlers.onError(error);
      }
    }

    socket.onopen = () => {
      for (const [id, { query }] of queries) socket.send(JSON.stringify({ jsonrpc: "2.0", id, method: "subscribe", params: { query } }));
    };
    socket.onerror = () => fail(new Error("the websocket failed"));
    socket.onclose = () => fail(new Error("the websocket closed"));
    socket.onmessage = (event) => {
      if (dead) return;
      let message: RpcMessage;
      try {
        message = JSON.parse(typeof event.data === "string" ? event.data : String(event.data)) as RpcMessage;
      } catch {
        return;
      }
      if (message.error !== undefined) {
        fail(new Error(`the node refused a subscription: ${message.error.data ?? message.error.message ?? "unknown"}`));
        return;
      }
      const data = message.result?.data;
      if (data === undefined) {
        // An acknowledgement of a subscription.
        if (typeof message.id === "number" && pending.delete(message.id) && pending.size === 0 && !settled) {
          settled = true;
          clearTimeout(timer);
          resolve(ok(feed));
        }
        return;
      }
      const query = message.result?.query;
      if (data.type === "tendermint/event/NewBlockHeader") {
        const header = data.value?.["header"] as { height?: unknown; time?: unknown } | undefined;
        const height = Number(header?.height);
        if (Number.isSafeInteger(height) && height > 0) handlers.onBlock({ height, time: seconds(header?.time) });
        return;
      }
      if (data.type === "tendermint/event/Tx") {
        const result = data.value?.["TxResult"] as { height?: unknown; result?: { code?: unknown } } | undefined;
        const height = Number(result?.height);
        const code = Number(result?.result?.code ?? 0);
        const hash = message.result?.events?.["tx.hash"]?.[0];
        const contract = [...queries.values()].find((entry) => entry.query === query)?.contract;
        if (contract && typeof hash === "string" && /^[0-9A-Fa-f]{64}$/.test(hash) && Number.isSafeInteger(height) && code === 0) {
          handlers.onTx({ contract, height, hash: hash.toUpperCase() });
        }
      }
    };
  });
}
