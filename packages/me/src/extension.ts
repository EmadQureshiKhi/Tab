/**
 * The Meta Earth Wallet browser extension (`window.meWallet`).
 *
 * `connect("{}")` opens the extension's authorisation window and answers
 * `{status, addressList}`. `requestTransaction` takes one JSON string and keeps
 * exactly six fields of it for a contract call: `transactionType`,
 * `initiatingAddress`, `contractAddress`, `msg` (a JSON string), `funds` (a
 * JSON string, left out when nothing is attached) and `memo`. It drops every
 * other field before signing, a fee granter included, so this wallet says it
 * takes none. It answers `{txHash}` or `{status: "error", code, message}`.
 *
 * The extension picks the network and the fee itself and shows no network name
 * in its confirmation window. A transaction that never appears was probably
 * sent to the other network.
 */

import { isMeAddress } from "@tabai/shared";

import { alreadySent, fail, MeError, ok, thrownText, type Result } from "./error.js";
import { cleanHash, landTx, tell, type LandOptions } from "./tx.js";
import { checkCall, WALLETS, type CheckedCall, type MeWallet } from "./wallet.js";
import { appWords, type AppWords } from "./words.js";

export interface MeWalletApi {
  connect(request: string): Promise<unknown>;
  requestTransaction(request: string): Promise<unknown>;
}

export interface ExtensionOptions extends LandOptions {
  readonly appName?: string | undefined;
  /** An address the extension shared before: used as it is, without opening the extension's window. */
  readonly address?: string | undefined;
}

type Reply = Record<string, unknown>;

const record = (value: unknown): Reply => (typeof value === "object" && value !== null ? (value as Reply) : {});

/** An answer of the extension: an object, or one as JSON text. */
function readReply(reply: unknown): Reply {
  if (typeof reply !== "string") return record(reply);
  try {
    const parsed = JSON.parse(reply) as unknown;
    return typeof parsed === "object" && parsed !== null ? (parsed as Reply) : { raw: reply };
  } catch {
    return { raw: reply };
  }
}

/** The extension sends by itself, so after anything but a clear refusal the transaction may be on its way. */
const MAY_BE_SENT = "Check the extension's activity list before trying again, so nothing is sent twice.";

/** An answer with `status: "error"`, worded for a person. */
function errorOf(reply: Reply, app: AppWords, asked: "connect" | "send"): MeError {
  const code = typeof reply["code"] === "string" ? reply["code"] : "";
  const message = typeof reply["message"] === "string" ? reply["message"] : "";
  const raw = JSON.stringify(reply).slice(0, 1000);
  switch (code) {
    case "AUTH_USER_REJECTED":
      return new MeError("rejected", "You declined the connection in the extension.", "Press Connect again and approve it when you are ready.", { raw });
    case "TX_USER_REJECTED":
      return new MeError("rejected", "You declined the transaction in the extension.", "Nothing was sent. You can sign again when ready.", { raw });
    case "BRIDGE_REQUEST_TIMEOUT":
      return new MeError("timeout", "The extension did not answer in time.", asked === "send" ? MAY_BE_SENT : "Open the extension to check for a waiting request, then try again.", { raw });
    case "AUTH_POPUP_OPEN_FAILED":
      return new MeError(
        "popup_blocked",
        "The extension could not open its window.",
        "It opens at the right edge of this browser window: move or widen the window so it fits on screen, then try again.",
        { raw },
      );
    default:
      return new MeError(
        "unavailable",
        `The extension answered with an error${code ? ` (${code})` : ""}${message ? `: ${message}` : ""}.`,
        `${asked === "send" ? `${MAY_BE_SENT} If it is not there, unlock` : "Unlock"} the extension, check it is on the same network as ${app.name}, then try again.`,
        { raw },
      );
  }
}

/** The exact request string the extension receives for one contract call. */
export function extensionRequest(sender: string, call: CheckedCall, memo?: string): string {
  const request: Record<string, string> = {
    transactionType: "ContractExecution",
    initiatingAddress: sender,
    contractAddress: call.contract,
    msg: JSON.stringify(call.msg),
  };
  if (call.funds.length > 0) request["funds"] = JSON.stringify(call.funds);
  if (memo !== undefined && memo !== "") request["memo"] = memo;
  return JSON.stringify(request);
}

/** The address the extension marks active, else the first one it lists. */
async function askAddress(api: MeWalletApi, app: AppWords): Promise<Result<string>> {
  let reply: Reply;
  try {
    reply = readReply(await api.connect("{}"));
  } catch (error) {
    return fail("unavailable", `The extension could not connect: ${thrownText(error)}`, "Unlock the extension and try again.");
  }
  if (reply["status"] === "error") return { ok: false, error: errorOf(reply, app, "connect") };
  const listed = reply["addressList"] ?? record(reply["data"])["addressList"];
  const list = (Array.isArray(listed) ? (listed as unknown[]) : []).map((entry) =>
    typeof entry === "string" ? { address: entry, active: false } : { address: record(entry)["address"], active: record(entry)["isActive"] === true },
  );
  const usable = list.filter((entry): entry is { address: string; active: boolean } => isMeAddress(entry.address));
  const chosen = usable.find((entry) => entry.active) ?? usable[0];
  if (chosen === undefined) {
    return fail("unknown_answer", "The extension returned no ME address.", "Create or unlock an account in the extension, then connect again.", { raw: JSON.stringify(reply).slice(0, 500) });
  }
  return ok(chosen.address);
}

/** Connects the extension: asks it for an address, unless the caller has one it shared before. */
export async function connectExtension(api: MeWalletApi, options: ExtensionOptions): Promise<Result<MeWallet>> {
  const app = appWords(options.appName);
  const asked = isMeAddress(options.address) ? ok(options.address) : await askAddress(api, app);
  if (!asked.ok) return asked;
  const address = asked.value;
  const supports = WALLETS.mewallet;
  const given = new Set<string>();

  const submit: MeWallet["submit"] = async (contract, msg, funds = [], callOptions = {}) => {
    const call = checkCall(supports, contract, msg, funds, callOptions);
    if (!call.ok) return call;
    let answer: Reply;
    try {
      answer = readReply(await api.requestTransaction(extensionRequest(address, call.value, callOptions.memo)));
    } catch (error) {
      return fail("unavailable", `The extension could not send the transaction: ${thrownText(error)}`, MAY_BE_SENT);
    }
    if (answer["status"] === "error") return { ok: false, error: errorOf(answer, app, "send") };
    const hash = [answer["txHash"], record(answer["data"])["txHash"], answer["hash"]].map(cleanHash).find((found) => found !== undefined);
    if (hash === undefined) {
      return fail("unknown_answer", "The extension answered without a transaction hash.", MAY_BE_SENT, { raw: JSON.stringify(answer).slice(0, 1000) });
    }
    if (given.has(hash)) return alreadySent(hash, supports.memo);
    given.add(hash);
    tell(callOptions.onHash, hash);
    return ok({ hash });
  };
  return ok({
    kind: "mewallet",
    name: supports.name,
    address,
    network: options.network,
    keyStyle: undefined,
    supports,
    submit,
    execute: async (...call) => landTx(await submit(...call), address, call, options, "the extension"),
  });
}
