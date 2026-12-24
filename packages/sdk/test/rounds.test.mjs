/**
 * Payout rounds: the list, the check before any money moves, a create and seal
 * that survive a crash at every point, an approver who signs only what the
 * chain holds, and claims, over a fake tab-rounds with a mempool.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { buildMerkleTree, MAX_TREE_LINES, treeDocument, treeMatchesRound } from "@tabai/shared";

import { checkTree, createRoundsClient, fileRoundStore, payoutsFrom, payoutWords, readPayoutCsv, readTreeFile, TAB_DEPLOYMENTS } from "../dist/index.js";
import { Died, FakeRoundsChain, ROUNDS } from "./fake-rounds.mjs";
import { meAddress } from "./helpers.mjs";

const value = (result) => {
  assert.ok(result.ok, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
  return result.value;
};
const refused = (result, code, pattern) => {
  assert.equal(result.ok, false, "expected a refusal");
  assert.equal(result.error.code, code, result.error.message);
  if (pattern !== undefined) assert.match(result.error.message, pattern);
  return result.error;
};
const folder = () => mkdtempSync(join(tmpdir(), "tab-rounds-"));

// ---------------------------------------------------------------- the payout list

test("a CSV list is read exactly: quotes, extra columns, blank lines, CRLF and a byte-order mark", () => {
  const [a, b, c] = [1, 2, 3].map((n) => meAddress(n));
  const text = `\uFEFFName,Address,Amount,Note\r\nAda,${a},0.00000001,"cleaned the ""north"" well, twice"\r\n\r\n,,,\r\n"Ben\r\nOkello", ${b} ,1250.5,\r\nCyn,${c},3,maps\r\n`;
  const list = value(readPayoutCsv(text));
  assert.deepEqual(list.payouts, [
    { line: 2, address: a, amount: 1n, note: 'cleaned the "north" well, twice' },
    { line: 5, address: b, amount: 125_050_000_000n, note: "" },
    { line: 7, address: c, amount: 300_000_000n, note: "maps" },
  ]);
  assert.equal(list.total, 125_350_000_001n);
  assert.deepEqual(list.ignored, ["Name"]);
  assert.match(list.recordsHash, /^[0-9a-f]{64}$/);
  assert.notEqual(value(readPayoutCsv(`${text} `)).recordsHash, list.recordsHash, "the hash is of the file's own bytes");

  // USDT has six decimals, and base units are read from their own column.
  assert.equal(value(readPayoutCsv(`address,amount\n${a},0.1\n`, { denom: "uusdt" })).payouts[0].amount, 100_000n);
  assert.equal(value(readPayoutCsv(`address,base_amount\n${a},12345678901234567890\n`)).total, 12_345_678_901_234_567_890n);
  assert.equal(payoutWords(125_000_000n, "umec"), "1.25 MEC (125000000 umec)");
});

test("every bad row is named by its line, all at once", () => {
  const [a, b] = [1, 2].map((n) => meAddress(n));
  const error = refused(
    readPayoutCsv(
      ["address,amount", `${a},1`, "me1nonsense,1", `${b},1e3`, `${meAddress(4)},"1,000"`, `${meAddress(5)},0`, `${meAddress(6)},0.123456789`, `${meAddress(7)},`, `${a},2`, `${meAddress(8)},-1`].join("\n"),
    ),
    "PAYOUTS_INVALID",
  );
  assert.deepEqual(error.details, { problems: 8, lines: "3,4,5,6,7,8,9,10" });
  for (const words of [/line 3: "me1nonsense" is not a me1 address/, /line 4: "1e3" is not an amount/, /line 5: "1,000" is not an amount.*no separators/, /line 6: .*above zero/, /line 7: 0\.123456789 has 9 decimal places, and MEC has 8/, /line 8: it has no amount/, new RegExp(`line 9: ${a} is already on line 2`), /line 10/]) {
    assert.match(error.message, words);
  }
  // A shifted cell is refused before anything in the row is believed.
  refused(readPayoutCsv(`address,amount,note\n${a},1,250,maps\n`), "PAYOUTS_INVALID", /line 2: it has 4 cells and the header has 3.*quotes/);
});

test("a file with no usable header, or none of it, is refused in words that say what to fix", () => {
  const a = meAddress(1);
  refused(readPayoutCsv(""), "PAYOUTS_EMPTY");
  refused(readPayoutCsv("address,amount\n"), "PAYOUTS_EMPTY", /nobody to pay/);
  refused(readPayoutCsv(`${a},1\n`), "CSV_HEADER_INVALID", /line 1: the first row must name the columns/);
  refused(readPayoutCsv(`address;amount\n${a};1,5\n`), "CSV_HEADER_INVALID", /semicolons/);
  refused(readPayoutCsv(`address,amount,base amount\n${a},1,1\n`), "CSV_HEADER_INVALID", /both an amount and a base amount/);
  refused(readPayoutCsv(`address,wallet,amount\n${a},${a},1\n`), "CSV_HEADER_INVALID", /two columns are both read as the address/);
  refused(readPayoutCsv(`address,amount\n"${a},1\n`), "CSV_INVALID", /line 2: a quoted cell is never closed/);
  refused(readPayoutCsv(`address,amount\n"${a}"x,1\n`), "CSV_INVALID", /after a closing quote/);
  refused(readPayoutCsv(`address,amount\n${a},1\n`, { denom: "utest" }), "PAYOUTS_INVALID", /decimals of utest are not known/);
});

test("plain objects are read the same way, and a floating-point amount is refused", () => {
  const a = meAddress(1);
  const list = value(payoutsFrom([{ address: a, amount: "0.1", note: "x" }, { address: meAddress(2), baseAmount: 7n }, { address: meAddress(3), baseAmount: "8" }]));
  assert.deepEqual(list.payouts.map((payout) => [payout.line, payout.amount]), [[1, 10_000_000n], [2, 7n], [3, 8n]]);
  assert.equal(value(payoutsFrom([{ address: a, amount: "0.10", note: " x " }])).recordsHash, value(payoutsFrom([{ address: a, amount: "0.1", note: "x" }])).recordsHash);
  refused(payoutsFrom([{ address: a, amount: 0.1 }]), "PAYOUTS_INVALID", /entry 1: an amount must be text/);
  refused(payoutsFrom([{ address: a, baseAmount: 5 }]), "PAYOUTS_INVALID", /never a number/);
  refused(payoutsFrom([{ address: a, amount: "1", baseAmount: "1" }]), "PAYOUTS_INVALID", /not both/);
  refused(payoutsFrom([null, { address: a, baseAmount: "9".repeat(39) }]), "PAYOUTS_INVALID", /entry 1: it has no address/);
  refused(payoutsFrom("no"), "PAYOUTS_INVALID");
  refused(payoutsFrom(Array.from({ length: MAX_TREE_LINES + 1 }, (_, index) => ({ address: a, baseAmount: BigInt(index + 1) }))), "PAYOUTS_INVALID");
});

// ---------------------------------------------------------------- a small community

/** A creator, two approvers and three payees who qualify, one below the KYC level, one abroad, one with no ME ID. */
function community(options) {
  const chain = new FakeRoundsChain(options);
  const [creator, first, second] = [10, 11, 12].map((n) => chain.person(n));
  const payees = [20, 21, 22].map((n) => chain.person(n, { balance: 0n }));
  const low = chain.person(23, { kycLevel: 1, balance: 0n });
  const abroad = chain.person(24, { regionId: "ken", balance: 0n });
  const nobody = meAddress(25);
  const signing = chain.signer(creator);
  const client = (by = signing) =>
    value(createRoundsClient({ chain, contract: ROUNDS, ...(by === null ? {} : { signing: by }), now: () => chain.time, wait: async () => chain.mine() }));
  const list = (addresses) => value(payoutsFrom(addresses.map((address, index) => ({ address, baseAmount: BigInt(1_000 * (index + 1)), note: `job ${index + 1}` }))));
  const round = (changes = {}) => ({
    payouts: list(payees), title: "March clean-up", purpose: "The river clean-up of March", region: "me_earth", minKyc: 2, approvers: [first, second], quorum: 2,
    approveBy: chain.time + 3_600, payBy: chain.time + 7_200, ...changes,
  });
  return { chain, creator, first, second, payees, low, abroad, nobody, signing, client, list, round };
}

test("the check names who would be skipped and why, before any money moves", async () => {
  const { chain, payees, low, abroad, nobody, client, list } = community();
  const inactive = chain.person(26, { active: false, balance: 0n });
  const people = [payees[0], low, abroad, nobody, inactive];
  const check = value(await client(null).check(list(people), { region: "me_earth", minKyc: 2 }));
  assert.deepEqual(check.payees.map((payee) => payee.skip), [undefined, "kyc", "region", "no_id", "inactive"]);
  assert.deepEqual([check.payableTotal, check.skippedTotal], [1_000n, 14_000n]);
  assert.match(check.skipped[0].words, /KYC level 1, below 2/);
  assert.match(check.skipped[1].words, /region ken, not me_earth/);
  assert.match(check.skipped[2].words, /no ME ID/);
  assert.equal(chain.broadcasts, 0);
  // A failed read is never "no ME ID".
  chain.unreadable.add(low);
  const error = refused(await client(null).check(list(people), { region: "me_earth", minKyc: 1 }), "ME_ID_UNREADABLE", /1 of 5 people could not be read \(line 2\)/);
  assert.equal(error.retryable, true);
});

test("a region nobody is in is named as such, and one the network does not have is refused with the ones it has", async () => {
  const { chain, creator, payees, client, list, round } = community();
  const check = async (region, people = payees) => value(await client(null).check(list(people), { region, minKyc: 1 }));
  assert.equal((await check("me_earth")).regionProblem, undefined);
  assert.equal(chain.regionReads, 0, "somebody in the region proves there is one");

  const unknown = (await check("kenya")).regionProblem;
  assert.deepEqual([unknown.code, unknown.message], ["REGION_UNKNOWN", 'ME Network Testnet has no region "kenya"; its regions are ind, ken, me_earth']);
  const empty = (await check("ken")).regionProblem;
  assert.deepEqual([empty.code, empty.message], ["REGION_EMPTY", "nobody on the list has an ME ID in region ken; theirs are in me_earth. ME Network Testnet lists its regions at https://rest.example/metaearth/wstaking/all-region"]);
  // Without a single ME ID among them the region is not what is wrong, unless there is no such region.
  assert.equal((await check("ken", [meAddress(70)])).regionProblem, undefined);
  assert.equal((await check("kenya", [meAddress(70)])).regionProblem.code, "REGION_UNKNOWN");

  // An answer that is not the whole list is never read as "no such region".
  for (const answer of [
    { status: 501, body: { code: 12, message: "Not Implemented" } },
    { status: 200, body: { region: [{ regionId: "ind" }], pagination: { next_key: "aW5k", total: "3" } } },
    { status: 200, body: { region: [] } },
    { status: 200, body: { region: [{ regionId: "ind" }, {}] } },
    { status: 200, body: null },
  ]) {
    chain.regions = answer;
    assert.equal((await check("kenya")).regionProblem.code, "REGION_EMPTY", JSON.stringify(answer));
  }
  chain.regions = ["me_earth", "ken", "ind"];

  // Creating one: refused whatever is to be done about the people skipped, and an approver in the region counts.
  for (const skips of ["refuse", "leave-out", "keep"]) refused(await client().plan(round({ region: "kenya", skips })), "REGION_UNKNOWN", /its regions are ind, ken, me_earth$/);
  refused(await client().plan(round({ region: "ken" })), "PAYEES_WOULD_BE_SKIPPED", /skip 3 of 3 people: nobody on the list, and no approver, has an ME ID in region ken; theirs are in me_earth\..*\n {2}line 1: /);
  refused(await client().plan(round({ region: "ken", skips: "leave-out" })), "NOBODY_TO_PAY", /no approver, has an ME ID in region ken/);
  assert.equal(value(await client().plan(round({ region: "ken", skips: "keep" }))).check.regionProblem.code, "REGION_EMPTY", "they may still come to qualify, and the plan says how it stands");
  const local = [chain.person(71, { regionId: "ken" }), chain.person(72)];
  const error = refused(await client().plan(round({ region: "ken", approvers: local })), "PAYEES_WOULD_BE_SKIPPED");
  assert.doesNotMatch(error.message, /nobody on the list/);
  assert.equal(chain.balances.get(`${creator} umec`), 10_000_000n);
  assert.equal(chain.broadcasts, 0);
});

test("a plan refuses what the contract would, in words, with nothing sent or written", async () => {
  const { chain, creator, first, second, payees, low, nobody, client, list, round } = community();
  const plan = (changes) => client().plan(round(changes));
  const good = value(await plan());
  assert.equal(good.record.terms.pool, "6000", "the pool is what the split pays unless more is asked for");
  assert.equal(value(await plan({ pool: 9_000n })).record.terms.pool, "9000");
  refused(await plan({ pool: 5_999n }), "ROUND_INVALID", /less than/);
  refused(await plan({ title: " " }), "ROUND_INVALID", /title/);
  refused(await plan({ title: "a\nb" }), "ROUND_INVALID", /title/);
  refused(await plan({ purpose: "" }), "ROUND_INVALID", /purpose/);
  refused(await plan({ region: "Kenya" }), "ROUND_INVALID", /region id/);
  refused(await plan({ minKyc: 0 }), "ROUND_INVALID", /1 to 5/);
  refused(await plan({ approvers: [first] }), "ROUND_INVALID", /2 to 9 approvers, and 1 is named/);
  refused(await plan({ approvers: [first, first] }), "ROUND_INVALID", /twice/);
  refused(await plan({ approvers: [first, "me1x"] }), "ROUND_INVALID", /not a me1 address/);
  refused(await plan({ quorum: 3 }), "ROUND_INVALID", /quorum must be 2 to 2/);
  refused(await plan({ quorum: 1 }), "ROUND_INVALID", /quorum/);
  refused(await plan({ approveBy: chain.time }), "ROUND_INVALID", /already passed/);
  refused(await plan({ approveBy: chain.time + 22 * 86_400, payBy: chain.time + 23 * 86_400 }), "ROUND_INVALID", /at most 21 days/);
  refused(await plan({ payBy: chain.time + 3_601 }), "ROUND_INVALID", /at least a minute/);
  refused(await plan({ payBy: chain.time + 9 * 86_400 }), "ROUND_INVALID", /at most 7 days/);
  refused(await plan({ refundTo: ROUNDS }), "ROUND_INVALID", /refund address/);
  refused(await plan({ approvers: [first, nobody] }), "ROUND_INVALID", /has no ME ID/);
  const twin = chain.person(30);
  chain.meIds.set(twin, chain.meIds.get(first));
  refused(await plan({ approvers: [first, twin] }), "ROUND_INVALID", /hold the same ME ID/);

  refused(await plan({ payouts: list([payees[0], low, nobody]) }), "PAYEES_WOULD_BE_SKIPPED", /skip 2 of 3 people:\n {2}line 2: .*KYC level 1, below 2\n {2}line 3: .*no ME ID/);
  const without = value(await plan({ payouts: list([payees[0], low, nobody]), skips: "leave-out" }));
  assert.deepEqual(without.record.left_out.map((at) => [at.line, at.reason]), [[2, "kyc"], [3, "no_id"]]);
  assert.equal(without.record.terms.pool, "1000");
  refused(await plan({ payouts: list([payees[0], low, nobody]), skips: "keep" }), "PAYEES_WITHOUT_ME_ID", /1 person has no ME ID/);
  assert.deepEqual(value(await plan({ payouts: list([payees[0], low]), skips: "keep" })).record.payees.map((at) => at.address), [payees[0], low]);
  refused(await plan({ payouts: list([low, nobody]), skips: "leave-out" }), "NOBODY_TO_PAY");

  chain.balances.set(`${creator} umec`, 6_000n);
  refused(await plan(), "BALANCE_TOO_LOW", /and the network fees/);
  assert.equal(chain.broadcasts, 0);
  void second;
});

// ---------------------------------------------------------------- create and seal

for (const version of [1, 2]) {
  test(`create takes the pool and seals the tree a version ${version} contract takes, and running it again sends nothing`, async () => {
    const { chain, creator, signing, client, round } = community({ version });
    const dir = folder();
    const store = fileRoundStore(join(dir, "march.round.json"));
    const hashes = [];
    const input = round({ pool: 10_000n });
    const done = value(await client().create(input, { store, onHash: (step, hash) => hashes.push([step, hash]) }));
    assert.equal(done.roundId, 1);
    assert.equal(done.tree.version, version);
    assert.deepEqual(hashes, [["create", done.createTx], ["seal", done.sealTx]]);
    assert.equal(signing.sent.length, 2, "one transaction for the pool, one for the split");
    assert.deepEqual(signing.sent[1].calls.map((call) => Object.keys(call.msg)[0]), ["propose_split", "seal_tree"]);
    const onChain = chain.rounds[0];
    assert.equal(onChain.status, "sealed");
    assert.equal(onChain.pool, "10000");
    assert.ok(treeMatchesRound(done.tree, onChain));
    assert.equal(chain.balances.get(`${creator} umec`), 10_000_000n - 10_000n);

    // The tree file rebuilds to the sealed root, and neither file is readable by others.
    const tree = value(checkTree(value(await readTreeFile(done.treeFile)), onChain));
    assert.equal(tree.rootHex, onChain.root);
    for (const name of readdirSync(dir)) assert.equal(statSync(join(dir, name)).mode & 0o077, 0, name);
    assert.deepEqual(readdirSync(dir).filter((name) => /lock|tmp/.test(name)), []);

    // Again, with the same request, without one, and after the tree file was lost.
    const again = value(await client().create(input, { store }));
    assert.deepEqual([again.roundId, again.sent, again.createTx], [1, false, done.createTx]);
    rmSync(done.treeFile);
    assert.equal(value(await client().create(undefined, { store })).roundId, 1);
    assert.equal(value(checkTree(value(await readTreeFile(done.treeFile)), onChain)).rootHex, onChain.root);
    assert.equal(signing.sent.length, 2);
  });
}

/** Runs create until it finishes, starting it again each time it dies or cannot say, as a person or a supervisor would. */
async function persist({ chain, client, round }, store, options = {}) {
  const input = round();
  for (let run = 1; run <= 12; run += 1) {
    try {
      const done = await client().create(input, { store, ...options });
      if (done.ok) return { run, done: done.value };
      assert.ok(["TX_TIMEOUT", "STEP_UNSETTLED"].includes(done.error.code), `${done.error.code}: ${done.error.message}`);
    } catch (error) {
      if (!(error instanceof Died)) throw error;
    }
    if (options.between !== undefined) options.between(chain, run);
  }
  assert.fail("it never finished");
}

const FATES = ["land", "hold", "die-before", "die-after"];
for (const createFate of FATES) {
  for (const sealFate of FATES) {
    test(`a create that meets "${createFate}" and a seal that meets "${sealFate}" end in one round holding the recorded tree`, async () => {
      const world = community();
      const { chain, creator, signing } = world;
      signing.next.push(createFate, ...(createFate === "die-before" ? ["land"] : []), sealFate);
      const dir = folder();
      const { done } = await persist(world, fileRoundStore(join(dir, "r.json")));
      chain.mine();
      assert.equal(chain.rounds.length, 1, "never a second round");
      assert.equal(chain.rounds[0].split_version, 1, "never a second split");
      assert.equal(chain.balances.get(`${creator} umec`), 10_000_000n - 6_000n, "the pool was taken once");
      assert.ok(treeMatchesRound(done.tree, chain.rounds[0]));
      assert.equal(value(checkTree(value(await readTreeFile(done.treeFile)), chain.rounds[0])).rootHex, chain.rounds[0].root);
      for (const hash of [done.createTx, done.sealTx]) assert.equal(chain.blocks.get(hash)?.code, 0, "both transactions are named, however they were learnt of");
    });
  }
}

test("a seal that landed while nobody was looking is found, and its transaction is named", async () => {
  const world = community();
  const { chain, client, signing } = world;
  signing.next.push("land", "die-after");
  const store = fileRoundStore(join(folder(), "r.json"));
  await assert.rejects(client().create(world.round(), { store }), Died);
  chain.mine();
  const done = value(await client().create(undefined, { store }));
  assert.deepEqual([done.sent, done.sealTx], [false, signing.sent[1].hash]);
  assert.equal(signing.sent.length, 2);
});

test("a landed create the node has not indexed is found by the round it made", async () => {
  const world = community();
  const { chain, signing } = world;
  signing.next.push("die-after");
  const store = fileRoundStore(join(folder(), "r.json"));
  const { done } = await persist(world, store, {
    between: () => {
      chain.mine();
      for (const { hash } of signing.sent) chain.unindexed.add(hash);
    },
  });
  assert.equal(done.roundId, 1);
  assert.equal(chain.rounds.length, 1);
  assert.equal(signing.sent.length, 2);
});

test("a create that never reached a block, whose sequence another transaction took, is sent again once", async () => {
  const world = community();
  const { chain, creator, signing } = world;
  signing.next.push("lose");
  const store = fileRoundStore(join(folder(), "r.json"));
  const { done } = await persist(world, store, { between: (_, run) => run === 1 && chain.otherTx(creator) });
  assert.equal(chain.rounds.length, 1);
  assert.deepEqual(done.record.create.attempts.map((attempt) => [attempt.sequence, attempt.outcome]), [[0, "replaced"], [1, "landed"]]);
});

/** The record at `path` as a process leaves it that stopped right after `step` landed, and a node that cannot show the transaction. */
function stoppedAfter(step, path, { chain, creator }) {
  const { round_id, seal, ...record } = JSON.parse(readFileSync(path, "utf8"));
  const { done: _, ...sealing } = seal;
  writeFileSync(path, JSON.stringify(step === "create" ? record : { ...record, round_id, seal: sealing }));
  const attempts = step === "create" ? record.create.attempts : seal.attempts;
  assert.deepEqual(attempts.map((attempt) => attempt.outcome), ["landed"]);
  chain.unindexed.add(attempts[0].hash);
  chain.rounds[0] = { ...chain.rounds[0], status: "open", split_version: 0, root: null, split_hash: null, line_count: 0, total: "0" };
  if (step === "create") chain.sequences.set(creator, 1);
  return attempts[0].hash;
}

test("a create on record as landed is found by its round, and never sent again when neither can be seen", async () => {
  const world = community();
  const { chain, creator, client, signing } = world;
  const path = join(folder(), "r.json");
  const store = fileRoundStore(path);
  const input = world.round();
  value(await client().create(input, { store }));
  const hash = stoppedAfter("create", path, world);

  // A node that shows neither the transaction nor the round: nothing can be known, so nothing is sent.
  const rounds = chain.rounds.splice(0);
  const sent = signing.sent.length;
  const error = refused(await client().create(input, { store }), "STEP_LANDED_UNSEEN", /nothing was sent again\. Look that transaction up in a block explorer/);
  assert.ok(error.message.includes(hash) && error.retryable);
  assert.equal(signing.sent.length, sent);

  // One that shows the round: it is carried on from, and its pool is taken once.
  chain.rounds.push(...rounds);
  assert.equal(value(await client().create(input, { store })).roundId, 1);
  assert.equal(chain.rounds.length, 1, "never a second round");
  assert.equal(chain.balances.get(`${creator} umec`), 10_000_000n - 6_000n);
});

test("a seal on record as landed is not sent again to a node that does not show it", async () => {
  const world = community();
  const { chain, client, signing } = world;
  const path = join(folder(), "r.json");
  const store = fileRoundStore(path);
  value(await client().create(world.round(), { store }));
  const sealed = chain.rounds[0];
  stoppedAfter("seal", path, world);
  refused(await client().create(undefined, { store }), "STEP_LANDED_UNSEEN", /to seal the split landed/);
  assert.deepEqual([signing.sent.length, chain.rounds[0].split_version], [2, 0], "a second split would drop the approvals of the first");
  chain.rounds[0] = sealed;
  assert.equal(value(await client().create(undefined, { store })).sent, false);
});

test("the round's number reaches the disk in the same write as the news that it landed", async () => {
  for (const fate of ["land", "die-after"]) {
    const world = community();
    world.signing.next.push(fate);
    const file = fileRoundStore(join(folder(), "r.json"));
    const seen = [];
    const store = { ...file, save: async (record) => (seen.push([record.create.attempts.some((attempt) => attempt.outcome === "landed"), record.round_id]), file.save(record)) };
    await persist(world, store, { between: (chain) => chain.mine() });
    assert.ok(seen.some(([landed]) => landed));
    for (const [landed, id] of seen) assert.equal(id, landed ? 1 : undefined);
  }
});

test("a copy a block refused says nothing about an earlier one, which may have landed", async () => {
  const world = community();
  const { chain, client, signing } = world;
  const store = fileRoundStore(join(folder(), "r.json"));
  const input = world.round();
  signing.next.push("hold", "refuse");
  refused(await client().create(input, { store }), "TX_TIMEOUT");
  refused(await client().create(input, { store }), "INSUFFICIENT_FUNDS");
  chain.mine();
  chain.unindexed.add(signing.sent[0].hash);
  assert.equal(value(await client().create(input, { store })).roundId, 1);
  assert.equal(chain.rounds.length, 1, "never a second round");
});

test("while the first create may still land, it is sent again only at its own sequence", async () => {
  const world = community();
  const { chain, client, signing, round } = world;
  // The first copy sits in the mempool through every wait of the second run: only its own sequence keeps the two apart.
  signing.next.push("hold");
  const store = fileRoundStore(join(folder(), "r.json"));
  const input = round();
  refused(await client().create(input, { store }), "TX_TIMEOUT");
  const stuck = value(createRoundsClient({ chain, contract: ROUNDS, signing, now: () => chain.time, wait: async () => {} }));
  refused(await stuck.create(input, { store }), "STEP_UNSETTLED", /run this again in a minute/);
  assert.equal(chain.pool.length, 1);
  assert.ok(signing.sent.every((tx) => tx.sequence === 0));
  assert.equal(value(await client().create(input, { store })).roundId, 1);
  assert.equal(chain.rounds.length, 1);
});

test("nothing is broadcast when the record cannot be written", async () => {
  const { chain, client, round } = community();
  const file = fileRoundStore(join(folder(), "r.json"));
  let saves = 0;
  const failing = { ...file, save: async (record) => ((saves += 1) > 2 ? { ok: false, error: { category: "UNAVAILABLE", code: "ROUND_RECORD_UNAVAILABLE", message: "disk full", retryable: false } } : file.save(record)) };
  refused(await client().create(round(), { store: failing }), "HASH_NOT_RECORDED", /nothing was sent.*disk full/);
  assert.equal(chain.broadcasts, 0);
  assert.equal(value(await client().create(round(), { store: file })).roundId, 1);
});

test("a record is carried on only as it was written: another list, terms, key, contract or network is refused", async () => {
  const world = community();
  const { chain, first, second, low, signing, client, list, round, payees } = world;
  const path = join(folder(), "r.json");
  const store = fileRoundStore(path);
  value(await client().create(round(), { store }));
  refused(await client().create(round({ payouts: list([payees[0], payees[2]]) }), { store }), "ROUND_RECORD_DIFFERS", /round 1.*payout list has changed.*new record/);
  refused(await client().create(round({ title: "April", quorum: 3 }), { store }), "ROUND_RECORD_DIFFERS", /title was March clean-up and is now April; the quorum/);
  // The recorded deadlines stand: a back end that computes them afresh on each start is asking for the same round.
  assert.equal(value(await client().create(round({ approveBy: chain.time + 9_999, payBy: chain.time + 19_999 }), { store })).sent, false);
  refused(await client(chain.signer(first)).create(undefined, { store }), "ROUND_INVALID", /created by .*signs for/);
  const elsewhere = value(createRoundsClient({ chain, contract: meAddress(201, 32), signing, now: () => chain.time }));
  refused(await elsewhere.create(undefined, { store }), "ROUND_INVALID", /this record is for tab-rounds/);
  const mainnet = new FakeRoundsChain({ network: "mainnet" });
  refused(await value(createRoundsClient({ chain: mainnet, contract: ROUNDS, signing })).create(undefined, { store }), "ROUND_INVALID", /this record is for mechain_400-1, and the chain here is me-chain/);
  refused(await client().create(undefined, { store: fileRoundStore(join(folder(), "none.json")) }), "ROUND_RECORD_MISSING");

  const record = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...record, payees: record.payees.map((payee) => ({ ...payee, amount: "1" })) }));
  refused(await client().create(undefined, { store }), "ROUND_RECORD_DIFFERS", /the record was edited/);
  for (const damaged of ["{", "[]", JSON.stringify({ ...record, v: "x" }), JSON.stringify({ ...record, payees: [] }), JSON.stringify({ ...record, create: {} }), JSON.stringify({ ...record, terms: { ...record.terms, pool: 5 } })]) {
    writeFileSync(path, damaged);
    refused(await client().create(undefined, { store }), "ROUND_RECORD_INVALID");
  }
  assert.equal(signing.sent.length, 2);
  void [second, low];
});

test("a record that pays anything but the list is refused, whoever changed it, with every difference named", async () => {
  const world = community();
  const { chain, creator, first, payees, low, signing, client, list, round } = world;
  const path = join(folder(), "r.json");
  const store = fileRoundStore(path);
  signing.next.push("die-before");
  await assert.rejects(client().create(round(), { store }), Died);
  const record = JSON.parse(readFileSync(path, "utf8"));
  const edited = async (change, pattern, input = round()) => {
    const copy = structuredClone(record);
    change(copy);
    writeFileSync(path, JSON.stringify(copy));
    const shown = [];
    refused(await client().create(input, { store, onRecord: (whole) => shown.push(whole) }), "ROUND_RECORD_DIFFERS", pattern);
    assert.deepEqual(shown, []);
  };
  await edited((r) => { r.payees[0].address = first; }, new RegExp(`the record pays ${first} 0\\.00001 MEC \\(1000 umec\\), who is not on the list; the list pays ${payees[0]} 0\\.00001 MEC \\(1000 umec\\), and the record does not`));
  await edited((r) => { r.payees[1].amount = "2001"; }, /the list pays me1\w+ 0\.00002 MEC \(2000 umec\), and the record 0\.00002001 MEC/);
  await edited((r) => { r.payees[1].note = "a gift\nsigned"; }, /the note for me1\w+ is "job 2" on the list, and "a gift\\nsigned" in the record/);
  await edited((r) => { r.payees.push(r.payees[0]); }, /the record pays me1\w+ 0\.00001 MEC \(1000 umec\) a second time/);
  await edited((r) => { r.left_out.push({ ...r.payees.pop(), reason: "region" }); }, /the list pays me1\w+ 0\.00003 MEC \(3000 umec\), and the record does not/);
  // What a request leaves unsaid is its default, not whatever the record says.
  await edited((r) => { r.terms.pool = "9000"; }, /the pool was 0\.00009 MEC \(9000 umec\) and is now 0\.00006 MEC \(6000 umec\)/);
  await edited((r) => { r.terms.refund_to = first; }, new RegExp(`the refund address was ${first} and is now ${creator}`));
  const { minKyc: _, ...unsaid } = round();
  await edited((r) => { r.terms.min_kyc = 3; }, /the KYC level was 3 and is now 1/, unsaid);
  await edited((r) => { r.terms.region = "ken"; r.terms.approvers.reverse(); }, /the region was ken and is now me_earth; the list of approvers was/);
  // A long list of differences is cut, and says so.
  const many = Array.from({ length: 30 }, (_, index) => chain.person(100 + index, { balance: 0n }));
  await edited(() => {}, /; and 23 more\./, round({ payouts: list(many) }));
  assert.equal(chain.broadcasts, 0);

  // Untouched it goes on, and it is shown whole before anything is sent.
  writeFileSync(path, JSON.stringify(record));
  const shown = [];
  value(await client().create(round(), { store, onRecord: (whole) => shown.push([whole.payees.length, chain.broadcasts]) }));
  assert.deepEqual(shown, [[3, 0]]);

  // People left out on request stay left out only while that is still what is asked for.
  const other = fileRoundStore(join(folder(), "left.json"));
  const leaving = round({ title: "April", payouts: list([...payees, low]), skips: "leave-out" });
  value(await client().create(leaving, { store: other }));
  assert.equal(value(await client().create(leaving, { store: other })).sent, false);
  refused(await client().create({ ...leaving, skips: "keep" }, { store: other }), "ROUND_RECORD_DIFFERS", /the list pays me1\w+ 0\.00004 MEC \(4000 umec\), and the record does not; the pool was/);
});

test("a second round like one that is still open needs to be asked for, and an ended one does not count", async () => {
  const { client, round, chain } = community();
  const dir = folder();
  value(await client().create(round(), { store: fileRoundStore(join(dir, "a.json")) }));
  const lost = fileRoundStore(join(dir, "b.json"));
  refused(await client().create(round(), { store: lost }), "ROUND_LOOKS_LIKE_ANOTHER", /already has round 1 .*sealed/);
  assert.equal(value(await client().create(round(), { store: lost, another: true })).roundId, 2);
  value(await client().cancel(1));
  value(await client().cancel(2));
  assert.equal(value(await client().create(round(), { store: fileRoundStore(join(dir, "c.json")) })).roundId, 3);
  assert.equal(chain.rounds.length, 3);
});

test("a round that was changed, ended or left too late is not sealed behind anyone's back", async () => {
  const start = async () => {
    const world = community();
    world.signing.next.push("land", "die-before");
    const store = fileRoundStore(join(folder(), "r.json"));
    await assert.rejects(world.client().create(world.round(), { store }), Died);
    return { ...world, store };
  };
  const cancelled = await start();
  value(await cancelled.client().cancel(1));
  refused(await cancelled.client().create(undefined, { store: cancelled.store }), "ROUND_OVER", /was cancelled before its split was sealed/);

  const late = await start();
  late.chain.time += 3_600;
  refused(await late.client().create(undefined, { store: late.store }), "APPROVAL_WINDOW_CLOSED", /`close` returns its pool/);

  const replaced = await start();
  await replaced.signing.executeContract(ROUNDS, { propose_split: { round_id: 1, records_hash: "aa", draft_hash: "bb" } });
  refused(await replaced.client().create(undefined, { store: replaced.store }), "ROUND_HAS_ANOTHER_SPLIT");

  const never = community();
  never.signing.next.push("die-before");
  const store = fileRoundStore(join(folder(), "r.json"));
  await assert.rejects(never.client().create(never.round(), { store }), Died);
  never.chain.time += 3_600;
  refused(await never.client().create(undefined, { store }), "ROUND_RECORD_EXPIRED", /never created/);
  assert.equal(never.chain.rounds.length, 0);
});

test("one process works on a record at a time, and a lock left by a dead one is taken over", async () => {
  const path = join(folder(), "r.json");
  const store = fileRoundStore(path);
  const release = value(await store.lock());
  refused(await fileRoundStore(path).lock(), "ROUND_RECORD_IN_USE", /another process/);
  await release();
  value(await store.lock());
  // A real process that has ended: its number is free.
  const { pid } = spawnSync(process.execPath, ["-e", ""]);
  const lock = JSON.parse(readFileSync(`${path}.lock`, "utf8"));
  writeFileSync(`${path}.lock`, JSON.stringify({ ...lock, pid }));
  await value(await store.lock())();
  // One held on another machine, or unreadable, is never guessed about.
  for (const text of [JSON.stringify({ ...lock, pid, host: "elsewhere" }), "?"]) {
    writeFileSync(`${path}.lock`, text);
    refused(await store.lock(), "ROUND_RECORD_IN_USE");
  }
});

// ---------------------------------------------------------------- approve

/** A sealed round and its tree document. */
async function sealed(world, changes) {
  const store = fileRoundStore(join(folder(), "r.json"));
  const done = value(await world.client().create(world.round(changes), { store }));
  return { ...done, document: value(await readTreeFile(done.treeFile)) };
}

test("an approver signs only the tree the chain holds", async () => {
  const world = community();
  const { chain, first, second, payees, client } = world;
  const { document } = await sealed(world);
  const signer = chain.signer(first);

  // The creator keeps the total but moves money between two people, and hands over a tree that is whole in itself.
  const lines = document.lines.map((line, index) => ({ ...line, amount: String(Number(line.amount) + [500, 0, -500][index]) }));
  const tampered = treeDocument(value(buildMerkleTree({ roundId: 1n, splitVersion: 1n, lines, version: 2 })));
  const error = refused(await client(signer).approve(1, tampered), "TREE_MISMATCH", /does not match round 1 on chain: its lines hash to root [0-9a-f]{64}, and the round sealed root/);
  assert.ok(!/add up to/.test(error.message), "only what differs is named");
  // Lines changed with the old root left in place do not even rebuild.
  refused(await client(signer).approve(1, { ...document, lines }), "TREE_MISMATCH", /does not rebuild from its own lines/);
  refused(await client(signer).approve(1, treeDocument(value(buildMerkleTree({ roundId: 2n, splitVersion: 1n, lines: document.lines, version: 2 })))), "TREE_MISMATCH", /it is for round 2, not round 1/);
  refused(await client(signer).approve(1, treeDocument(value(buildMerkleTree({ roundId: 1n, splitVersion: 1n, lines: document.lines, version: 1 })))), "TREE_MISMATCH", /version 1 tree/);
  refused(await client(signer).approve(1, { hello: 1 }), "TREE_MISMATCH");
  for (const text of ["tab-round-1-split-1-tree-1415a344.json", JSON.stringify(document)]) refused(await client(signer).approve(1, text), "TREE_INVALID", /readTreeFile\(path\)/);
  assert.equal(signer.sent.length, 0, "nothing was signed");

  refused(await client(chain.signer(payees[0])).approve(1, document), "NOT_AN_APPROVER");
  refused(await client(null).approve(1, document), "SIGNER_MISSING");
  const once = value(await client(signer).approve(1, document));
  assert.match(once.txHash, /^[0-9A-F]{64}$/);
  assert.equal(value(await client(signer).approve(1, document)).txHash, undefined, "approving again sends nothing");
  assert.equal(value(await client(chain.signer(second)).approve(1, document)).round.status, "approved");
  assert.equal(signer.sent.length, 1);

  const late = community();
  const open = await sealed(late);
  late.chain.time += 3_600;
  refused(await late.client(late.chain.signer(late.first)).approve(1, open.document), "APPROVAL_WINDOW_CLOSED");
});

test("an approver reads the notes on the creator's list, and signs nothing when any of it is not what was sealed", async () => {
  const world = community();
  const { chain, first, payees, client, list } = world;
  const { document } = await sealed(world);
  assert.ok(!JSON.stringify(document).includes("job"), "the tree file holds no note");
  const signer = chain.signer(first);
  const approver = client(signer);
  const handed = list(payees);

  const { notes, tree } = value(await approver.review(1, document, { list: handed }));
  assert.deepEqual(tree.lines.map((line, index) => [line.address, notes.notes[index]]).sort(), payees.map((address, index) => [address, `job ${index + 1}`]).sort());
  assert.deepEqual(notes.notPaid, []);
  assert.equal(value(await approver.review(1, document)).notes, undefined, "without the list nothing is said about notes");

  const rows = payees.map((address, index) => ({ address, baseAmount: BigInt(1_000 * (index + 1)), note: `job ${index + 1}` }));
  const changed = (change) => ({ list: value(payoutsFrom(change(rows.map((row) => ({ ...row }))))) });
  const cases = [
    [([a, ...rest]) => [{ ...a, note: "job 9" }, ...rest], new RegExp(`the note for ${payees[0]} is "job 9" on the list, which is not the note the round sealed`)],
    [([a, ...rest]) => [{ ...a, note: "" }, ...rest], new RegExp(`the note for ${payees[0]} is "" on the list`)],
    [([a, ...rest]) => [{ ...a, baseAmount: 1_001n }, ...rest], new RegExp(`the list pays ${payees[0]} 0\\.00001001 MEC \\(1001 umec\\), and the round 0\\.00001 MEC \\(1000 umec\\)`)],
    [([, ...rest]) => rest, new RegExp(`the round pays ${payees[0]} .*, who is not on the list`)],
    [([a, ...rest]) => [{ ...a, address: meAddress(80) }, ...rest], new RegExp(`the round pays ${payees[0]} .*, who is not on the list`)],
  ];
  for (const [change, words] of cases) {
    const error = refused(await approver.approve(1, document, changed(change)), "LIST_MISMATCH", words);
    assert.equal(error.message.split("; ").length, 1, "only what differs is named");
  }
  refused(await approver.approve(1, document, { list: { ...handed, denom: "uusdt" } }), "LIST_MISMATCH", /the list is in uusdt, and the round pays umec/);
  refused(await approver.approve(1, { ...document, lines: document.lines.slice(1) }, { list: handed }), "TREE_MISMATCH");
  assert.equal(signer.sent.length, 0, "nothing was signed");

  // Somebody the creator left out is still on the list: shown, and no reason to refuse.
  const longer = changed((all) => [...all, { address: meAddress(81), baseAmount: 5n, note: "too late" }]);
  assert.deepEqual(value(await approver.review(1, document, longer)).notes.notPaid.map((payout) => [payout.address, payout.note]), [[meAddress(81), "too late"]]);
  assert.match(value(await approver.approve(1, document, longer)).txHash, /^[0-9A-F]{64}$/);
});

test("a list that differs in every line is refused without a wall of text", async () => {
  const world = community();
  const { chain, client, list } = world;
  const many = Array.from({ length: 30 }, (_, index) => chain.person(100 + index, { balance: 0n }));
  const { document } = await sealed(world, { payouts: list(many) });
  const others = value(payoutsFrom(many.map((address) => ({ address, baseAmount: 7n, note: "x" }))));
  const error = refused(await client(null).review(1, document, { list: others }), "LIST_MISMATCH", /; and 48 more$/);
  assert.equal(error.message.split("; ").length, 13);
});

test("a round whose own split hash does not follow from what it sealed is never approved", async () => {
  const world = community();
  const { document } = await sealed(world);
  world.chain.rounds[0].split_hash = "ab".repeat(32);
  refused(await world.client(world.chain.signer(world.first)).approve(1, document), "TREE_MISMATCH", /do not approve/);
});

// ---------------------------------------------------------------- pay, close, cancel

async function approved(world, changes) {
  const done = await sealed(world, changes);
  for (const approver of [world.first, world.second]) value(await world.client(world.chain.signer(approver)).approve(done.roundId, done.document));
  return done;
}

test("claims pay everyone once, record who was skipped, pay them if they qualify later, and the round closes", async () => {
  const world = community();
  const { chain, creator, payees, low, client, list, round } = world;
  const { document } = await approved(world, { payouts: list([payees[0], low, payees[1]]), skips: "keep", pool: 7_000n });
  const helper = chain.signer(chain.person(40));
  const plan = value(await client(null).planClaim(1, document));
  assert.deepEqual([plan.ready.length, plan.readyTotal, plan.wouldSkip.map((line) => [line.index, line.reason])], [3, 4_000n, [[1, "kyc"]]]);

  const before = value(await client(null).status(1));
  assert.deepEqual([before.next, before.waitingLines, before.left, before.approved.length], ["claim", 3, 7_000n, 2]);
  const batches = [];
  const paid = value(await client(helper).claim(1, document, { batch: 2, onBatch: (done) => batches.push(done.lines) }));
  assert.deepEqual([paid.paid.map((line) => line.address), paid.paidTotal, batches], [[payees[0], payees[1]], 4_000n, [2, 1]]);
  assert.deepEqual(paid.skipped.map((line) => [line.address, line.reason]), [[low, "kyc"]]);

  const status = value(await client(null).status(1, document));
  assert.deepEqual([status.next, status.paid, status.skipped, status.left, status.paidLines], ["wait", 4_000n, 2_000n, 3_000n, 2]);
  assert.deepEqual(status.skippedLines.map((line) => [line.address, line.reason, line.amount]), [[low, "kyc", "2000"]]);
  refused(await client().close(1), "ROUND_CANNOT_CLOSE_YET", /cannot close before \S+: 1 person was skipped and may still come to qualify/);

  const nothing = value(await client(helper).claim(1, document));
  assert.deepEqual([nothing.paid, nothing.txs], [[], []], "no fee is spent to skip the same person again");
  chain.meIds.get(low).kycLevel = 2;
  assert.deepEqual(value(await client(helper).claim(1, document, { payee: low })).paid.map((line) => line.address), [low]);
  refused(await client(helper).claim(1, document, { payee: creator }), "PAYEE_NOT_IN_ROUND");

  const held = chain.balances.get(`${creator} umec`);
  assert.equal(value(await client(helper).close(1)).round.status, "closed");
  assert.equal(chain.balances.get(`${creator} umec`), held + 1_000n);
  assert.equal(value(await client(helper).close(1)).txHash, undefined);
  const over = value(await client(null).status(1));
  assert.deepEqual([over.next, over.left, over.returned], ["done", 0n, 1_000n]);
  refused(await client(helper).claim(1, document), "ROUND_NOT_APPROVED", /is closed/);
  void round;
});

test("one line the contract refuses is found and passed around, and a keeper's claim in between is no refusal", async () => {
  const world = community();
  const { chain, client, list } = world;
  const people = Array.from({ length: 9 }, (_, index) => chain.person(50 + index, { balance: 0n }));
  const { document } = await approved(world, { payouts: list(people) });
  const helper = chain.signer(chain.person(40));
  const plan = value(await client(helper).planClaim(1, document));
  assert.equal(plan.ready.length, 9);
  const reader = value(createRoundsClient({
    chain, contract: ROUNDS, signing: helper, now: () => chain.time, wait: async () => {},
    // The REST read answers for this one; the contract's own read fails.
    readId: async (address) => ({ ok: true, value: { found: true, id: { ...chain.meIds.get(address), address, subAccount: "" } } }),
  }));
  chain.unreadable.add(people[4]);
  const result = value(await reader.claim(1, document, { batch: 5 }));
  assert.equal(result.paid.length, 8);
  assert.deepEqual(result.refused.map((line) => [line.index, line.message]), [[4, `the ME ID of ${people[4]} could not be read`]]);
  assert.equal(result.stopped, undefined);
  chain.unreadable.clear();

  // The same plan, sent by a keeper that was quicker.
  const keeper = chain.signer(chain.person(41));
  const original = helper.executeContract;
  helper.executeContract = async (...args) => {
    helper.executeContract = original;
    value(await client(keeper).claim(1, document));
    return original(...args);
  };
  const beaten = value(await client(helper).claim(1, document));
  assert.deepEqual([beaten.paid, beaten.refused, beaten.stopped], [[], [], undefined]);
});

test("claims stop with what was done when a transaction's fate is unknown, and carry on when run again", async () => {
  const world = community();
  const { chain, client, list } = world;
  const people = Array.from({ length: 6 }, (_, index) => chain.person(60 + index, { balance: 0n }));
  const { document } = await approved(world, { payouts: list(people) });
  const helper = chain.signer(chain.person(40));
  helper.next.push("land", "hold");
  const first = value(await client(helper).claim(1, document, { batch: 2 }));
  assert.deepEqual([first.paid.length, first.stopped.code], [2, "TX_TIMEOUT"]);
  chain.mine();
  const rest = value(await client(helper).claim(1, document, { batch: 2 }));
  assert.deepEqual([rest.paid.length, rest.stopped], [2, undefined]);
  assert.equal(chain.rounds[0].paid, "21000");
  refused(await client(helper).claim(1, document, { batch: 51 }), "BATCH_INVALID");
  chain.time += 7_200;
  refused(await client(helper).claim(1, document), "PAY_WINDOW_CLOSED");
  assert.equal(value(await client(null).status(1)).next, "close");
});

test("the creator cancels before approval, and nobody else does", async () => {
  const world = community();
  const { chain, creator, first, client } = world;
  await sealed(world);
  refused(await client(chain.signer(first)).cancel(1), "NOT_THE_CREATOR");
  refused(await client().close(1), "ROUND_CANNOT_CLOSE_YET", /approvers still have time/);
  assert.equal(value(await client().cancel(1)).round.status, "cancelled");
  assert.equal(chain.balances.get(`${creator} umec`), 10_000_000n);
  assert.equal(value(await client().cancel(1)).txHash, undefined);
  refused(await client(null).round(9), "ROUND_NOT_FOUND", /there is no round 9/);
  const second = community();
  await approved(second);
  refused(await second.client().cancel(1), "ROUND_CANNOT_BE_CANCELLED", /only before it is approved/);
});

test("a round that keeps its lines on chain can be read, and is not approved or claimed here", async () => {
  const world = community({ version: 1 });
  const { chain, first, second, payees, client } = world;
  const { document } = await sealed(world);
  const { root: _, split_hash: __, ...plain } = chain.rounds[0];
  chain.rounds[0] = { ...plain, mode: undefined, status: "approved", line_count: 2, processed: 1, paid: "1", total: "3", test_lines: [{ index: 0, address: payees[0], amount: "1", state: "paid" }, { index: 1, address: payees[1], amount: "2", state: { skipped: { reason: "region" } } }] };
  const status = value(await client(null).status(1));
  assert.deepEqual([status.mode, status.returnRule, status.paidLines, status.skippedLines[0].address, status.skippedLines[0].reason], ["lines", "refund_to", 1, payees[1], "region"]);
  refused(await client(null).planClaim(1, document), "ROUND_KEEPS_LINES_ON_CHAIN");
  refused(await client(chain.signer(first)).approve(1, document), "TREE_MISMATCH", /keeps its lines on chain/);
  void second;
});

// ---------------------------------------------------------------- the contract and an indexer

test("what the contract can do comes from its own configuration, and Tab's own contract is the default", async () => {
  const one = value(await community({ version: 1 }).client(null).config());
  assert.deepEqual(one, { treeVersions: [1], treeVersion: 1 });
  assert.deepEqual(value(await community().client(null).config()), { treeVersions: [1, 2], treeVersion: 2, maxFunders: 32 });
  assert.equal(value(createRoundsClient({ chain: new FakeRoundsChain() })).contract, TAB_DEPLOYMENTS["mechain_400-1"].rounds);
  assert.equal(value(createRoundsClient({ chain: new FakeRoundsChain({ network: "mainnet" }) })).contract, TAB_DEPLOYMENTS["me-chain"].rounds);
  refused(createRoundsClient({ chain: new FakeRoundsChain(), contract: "me1x" }), "CONTRACT_INVALID");
});

test("the tree is published to an indexer once it has read the seal, and a round stands without one", async () => {
  const world = community();
  const { chain, signing, round } = world;
  const calls = [];
  const answers = [[404, "ROUND_NOT_FOUND"], [409, "ROUND_NOT_SEALED"], [201]];
  let stored;
  const fetchImpl = async (url, init) => {
    calls.push([init.method ?? "GET", url]);
    if (init.method !== "POST") return { status: stored === undefined ? 404 : 200, text: async () => stored ?? "{}" };
    const [status, code] = answers.shift() ?? [200];
    if (status < 300) stored = init.body;
    return { status, text: async () => JSON.stringify(code === undefined ? {} : { error: { code, message: `said ${code}` } }) };
  };
  const client = value(createRoundsClient({ chain, contract: ROUNDS, signing, now: () => chain.time, wait: async () => chain.mine(), fetchImpl }));
  const store = fileRoundStore(join(folder(), "r.json"));
  assert.equal(value(await client.fetchTree(1, "https://index.example/")), undefined);
  const done = value(await client.create(round(), { store, indexer: "https://index.example/" }));
  assert.equal(done.published, "stored");
  assert.ok(calls.slice(1).every(([method, url]) => method === "POST" && url === "https://index.example/rounds/1/tree"));
  assert.deepEqual(value(await client.fetchTree(1, "https://index.example")), value(await readTreeFile(done.treeFile)));
  assert.equal(value(await client.publish(1, JSON.parse(stored), "https://index.example")), "present");

  answers.push([413, "TREE_TOO_LARGE"]);
  const refusal = value(await client.create(undefined, { store, indexer: "https://index.example" }));
  assert.match(refusal.publishProblem, /refused the tree: said TREE_TOO_LARGE/);
  const down = value(createRoundsClient({ chain, contract: ROUNDS, signing, now: () => chain.time, wait: async () => {}, fetchImpl: async () => { throw new Error("no route"); } }));
  assert.match(value(await down.create(undefined, { store, indexer: "https://index.example" })).publishProblem, /did not take the tree: no route/);
  refused(await down.fetchTree(1, "https://index.example"), "TREE_NOT_READ");
});

test("a fee granter pays for what this client sends", async () => {
  const world = community();
  const { chain, signing, round } = world;
  const granter = meAddress(90);
  const seen = [];
  const inner = signing.send;
  signing.send = (messages, options) => {
    seen.push(options.feeGranter);
    return inner(messages, options);
  };
  const client = value(createRoundsClient({ chain, contract: ROUNDS, signing, feeGranter: granter, now: () => chain.time, wait: async () => {} }));
  value(await client.create(round(), { store: fileRoundStore(join(folder(), "r.json")) }));
  value(await client.cancel(1));
  assert.deepEqual(seen, [granter, granter, granter]);
});
