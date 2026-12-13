/**
 * One live `whoami` on the testnet probe through the app's Keplr path.
 *
 * Everything after the wallet is the app's own code: `connectKeplr`
 * suggests the chain, reads the key back, wraps the wallet's offline signer
 * with `walletSigner` and sends through `MeSigningClient`. The wallet itself is
 * a stand-in that answers the way Keplr's API does, over a key read from a
 * mnemonic file (mode 600, never printed), so the run needs no browser wallet.
 * It proves the signing pipeline the Keplr path uses lands on ME for the key
 * style chosen. Like Keplr 0.13.53, its offline signer lists the key as
 * "secp256k1" whatever `getKey` says. Keplr's own extension was run against
 * the app on testnet too (deploy/records/testnet-keplr.json).
 *
 *   npx tsx scripts/keplr-path-live.ts <mnemonic file> [evm|standard] [probe address]
 */

import { MeKey } from "@tabai/chain";
import { readMnemonicFile } from "@tabai/chain/node";

import { browserEndpoints } from "../src/config/endpoints";
import { connectKeplr, type KeplrLike } from "../src/signer/keplr";
import { trackTx } from "../src/tx/tracker";
import { readConfig } from "../src/chain/reads";
import { restGet } from "@tabai/chain";

const file = process.argv[2];
const style = process.argv[3] === "standard" ? "standard" : "evm";
const probe = process.argv[4] ?? "me1yg603fzc5cfhw5qhudzfzqddlux6qx2eckmvfjr80fkzn8t2cjcssjep5z";
if (file === undefined) throw new Error("usage: keplr-path-live.ts <mnemonic file> [evm|standard] [probe address]");
const mnemonic = await readMnemonicFile(file);
if (!mnemonic.ok) throw new Error(mnemonic.error.message);
const key = await MeKey.fromMnemonic(mnemonic.value, { kind: style === "evm" ? "ethsecp256k1" : "secp256k1" });
if (!key.ok) throw new Error(key.error.message);

let suggested: unknown;
const wallet: KeplrLike = {
  async experimentalSuggestChain(info) {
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

const endpoints = browserEndpoints("testnet", "http://localhost:44000");
const connection = await connectKeplr(wallet, endpoints, style);
console.log(`address ${connection.address} (${connection.actualStyle}); suggested features ${JSON.stringify((suggested as { features: string[] }).features)}`);
const { txHash } = await connection.signer.execute(probe, { whoami: {} }, [], { onHash: (hash) => console.log(`hash known before broadcast: ${hash}`) });
const config = readConfig(endpoints);
const final = await trackTx(txHash, { get: (path) => restGet(config, path), onUpdate: (status) => console.log(`tracker: ${status.phase}${status.height === undefined ? "" : ` at ${status.height}`}`) });
const tx = await restGet(config, `/cosmos/tx/v1beta1/txs/${txHash}`);
const body = tx.body as { tx?: { auth_info?: { signer_infos?: { public_key?: { "@type"?: string } }[]; fee?: { granter?: string; amount?: unknown } } }; tx_response?: { code?: number; logs?: unknown; events?: { type: string; attributes: { key: string; value: string }[] }[] } };
const wasm = body.tx_response?.events?.find((event) => event.type === "wasm");
console.log(JSON.stringify({
  txHash,
  phase: final.phase,
  code: body.tx_response?.code,
  signerKeyType: body.tx?.auth_info?.signer_infos?.[0]?.public_key?.["@type"],
  fee: body.tx?.auth_info?.fee,
  whoami: Object.fromEntries((wasm?.attributes ?? []).map((a) => [a.key, a.value])),
  link: `https://www.explorer-testnet.me/en-US/transactions/${txHash}`,
}, null, 2));
process.exit(0);
