/** What the scripts share: your key, Tab's contracts, and sending the steps of a plan. */

import { existsSync } from "node:fs";
import { basename } from "node:path";

import { chainConfig, createMnemonicFile, isNotFound, keySigner, loadKey, lookupTier, MeChainClient, MeSigningClient, readMeId, TAB_DEPLOYMENTS, txLink } from "@trytabai/sdk";

import { commandLine, mec } from "./plan.mjs";

/** The least a transaction costs, in umec. */
export const FEE = 10_000n;

export const stop = (reason) => {
  console.error(reason);
  process.exit(1);
};
export const must = (result) => (result.ok ? result.value : stop(`${result.error.code}: ${result.error.message}`));

/** A script to run next, as a line to paste. */
export const command = (script, ...flags) => commandLine(process.env.KEY_FILE, script, ...flags);

/** What a run without `--send` prints. */
export function rehearse(sentences) {
  for (const sentence of sentences) console.log(`- ${sentence}`);
  const thisOne = basename(process.argv[1], ".mjs");
  console.log(sentences.length === 0 ? "There is nothing to do." : `Nothing was sent. To do it: ${command(thisOne, ...process.argv.slice(2), "--send")}`);
}

/** Which of `known` were asked for. Anything else stops here: a mistyped `--send` must not pass for a rehearsal. */
export function flags(...known) {
  const asked = process.argv.slice(2);
  const strange = asked.find((flag) => !known.includes(flag));
  if (strange !== undefined) stop(`${strange} is not one of ${known.join(", ")}`);
  return known.map((flag) => asked.includes(flag));
}

/** Other contracts than Tab's own, when the environment names all three; nothing means Tab's own. */
export function otherContracts({ TAB_BOOK_ADDRESS: book, TAB_REGISTRY_ADDRESS: registry, TAB_BOND_ADDRESS: bond }) {
  const named = [book, registry, bond].filter(Boolean).length;
  if (named === 0) return undefined;
  if (named < 3) stop("Set TAB_BOOK_ADDRESS, TAB_REGISTRY_ADDRESS and TAB_BOND_ADDRESS together, or none of them.");
  return { book, registry, bond };
}

/** Opens the chain as the holder of `KEY_FILE`, whose ME ID must be at `tier` or above. */
export async function open(tier, why) {
  if (existsSync(".env")) process.loadEnvFile(".env");
  const { KEY_FILE, SERVICE_ID, ME_NETWORK = "testnet" } = process.env;
  if (!KEY_FILE) stop("Set KEY_FILE to the file with the words of the address that holds your ME ID (chmod 600).");
  if (!SERVICE_ID) stop("Set SERVICE_ID: copy .env.example to .env and fill it in.");

  const config = must(chainConfig(ME_NETWORK));
  const { network } = config;
  const contracts = otherContracts(process.env) ?? TAB_DEPLOYMENTS[network.chainId];
  const key = must(await loadKey({ mnemonicFile: KEY_FILE }));
  const chain = must(await MeChainClient.connect(config));
  const id = must(await readMeId(config, key.address));
  if (lookupTier(id) < tier) stop(`${key.address} has no active ME ID at KYC level ${tier} or above. ${why}`);
  console.log(`You are ${key.address}, ME ID ${id.id.did}, on ${network.name}.`);
  if (otherContracts(process.env)) console.log(`Not Tab's own contracts: book ${contracts.book}, registry ${contracts.registry}, bond ${contracts.bond}.`);

  const signers = { you: new MeSigningClient(chain, keySigner(key)) };
  const balance = async (address) => must(await chain.getBalance(address, "umec"));

  return {
    chain,
    contracts,
    network,
    serviceId: SERVICE_ID,
    me: key.address,
    did: id.id.did,
    balance,
    /** A contract's answer, or `null` when it has no such record. */
    async ask(contract, query) {
      const answer = await chain.smartQuery(contracts[contract], query);
      return !answer.ok && isNotFound(answer.error) ? null : must(answer);
    },
    /** Lets steps be signed by another key too, under a name. */
    signAs(name, otherKey) {
      signers[name] = new MeSigningClient(chain, keySigner(otherKey));
    },
    /** Sends the steps one after another, each in a block before the next. A refusal stops there; running the script again carries on. */
    async send(steps) {
      const yours = steps.filter(({ by = "you" }) => by === "you");
      const needed = yours.reduce((sum, { umec = 0n }) => sum + umec + FEE, 0n);
      const held = await balance(key.address);
      if (held < needed) stop(`This takes about ${mec(needed)} and ${key.address} holds ${mec(held)}. Nothing was sent.`);
      for (const { say, by = "you", contract, msg, to, umec = 0n } of steps) {
        const signing = signers[by];
        const coins = umec > 0n ? [{ denom: "umec", amount: umec.toString() }] : [];
        const transfer = { typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: { fromAddress: signing.address, toAddress: to, amount: coins } };
        const done = must(await (to === undefined ? signing.executeContract(contracts[contract], msg, coins) : signing.send([transfer])));
        console.log(`${say}\n  ${txLink(network, done.hash)}`);
      }
    },
  };
}

/** The key in `file`, made there first when `make` says so; `undefined` when there is none. */
export async function keyIn(file, make) {
  if (existsSync(file)) return must(await loadKey({ mnemonicFile: file }));
  if (!make) return undefined;
  const key = must(await createMnemonicFile(file));
  console.log(`Made ${file}, the key of ${key.address}. Keep it: what it holds is lost with it.`);
  return key;
}
