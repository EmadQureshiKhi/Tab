/**
 * The only way this service sends a request to an address a stranger chose.
 *
 * What it must never do is let that stranger reach what only this machine can:
 * the host's metadata service, a neighbour on a private network, itself. So:
 *
 * - https on port 443 only, a real host name (no IP literal), no credentials;
 * - the name is resolved here, and one address that is not on the public
 *   internet refuses the whole name;
 * - the connection goes to the address that was checked. The name is never
 *   resolved a second time, so it cannot point elsewhere by then;
 * - redirects are not followed;
 * - five seconds for all of it, resolving included, whatever the endpoint says
 *   or does not say, and no connection left open after;
 * - the answer's body is not read, except up to 1 KiB of a challenge's, and
 *   nothing the other side said is ever repeated to the caller.
 *
 * `local` is for development: it also allows http, any port and this machine's
 * own loopback addresses, and nothing else private. `config.ts` refuses it on
 * mainnet.
 */

import { lookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage, type RequestOptions } from "node:http";
import { request as httpsRequest } from "node:https";
import { BlockList, isIP } from "node:net";

export const SEND_TIMEOUT_MS = 5_000;
const MAX_ANSWER_BYTES = 1024;
export const MAX_URL_LENGTH = 500;
const USER_AGENT = "Tab-Webhooks/1";

/** IPv4 blocks that are not public hosts: this network, private, shared (carrier-grade NAT), loopback, link-local (cloud metadata), documentation, benchmarking, relays, multicast, reserved. */
const NOT_PUBLIC_V4: readonly (readonly [string, number])[] = [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
];

/** Inside the public IPv6 block `2000::/3`, what still is not a plain host: protocol assignments with Teredo, documentation, 6to4 (which wraps an IPv4 address). */
const NOT_PUBLIC_V6: readonly (readonly [string, number])[] = [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
];

const blockedV4 = new BlockList();
for (const [address, prefix] of NOT_PUBLIC_V4) blockedV4.addSubnet(address, prefix, "ipv4");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");
const blockedV6 = new BlockList();
for (const [address, prefix] of NOT_PUBLIC_V6) blockedV6.addSubnet(address, prefix, "ipv6");
const loopback = new BlockList();
loopback.addSubnet("127.0.0.0", 8, "ipv4");
loopback.addAddress("::1", "ipv6");

/**
 * Whether an address belongs to a host on the public internet. IPv6 is allowed
 * by the one block the internet uses, so everything else, mapped and translated
 * IPv4 addresses included, is refused without being listed.
 */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blockedV4.check(address, "ipv4");
  if (family === 6) return globalV6.check(address, "ipv6") && !blockedV6.check(address, "ipv6");
  return false;
}

const isLoopback = (address: string): boolean => {
  const family = isIP(address);
  return family !== 0 && loopback.check(address, family === 4 ? "ipv4" : "ipv6");
};

/** `[::1]` as `::1`. */
const bare = (hostname: string): string => hostname.replace(/^\[|\]$/g, "");

/** The URL when it may be an endpoint, or one sentence on why not. */
export function checkEndpoint(raw: string, local = false): URL | string {
  if (raw.length > MAX_URL_LENGTH) return `an endpoint's URL is at most ${MAX_URL_LENGTH} characters`;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return "the endpoint is not a URL";
  }
  if (url.username !== "" || url.password !== "") return "an endpoint's URL may not carry a user name or a password";
  if (url.hash !== "") return "an endpoint's URL may not have a #fragment";
  const host = bare(url.hostname);
  if (local && (url.protocol === "http:" || url.protocol === "https:") && (host === "localhost" || isLoopback(host))) return url;
  if (url.protocol !== "https:") return "an endpoint must be https";
  if (url.port !== "") return "an endpoint must use port 443";
  if (isIP(host) !== 0) return "an endpoint is a host name, not an IP address";
  if (!host.includes(".") || host.endsWith(".")) return "an endpoint is a full host name, such as hooks.example.com";
  return url;
}

export type Sent =
  | { readonly ok: true; readonly status: number; readonly body: string }
  /** `status` when the endpoint did answer. `reason` is a sentence of ours, never the endpoint's words. */
  | { readonly ok: false; readonly status: number | null; readonly reason: string };

export type Resolve = (host: string) => Promise<readonly string[]>;

const resolveHost: Resolve = async (host) => (await lookup(host, { all: true, verbatim: true })).map((entry) => entry.address);

export interface OutboundOptions {
  readonly local?: boolean;
  readonly timeoutMs?: number;
  /** For tests. */
  readonly resolve?: Resolve;
  readonly connect?: Partial<RequestOptions> & { readonly ca?: string };
}

export interface Outbound {
  readonly local: boolean;
  /** Posts `body`, never throws. `readAnswer` keeps the first KiB of the answer. */
  post(url: string, body: string, headers: Readonly<Record<string, string>>, readAnswer?: boolean): Promise<Sent>;
}

const TIMED_OUT = "the endpoint did not answer in time";
const NOT_PUBLIC = "the endpoint's name does not lead to a public address";

function reasonFor(error: unknown): string {
  const code = String((error as { code?: unknown } | null)?.code ?? "");
  if (/^(ERR_TLS|CERT_|DEPTH_ZERO|SELF_SIGNED|UNABLE_TO|ERR_SSL|EPROTO)/.test(code)) return "the endpoint's TLS certificate or handshake was not accepted";
  return "the connection to the endpoint failed";
}

async function answerText(response: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of response) {
    chunks.push(chunk as Buffer);
    size += (chunk as Buffer).length;
    if (size >= MAX_ANSWER_BYTES) break;
  }
  return Buffer.concat(chunks).subarray(0, MAX_ANSWER_BYTES).toString("utf8");
}

export function createOutbound(options: OutboundOptions = {}): Outbound {
  const local = options.local ?? false;
  const resolve = options.resolve ?? resolveHost;
  const timeoutMs = options.timeoutMs ?? SEND_TIMEOUT_MS;

  /** The one address to connect to, or why there is none. */
  const addressFor = async (url: URL): Promise<{ address: string } | { reason: string }> => {
    const host = bare(url.hostname);
    const isLocal = local && (host === "localhost" || isLoopback(host));
    if (isLocal) return { address: host === "localhost" ? "127.0.0.1" : host };
    let addresses: readonly string[];
    try {
      addresses = await resolve(host);
    } catch {
      return { reason: "the endpoint's name does not resolve" };
    }
    if (addresses.length === 0) return { reason: "the endpoint's name does not resolve" };
    // One private address among public ones is how a name is made to slip through: refuse them all.
    if (!addresses.every(isPublicAddress)) return { reason: NOT_PUBLIC };
    // IPv4 first: many hosts have no route to IPv6.
    return { address: addresses.find((address) => isIP(address) === 4) ?? (addresses[0] as string) };
  };

  return {
    local,
    async post(raw, body, headers, readAnswer = false) {
      const url = checkEndpoint(raw, local);
      if (typeof url === "string") return { ok: false, status: null, reason: url };
      const abort = new AbortController();
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<Sent>((done) => {
        timer = setTimeout(() => {
          done({ ok: false, status: null, reason: TIMED_OUT });
          abort.abort();
        }, timeoutMs);
      });
      const send = async (): Promise<Sent> => {
        const target = await addressFor(url);
        if ("reason" in target) return { ok: false, status: null, reason: target.reason };
        const secure = url.protocol === "https:";
        const payload = Buffer.from(body, "utf8");
        const response = await new Promise<IncomingMessage>((done, fail) => {
          const request = (secure ? httpsRequest : httpRequest)(
            {
              // A connection of its own, never one a pool kept for another name.
              agent: false,
              ...options.connect,
              host: target.address,
              port: options.connect?.port ?? (url.port === "" ? (secure ? 443 : 80) : Number(url.port)),
              // The certificate is checked against the name, though the connection goes to the address.
              // Only the local setting allows an address in the URL, and TLS has no name for one.
              ...(secure && isIP(bare(url.hostname)) === 0 ? { servername: bare(url.hostname) } : {}),
              method: "POST",
              path: `${url.pathname}${url.search}`,
              signal: abort.signal,
              headers: { ...headers, host: url.host, "content-type": "application/json", "content-length": payload.length, "user-agent": USER_AGENT, connection: "close" },
            },
            done,
          );
          // A 101 hands its connection over: it is an answer like any other, and nobody wants the connection.
          request.on("upgrade", (answer, socket) => {
            socket.destroy();
            done(answer);
          });
          request.on("error", fail);
          // The last thing a request says, whatever came before: nothing waits past it.
          request.on("close", () => fail(new Error("the connection closed")));
          request.end(payload);
        });
        const status = response.statusCode ?? 0;
        const taken = status >= 200 && status < 300;
        const answer = taken && readAnswer ? await answerText(response) : "";
        response.on("error", () => {});
        response.destroy();
        if (taken) return { ok: true, status, body: answer };
        return { ok: false, status, reason: status >= 300 && status < 400 ? `the endpoint answered ${status}, a redirect, which is not followed` : `the endpoint answered ${status}` };
      };
      try {
        // All of it is raced, not only what can be aborted: a lookup cannot be.
        return await Promise.race([send().catch((error: unknown): Sent => ({ ok: false, status: null, reason: reasonFor(error) })), late]);
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
