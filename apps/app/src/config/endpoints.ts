/**
 * Which endpoints the browser uses for each network.
 *
 * Testnet's RPC and REST are HTTPS with open CORS, so the browser calls them
 * directly. Mainnet's are plain HTTP on a bare IP, which a page served over
 * HTTPS may not call, so the browser goes through this app's own allowlisted
 * proxy (`/api/chain/mainnet/rest` and `/api/chain/mainnet/rpc`). The proxy
 * URLs are absolute, built from the page's origin, because the chain layer
 * accepts only absolute base URLs.
 */

import { ME_MAINNET, ME_TESTNET, type MeNetwork } from "@tabai/shared";

import type { NetworkKey } from "./contracts";

export interface BrowserEndpoints {
  readonly network: MeNetwork;
  readonly restUrl: string;
  readonly rpcUrl: string;
  /** True when the calls go through this app's proxy. */
  readonly proxied: boolean;
}

/** Where the app mounts its mainnet proxy (`app/api/chain/mainnet`). */
export const MAINNET_PROXY_PATH = "/api/chain/mainnet";
export const MAINNET_PROXY_REST_PATH = `${MAINNET_PROXY_PATH}/rest`;
export const MAINNET_PROXY_RPC_PATH = `${MAINNET_PROXY_PATH}/rpc`;

export function networkOf(key: NetworkKey): MeNetwork {
  return key === "mainnet" ? ME_MAINNET : ME_TESTNET;
}

/** The endpoints for `key`, given the page's origin (for the mainnet proxy). */
export function browserEndpoints(key: NetworkKey, origin: string): BrowserEndpoints {
  if (key === "testnet") {
    return { network: ME_TESTNET, restUrl: ME_TESTNET.restUrl, rpcUrl: ME_TESTNET.rpcUrl, proxied: false };
  }
  const base = origin.replace(/\/+$/, "");
  return {
    network: ME_MAINNET,
    restUrl: `${base}${MAINNET_PROXY_REST_PATH}`,
    rpcUrl: `${base}${MAINNET_PROXY_RPC_PATH}`,
    proxied: true,
  };
}
