/**
 * Signing inside the ME Pass app.
 *
 * `sendAuthSign` asks ME Pass to sign one contract call. ME Pass signs and does
 * not send: it hands back the signed transaction. Before anything is sent, the
 * transaction is decoded and compared with the call that was asked for (type,
 * sender, contract, funds, and `msg` as parsed JSON, since ME Pass reformats
 * it), signed by that sender's own key; then it is broadcast once.
 *
 * The bridge takes no network and the signed bytes carry no chain id: ME Pass
 * 4.6.9 signs for ME Network Mainnet (`me-chain`), so that is the only network
 * this wallet has. ME Pass also chooses the fee, and names no fee granter.
 *
 * Of what `getUserInfo` answers, only the address is read. Its other fields (a
 * session token, region and verification status) are never kept: a person is
 * identified by the address that signs and the ME ID read on chain.
 */

import { isMeAddress } from "@tabai/shared";
import { checkSignedExecute, type ExecuteRequest, type SignedTxReading } from "@tabai/chain/light";

import { alreadySent, fail, notRecorded, ok, thrownText, type Result } from "../error.js";
import { resolveNetwork, type NetworkName } from "../network.js";
import { landTx, tell, type LandOptions } from "../tx.js";
import { checkCall, WALLETS, type MeWallet } from "../wallet.js";
import { appWords } from "../words.js";
import { maskBridgeText, readSignAnswer, words } from "./answer.js";
import { MEPASS_INFO_TIMEOUT_MS, MEPASS_SIGN_TIMEOUT_MS, sharedBridge, type BridgeAnswer, type MePassBridge } from "./bridge.js";
import { broadcastOnce, broadcastWords, type BroadcastResult } from "./broadcast.js";

/** The network ME Pass signs for (chain id `me-chain`). */
export const MEPASS_NETWORK: NetworkName = "mainnet";

/** Reads the address from a `getUserInfo` answer, refusing anything that is not an ME address. */
export function addressFromUserInfo(answer: BridgeAnswer): Result<string> {
  const again = "Make sure you are signed in to ME Pass, then try again.";
  const raw = maskBridgeText(answer).slice(0, 500);
  if (answer["result"] === false || answer["result"] === "false") {
    return fail("unavailable", `ME Pass did not share the address: ${words(answer["message"]) ?? words(answer["code"]) ?? "no reason given"}`, again, { raw });
  }
  const address = typeof answer["address"] === "string" ? answer["address"].trim() : "";
  return isMeAddress(address) ? ok(address) : fail("unknown_answer", "ME Pass did not return an address.", again, { raw });
}

/** Sends a checked, signed transaction once and returns the node's answer. */
export type Broadcaster = (hash: string, bytes: Uint8Array) => Promise<BroadcastResult>;

/** What became of one `sendAuthSign` answer. */
export interface FinishedSigning {
  readonly hash: string;
  /** Present when ME Pass signed and the transaction was checked and sent from here. */
  readonly signed?: SignedTxReading;
  readonly broadcast?: BroadcastResult;
}

export interface FinishOptions {
  /** The call ME Pass was asked to sign. */
  readonly request: ExecuteRequest;
  readonly send: Broadcaster;
  readonly appName?: string | undefined;
  /** Called with the hash before a signed transaction is sent; when it throws, nothing is sent. */
  readonly onHash?: ((hash: string) => void | Promise<void>) | undefined;
}

/** The words for a CheckTx refusal: nothing entered a block, so no fee was spent. */
function refusedAtBroadcast(result: BroadcastResult, raw: string): Result<never> {
  const reason = `${result.log === "" ? "no reason given" : result.log}${result.code === undefined ? "" : ` (code ${result.code})`}`;
  const sequence = result.code === 32 || /account sequence mismatch/i.test(result.log);
  return fail(
    "refused_by_chain",
    `ME Network refused the signed transaction before it entered a block: ${reason}`,
    sequence
      ? "Another transaction from this address was still waiting. Nothing was sent and no fee was spent; wait a few seconds, then sign again."
      : "Nothing was sent and no fee was spent. Read the reason, fix it, then sign again.",
    { raw: `${broadcastWords([result])}\n${raw}` },
  );
}

/**
 * Reads a `sendAuthSign` answer and finishes the call:
 *
 * - a refusal or a cancel is `rejected`: nothing was signed or sent;
 * - a signed transaction is checked against `request` (and refused, unsent, as
 *   `not_what_was_asked` when it differs in any way), then sent once. A node
 *   that takes it, or already has it, gives the hash; one that refuses it is
 *   `refused_by_chain`; one that does not answer gives the hash too, so that
 *   looking it up finds whether it landed and nothing is sent again. One that
 *   was sent before is `already_sent`;
 * - a hash means ME Pass sent the transaction itself: what it sent can only be
 *   compared with `request` once it is in a block;
 * - anything else is `unknown_answer`, with the raw answer.
 */
export async function finishSigning(answer: BridgeAnswer, options: FinishOptions): Promise<Result<FinishedSigning>> {
  const app = appWords(options.appName);
  const read = readSignAnswer(answer);
  const raw = maskBridgeText(answer).slice(0, 2000);
  if (read.outcome === "refused") {
    return fail("rejected", `ME Pass did not sign: ${read.reason}${read.code === undefined ? "" : ` (code ${read.code})`}`, "Nothing was sent. You can try again when ready.", { raw });
  }
  if (read.outcome === "unknown") {
    return fail(
      "unknown_answer",
      `ME Pass answered, but ${app.name} could not read a signed transaction or a hash from it (txnData was ${read.txnData.words}).`,
      `${app.start} sent nothing. Check your recent activity in ME Pass before trying again.`,
      { raw },
    );
  }
  if (read.outcome === "sent") {
    tell(options.onHash, read.txHash);
    return ok({ hash: read.txHash });
  }
  const checked = checkSignedExecute(read.parts, options.request);
  if (!checked.ok) {
    return fail(
      "not_what_was_asked",
      `ME Pass signed something other than the call ${app.name} asked for, so ${app.name} did not send it: ${String(checked.error.details?.["problems"] ?? checked.error.message)}.`,
      "Nothing was sent and nothing changed on chain. Try again; if it happens again, do not use this page with ME Pass until its makers have looked at it.",
      { raw },
    );
  }
  const { hash, txBytes } = checked.value;
  try {
    await options.onHash?.(hash);
  } catch (error) {
    return notRecorded(thrownText(error));
  }
  const broadcast = await options.send(hash, txBytes);
  if (!broadcast.accepted && broadcast.unanswered !== true) return refusedAtBroadcast(broadcast, raw);
  if (broadcast.repeat === true) return alreadySent(hash, WALLETS.mepass.memo);
  return ok({ hash, signed: checked.value, broadcast });
}

export interface MePassOptions extends LandOptions {
  readonly appName?: string | undefined;
  /** How long to wait for the person to approve. Default 120 s. */
  readonly signTimeoutMs?: number | undefined;
  /** How long to wait for the address. Default 15 s. */
  readonly addressTimeoutMs?: number | undefined;
  /** The bridge to use. Default: the window's shared one. */
  readonly bridge?: MePassBridge | undefined;
  /** Sends the signed transaction. Default: once, to the network's RPC. */
  readonly send?: Broadcaster | undefined;
}

/**
 * The address ME Pass shares, per bridge, for as long as the page lives: the
 * answer, or the question while it is still out, so connecting twice asks ME
 * Pass once. A failed answer is not kept: the next connect asks again.
 */
const ADDRESSES = new WeakMap<MePassBridge, Promise<Result<string>>>();

function askAddress(bridge: MePassBridge, timeoutMs: number): Promise<Result<string>> {
  const known = ADDRESSES.get(bridge);
  if (known !== undefined) return known;
  const asked = bridge.call("getUserInfo", {}, { timeoutMs }).then((answer) => (answer.ok ? addressFromUserInfo(answer.value) : answer));
  ADDRESSES.set(bridge, asked);
  void asked.then((address) => {
    if (!address.ok && ADDRESSES.get(bridge) === asked) ADDRESSES.delete(bridge);
  });
  return asked;
}

/** Connects the ME Pass app this page is open in. */
export async function connectMePass(host: object, options: MePassOptions): Promise<Result<MeWallet>> {
  const app = appWords(options.appName);
  const supports = WALLETS.mepass;
  const bridge = options.bridge ?? sharedBridge(host, { appName: options.appName });
  if (bridge === undefined) return fail("unavailable", "This page is not open inside ME Pass.", `Open ${app.name} from ME Pass to sign with it.`);
  if (options.network !== MEPASS_NETWORK) {
    return fail("wrong_network", "ME Pass signs for ME Network Mainnet only.", "Use Mainnet here, or connect another wallet for Testnet.");
  }
  const config = resolveNetwork(options, ["rpcUrl", "restUrl"]);
  if (!config.ok) return config;
  const target = { network: MEPASS_NETWORK, rpcUrl: config.value.rpcUrl };
  const sendOnce: Broadcaster = async (hash, bytes) => {
    const { result, repeat } = broadcastOnce(hash, bytes, target, options.fetch ?? ((url, init) => fetch(url, init)));
    return repeat ? { ...(await result), repeat } : result;
  };
  const send = options.send ?? sendOnce;
  const asked = await askAddress(bridge, options.addressTimeoutMs ?? MEPASS_INFO_TIMEOUT_MS);
  if (!asked.ok) return asked;
  const address = asked.value;

  const submit: MeWallet["submit"] = async (contract, msg, funds = [], callOptions = {}) => {
    const call = checkCall(supports, contract, msg, funds, callOptions);
    if (!call.ok) return call;
    const answer = await bridge.call("sendAuthSign", { type: "MsgExecuteContract", ...call.value }, { timeoutMs: options.signTimeoutMs ?? MEPASS_SIGN_TIMEOUT_MS });
    if (!answer.ok) return answer;
    // The signed transaction must come from the address ME Pass shared.
    const finished = await finishSigning(answer.value, { request: { sender: address, ...call.value }, send, appName: options.appName, onHash: callOptions.onHash });
    return finished.ok ? ok({ hash: finished.value.hash }) : finished;
  };
  return ok({
    kind: "mepass",
    name: supports.name,
    address,
    network: MEPASS_NETWORK,
    keyStyle: undefined,
    supports,
    submit,
    execute: async (...call) => landTx(await submit(...call), address, call, options),
  });
}
