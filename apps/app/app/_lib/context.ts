/**
 * What every route needs before it can render: which network, and where the
 * documentation lives.
 *
 * ## One network per render, chosen by the visitor
 *
 * The app serves ME Network Testnet and Mainnet from one deployment, and the
 * visitor picks which with the switch on the masthead. The choice is the
 * `tab-network` cookie, read here and nowhere else: a page resolves it with
 * {@link routeContext}, an API route with {@link requestContext}, and both hand
 * back one {@link NetworkContext}. Nothing below a route asks the question
 * again, so a page cannot render Testnet rows under a Mainnet heading. With no
 * cookie, `ME_CHAIN_ID` names the network.
 *
 * ## Contracts are resolved here too
 *
 * Tab's contract addresses for the chosen network come from one typed config
 * (`src/config/contracts.ts`), read on the server at request time and handed
 * to the client, so the browser never decides which contract it talks to.
 */

import { cookies } from "next/headers";

import {
  NETWORK_COOKIE,
  cookieFromHeader,
  networkOptionFor,
  parseChainId,
  resolveChainId,
  selectChainId,
  type NetworkOption,
} from "../../src/dashboard/network";
import type { MeChainId } from "@tabai/shared";

import type { ContractAddresses } from "../../src/config/contract-kinds";
import { aiConfigured, indexerUrl, serverContracts, tabLive } from "../../src/config/contracts";
import { HOST_COOKIE, parseHostCookie } from "../../src/host";

/** Search parameters as the App Router hands them over. */
export type SearchParams = Record<string, string | string[] | undefined>;

/** The first value of a parameter, since a repeated key arrives as an array. */
export function firstParam(params: SearchParams, name: string): string | undefined {
  const value = params[name];
  if (value === undefined) return undefined;
  return Array.isArray(value) ? value[0] : value;
}

/** The network a deployment shows when the visitor has not chosen one. */
export function defaultChainId(): MeChainId {
  return parseChainId(process.env["ME_CHAIN_ID"]);
}

/** Whether Tab's contracts are live on Mainnet, so ME Pass (which signs only there) opens on Mainnet. */
export function mainnetLive(): boolean {
  return tabLive(serverContracts("mainnet"));
}

/**
 * The network this page render is for: the visitor's cookie, else ME Pass's
 * default (Mainnet once Tab is live there), else the deployment's default.
 */
export async function selectedChainId(): Promise<MeChainId> {
  const jar = await cookies();
  return resolveChainId({
    cookie: jar.get(NETWORK_COOKIE)?.value,
    inMePass: parseHostCookie(jar.get(HOST_COOKIE)?.value),
    mainnetLive: mainnetLive(),
    fallback: defaultChainId(),
  });
}

/**
 * The network an API request is for: `?network=` when a monitor names it,
 * else the cookie the request carries, else ME Pass's default, else the
 * deployment's default.
 */
export function requestChainId(request: Request): MeChainId {
  const named = new URL(request.url).searchParams.get("network");
  if (named !== null) return selectChainId(named, defaultChainId());
  const header = request.headers.get("cookie");
  return resolveChainId({
    cookie: cookieFromHeader(header, NETWORK_COOKIE),
    inMePass: parseHostCookie(cookieFromHeader(header, HOST_COOKIE)),
    mainnetLive: mainnetLive(),
    fallback: defaultChainId(),
  });
}

/** Where the documentation site lives. */
export function docsUrl(): string {
  return process.env["NEXT_PUBLIC_DOCS_URL"] ?? "http://localhost:44002";
}

/** Everything a route resolves before it renders anything, for one network. */
export interface NetworkContext {
  readonly chainId: MeChainId;
  readonly network: NetworkOption;
  readonly explorerUrl: string;
  /** Tab's contract addresses on this network; a missing one is not deployed there. */
  readonly contracts: ContractAddresses;
  /** Whether this deployment can reach the AI service for this network (round drafts, sign sheet summaries). */
  readonly aiConfigured: boolean;
  /** Whether this deployment names an indexer for this network. */
  readonly indexerConfigured: boolean;
  /** Where the browser reaches the relay of requests to approve: the indexer itself, or `undefined` where there is none. */
  readonly relayUrl: string | undefined;
}

/** The context for a named network. Construction reads nothing over the network. */
export function networkContext(chainId: MeChainId): NetworkContext {
  const network = networkOptionFor(chainId);
  return {
    chainId,
    network,
    explorerUrl: network.explorerUrl,
    contracts: serverContracts(network.network),
    aiConfigured: aiConfigured(network.network),
    indexerConfigured: indexerUrl(network.network) !== undefined,
    relayUrl: indexerUrl(network.network),
  };
}

/** The context for the network this page render is for. */
export async function routeContext(): Promise<NetworkContext> {
  return networkContext(await selectedChainId());
}

/** The context for the network an API request is for. */
export function requestContext(request: Request): NetworkContext {
  return networkContext(requestChainId(request));
}
