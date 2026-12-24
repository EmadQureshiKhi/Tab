/**
 *   node pay.mjs                                    who would be paid, and who would not and why; sends nothing
 *   KEY_FILE=creator.mnemonic node pay.mjs --send   creates the round and puts the pool in
 *
 * Running `--send` again is safe: it carries on from the round's record, a
 * `.round.json` file named after the title, and never creates or pays for the
 * same round twice.
 *
 * The round is made in Tab's own contract, or in the one TAB_ROUNDS_ADDRESS
 * names. Which one it is stands on the first line, before anything is sent.
 */

import { readFile, writeFile } from "node:fs/promises";

import { chainConfig, createRoundsClient, fileRoundStore, keySigner, loadKey, MeChainClient, MeSigningClient, payoutsFrom, payoutWords } from "@trytabai/sdk";

import { listCsv, listName, plain, plainLine, recordName } from "./names.mjs";
import { splitByPoints, unitsOf } from "./split.mjs";

const DAY = 86_400;

const stop = (reason) => {
  console.error(plain(reason));
  process.exit(1);
};
const must = (result) => (result.ok ? result.value : stop(`${result.error.code}: ${result.error.message}`));
const read = async (name) => JSON.parse(await readFile(new URL(name, import.meta.url), "utf8"));

const sending = process.argv.includes("--send");
if (sending && !process.env.KEY_FILE) stop("Set KEY_FILE to the file holding the creator's mnemonic (chmod 600).");

const { network, title, purpose, denom, pool, region, minKyc, approvers, quorum, daysToApprove, daysToPay } = await read("round.json");
const helpers = await read("helpers.json");
let shares;
try {
  shares = splitByPoints(helpers, unitsOf(pool, denom));
} catch (error) {
  stop(error.message);
}
const payouts = must(payoutsFrom(shares, { denom }));

const chain = must(await MeChainClient.connect(must(chainConfig(network))));
const signing = sending ? { signing: new MeSigningClient(chain, keySigner(must(await loadKey({ mnemonicFile: process.env.KEY_FILE })))) } : {};
const contract = process.env.TAB_ROUNDS_ADDRESS || undefined;
const rounds = must(createRoundsClient({ chain, contract, ...signing }));
console.log(plainLine(`Contract ${rounds.contract} on ${network}, ${contract === undefined ? "Tab's own" : "from TAB_ROUNDS_ADDRESS"}`));

const { payees, regionProblem } = must(await rounds.check(payouts, { region, minKyc }));
for (const { payout, skip, words } of payees) console.log(plainLine(`${skip === undefined ? "pays " : "SKIPS"}  ${payoutWords(payout.amount, denom).padEnd(24)}  ${payout.address}  ${words}`));
if (regionProblem) console.log(plainLine(regionProblem.message));

if (sending) {
  const now = Math.floor(Date.now() / 1000);
  const approveBy = now + daysToApprove * DAY;
  const store = fileRoundStore(recordName(title));
  const created = must(await rounds.create({ payouts, title, purpose, region, minKyc, approvers, quorum, approveBy, payBy: approveBy + daysToPay * DAY }, { store }));
  console.log(`\nRound ${created.roundId} holds ${payoutWords(payouts.total, denom)}. Nobody is paid until ${quorum} approvers have approved this exact list.`);
  const list = listName(title);
  await writeFile(list, listCsv(payouts.payouts), { mode: 0o600 });
  console.log(`Send them ${created.treeFile} and, privately, ${list}, which holds the notes. Then each of them runs this, and again with --broadcast to approve:`);
  console.log(`  ${contract === undefined ? "" : `TAB_ROUNDS_ADDRESS=${contract} `}npx -y @trytabai/sdk round approve ${created.roundId} --tree <the tree> --csv <the list> --network ${network} --key-file <their key>`);
}
