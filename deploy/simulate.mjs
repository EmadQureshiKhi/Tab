// Asks a node to simulate one message as any address whose public key is on
// chain. Keyless: nothing is signed or broadcast, and simulation skips the
// signature check. Prints the gas used, or the chain's error text verbatim.
//
// Usage:
//   node simulate.mjs --network testnet --as <address> --contract <address> --msg '<json>' [--funds <amount><denom>]
//   node simulate.mjs --network testnet --as <address> --send-to <address> --amount <amount><denom>

import { Registry } from "@cosmjs/proto-signing";
import { wasmTypes } from "@cosmjs/cosmwasm";
import { defaultRegistryTypes, StargateClient } from "@cosmjs/stargate";
import { toUtf8 } from "@cosmjs/encoding";
import { networkFromArgs } from "./lib/networks.mjs";

const network = networkFromArgs();
const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const coin = (text) => {
  const match = /^(\d+)([a-z][a-z0-9/:._-]*)$/i.exec(text ?? "");
  if (!match) throw new Error(`not a coin: ${JSON.stringify(text)}`);
  return { amount: match[1], denom: match[2] };
};

const sender = option("--as");
if (!sender) {
  console.error("error: pass --as <address>");
  process.exit(1);
}

let message;
if (option("--contract")) {
  message = {
    typeUrl: "/cosmwasm.wasm.v1.MsgExecuteContract",
    value: {
      sender,
      contract: option("--contract"),
      msg: toUtf8(option("--msg") ?? "{}"),
      funds: option("--funds") ? [coin(option("--funds"))] : [],
    },
  };
} else if (option("--send-to")) {
  message = {
    typeUrl: "/cosmos.bank.v1beta1.MsgSend",
    value: { fromAddress: sender, toAddress: option("--send-to"), amount: [coin(option("--amount"))] },
  };
} else {
  console.error("error: pass --contract and --msg, or --send-to and --amount");
  process.exit(1);
}

const stargate = await StargateClient.connect(network.rpc);
const account = await stargate.getAccount(sender);
if (!account?.pubkey) {
  console.error(`error: ${sender} has no public key on chain, so the node cannot simulate for it`);
  process.exit(2);
}
const registry = new Registry([...defaultRegistryTypes, ...wasmTypes]);
try {
  const result = await stargate.forceGetQueryClient().tx.simulate([registry.encodeAsAny(message)], "", account.pubkey, account.sequence);
  console.log(JSON.stringify({ ok: true, gas_used: Number(result.gasInfo?.gasUsed ?? 0) }));
} catch (err) {
  console.log(JSON.stringify({ ok: false, error: err.message }));
}
