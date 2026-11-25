// Runs `whoami` on the deployed tab-probe, signed by one roster key, to read a
// found ME ID from inside the contract and measure its gas.
//
// The role's key is keys/testnet/<role>.mnemonic (never printed). The script
// stops before spending anything if the role has no ME ID on REST. With
// `--fund <umec>` (at most 10,000,000) the deployer first tops the role up to
// that amount. The result goes into deploy/records/testnet-probe.json under
// `whoami_<role>`.
//
// Usage: node whoami.mjs --network testnet --role owner-a [--fund 1000000]

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { SigningCosmWasmClient } from "@cosmjs/cosmwasm";
import { toUtf8 } from "@cosmjs/encoding";
import { REPO_DIR, networkFromArgs, txLink } from "./lib/networks.mjs";
import { eventAttributes, minGasPrice, rest, sendOnce, walletFromFile } from "./lib/chain.mjs";

const MAX_FUND = 10_000_000n;

const network = networkFromArgs();
const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const role = option("--role");
const fund = option("--fund") === undefined ? 0n : BigInt(option("--fund"));

if (!role || !/^[a-z0-9-]+$/.test(role)) {
  console.error("error: pass --role <name>, for example --role owner-a");
  process.exit(1);
}
if (fund < 0n || fund > MAX_FUND) {
  console.error(`error: --fund must be between 0 and ${MAX_FUND} umec`);
  process.exit(1);
}
if (!existsSync(network.probeRecords)) {
  console.error("error: tab-probe is not deployed yet; run probe.mjs first");
  process.exit(1);
}
const records = JSON.parse(readFileSync(network.probeRecords, "utf8"));
if (!records.contract) {
  console.error("error: the probe records hold no contract address");
  process.exit(1);
}

const keyFile = resolve(network.keysDir, `${role}.mnemonic`);
const roleWallet = await walletFromFile(keyFile, network.prefix);
const [{ address }] = await roleWallet.getAccounts();

const did = await rest(network, `/metaearth/did/did?address=${address}`);
if (!did.body?.info) {
  console.error(`${role} ${address} has no ME ID yet (${JSON.stringify(did.body)}); nothing was sent`);
  process.exit(2);
}
console.log(`${role} ${address}: ${did.body.info.kycLevel} ${did.body.info.status} ${did.body.info.regionId}`);

const price = await minGasPrice(network);
const roleClient = await SigningCosmWasmClient.connectWithSigner(network.rpc, roleWallet);
const held = BigInt((await roleClient.getBalance(address, network.denom)).amount);

if (held < fund) {
  const deployerWallet = await walletFromFile(network.mnemonicFile, network.prefix);
  const [{ address: deployer }] = await deployerWallet.getAccounts();
  const deployerClient = await SigningCosmWasmClient.connectWithSigner(network.rpc, deployerWallet);
  const topUp = (fund - held).toString();
  const sent = await sendOnce({
    client: deployerClient,
    network,
    price,
    address: deployer,
    label: `fund_${role}`,
    messages: [
      {
        typeUrl: "/cosmos.bank.v1beta1.MsgSend",
        value: { fromAddress: deployer, toAddress: address, amount: [{ denom: network.denom, amount: topUp }] },
      },
    ],
  });
  records.txs[`fund_${role}`] = {
    hash: sent.hash,
    height: sent.height,
    gas_used: sent.gasUsed,
    fee_umec: sent.fee,
    link: txLink(network, sent.hash),
    at: new Date().toISOString(),
    signer: deployer,
    to: address,
    amount_umec: topUp,
  };
  writeFileSync(network.probeRecords, `${JSON.stringify(records, null, 2)}\n`);
  console.log(`fund_${role}: sent ${topUp} umec  ${txLink(network, sent.hash)}`);
} else if (held === 0n) {
  console.error(`${role} holds no MEC; pass --fund <umec> to top it up from the deployer`);
  process.exit(2);
}

const result = await sendOnce({
  client: roleClient,
  network,
  price,
  address,
  label: `whoami_${role}`,
  messages: [
    {
      typeUrl: "/cosmwasm.wasm.v1.MsgExecuteContract",
      value: { sender: address, contract: records.contract, msg: toUtf8('{"whoami":{}}'), funds: [] },
    },
  ],
});
const attributes = eventAttributes(result.events, "wasm");
records.txs[`whoami_${role}`] = {
  hash: result.hash,
  height: result.height,
  gas_simulated: result.gasSimulated,
  gas_wanted: result.gasWanted,
  gas_used: result.gasUsed,
  fee_umec: result.fee,
  link: txLink(network, result.hash),
  at: new Date().toISOString(),
  signer: address,
  attributes,
};
records.updated_at = new Date().toISOString();
writeFileSync(network.probeRecords, `${JSON.stringify(records, null, 2)}\n`);
console.log(`whoami_${role} gas ${result.gasUsed}  ${txLink(network, result.hash)}`);
console.log(JSON.stringify(attributes));
