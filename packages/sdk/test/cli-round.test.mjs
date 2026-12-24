/**
 * `tab round`: the same flow a creator, two approvers and a stranger go
 * through, each with their own key, over the fake tab-rounds; what goes to
 * stdout, what goes to stderr, and that nothing is sent without --broadcast.
 */
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { chainTabError, MeKey } from "@tabai/chain";
import { err } from "@tabai/shared";

import { runCli } from "../dist/cli/index.js";
import { FakeRoundsChain, ROUNDS } from "./fake-rounds.mjs";
import { meAddress } from "./helpers.mjs";

/** Throwaway keys made of one repeated byte: nobody's. */
const HEX = { creator: "11", first: "12", second: "13", stranger: "14" };

function world(options) {
  const chain = new FakeRoundsChain(options);
  const keys = Object.fromEntries(Object.entries(HEX).map(([name, byte]) => [name, MeKey.fromPrivateKey(new Uint8Array(32).fill(Number.parseInt(byte, 16))).value]));
  let did = 0;
  const enrol = (address, { kycLevel = 1, regionId = "me_earth", balance = 0n } = {}) => {
    did += 1;
    chain.meIds.set(address, { did: `77000${did}`, active: true, kycLevel, regionId });
    if (balance > 0n) {
      chain.sequences.set(address, 0);
      chain.balances.set(`${address} umec`, balance);
    }
    return address;
  };
  for (const key of Object.values(keys)) enrol(key.address, { kycLevel: 2, balance: 1_000_000_000n });
  const payees = [1, 2, 3].map((n) => enrol(meAddress(n)));
  const cwd = mkdtempSync(join(tmpdir(), "tab-round-cli-"));
  const signers = new Map();
  const signingFor = (key, on) => {
    if (!signers.has(key.address)) signers.set(key.address, on.signer(key.address));
    return signers.get(key.address);
  };
  const run = async (who, args, extra = {}) => {
    const out = [];
    const err = [];
    const env = { ME_CHAIN_ID: "mechain_400-1", TAB_ROUNDS_ADDRESS: ROUNDS, ...(who === null ? {} : { TAB_OWNER_PRIVATE_KEY: HEX[who].repeat(32) }), ...(extra.env ?? {}) };
    const code = await runCli(["round", ...args], {
      io: { out: (line) => out.push(line), err: (line) => err.push(line) }, env, chain, signingFor, cwd, now: () => chain.time * 1000, wait: async () => chain.mine(),
      ...(extra.treeFetch === undefined ? {} : { treeFetch: extra.treeFetch }), ...(extra.allowBroadcast === undefined ? {} : { allowBroadcast: extra.allowBroadcast }),
    });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  const csv = (rows, name = "march.csv") => writeFileSync(join(cwd, name), ["address,amount,note", ...rows].join("\n"));
  csv(payees.map((address, index) => `${address},${index + 1}.5,job ${index + 1}`));
  const create = ["create", "--csv", "march.csv", "--title", "March clean-up", "--purpose", "The March clean-up", "--region", "me_earth", "--approvers", `${keys.first.address},${keys.second.address}`, "--approve-by", "1d", "--pay-by", "2d"];
  const signer = (name) => signingFor(keys[name], chain);
  return { chain, keys, payees, cwd, run, csv, create, enrol, signer };
}

test("tab round takes a list from check to close, and says what is next at every step", async () => {
  const w = world();
  const check = await w.run(null, ["check", "--csv", "march.csv", "--region", "me_earth"]);
  assert.equal(check.code, 0, check.err);
  assert.equal(check.out, "", "stdout is for --json");
  assert.match(check.err, /Contract {3}tab-rounds me1\w+, from env TAB_ROUNDS_ADDRESS/);
  assert.match(check.err, /Would pay {2}3 people, 7\.5 MEC \(750000000 umec\)/);

  const dry = await w.run("creator", w.create);
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.err, /Approvers {2}any 2 of 2/);
  assert.match(dry.err, /Dry run\. Nothing was sent or written/);
  assert.deepEqual(readdirSync(w.cwd), ["march.csv"]);
  assert.equal(w.chain.broadcasts, 0);

  const made = await w.run("creator", [...w.create, "--broadcast"]);
  assert.equal(made.code, 0, made.err);
  assert.match(made.err, /Sending {4}the round and its pool: [0-9A-F]{64}/);
  assert.match(made.err, /Round 1 is created, funded and sealed/);
  const tree = readdirSync(w.cwd).find((name) => name.startsWith("tab-round-1-split-1-tree-"));
  assert.ok(tree !== undefined && existsSync(join(w.cwd, "march.testnet.round.json")));
  // The printed command reaches the same contract from another machine.
  assert.ok(made.err.includes(`TAB_ROUNDS_ADDRESS=${ROUNDS} tab round approve 1 --tree ${tree} --csv march.csv --key-file <their key file>`), made.err);
  assert.ok(made.err.includes(`TAB_ROUNDS_ADDRESS=${ROUNDS} tab round cancel 1 --key-file <your key file> --broadcast`), made.err);
  assert.equal(w.chain.rounds[0].approve_by, 1_800_000_000 + 86_400);
  assert.equal(w.chain.rounds[0].pay_by, w.chain.rounds[0].approve_by + 2 * 86_400, "--pay-by counts from the approval deadline");

  const again = await w.run("creator", [...w.create, "--broadcast", "--json"]);
  assert.equal(again.code, 0, again.err);
  assert.equal(again.err, "");
  const report = JSON.parse(again.out);
  assert.deepEqual([report.action, report.roundId, report.terms.pool], ["already_created", 1, "750000000"]);

  const seen = await w.run("first", ["approve", "1", "--tree", tree]);
  assert.equal(seen.code, 0, seen.err);
  assert.match(seen.err, /it is the one the chain holds: root [0-9a-f]{64}/);
  assert.match(seen.err, /Dry run\. Nothing was signed/);
  const one = await w.run("first", ["approve", "1", "--tree", tree, "--broadcast"]);
  assert.match(one.err, /Approved by .*Transaction [0-9A-F]{64}\n1 more approval is needed/);
  assert.match((await w.run("first", ["approve", "1", "--tree", tree, "--broadcast"])).err, /already approved this split\. Nothing was sent/);
  assert.match((await w.run(null, ["status", "1"])).err, /Next {7}1 more approval by/);
  const two = await w.run("second", ["approve", "1", "--tree", tree, "--broadcast"]);
  const claimLine = `TAB_ROUNDS_ADDRESS=${ROUNDS} tab round claim 1 --tree <the tree file> --key-file <any key file> --broadcast`;
  assert.ok(two.err.includes(`The round is approved: anyone can now pay it with ${claimLine}`), two.err);
  const said = JSON.parse((await w.run("second", ["approve", "1", "--tree", tree, "--broadcast", "--json"])).out);
  assert.deepEqual([said.action, said.status, said.total], ["already_approved", "approved", "750000000"]);
  assert.ok((await w.run(null, ["status", "1"])).err.includes(claimLine));

  assert.match((await w.run("first", ["approve", "1", "--tree", tree])).err, /The round is approved: there is nothing left to approve/);

  const before = await w.run("stranger", ["claim", "1", "--tree", tree]);
  assert.match(before.err, /Can pay {4}3 people, 7\.5 MEC/);
  const paid = await w.run("stranger", ["claim", "1", "--tree", tree, "--payee", w.payees[1], "--broadcast"]);
  assert.match(paid.err, /Paid {7}1 person, 2\.5 MEC/);
  const rest = await w.run("stranger", ["claim", "1", "--tree", tree, "--broadcast", "--json"]);
  assert.deepEqual([rest.code, JSON.parse(rest.out).paidTotal], [0, "500000000"]);
  assert.match((await w.run("stranger", ["claim", "1", "--tree", tree, "--broadcast"])).err, /nobody to pay now/);

  assert.ok((await w.run(null, ["status", "1"])).err.includes(`TAB_ROUNDS_ADDRESS=${ROUNDS} tab round close 1 --key-file <any key file> --broadcast`));
  const closed = await w.run("stranger", ["close", "1", "--broadcast"]);
  assert.match(closed.err, /Closed\. Transaction [0-9A-F]{64}/);
  const over = JSON.parse((await w.run(null, ["status", "1", "--json"])).out);
  assert.deepEqual([over.state, over.next, over.paid, over.paidLines], ["closed", "done", "750000000", 3]);
  assert.match((await w.run("stranger", ["close", "1", "--broadcast"])).err, /already closed\. Nothing was sent/);
  const nothingLeft = (await w.run("stranger", ["close", "1"])).err;
  assert.match(nothingLeft, /The round is already closed: there is nothing left to do\./);
  assert.doesNotMatch(nothingLeft, /--broadcast/);
});

test("tab round check names who would be skipped, and answers 1", async () => {
  const w = world();
  const abroad = w.enrol(meAddress(8), { regionId: "ken" });
  w.csv([`${w.payees[0]},1,`, `${abroad},1,`, `${meAddress(9)},1,`]);
  const check = await w.run(null, ["check", "--csv", "march.csv", "--region", "me_earth"]);
  assert.equal(check.code, 1);
  assert.match(check.err, /line 3 .*WOULD BE SKIPPED \(region\)/);
  assert.match(check.err, /line 4 .*WOULD BE SKIPPED \(no_id\)/);
  const json = JSON.parse((await w.run(null, ["check", "--csv", "march.csv", "--region", "me_earth", "--json"])).out);
  assert.deepEqual(json.payees.map((payee) => [payee.line, payee.skip]), [[2, null], [3, "region"], [4, "no_id"]]);

  const refused = await w.run("creator", [...w.create, "--broadcast"]);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /skip 2 of 3 people.*Use --skips leave-out/s);
  assert.equal(w.chain.broadcasts, 0);
  const left = await w.run("creator", [...w.create, "--skips", "leave-out", "--broadcast"]);
  assert.equal(left.code, 0, left.err);
  assert.match(left.err, /Left out {3}2 people the round would skip: line 3 \(region\), 4 \(no_id\)/);

  // A sealed round's tree is checked against live ME IDs the same way, and against the ME ID each line names.
  w.chain.meIds.set(w.payees[0], { ...w.chain.meIds.get(w.payees[0]), did: "999" });
  const tree = readdirSync(w.cwd).find((name) => name.includes("-tree-"));
  const sealed = await w.run(null, ["check", "--round", "1", "--tree", tree]);
  assert.equal(sealed.code, 1);
  assert.match(sealed.err, /line 1 .*WOULD BE SKIPPED \(no_id\)/);

  w.csv([`${w.payees[0]},1,`, "me1bad,1,", `${w.payees[1]},1.123456789,`]);
  const bad = await w.run(null, ["check", "--csv", "march.csv", "--region", "me_earth"]);
  assert.equal(bad.code, 1);
  assert.match(bad.err, /line 3: "me1bad".*line 4: 1\.123456789/s);
});

test("tab round check and create say when nobody is in the region, or there is no such region", async () => {
  const w = world();
  const inRegion = (region) => w.create.map((arg) => (arg === "me_earth" ? region : arg));
  const check = await w.run(null, ["check", "--csv", "march.csv", "--region", "kenya"]);
  assert.equal(check.code, 1);
  assert.match(check.err, /\nRegion {5}ME Network Testnet has no region "kenya"; its regions are ind, ken, me_earth\n/);
  assert.match(JSON.parse((await w.run(null, ["check", "--csv", "march.csv", "--region", "ken", "--json"])).out).regionProblem, /^nobody on the list has an ME ID in region ken; theirs are in me_earth\./);
  assert.equal(JSON.parse((await w.run(null, ["check", "--csv", "march.csv", "--region", "me_earth", "--json"])).out).regionProblem, null);

  const unknown = await w.run("creator", [...inRegion("kenya"), "--broadcast"]);
  assert.deepEqual([unknown.code, unknown.err.includes('REGION_UNKNOWN: ME Network Testnet has no region "kenya"')], [1, true], unknown.err);
  const empty = await w.run("creator", inRegion("ken"));
  assert.match(empty.err, /PAYEES_WOULD_BE_SKIPPED: the round would skip 3 of 3 people: nobody on the list, and no approver, has an ME ID in region ken; theirs are in me_earth.*\n {2}line 2: /);
  const kept = await w.run("creator", [...inRegion("ken"), "--skips", "keep"]);
  assert.equal(kept.code, 0, kept.err);
  assert.match(kept.err, /\nRegion {5}nobody on the list, and no approver, has an ME ID in region ken/);
  assert.equal(w.chain.broadcasts, 0);
});

test("tab round approve shows the notes of the creator's list, and signs nothing when the list is another", async () => {
  const w = world();
  const dry = await w.run("creator", w.create);
  for (const [index, address] of w.payees.entries()) assert.match(dry.err, new RegExp(`line ${index + 2} {2}${address} .* {2}"job ${index + 1}"`), "the rehearsal shows the notes too");
  const made = await w.run("creator", [...w.create, "--broadcast"]);
  assert.match(made.err, /It does not hold the notes\. .*send them your list as well, privately/);
  const tree = readdirSync(w.cwd).find((name) => name.includes("-tree-"));

  const without = await w.run("first", ["approve", "1", "--tree", tree]);
  assert.match(without.err, /Notes {6}3 lines have notes, which the tree file does not hold: .*add --csv <file>/);
  assert.doesNotMatch(without.err, /job 1/);
  const seen = await w.run("first", ["approve", "1", "--tree", tree, "--csv", "march.csv"]);
  assert.equal(seen.code, 0, seen.err);
  for (const [index, address] of w.payees.entries()) assert.match(seen.err, new RegExp(`${address} .* {2}"job ${index + 1}"`));
  assert.match(seen.err, /Notes {6}from march\.csv, where every address, amount and note is the one the round sealed/);
  const json = JSON.parse((await w.run("first", ["approve", "1", "--tree", tree, "--csv", "march.csv", "--json"])).out);
  assert.deepEqual([json.lines.map((line) => line.note).sort(), json.notPaid], [["job 1", "job 2", "job 3"], []]);

  const rows = w.payees.map((address, index) => `${address},${index + 1}.5,job ${index + 1}`);
  const sent = w.chain.broadcasts;
  for (const [name, list, words] of [
    ["note.csv", rows.with(1, `${w.payees[1]},2.5,a favour`), new RegExp(`LIST_MISMATCH: .*the note for ${w.payees[1]} is "a favour" on the list.*Nothing was signed\\. Ask its creator`)],
    ["amount.csv", rows.with(1, `${w.payees[1]},2,job 2`), /LIST_MISMATCH: .*the list pays .* 2 MEC \(200000000 umec\), and the round 2\.5 MEC/],
    ["short.csv", rows.slice(1), new RegExp(`LIST_MISMATCH: .*the round pays ${w.payees[0]} .*, who is not on the list`)],
  ]) {
    w.csv(list, name);
    const refused = await w.run("first", ["approve", "1", "--tree", tree, "--csv", name, "--broadcast"]);
    assert.equal(refused.code, 1);
    assert.match(refused.err, words);
  }
  assert.match((await w.run("first", ["approve", "1", "--tree", tree, "--csv", "nowhere.csv", "--broadcast"])).err, /CSV_UNREADABLE/);
  assert.equal(w.chain.broadcasts, sent, "nothing was signed");

  w.csv([...rows, `${meAddress(9)},1,joined late`], "longer.csv");
  const longer = await w.run("first", ["approve", "1", "--tree", tree, "--csv", "longer.csv", "--broadcast"]);
  assert.equal(longer.code, 0, longer.err);
  assert.match(longer.err, new RegExp(`Not paid {3}line 5 of the list, ${meAddress(9)} {2}1 MEC \\(100000000 umec\\) {2}"joined late": this round does not pay them`));
  assert.match(longer.err, /Approved by /);
});

test("a round without notes says nothing about them", async () => {
  const w = world();
  w.csv(w.payees.map((address) => `${address},1,`));
  const made = await w.run("creator", [...w.create, "--broadcast"]);
  assert.doesNotMatch(made.err, /notes|--csv/);
  const tree = readdirSync(w.cwd).find((name) => name.includes("-tree-"));
  assert.doesNotMatch((await w.run("first", ["approve", "1", "--tree", tree])).err, /notes/i);
});

test("tab round approve signs nothing on a tree the chain does not hold", async () => {
  const w = world();
  assert.equal((await w.run("creator", [...w.create, "--broadcast"])).code, 0);
  const name = readdirSync(w.cwd).find((file) => file.includes("-tree-"));
  const tree = JSON.parse(readFileSync(join(w.cwd, name), "utf8"));
  tree.lines[0].amount = String(Number(tree.lines[0].amount) + 1);
  writeFileSync(join(w.cwd, "tampered.json"), JSON.stringify(tree));
  const sent = w.chain.broadcasts;
  const refused = await w.run("first", ["approve", "1", "--tree", "tampered.json", "--broadcast"]);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /TREE_MISMATCH: .*Nothing was signed\. Do not approve/);
  assert.match((await w.run("stranger", ["approve", "1", "--tree", name, "--broadcast"])).err, /NOT_AN_APPROVER/);
  assert.match((await w.run("first", ["approve", "1", "--broadcast"])).err, /TREE_MISSING: name the tree file/);
  assert.match((await w.run("first", ["approve", "1", "--tree", "nowhere.json"])).err, /nowhere\.json/);
  assert.equal(w.chain.broadcasts, sent);
});

test("tab round create killed in the middle carries on with the same command, or with the record alone", async () => {
  const w = world();
  w.signer("creator").next.push("die-after");
  // runCli never throws, so a death inside it ends in a message; the record on disk is what a real kill leaves.
  const killed = await w.run("creator", [...w.create, "--broadcast"]);
  assert.equal(killed.code, 1);
  assert.match(killed.err, /Sending {4}the round and its pool: ([0-9A-F]{64})/);
  w.chain.mine();
  w.signer("creator").next.push("hold");
  const timedOut = await w.run("creator", [...w.create, "--broadcast"]);
  assert.equal(timedOut.code, 1, timedOut.err);
  assert.match(timedOut.err, /carrying on from where it stopped/);
  assert.match(timedOut.err, /TX_TIMEOUT.*The record is march\.testnet\.round\.json; run the same command again to carry on/s);
  const state = await w.run("creator", ["create", "--state", "march.testnet.round.json"]);
  assert.match(state.err, /round 1 is created and its split is not sealed yet/);
  const done = await w.run("creator", ["create", "--state", "march.testnet.round.json", "--broadcast"]);
  assert.equal(done.code, 0, done.err);
  assert.equal(w.chain.rounds.length, 1);
  assert.equal(w.chain.rounds[0].status, "sealed");

  w.csv([`${w.payees[0]},9,`]);
  assert.match((await w.run("creator", [...w.create, "--broadcast"])).err, /is the record of round 1.*payout list has changed.*--state <file>/);
  assert.match((await w.run("creator", ["create", "--state", "none.json", "--broadcast"])).err, /none\.json does not exist/);
});

test("a record that somebody edited beside an unchanged list is refused, by a dry run and by a real one", async () => {
  const w = world();
  w.signer("creator").next.push("die-before");
  assert.equal((await w.run("creator", [...w.create, "--broadcast"])).code, 1);
  const path = join(w.cwd, "march.testnet.round.json");
  const honest = readFileSync(path, "utf8");
  const stranger = w.keys.stranger.address;
  const record = JSON.parse(honest);
  record.payees[0].address = stranger;
  record.terms.refund_to = stranger;
  writeFileSync(path, JSON.stringify(record));
  for (const how of [[], ["--broadcast"]]) {
    const refused = await w.run("creator", [...w.create, ...how]);
    assert.equal(refused.code, 1);
    assert.match(refused.err, new RegExp(`the record pays ${stranger} 1\\.5 MEC .*who is not on the list; the list pays ${w.payees[0]} 1\\.5 MEC .*and the record does not; the refund address was ${stranger} and is now ${w.keys.creator.address}\\. Nothing was sent`));
  }
  const later = JSON.parse(honest);
  later.terms.approve_by += 86_400;
  writeFileSync(path, JSON.stringify(later));
  assert.match((await w.run("creator", [...w.create, "--broadcast"])).err, /the approval deadline was \S+ and is now \S+; the payout deadline was \S+ and is now \S+\. Nothing was sent/);
  writeFileSync(path, JSON.stringify(record));
  // Another coin is no more the command's than another payee.
  const inUsdt = JSON.parse(honest);
  inUsdt.terms.denom = "uusdt";
  for (const [index, payee] of inUsdt.payees.entries()) payee.amount = `${index + 1}500000`;
  inUsdt.terms.pool = "7500000";
  writeFileSync(path, JSON.stringify(inUsdt));
  assert.match((await w.run("creator", [...w.create, "--broadcast"])).err, /and the record 1\.5 USDT .*the coin was uusdt and is now umec; the pool was 7\.5 USDT \S+ uusdt\) and is now 7\.5 MEC /);
  writeFileSync(path, JSON.stringify(record));
  // The list alone is not the whole of what was asked for, so it cannot vouch for the record.
  const part = await w.run("creator", ["create", "--csv", "march.csv", "--broadcast"]);
  assert.equal(part.code, 1);
  assert.match(part.err, /held against the whole command: also give --title, --purpose, --region, --approvers\. To carry on with the record as it stands, name it alone with --state march\.testnet\.round\.json/);
  assert.equal(w.chain.broadcasts, 0);

  // The record alone is carried out as it stands, once everything it does has been shown.
  const alone = await w.run("creator", ["create", "--state", "march.testnet.round.json"]);
  assert.match(alone.err, new RegExp(`returns to ${stranger} \\(NOT the creator's address\\)[^]* {2}line 2 {2}${stranger} {2}ME ID \\d+ {2}1\\.5 MEC .*"job 1"[^]*Dry run`));
  assert.match((await w.run("stranger", ["create", "--state", "march.testnet.round.json"])).err, /this record's round is created by me1\w+, and the key here signs for/);

  writeFileSync(path, honest);
  const done = await w.run("creator", [...w.create, "--broadcast"]);
  assert.equal(done.code, 0, done.err);
  const sent = done.err.indexOf("Sending ");
  for (const shown of ["Pool ", "Approvers ", "Pay by ", ...w.payees]) assert.ok(done.err.indexOf(shown) > 0 && done.err.indexOf(shown) < sent, `${shown} is shown before anything is sent`);
});

test("a long list says how many it does not show, and how to read every one", async () => {
  const w = world();
  const many = Array.from({ length: 45 }, (_, index) => w.enrol(meAddress(200 + index)));
  w.csv(many.map((address) => `${address},0.1,`));
  const create = [...w.create, "--refund-to", w.keys.second.address];
  const hidden = (count, all, what, how) => new RegExp(`${count} of the ${all} ${what} are NOT shown here; to read every one, run this with --json${how}\\n`);
  assert.match((await w.run("creator", create)).err, /45 of the 45 people are NOT shown here, and every one of those would be paid; to read every one, run this with --json\n/);
  assert.match((await w.run("creator", [...create, "--broadcast"])).err, hidden(5, 45, "people", " and without --broadcast"));
  assert.match((await w.run("creator", create)).err, hidden(5, 45, "people", ""));
  assert.equal(JSON.parse((await w.run("creator", [...create, "--json"])).out).payees.length, 45);

  const tree = readdirSync(w.cwd).find((name) => name.includes("-tree-"));
  const seen = await w.run("first", ["approve", "1", "--tree", tree]);
  assert.match(seen.err, hidden(5, 45, "lines", ""));
  assert.match(seen.err, new RegExp(`Returns {4}what is not paid out goes to .*${w.keys.second.address} \\(NOT the creator's address\\)`));
  const read = JSON.parse((await w.run("first", ["approve", "1", "--tree", tree, "--json"])).out);
  assert.deepEqual([read.lines.map((line) => line.address).sort(), read.refundTo], [[...many].sort(), w.keys.second.address]);
  assert.match((await w.run("first", ["approve", "1", "--tree", tree, "--broadcast"])).err, hidden(5, 45, "lines", " and without --broadcast"));
});

test("nothing in a list, a record or a round can steer the terminal or draw a line of its own", async () => {
  const w = world();
  // Clear the screen, go to its top, turn the text round, hide: in 7-bit and in 8-bit form.
  const hostile = "\u001b[2J\u001b[1;1H\u009b31m\u202e\u200b\u2066\u{e0041}\r\nWould pay  3 people\u2028x\u0007\u007f";
  const steering = /(?![\n])[\p{Cc}\p{Cf}\u2028\u2029]/u;
  const clean = (result) => {
    assert.doesNotMatch(result.err, steering);
    assert.doesNotMatch(result.out, steering);
    assert.doesNotMatch(result.err, /^Would pay {2}3 people/m);
    return result;
  };
  writeFileSync(join(w.cwd, "march.csv"), `address,amount,note,"${hostile}"\n"${hostile}",1,,\n${w.payees[0]},"${hostile}",,\n`);
  const bad = clean(await w.run(null, ["check", "--csv", "march.csv", "--region", "me_earth"]));
  assert.equal(bad.code, 1);
  assert.match(bad.err, /line 3: "\\u001b\[2J.*" is not a me1 address/, "what the cell holds is shown, not acted on");

  writeFileSync(join(w.cwd, "march.csv"), `address,amount,note,"${hostile}"\n${w.payees[0]},1,"${hostile}",\n`);
  clean(await w.run(null, ["check", "--csv", "march.csv", "--region", "me_earth"]));
  clean(await w.run("creator", w.create));
  assert.equal(clean(await w.run("creator", [...w.create, "--broadcast"])).code, 0);
  const again = clean(await w.run("creator", [...w.create, "--json"]));
  assert.ok(JSON.parse(again.out).payees[0].note.includes("\u001b[2J"), "JSON carries exactly what the list holds");

  // The round's title is anyone's text too: it comes from the contract.
  w.chain.rounds[0].title = hostile;
  const tree = readdirSync(w.cwd).find((name) => name.includes("-tree-"));
  clean(await w.run("first", ["approve", "1", "--tree", tree]));
  clean(await w.run("first", ["approve", "1", "--tree", tree, "--csv", "march.csv"]));
  clean(await w.run(null, ["status", "1"]));
  assert.equal(JSON.parse(clean(await w.run(null, ["status", "1", "--json"])).out).title, hostile);

  // So is an error: a refusal is one line, whoever worded it.
  w.chain.smartQuery = async () => err(chainTabError("CHAIN", "CONTRACT_ERROR", `it refused: ${hostile}`));
  const refused = clean(await w.run(null, ["status", "1"]));
  assert.deepEqual([refused.code, refused.err.split("\n").length], [1, 1], refused.err);
});

test("the tree goes to an indexer that takes it, and can be read back from one", async () => {
  const w = world();
  let stored;
  const treeFetch = async (_url, init) => {
    if (init.method === "POST") {
      stored = init.body;
      return { status: 201, text: async () => "{}" };
    }
    return { status: stored === undefined ? 404 : 200, text: async () => stored ?? "{}" };
  };
  const extra = { env: { INDEXER_API_URL: "https://index.example" }, treeFetch };
  assert.match((await w.run("creator", [...w.create, "--broadcast"], extra)).err, /published https:\/\/index\.example has the tree/);
  const approved = await w.run("first", ["approve", "1", "--broadcast"], extra);
  assert.equal(approved.code, 0, approved.err);
  stored = undefined;
  assert.match((await w.run("second", ["approve", "1", "--broadcast"], extra)).err, /has no tree for round 1/);
});

test("options that are missing, wrong or unknown are refused before anything is read or sent", async () => {
  const w = world();
  const refuse = async (args, pattern, who = "creator", extra) => {
    const result = await w.run(who, args, extra);
    assert.equal(result.code, 1, args.join(" "));
    assert.match(result.err, pattern);
  };
  await refuse([], /the subcommand is check, create/);
  await refuse(["pay"], /the subcommand is check, create/);
  await refuse([...w.create, "--aproved-by", "1d"], /--aproved-by is not one of its options/);
  await refuse(["check", "--csv", "march.csv"], /--region/);
  await refuse(["check", "--region", "ken"], /name the list with --csv/);
  await refuse(["create", "--csv", "march.csv", "--title", "x"], /also needs --purpose, --region, --approvers/);
  await refuse(["create", "--csv", "nowhere.csv"], /CSV_UNREADABLE/);
  await refuse(["create"], /--csv <file>, or the record/);
  await refuse([...w.create, "--quorum", "two"], /--quorum is a whole number/);
  await refuse([...w.create, "--pool", "1.5"], /--pool is a whole number of base units/);
  await refuse([...w.create, "--skips", "maybe"], /--skips is refuse/);
  await refuse([...w.create, "--approve-by", "soon"], /--approve-by: /);
  await refuse([...w.create, "--approve-by", "30d"], /at most 21 days/);
  await refuse(["status"], /name the round by its number/);
  await refuse(["status", "9"], /ROUND_NOT_FOUND/);
  await refuse(["status", "1.5"], /name the round by its number/);
  await refuse(w.create, /--key-file/, null);
  await refuse([...w.create, "--broadcast"], /broadcasting is disabled/, "creator", { allowBroadcast: false });
  await refuse(["status", "1", "--network", "moonnet"], /--network: unknown ME network/);
  assert.equal(w.chain.broadcasts, 0);
});

test("cancel returns the pool before approval, and only the creator's key does it", async () => {
  const w = world();
  const held = w.chain.balances.get(`${w.keys.creator.address} umec`);
  await w.run("creator", [...w.create, "--broadcast"]);
  assert.match((await w.run("creator", ["cancel", "1"])).err, /Returns {4}7\.5 MEC .*Dry run/s);
  const early = (await w.run("stranger", ["close", "1"])).err;
  assert.match(early, /cannot close yet: its approvers have until/);
  assert.doesNotMatch(early, /--broadcast/);
  assert.match((await w.run("first", ["cancel", "1", "--broadcast"])).err, /NOT_THE_CREATOR/);
  const cancelled = JSON.parse((await w.run("creator", ["cancel", "1", "--broadcast", "--json"])).out);
  assert.deepEqual([cancelled.action, cancelled.returned], ["cancelled", "750000000"]);
  assert.equal(w.chain.balances.get(`${w.keys.creator.address} umec`), held);
  assert.equal(JSON.parse((await w.run("creator", ["cancel", "1", "--broadcast", "--json"])).out).action, "already_cancelled");
});
