/**
 * Tab's side of a wallet. Finding, connecting and signing with one is
 * `@trytabai/me`; what is here is Tab's own: its name in the sentences, the
 * endpoints it reads each network through, the messages it sends besides
 * contract calls, and the pages of Tab an error can point to.
 */

import { connectWallet, MeError, signsAnyMessage, type ConnectOptions, type MeWallet, type Result, type SentTx, type WalletKind } from "@trytabai/me";
import { MEPASS_NETWORK, sharedBridge, type MePassBridge } from "@trytabai/me/mepass";

import type { NetworkKey } from "../config/contracts";
import { browserEndpoints } from "../config/endpoints";
import type { SheetSend } from "../sheet/model";

/** How the kit's sentences name this app, and the start of every ME Pass call id. */
export const APP_NAME = "Tab";

/**
 * The page's one ME Pass bridge, or `undefined` outside ME Pass. The first
 * caller names the app for the whole page, so nothing here reaches the kit's
 * bridge any other way.
 */
export const tabBridge = (win: object): MePassBridge | undefined => sharedBridge(win, { appName: APP_NAME });

/** `error` with the place in Tab to look, for the failures that have one. */
function withTabHint(error: MeError): MeError {
  const hint =
    error.code === "not_what_was_asked"
      ? "Nothing was sent and nothing changed on chain. Try again; if it happens again, open the ME Pass check (/mepass) and copy its log."
      : error.code === "unknown_answer" && error.raw !== undefined
        ? `${error.hint} The raw answer is below.`
        : undefined;
  return hint === undefined ? error : new MeError(error.code, error.message, hint, { txHash: error.txHash, raw: error.raw });
}

/**
 * Connects a wallet for the network the page shows. ME Pass signs on Mainnet
 * whatever the page shows, so it is always connected there; what it cannot
 * sign is held on the sign sheet with the reason.
 */
export async function connectTabWallet(kind: WalletKind, network: NetworkKey, origin: string, options: Pick<ConnectOptions, "keyStyle" | "address" | "window"> = {}): Promise<Result<MeWallet>> {
  const on = kind === "mepass" ? MEPASS_NETWORK : network;
  const { rpcUrl, restUrl } = browserEndpoints(on, origin);
  const connected = await connectWallet(kind, { ...options, appName: APP_NAME, network: on, rpcUrl, restUrl });
  return connected.ok ? connected : { ok: false, error: withTabHint(connected.error) };
}

const GRANT_WORDS = { fee_grant: "gas sponsorship", fee_revoke: "an end to gas sponsorship", delegate_grant: "a settlement grant", delegate_revoke: "a revoke of a settlement grant" } as const;

const cannotSign = (what: string): Result<never> => ({
  ok: false,
  error: new MeError("unsupported", `This wallet cannot sign ${what}.`, "Connect Keplr with the same address for this step."),
});

/**
 * Asks `wallet` to sign and send what a sign sheet explained. The answer comes
 * as soon as the network has the transaction, so the sheet follows it by its
 * hash for every wallet alike. Sponsored gas is left out where the wallet
 * chooses the fee itself: the person then pays it, which the wallet shows.
 */
export async function sendWith(wallet: MeWallet, send: SheetSend, onHash: (hash: string) => void): Promise<Result<SentTx>> {
  const sent = await (async () => {
    if (send.type === "execute") {
      return wallet.submit(send.contract, send.msg, send.funds, { onHash, feeGranter: wallet.supports.feeGranter ? send.feeGranter : undefined });
    }
    if (!signsAnyMessage(wallet)) return cannotSign(GRANT_WORDS[send.type]);
    // The message builders carry a signing library, so they load with the first grant.
    const { grantFeeAllowance, grantSettlement, revokeFeeAllowance, revokeSettlement } = await import("./grants");
    if (send.type === "fee_grant") return grantFeeAllowance(wallet, send.grantee, send.terms, onHash);
    if (send.type === "fee_revoke") return revokeFeeAllowance(wallet, send.grantee, onHash);
    if (send.type === "delegate_grant") return grantSettlement(wallet, send.grantee, send.terms, onHash);
    return revokeSettlement(wallet, send.grantee, onHash);
  })();
  return sent.ok ? sent : { ok: false, error: withTabHint(sent.error) };
}
