/**
 * `@trytabai/me/mepass`: for an app that runs inside ME Pass, the parts under
 * `connectWallet("mepass")`: the bridge and its trace (for a diagnostics page),
 * links that must leave the app, and the way out.
 */

export { addressFromUserInfo, connectMePass, finishSigning, MEPASS_NETWORK } from "./wallet.js";
export type { Broadcaster, FinishedSigning, FinishOptions, MePassOptions } from "./wallet.js";
export { MePassBridge, MEPASS_INFO_TIMEOUT_MS, MEPASS_METHODS, MEPASS_SIGN_TIMEOUT_MS, observeSharedBridges, sharedBridge } from "./bridge.js";
export type { BridgeAnswer, BridgeOptions, BridgeTraceEntry, BridgeTraceListener, MePassMethod } from "./bridge.js";
export { maskBridgeText, readSignAnswer, readTxnData } from "./answer.js";
export type { SignAnswer, TxnDataReading } from "./answer.js";
export { broadcastOnce, broadcastWords } from "./broadcast.js";
export type { BroadcastResult, BroadcastTarget } from "./broadcast.js";
export { channelPresence, findBridgeChannel, inMePass } from "./channel.js";
export type { BridgeChannel } from "./channel.js";
export { closeMiniApp, openOutside } from "./host.js";
export { checkSignedExecute } from "@tabai/chain/light";
export type { ExecuteRequest, SignedParts, SignedTxReading } from "@tabai/chain/light";
