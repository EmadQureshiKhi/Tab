/**
 * The SDK's seams, filled for ME Network by `@tabai/chain`:
 *
 * - `createMeClaimSigner` is the Agent's `MeteringClaimSigner`, and
 *   `createMeClaimVerifier` the Service's check of the same claim;
 * - `createMeTabBookClient` is the `TabBookClient` a Service records through;
 * - `connectMeService` joins it, `createMeAdmission` (whether a call would be
 *   billed, asked before it is served) and the post-paid plugin for a Service
 *   that bills from its own server;
 * - `createBookVersionReader` reads what the tab-book does at its version,
 *   which every one of them follows rather than the network's name;
 * - `createMeStrategy` is the one `PaymentStrategy` that settles on ME;
 * - `createMePrepayPayer` and `createMePrepayVerifier` are the two halves of the
 *   prepaid fallback, and `newPrepayRef` mints the single-use reference.
 *
 * Keys, networks and the signing client come from `@tabai/chain`; the most used
 * pieces are re-exported here so a `tab.config` needs one import.
 */

export * from "./book-version.js";
export * from "./claims.js";
export * from "./tab-book-client.js";
export * from "./admission.js";
export * from "./service.js";
export type { CallTimes, ClaimRef, ExpectedCall } from "./nonce-order.js";
export * from "./strategy.js";
export * from "./prepay.js";

export {
  chainConfig,
  chainConfigFromEnv,
  keySigner,
  MeChainClient,
  MeKey,
  MeSigningClient,
  TabBook,
  txLink,
  accountLink,
  walletSigner,
  // For a script that registers a person, a service or an agent: what the address may do, and what the agent signs.
  isNotFound,
  readMeId,
  lookupTier,
  signAddAgentConsent,
} from "@tabai/chain";
export type { AddAgentConsent, MeChainConfig, MeId, MeIdLookup, MeIdTier, MeKeyKind, MeTxSigner, TxOutcome } from "@tabai/chain";
export { createMnemonicFile, loadKey, loadKeyFromEnv } from "@tabai/chain/node";
export type { KeySource } from "@tabai/chain/node";
