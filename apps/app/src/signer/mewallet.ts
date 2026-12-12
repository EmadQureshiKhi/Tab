/**
 * The Meta Earth Wallet extension (`window.meWallet`).
 *
 * `connect("{}")` opens the extension's authorisation window and answers
 * `{status, addressList}`. `requestTransaction` takes one JSON string with
 * exactly the fields the extension keeps for a contract call:
 * `transactionType`, `initiatingAddress`, `contractAddress`, `msg` (a JSON
 * string), `funds` (a JSON string, left out when nothing is attached) and
 * `memo`. It drops every other field before signing, fee granter included, so
 * this signer never sponsors gas. It answers `{txHash}` or
 * `{status: "error", code, message}`.
 *
 * The extension picks the network and the fee itself and shows no network name
 * in its confirmation window, so the tracker watches for a transaction that
 * never appears on the network the app is on.
 */

import { isMeAddress } from "@tabai/shared";

import { SignerError, type Coin, type ExecuteOptions, type TabSigner } from "./types";

export interface MeWalletApi {
  connect(request: string): Promise<unknown>;
  requestTransaction(request: string): Promise<unknown>;
}

const parse = (reply: unknown): Record<string, unknown> => {
  if (typeof reply === "string") {
    try {
      const parsed = JSON.parse(reply) as unknown;
      return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, unknown>) : { raw: reply };
    } catch {
      return { raw: reply };
    }
  }
  return typeof reply === "object" && reply !== null ? (reply as Record<string, unknown>) : {};
};

/** The error for an extension answer with `status: "error"`, worded for a person. */
export function meWalletError(reply: Record<string, unknown>): SignerError {
  const code = typeof reply["code"] === "string" ? reply["code"] : "";
  const message = typeof reply["message"] === "string" ? reply["message"] : "";
  const raw = JSON.stringify(reply).slice(0, 1000);
  switch (code) {
    case "AUTH_USER_REJECTED":
      return new SignerError("rejected", "You declined the connection in the extension.", "Press Connect again and approve it when you are ready.", { raw });
    case "TX_USER_REJECTED":
      return new SignerError("rejected", "You declined the transaction in the extension.", "Nothing was sent. You can sign again when ready.", { raw });
    case "BRIDGE_REQUEST_TIMEOUT":
      return new SignerError("timeout", "The extension did not answer in time.", "Open the extension to check for a waiting request, then try again.", { raw });
    case "AUTH_POPUP_OPEN_FAILED":
      return new SignerError(
        "popup_blocked",
        "The extension could not open its window.",
        "It opens at the right edge of this browser window: move or widen the window so it fits on screen, then try again.",
        { raw },
      );
    default:
      return new SignerError("unavailable", `The extension answered with an error${code ? ` (${code})` : ""}${message ? `: ${message}` : ""}.`, "Unlock the extension, check it is on the same network as Tab, then try again.", { raw });
  }
}

/** The exact request string the extension receives for one contract call. */
export function meWalletRequest(sender: string, contract: string, msg: object, funds: readonly Coin[], memo?: string): string {
  const request: Record<string, string> = {
    transactionType: "ContractExecution",
    initiatingAddress: sender,
    contractAddress: contract,
    msg: JSON.stringify(msg),
  };
  if (funds.length > 0) request["funds"] = JSON.stringify(funds.map((coin) => ({ denom: coin.denom, amount: coin.amount })));
  if (memo !== undefined && memo !== "") request["memo"] = memo;
  return JSON.stringify(request);
}

/** Connects and returns a `TabSigner` over the extension. */
export async function connectMeWallet(api: MeWalletApi): Promise<TabSigner> {
  let reply: Record<string, unknown>;
  try {
    reply = parse(await api.connect("{}"));
  } catch (error) {
    throw new SignerError("unavailable", `The extension could not connect: ${error instanceof Error ? error.message : String(error)}`, "Unlock the extension and try again.");
  }
  if (reply["status"] === "error") throw meWalletError(reply);
  const data = typeof reply["data"] === "object" && reply["data"] !== null ? (reply["data"] as Record<string, unknown>) : {};
  const list = ((reply["addressList"] ?? data["addressList"] ?? []) as unknown[]).map((entry) =>
    typeof entry === "string" ? { address: entry, isActive: false } : ((entry ?? {}) as { address?: string; isActive?: boolean }),
  );
  const chosen = list.find((entry) => entry.isActive === true && isMeAddress(entry.address)) ?? list.find((entry) => isMeAddress(entry.address));
  if (chosen?.address === undefined) {
    throw new SignerError("unknown_answer", "The extension returned no ME address.", "Create or unlock an account in the extension, then connect again.", { raw: JSON.stringify(reply).slice(0, 500) });
  }
  return meWalletSigner(api, chosen.address);
}

/**
 * The signer for an address the extension already shared. Used on a later
 * page load, so the extension's authorisation window is not opened again on
 * every navigation; the extension still asks before it signs anything.
 */
export function meWalletSigner(api: MeWalletApi, address: string): TabSigner {
  return {
    kind: "mewallet",
    supportsFeeGranter: false,
    address: async () => address,
    async execute(contract: string, msg: object, funds: Coin[], opts?: ExecuteOptions) {
      let answer: Record<string, unknown>;
      try {
        answer = parse(await api.requestTransaction(meWalletRequest(address, contract, msg, funds, opts?.memo)));
      } catch (error) {
        throw new SignerError("unavailable", `The extension could not send the transaction: ${error instanceof Error ? error.message : String(error)}`, "Unlock the extension and try again.");
      }
      if (answer["status"] === "error") throw meWalletError(answer);
      const nested = typeof answer["data"] === "object" && answer["data"] !== null ? (answer["data"] as Record<string, unknown>) : {};
      const hash = [answer["txHash"], nested["txHash"], answer["hash"]].find((value) => typeof value === "string" && /^(0x)?[0-9a-fA-F]{64}$/.test(value)) as string | undefined;
      if (hash === undefined) {
        throw new SignerError("unknown_answer", "The extension answered without a transaction hash.", "Check the extension's activity list before trying again, so nothing is sent twice.", { raw: JSON.stringify(answer).slice(0, 1000) });
      }
      return { txHash: hash.replace(/^0x/i, "").toUpperCase() };
    },
  };
}
