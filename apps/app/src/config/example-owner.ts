/**
 * The account each network shows to a visitor with no wallet connected.
 *
 * Home, Charges, Agents and Identity belong to one person, so without a wallet
 * there would be nothing to show. Instead they show the owner of Tab's own runs,
 * read live from the chain like any other: the numbers are real, nothing is
 * stored here but a public address, and nothing can be signed for it.
 *
 * Both addresses are public in `deploy/records`.
 */

import type { NetworkKey } from "./contracts";

export interface ExampleOwner {
  readonly address: string;
  /** Whose account it is, after "Live example:" in the banner. */
  readonly whose: string;
}

export const EXAMPLE_OWNERS: Readonly<Record<NetworkKey, ExampleOwner>> = {
  /** The owner of Tab's end-to-end run on Testnet (`testnet-e2e.json`). */
  testnet: { address: "me1u5m687jhwtzn7aul2frcayh9nesxnunpxe6ame", whose: "the owner in Tab's Testnet run" },
  /** The owner of Tab's launch on Mainnet (`mainnet-launch.json`). */
  mainnet: { address: "me1gvtxss79kgcu0spdq3elhlpsvjxy39l98szmsa", whose: "the owner in Tab's Mainnet launch" },
};
