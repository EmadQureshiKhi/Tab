/**
 * One live `whoami` on the testnet probe through the app's Keplr path.
 *
 * Everything after the wallet is the app's own code: `connectTabWallet`
 * suggests the chain, reads the key back, wraps the wallet's offline signer
 * and sends through `@trytabai/me`. The wallet itself is
 * a stand-in that answers the way Keplr's API does, over a key read from a
 * mnemonic file (mode 600, never printed), so the run needs no browser wallet.
 * It proves the signing pipeline the Keplr path uses lands on ME for the key
 * style chosen. Like Keplr 0.13.53, its offline signer lists the key as
 * "secp256k1" whatever `getKey` says. Keplr's own extension was run against
 * the app on testnet too (deploy/records/testnet-keplr.json).
 *
 *   npx tsx scripts/keplr-path-live.ts <mnemonic file> [evm|standard] [probe address]
 */

import { MeKey, restGet } from "@tabai/chain";
import { readMnemonicFile } from "@tabai/chain/node";
import { followTx } from "@trytabai/me";

import { readConfig } from "../src/chain/reads";
import { browserEndpoints } from "../src/config/endpoints";
import { connectTabWallet, sendWith } from "../src/signer/wallet";

const file = process.argv[2];
const style = process.argv[3] === "standard" ? "standard" : "evm";
const probe = process.argv[4] ?? "me1yg603fzc5cfhw5qhudzfzqddlux6qx2eckmvfjr80fkzn8t2cjcssjep5z";
if (file === undefined) throw new Error("usage: keplr-path-live.ts <mnemonic file> [evm|standard] [probe address]");
const mnemonic = await readMnemonicFile(file);
if (!mnemonic.ok) throw new Error(mnemonic.error.message);
const key = await MeKey.fromMnemonic(mnemonic.value, { kind: style === "evm" ? "ethsecp256k1" : "secp256k1" });
if (!key.ok) throw new Error(key.error.message);

let suggested: unknown;
const keplr = {
  async experimentalSuggestChain(info: unknown) {
    suggested = info;
  },
  async enable() {},
  async getKey() {
    return { name: "stand-in", algo: key.value.kind === "ethsecp256k1" ? "ethsecp256k1" : "secp256k1", bech32Address: key.value.address, pubKey: key.value.pubkey };
  },
  getOfflineSigner: () => {
    const offline = key.value.offlineSigner();
    return {
      getAccounts: async () => (await offline.getAccounts()).map((account) => ({ ...account, algo: "secp256k1" as const })),
      signDirect: offline.signDirect.bind(offline),
    };
  },
};

const origin = "http://localhost:44000";
const connected = await connectTabWallet("keplr", "testnet", origin, { keyStyle: style, window: { keplr } });
if (!connected.ok) throw connected.error;
const wallet = connected.value;
console.log(`address ${wallet.address} (${wallet.keyStyle}); suggested features ${JSON.stringify((suggested as { features: string[] }).features)}`);
const sent = await sendWith(wallet, { type: "execute", contract: probe, msg: { whoami: {} }, funds: [], feeGranter: undefined }, (hash) => console.log(`hash known before broadcast: ${hash}`));
if (!sent.ok) throw sent.error;
const txHash = sent.value.hash;
const config = readConfig(browserEndpoints("testnet", origin));
const final = await followTx(txHash, { network: "testnet", restUrl: config.restUrl, onUpdate: (status) => console.log(`tracker: ${status.phase}${status.height === undefined ? "" : ` at ${status.height}`}`) });
const tx = await restGet(config, `/cosmos/tx/v1beta1/txs/${txHash}`);
const body = tx.body as { tx?: { auth_info?: { signer_infos?: { public_key?: { "@type"?: string } }[]; fee?: { granter?: string; amount?: unknown } } }; tx_response?: { code?: number; logs?: unknown; events?: { type: string; attributes: { key: string; value: string }[] }[] } };
const wasm = body.tx_response?.events?.find((event) => event.type === "wasm");
console.log(JSON.stringify({
  txHash,
  phase: final.ok ? final.value.phase : final.error.code,
  code: body.tx_response?.code,
  signerKeyType: body.tx?.auth_info?.signer_infos?.[0]?.public_key?.["@type"],
  fee: body.tx?.auth_info?.fee,
  whoami: Object.fromEntries((wasm?.attributes ?? []).map((a) => [a.key, a.value])),
  link: `https://www.explorer-testnet.me/en-US/transactions/${txHash}`,
}, null, 2));
process.exit(0);
