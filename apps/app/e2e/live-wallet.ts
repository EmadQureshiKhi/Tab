/**
 * A stand-in browser wallet that signs on the live testnet with a real key.
 *
 * The page gets a `window.keplr` that answers the way Keplr's API does, and
 * the app connects to it through its own Keplr path (`connectKeplr`,
 * `walletSigner`, `MeSigningClient`, the tracker). Only the signing itself
 * leaves the page: the sign doc's bytes go to this Node process over a
 * Playwright binding, which signs them with the key read from a mnemonic file
 * (mode 600). The key never enters the page, and nothing here prints it.
 *
 * It proves the app's pipeline with real data on chain. Keplr's own extension
 * was run against the app on testnet too (deploy/records/testnet-keplr.json).
 */

import type { Page } from "@playwright/test";
import { MeKey } from "@tabai/chain";
import { readMnemonicFile } from "@tabai/chain/node";

/** The standard-style (secp256k1) key in `mnemonicFile`. */
export async function liveKey(mnemonicFile: string): Promise<MeKey> {
  const mnemonic = await readMnemonicFile(mnemonicFile);
  if (!mnemonic.ok) throw new Error(mnemonic.error.message);
  const key = await MeKey.fromMnemonic(mnemonic.value, { kind: "secp256k1" });
  if (!key.ok) throw new Error(key.error.message);
  return key.value;
}

/**
 * Installs the stand-in on `page` for the key in `mnemonicFile` and remembers
 * Keplr as the chosen wallet, so the app reconnects to it on every page.
 * Unless `canSign`, it refuses every signature, so a look around never sends.
 */
export async function installLiveWallet(page: Page, mnemonicFile: string, canSign = false): Promise<{ address: string; signatures: () => number }> {
  const key = await liveKey(mnemonicFile);
  const offline = key.offlineSigner();
  let signatures = 0;
  await page.exposeBinding(
    "__tabLiveSign",
    async (_source, doc: { signerAddress: string; bodyBytes: string; authInfoBytes: string; chainId: string; accountNumber: string }) => {
      signatures += 1;
      if (!canSign) throw new Error("this stand-in is only for looking; it does not sign");
      if (doc.signerAddress !== key.address) throw new Error(`this wallet holds ${key.address}, not ${doc.signerAddress}`);
      if (doc.chainId !== "mechain_400-1") throw new Error(`this wallet signs only on the testnet, not ${doc.chainId}`);
      const response = await offline.signDirect(key.address, {
        bodyBytes: Buffer.from(doc.bodyBytes, "base64"),
        authInfoBytes: Buffer.from(doc.authInfoBytes, "base64"),
        chainId: doc.chainId,
        accountNumber: BigInt(doc.accountNumber),
      });
      return response.signature;
    },
  );
  const pubkey = Buffer.from(key.pubkey).toString("base64");
  await page.addInitScript(`(() => {
    const address = ${JSON.stringify(key.address)};
    const unb64 = (s) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
    const b64 = (bytes) => { let s = ""; for (const b of bytes) s += String.fromCharCode(b); return btoa(s); };
    const pubKey = unb64(${JSON.stringify(pubkey)});
    const signer = {
      getAccounts: async () => [{ address, algo: "secp256k1", pubkey: pubKey }],
      signDirect: async (signerAddress, doc) => {
        const signature = await window.__tabLiveSign({
          signerAddress,
          bodyBytes: b64(doc.bodyBytes),
          authInfoBytes: b64(doc.authInfoBytes),
          chainId: doc.chainId,
          accountNumber: String(doc.accountNumber),
        });
        return { signed: doc, signature };
      },
    };
    window.keplr = {
      experimentalSuggestChain: async () => {},
      enable: async () => {},
      getKey: async () => ({ name: "live stand-in", algo: "secp256k1", bech32Address: address, pubKey, isNanoLedger: false }),
      getOfflineSigner: () => signer,
    };
    localStorage.setItem("tab-wallet", JSON.stringify({ kind: "keplr", style: "standard" }));
  })();`);
  return { address: key.address, signatures: () => signatures };
}
