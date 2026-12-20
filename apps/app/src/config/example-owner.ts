/**
 * The account Testnet shows to a visitor with no wallet connected.
 *
 * Home, Charges, Agents and Identity belong to one person, so without a wallet
 * there would be nothing to show. On Testnet they show Tab's own test account
 * instead, read live from the chain like any other: the numbers are real,
 * nothing is stored here but a public address, and nothing can be signed for it.
 *
 * Mainnet has no example on purpose. An owner there is a real person, and their
 * ME ID, region and credit are not ours to put on a page. A visitor on Mainnet
 * is offered the Testnet example and the public run records.
 */

import type { NetworkKey } from "./contracts";

export interface ExampleOwner {
  readonly address: string;
  /** Whose account it is, after "Live example:" in the banner. */
  readonly whose: string;
}

/** The owner of Tab's end-to-end run on Testnet (`deploy/records/testnet-e2e.json`), with a test ME ID from the faucet. */
const TESTNET_EXAMPLE: ExampleOwner = { address: "me1u5m687jhwtzn7aul2frcayh9nesxnunpxe6ame", whose: "Tab's Testnet account" };

/** The example account on `network`, or `undefined` where there is none. */
export const exampleOwner = (network: NetworkKey): ExampleOwner | undefined => (network === "testnet" ? TESTNET_EXAMPLE : undefined);
