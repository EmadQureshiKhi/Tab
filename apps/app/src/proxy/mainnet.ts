/**
 * The mainnet proxy: what a browser on HTTPS may ask ME Network mainnet,
 * whose RPC and REST are plain HTTP on a bare IP.
 *
 * The allowlist, the size caps and the limits are the wallet kit's
 * (`@trytabai/me/proxy`); this names where the app mounts it, who a client is
 * on its host, and the reads Tab makes beyond the kit's own.
 */

import { createChainProxy, type ProxyHandler, type ProxyOptions, type RestRule } from "@trytabai/me/proxy";

import { MAINNET_PROXY_PATH } from "../config/endpoints";
import { CLIENT_SOURCE } from "./client";

const ADDR = "me1[02-9ac-hj-np-z]{38,58}";

/** The REST paths Tab reads beyond the kit's own, and the query keys each may carry. */
export const TAB_REST_RULES: readonly RestRule[] = [
  // Only the cw2 record (raw key `contract_info`, base64): the contract's name and version, nothing of its state.
  { path: new RegExp(`^/cosmwasm/wasm/v1/contract/${ADDR}/raw/Y29udHJhY3RfaW5mbw==$`), query: [] },
  { path: new RegExp(`^/cosmos/feegrant/v1beta1/allowances/${ADDR}$`), query: [] },
  // Delegated settlement's grant list (read only): by granter and grantee, or by one of them.
  { path: /^\/cosmos\/authz\/v1beta1\/grants$/, query: ["granter", "grantee", "msg_type_url", "pagination.limit", "pagination.key"] },
  { path: new RegExp(`^/cosmos/authz/v1beta1/grants/(granter|grantee)/${ADDR}$`), query: ["pagination.limit", "pagination.key"] },
  { path: /^\/cosmos\/upgrade\/v1beta1\/current_plan$/, query: [] },
];

/** Tab's proxy; tests pass a node of their own. */
export function tabMainnetProxy(options: Omit<ProxyOptions, "basePath" | "client" | "allowRest"> = {}): ProxyHandler {
  return createChainProxy({ ...options, basePath: MAINNET_PROXY_PATH, client: CLIENT_SOURCE, allowRest: TAB_REST_RULES });
}

/** The one both routes answer with, so a client's reads share one limit per server instance. */
export const mainnetProxy: ProxyHandler = tabMainnetProxy();
