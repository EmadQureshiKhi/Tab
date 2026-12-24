/**
 *   node pay.mjs                                    who would be paid, and who would not and why; sends nothing
 *   KEY_FILE=creator.mnemonic node pay.mjs --send   creates the round and puts the pool in
 *
 * Running `--send` again is safe: it carries on from the round's record, a
 * `.round.json` file named after the title, and never creates or pays for the
 * same round twice.
 */

import { readFile } from "node:fs/promises";

import { chainConfig, createRoundsClient, fileRoundStore, keySigner, loadKey, MeChainClient, MeSigningClient, payoutsFrom, payoutWords } from "@trytabai/sdk";

import { plain, plainLine, recordName } from "./names.mjs";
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
const rounds = must(createRoundsClient({ chain, ...signing }));

const { payees } = must(await rounds.check(payouts, { region, minKyc }));
for (const { payout, skip, words } of payees) console.log(plainLine(`${skip === undefined ? "pays " : "SKIPS"}  ${payoutWords(payout.amount, denom).padEnd(24)}  ${payout.address}  ${words}`));

if (sending) {
  const now = Math.floor(Date.now() / 1000);
  const approveBy = now + daysToApprove * DAY;
  const store = fileRoundStore(recordName(title));
  const created = must(await rounds.create({ payouts, title, purpose, region, minKyc, approvers, quorum, approveBy, payBy: approveBy + daysToPay * DAY }, { store }));
  console.log(`\nRound ${created.roundId} holds ${payoutWords(payouts.total, denom)}. Nobody is paid until ${quorum} approvers have approved this exact list.`);
  console.log(`Send them ${created.treeFile} and this line:\n  npx -y @trytabai/sdk round approve ${created.roundId} --tree <the file> --network ${network} --key-file <their key> --broadcast`);
}
