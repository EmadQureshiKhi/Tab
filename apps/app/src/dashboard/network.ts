/**
 * The network: which ME Network chain every view in the app is talking about.
 *
 * ## One chain per view, chosen by the visitor
 *
 * A tab, a charge and a settlement each belong to exactly one network, so no
 * view ever mixes two. The app offers both, one at a time: Testnet and Mainnet.
 * The visitor picks one on the masthead switch, the choice is kept in a
 * first-party cookie, and every server render resolves that one choice before
 * it reads anything, so a page cannot render Testnet rows under a Mainnet
 * heading. With no choice made, the deployment's own `ME_CHAIN_ID` decides.
 * Which network the figures come from is shown on the chrome in words rather
 * than inferred from a name.
 *
 * ## Empty is an answer, not a failure
 *
 * Every view that lists rows takes {@link NetworkOption.emptyMeans} as the
 * sentence it shows in their place, and no view may render an empty list as an
 * error, as a spinner, or as nothing at all.
 */

import { ME_MAINNET, ME_NETWORKS, ME_TESTNET, isMeChainId, type MeChainId, type MeNetwork } from "@tabai/shared";

/** Whether a chain carries real value. Shown on the chrome, never inferred. */
export type ChainNetwork = "testnet" | "mainnet";

/** A network, as the chrome and the views describe it. */
export interface NetworkOption {
  readonly chainId: MeChainId;
  /** The chain's own name, from the shared table so it cannot drift. */
  readonly name: string;
  readonly network: ChainNetwork;
  /** Short label for a badge. */
  readonly shortName: string;
  readonly explorerUrl: string;
  /** The symbols this network settles in, in the order the shared table lists them. */
  readonly assetSymbols: readonly string[];
  /** What an empty list on this chain means. Never an error. */
  readonly emptyMeans: string;
}

/**
 * The chain a deployment reads when nothing names one.
 *
 * Testnet, deliberately: the cost of mistaking testnet for mainnet is smaller
 * than the reverse. A visitor's own choice on the masthead switch overrides it;
 * see {@link selectChainId}.
 */
export const DEFAULT_CHAIN_ID: MeChainId = ME_TESTNET.chainId;

/** The option for a chain id. Total over {@link MeChainId}, so it cannot fail. */
export function networkOptionFor(chainId: MeChainId): NetworkOption {
  const chain: MeNetwork = ME_NETWORKS[chainId];
  const network: ChainNetwork = chain.key;
  return {
    chainId,
    name: chain.name,
    network,
    shortName: network === "testnet" ? "Testnet" : "Mainnet",
    explorerUrl: chain.explorerUrl,
    assetSymbols: chain.assets.map((asset) => asset.symbol),
    emptyMeans: `Nothing to show on ${chain.name}: this build of the app is not connected to an indexer.`,
  };
}

/**
 * Reads a chain id from configuration.
 *
 * Anything unrecognised falls back to the default rather than erroring, because
 * a mistyped variable should show a working page on Testnet rather than a
 * stack trace.
 */
export function parseChainId(raw: string | null | undefined): MeChainId {
  if (raw === null || raw === undefined) return DEFAULT_CHAIN_ID;
  const trimmed = raw.trim();
  return isMeChainId(trimmed) ? trimmed : DEFAULT_CHAIN_ID;
}

/* ------------------------------------------------------- the visitor's choice */

/**
 * The cookie that carries the visitor's network.
 *
 * First-party and never sent anywhere but this origin. It holds a word rather
 * than a chain id, so it reads plainly in a browser's storage panel.
 */
export const NETWORK_COOKIE = "tab-network";

/** A year, in seconds. The choice outlives a session but not a device. */
export const NETWORK_COOKIE_MAX_AGE_SECONDS = 60 * 60 * 24 * 365;

/** The network of the chain id a link names, or undefined when it names none of ME Network's. */
export function chainNamed(chainId: string | null | undefined): ChainNetwork | undefined {
  return chainId === ME_MAINNET.chainId ? "mainnet" : chainId === ME_TESTNET.chainId ? "testnet" : undefined;
}

/** The chain id a network word stands for. */
export function chainIdForNetwork(kind: ChainNetwork): MeChainId {
  return kind === "testnet" ? ME_TESTNET.chainId : ME_MAINNET.chainId;
}

/**
 * Reads the cookie's value.
 *
 * Exactly `testnet` or `mainnet`, ignoring case and surrounding space. Anything
 * else is no choice at all, so a tampered or stale cookie falls back to the
 * deployment's default.
 */
export function parseNetworkCookie(raw: string | null | undefined): ChainNetwork | undefined {
  if (raw === null || raw === undefined) return undefined;
  const value = raw.trim().toLowerCase();
  return value === "testnet" || value === "mainnet" ? value : undefined;
}

/** The chain a visitor is shown: their choice when they made one, else the fallback. */
export function selectChainId(raw: string | null | undefined, fallback: MeChainId): MeChainId {
  const chosen = parseNetworkCookie(raw);
  return chosen === undefined ? fallback : chainIdForNetwork(chosen);
}

/**
 * The network a host app asks for when the visitor has not chosen one.
 *
 * ME Pass signs only on Mainnet, so inside it Tab opens on Mainnet once Tab's
 * contracts are live there (`mainnetLive`). Until then, and outside ME Pass,
 * there is no host default and the deployment's own default holds.
 */
export function hostDefaultNetwork(inMePass: boolean, mainnetLive: boolean): ChainNetwork | undefined {
  return inMePass && mainnetLive ? "mainnet" : undefined;
}

/**
 * The chain a page or an API request is for, in order: the visitor's own
 * choice (the `tab-network` cookie), then the host's default (ME Pass on
 * Mainnet once Tab is live there), then the deployment's default.
 */
export function resolveChainId(choice: {
  readonly cookie: string | null | undefined;
  readonly inMePass: boolean;
  readonly mainnetLive: boolean;
  readonly fallback: MeChainId;
}): MeChainId {
  const host = hostDefaultNetwork(choice.inMePass, choice.mainnetLive);
  return selectChainId(choice.cookie, host === undefined ? choice.fallback : chainIdForNetwork(host));
}

/**
 * One cookie's value out of a `Cookie` request header, for API routes that read
 * the choice from the request itself.
 */
export function cookieFromHeader(header: string | null | undefined, name: string): string | undefined {
  if (header === null || header === undefined) return undefined;
  for (const part of header.split(";")) {
    const separator = part.indexOf("=");
    if (separator === -1 || part.slice(0, separator).trim() !== name) continue;
    const value = part.slice(separator + 1).trim();
    try {
      return decodeURIComponent(value);
    } catch {
      return value;
    }
  }
  return undefined;
}

/**
 * The `document.cookie` assignment that records a choice.
 *
 * Whole-site path, `SameSite=Lax` so it rides along on a link followed from
 * elsewhere, and a year's lifetime. No `Secure` flag: the value is a public
 * preference rather than a credential, and the flag would stop it being set on
 * a plain-HTTP development host.
 */
export function networkCookieAssignment(kind: ChainNetwork): string {
  return `${NETWORK_COOKIE}=${kind}; Path=/; Max-Age=${NETWORK_COOKIE_MAX_AGE_SECONDS}; SameSite=Lax`;
}
