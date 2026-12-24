/**
 * Which ME network, and how this page or script reaches it.
 *
 * Testnet answers over https and lets any page call it, so its name is enough.
 * Mainnet's public nodes are plain http at a bare IP address: a browser will
 * not call them from an https page, and their REST API sends no CORS header, so
 * it is closed to any page. A page therefore reaches mainnet through a proxy on
 * its own server (`@trytabai/me/proxy`), named here by its path.
 */

import { chainConfig, type FetchLike, type MeChainConfig } from "@tabai/chain/light";

import { fail, ok, type Result } from "./error.js";

export type NetworkName = "testnet" | "mainnet";

export interface NetworkOptions {
  readonly network: NetworkName;
  /**
   * How a page reaches Mainnet: where `@trytabai/me/proxy` is mounted, as a
   * path of this site (`/api/me-chain`) or a whole URL. Testnet answers pages
   * itself and never goes through it, so one value serves both networks.
   */
  readonly proxy?: string | undefined;
  /** A REST endpoint of your own, instead of the network's published one. */
  readonly restUrl?: string | undefined;
  /** An RPC endpoint of your own, instead of the network's published one. */
  readonly rpcUrl?: string | undefined;
  /** The fetch every read goes through. Default: the global one. */
  readonly fetch?: FetchLike | undefined;
}

/** The endpoints a call uses. */
export type Endpoint = "restUrl" | "rpcUrl";

/** The page's own address, or `undefined` outside a page. */
const pageUrl = (): string | undefined => (typeof document === "undefined" ? undefined : globalThis.location?.href);

/** The endpoints to use, checked: the caller's own, else the proxy's, else the network's published ones. */
export function resolveNetwork(options: NetworkOptions, needs: readonly Endpoint[]): Result<MeChainConfig> {
  // Plain JavaScript can leave out what the types require.
  const named: unknown = options?.network;
  if (named !== "testnet" && named !== "mainnet") {
    return fail("bad_input", named === undefined ? "No network was named." : `${JSON.stringify(named)} is not an ME network.`, 'Pass `network: "testnet"` or `network: "mainnet"`.');
  }
  const page = pageUrl();
  let proxy: { readonly [E in Endpoint]: string } | undefined;
  if (options.proxy !== undefined && options.network === "mainnet") {
    let base: string;
    try {
      base = new URL(options.proxy, page).href.replace(/\/+$/, "");
    } catch {
      return fail("bad_input", `The proxy ${JSON.stringify(options.proxy)} is not a URL.`, "Pass the path it is mounted at, such as /api/me-chain, or outside a page its whole URL.");
    }
    proxy = { restUrl: `${base}/rest`, rpcUrl: `${base}/rpc` };
  }
  if (options.network === "mainnet" && proxy === undefined && page !== undefined && needs.some((endpoint) => options[endpoint] === undefined)) {
    return fail(
      "needs_proxy",
      "A web page cannot call ME Network Mainnet directly: its public nodes are plain http and closed to other sites.",
      "Mount @trytabai/me/proxy on this site's own server and pass its path as `proxy`.",
    );
  }
  const config = chainConfig(options.network, { restUrl: options.restUrl ?? proxy?.restUrl, rpcUrl: options.rpcUrl ?? proxy?.rpcUrl, fetch: options.fetch });
  return config.ok ? ok(config.value) : fail("bad_input", `The network could not be set up: ${config.error.message}.`, "Check the endpoints.");
}
