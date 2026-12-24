/**
 * `@trytabai/me`: every ME Network wallet behind one interface.
 *
 * - `detectWallets`, `connectWallet`: ME Pass, its browser extension, Keplr.
 * - `keyWallet`: the same interface over a key your own process holds.
 * - `readMeId`, `tierOf`: is there a verified person behind an address.
 * - `followTx`, `waitForTx`, `eventAttribute`: what a transaction did.
 *
 * Whatever asks a wallet or the network answers a `Result` and never throws. `@trytabai/me/proxy` is
 * the server half a page needs for Mainnet, and `@trytabai/me/mepass` the parts
 * an app inside ME Pass may want on their own.
 */

export { MeError } from "./error.js";
export type { MeErrorCode, MeErrorDetails, Result } from "./error.js";
export type { NetworkName, NetworkOptions } from "./network.js";

export { detectWallets } from "./detect.js";
export type { DetectedWallet, DetectOptions } from "./detect.js";
export { connectWallet, keyWallet } from "./connect.js";
export type { ConnectOptions } from "./connect.js";
export type { KeySecret, KeyWalletOptions } from "./key.js";
export { signsAnyMessage, WALLETS } from "./wallet.js";
export type { AnyMessage, Coin, ExecuteOptions, KeyStyle, MeWallet, SentTx, SigningWallet, WalletKind, WalletSupport } from "./wallet.js";
export { inMePass } from "./mepass/channel.js";

export { readMeId, tierOf } from "./me-id.js";
export type { MeId, MeIdTier } from "./me-id.js";

export { eventAttribute, followTx, waitForTx } from "./tx.js";
export type { FollowOptions, TxEvent, TxEventAttribute, TxInBlock, TxPhase, TxStatus, WaitOptions } from "./tx.js";

// The two networks (chain id, explorer), their coins and amounts, and the check an address passes.
export { formatBaseUnits, isMeAddress, ME_MAINNET, ME_TESTNET, MEC, parseDisplayAmount, USDT } from "@tabai/shared";
export type { MeAsset, MeNetwork } from "@tabai/shared";
