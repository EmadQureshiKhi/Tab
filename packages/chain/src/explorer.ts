/**
 * Links into ME's block explorers.
 *
 * Both explorers (https://www.explorer-testnet.me and https://explorer.mec.me)
 * serve a transaction at `/en-US/transactions/<HASH>` and an account at
 * `/en-US/accountDetails/<address>`; both routes show the real transaction
 * (block, signer, gas, status) and the real account (balance, ME ID badge),
 * not an empty page shell.
 */

import type { MeNetwork } from "@tabai/shared";

/** The explorer page of a transaction. The hash is upper-cased, as the explorer shows it. */
export const txLink = (network: Pick<MeNetwork, "explorerUrl">, hash: string): string =>
  `${network.explorerUrl}/en-US/transactions/${encodeURIComponent(hash.trim().toUpperCase())}`;

/** The explorer page of an account or contract address. */
export const accountLink = (network: Pick<MeNetwork, "explorerUrl">, address: string): string =>
  `${network.explorerUrl}/en-US/accountDetails/${encodeURIComponent(address.trim())}`;
