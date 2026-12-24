/**
 * ME Network's own messages. The chain's answers here have the shape mainnet
 * gives, and every refusal was checked against mainnet's own simulation of the
 * same message (2026-12-24, me-hub v2.0.20).
 */

import assert from "node:assert/strict";
import { test } from "node:test";

import { toBech32 } from "@tabai/shared";

import { EXPLAINED_TYPES, explainMessages, ME_MAINNET, restSource } from "../src/index.js";
import { assertListed } from "./listed-reads.js";

const account = (fill: number): string => toBech32("me", new Uint8Array(20).fill(fill));
const operator = (fill: number): string => toBech32("mevaloper", new Uint8Array(20).fill(fill));
const [ann, ben] = [account(1), account(2)] as const;
const [kenya, visitors, elsewhere] = [operator(11), operator(12), operator(13)] as const;
const TODAY = "2026-12-24T12:00:00Z";

type Answers = Record<string, { readonly status?: number; readonly body: unknown }>;

const region = (id: string, validator: string): Answers => ({
  [`/metaearth/wstaking/region/${id}`]: { body: { region: { regionId: id, operator_address: validator } } },
  [`/cosmos/staking/v1beta1/validators/${validator}`]: { body: { validator: { operator_address: validator, jailed: false, description: { moniker: `node-${id}` } } } },
});
/** Ann has an ME ID in Kenya; Ben has none. Both hold 1 MEC. */
const world: Answers = {
  ...region("ken", kenya),
  ...region("experience_region", visitors),
  [`/metaearth/did/did?address=${ann}`]: { body: { info: { did: "2612000000001", address: ann, status: "DID_STATUS_ACTIVE", kycLevel: "KYC_LEVEL_TWO", regionId: "ken", sub_account: "" } } },
  [`/metaearth/did/did?address=${ben}`]: { status: 500, body: { code: 2, message: "codespace did code 111: DID not found" } },
  [`/cosmos/bank/v1beta1/balances/${ann}/by_denom?denom=umec`]: { body: { balance: { denom: "umec", amount: "100000000" } } },
  [`/cosmos/bank/v1beta1/balances/${ben}/by_denom?denom=umec`]: { body: { balance: { denom: "umec", amount: "100000000" } } },
  "/metaearth/wstaking/fixed_deposit_cfg": {
    body: { RegionFixedDepositCfgs: [{ regionId: "ken", RegionFixedDepositCfg: [{ term: "30", rate: "0.067500000000000000", status: "FIXED_DEPOSIT_CFG_ACTIVE" }, { term: "60", rate: "0.075000000000000000", status: "FIXED_DEPOSIT_CFG_INACTIVE" }] }] },
  },
  "/metaearth/wstaking/fixed_deposit/7": {
    body: { FixedDeposit: { id: "7", account: ann, principal: { denom: "umec", amount: "20000000" }, interest: { denom: "umec", amount: "246575" }, start_time: "2026-12-24T11:00:00Z", end_time: "2027-02-22T11:00:00Z", term: "60" } },
  },
  "/metaearth/wstaking/fixed_deposit/8": { status: 500, body: { code: 2, message: "codespace staking code 1115: fixed deposit not found: addr:" } },
};
const stake = (who: string, amount: string, unMeidAmount: string, unmovable: string): Answers => ({
  [`/metaearth/wstaking/delegation/${who}`]: { body: { delegation_response: { delegation: { delegator_address: who, amount, unMeidAmount, unmovable }, balance: { denom: "umec", amount: "0" } } } },
});

const blockAt = (time: string): Answers => ({ "/cosmos/base/tendermint/v1beta1/blocks/latest": { body: { block: { header: { time } } } } });

/** Every path any test here asked for. */
const everAsked = new Set<string>();

async function judge(message: Record<string, unknown>, chain: Answers = world) {
  const answers = { ...blockAt(TODAY), ...chain };
  const source = restSource(ME_MAINNET, {
    url: "http://node.test",
    fetch: async (url) => {
      const path = url.slice("http://node.test".length);
      everAsked.add(path);
      const { status = 200, body } = answers[path] ?? { status: 501, body: { message: "not known here" } };
      return { status, text: async () => JSON.stringify(body) };
    },
  });
  const answer = await explainMessages([message], { source });
  assert.ok(answer.ok);
  const [explained] = answer.value.messages;
  assert.ok(explained !== undefined);
  return {
    verdict: answer.value.verdict,
    sentence: explained.sentence,
    codes: explained.warnings.map((warning) => warning.code),
    facts: Object.fromEntries(explained.facts.map((fact) => [fact.label, fact.value])),
    parties: explained.parties,
  };
}

const umec = (amount: string) => ({ denom: "umec", amount });
const delegate = (who: string, amount: string, validator = kenya) => ({ "@type": "/cosmos.staking.v1beta1.MsgDelegate", delegator_address: who, validator_address: validator, amount: umec(amount) });
const undelegate = (who: string, amount: string) => ({ "@type": "/cosmos.staking.v1beta1.MsgUndelegate", delegator_address: who, validator_address: kenya, amount: umec(amount) });

test("a stake goes to the validator of the staker's region, whatever the message names", async () => {
  const own = await judge(delegate(ann, "5000000"));
  assert.deepEqual([own.verdict, own.codes], ["ok", []]);
  assert.equal(own.facts["Validator"], `node-ken (${kenya}), the one of region ken`);

  const other = await judge(delegate(ann, "5000000", elsewhere));
  assert.deepEqual([other.verdict, other.codes], ["ok", ["VALIDATOR_REPLACED"]]);
  assert.equal((await judge(delegate(ben, "5000000"))).facts["Validator"], `node-experience_region (${visitors}), the one of accounts without an ME ID`);

  assert.deepEqual((await judge(delegate(ann, "999999"))).codes, ["STAKE_TOO_SMALL"]);
  assert.deepEqual((await judge(delegate(ann, "5000000"), {})).codes, ["REGION_UNREAD", "BALANCE_UNREAD", "ME_ID_UNREAD"]);
});

test("unstaking pays an ME ID holder back at once, anyone else after 7 days, and never the locked MEC", async () => {
  const held = { ...world, ...stake(ann, "20900000", "0", "100000000") };
  const part = await judge(undelegate(ann, "1500000"), held);
  assert.deepEqual([part.verdict, part.codes], ["ok", []]);
  assert.equal(part.facts["Staked, and free to take out"], "0.209 MEC");
  assert.equal(part.facts["Staked for the ME ID, and locked"], "1 MEC");
  assert.equal(part.facts["Paid back"], "at once, because the staker has an ME ID");

  // The chain takes both of these, and pays back what is there.
  assert.deepEqual((await judge(undelegate(ann, "20900005"), held)).codes, ["UNSTAKE_CAPPED"]);
  assert.deepEqual((await judge(undelegate(ann, "20899995"), held)).codes, ["UNSTAKE_ROUNDED"]);

  const locked = await judge(undelegate(ann, "1500000"), { ...world, ...stake(ann, "0", "0", "100000000") });
  assert.deepEqual([locked.verdict, locked.codes], ["refused", ["NO_STAKE"]]);
  const visitor = await judge(undelegate(ben, "1500000"), { ...world, ...stake(ben, "0", "2000000", "0") });
  assert.equal(visitor.facts["Paid back"], "after 7 days, because the staker has no ME ID");
  assert.deepEqual((await judge(undelegate(ann, "1500000"))).codes, ["STAKE_UNREAD"], "a read that failed is not 'nothing staked'");
});

test("restaking and cancelling an unstake do not exist on ME Network", async () => {
  const restake = await judge({ "@type": "/cosmos.staking.v1beta1.MsgBeginRedelegate", delegator_address: ann, validator_src_address: kenya, validator_dst_address: elsewhere, amount: umec("1500000") });
  assert.deepEqual([restake.verdict, restake.codes], ["refused", ["RESTAKE_UNSUPPORTED"]]);
  const cancel = await judge({ "@type": "/cosmos.staking.v1beta1.MsgCancelUnbondingDelegation", delegator_address: ann, validator_address: kenya, amount: umec("1500000"), creation_height: "5" });
  assert.deepEqual([cancel.verdict, cancel.codes], ["refused", ["CANCEL_UNSUPPORTED"]]);
});

test("rewards waiting are read before they are collected", async () => {
  const collect = { "@type": "/metaearth.wstaking.MsgWithdrawDelegatorReward", delegator_address: ann, validator_address: "" };
  const read = await judge(collect, { ...world, [`/metaearth/wstaking/delegation-rewards/${ann}`]: { body: { rewards: [umec("1799711.045442000000000000")] } } });
  assert.equal(read.sentence, `${ann} collects its staking rewards.`);
  assert.equal(read.facts["Waiting now"], "0.01799711 MEC");
  assert.deepEqual((await judge(collect)).codes, ["REWARDS_UNREAD"]);
});

test("a fixed deposit: its rate, its lock, and who may not make one", async () => {
  const deposit = (who: string, amount: string, term: string) => judge({ "@type": "/metaearth.wstaking.MsgDoFixedDeposit", account: who, principal: umec(amount), term });
  const good = await deposit(ann, "1000000", "30");
  assert.deepEqual([good.verdict, good.codes, good.facts["Interest"]], ["caution", ["DEPOSIT_LOCKED"], "6.75% a year"]);
  assert.ok((await deposit(ann, "1000000", "31")).codes.includes("NO_SUCH_TERM"));
  assert.ok((await deposit(ann, "1000000", "60")).codes.includes("NO_SUCH_TERM"), "a term switched off");
  assert.ok((await deposit(ann, "999999", "30")).codes.includes("DEPOSIT_TOO_SMALL"));
  assert.ok((await deposit(ben, "1000000", "30")).codes.includes("NO_ME_ID"));
});

test("taking a fixed deposit out: only its owner, only after it ends", async () => {
  const out = (who: string, id: string, now = TODAY) => judge({ "@type": "/metaearth.wstaking.MsgWithdrawFixedDeposit", account: who, id }, { ...world, ...blockAt(now) });
  assert.deepEqual((await out(ann, "7")).codes, ["DEPOSIT_NOT_ENDED"]);
  const ended = await out(ann, "7", "2027-02-23T00:00:00Z");
  assert.deepEqual([ended.verdict, ended.codes], ["ok", []]);
  assert.ok((await out(ben, "7")).codes.includes("NOT_THE_DEPOSITOR"));
  assert.deepEqual((await out(ann, "8")).codes, ["DEPOSIT_NOT_FOUND"]);
});

test("ME ID, group, record, NFT, region and bridge messages in one sentence each", async () => {
  const says: readonly (readonly [Record<string, unknown>, string])[] = [
    [{ "@type": "/metaearth.kyc.MsgApprove", issuer: ann, did: "2612", regionId: "ken", address: ben, level: "KYC_LEVEL_ONE", inviter: "" }, `The ME ID issuer ${ann} gives ${ben} ME ID 2612, at KYC level 1 in region ken.`],
    [{ "@type": "/metaearth.kyc.MsgCreateSubAccount", creator: ann, sub_account: ben, sub_account_pubkey: "{}" }, `${ann} links ${ben} to its ME ID as its second address.`],
    [{ "@type": "/metaearth.kyc.MsgUpdateKycIssuer", creator: ann, addresses: [ben], option_type: 0 }, `${ann} lets ${ben} issue ME IDs.`],
    [{ "@type": "/metaearth.megroup.MsgJoinGroup", creator: ann, groupId: "1", applicantAddress: ann }, `${ann} joins group 1.`],
    [{ "@type": "/metaearth.megroup.MsgJoinGroup", creator: ann, groupId: "1", applicantAddress: ben }, `${ann} adds ${ben} to group 1.`],
    [{ "@type": "/metaearth.wstaking.MsgReviewRecord", recordHash: "1A40", reviewResult: "REVIEW_REJECT", from: ann, ActionNumber: "Show1", reviewedAddress: ben }, `${ann} reviews activity Show1 of ${ben}: reject.`],
    [{ "@type": "/metaearth.wnft.MsgSend", class_id: "767391917", id: "2", sender: ann, receiver: ben }, `${ann} sends NFT 767391917/2 to ${ben}.`],
    [{ "@type": "/metaearth.regiongov.MsgVote", voter: ann, proposal_id: "14", option: "VOTE_OPTION_YES" }, `${ann} votes yes on regional proposal 14.`],
    [{ "@type": "/metaearth.wstaking.MsgNewFixedDepositCfg", dao: ann, regionId: "eth", term: "1080", rate: "0.125000000000000000" }, `${ann} sets the interest on 1080 days fixed deposits in region eth to 12.5% a year.`],
    [{ "@type": "/metaearth.dao.MsgFreeGasAccount", creator: ann, accounts: [{ address: ben, is_free: true }] }, `${ann} changes who pays no transaction fees: 1 account added, 0 removed.`],
    [{ "@type": "/metaearth.gravity.v1.MsgBondedRelayer", chain_name: "tron", relayer_address: ann, external_address: "TPseCmPgiWFytXCGkeFgBDybhVYA1TfSrg", delegate_amount: umec("100000000") }, `${ann} becomes a relayer of the tron bridge, putting up 1 MEC.`],
    [{ "@type": "/metaearth.rollapp.MsgUpdateState", creator: ann, rollappId: "x_1-1", startHeight: "11", numBlocks: "10" }, `The sequencer ${ann} reports 10 blocks of the rollup x_1-1, from block 11.`],
  ];
  for (const [message, sentence] of says) assert.equal((await judge(message)).sentence, sentence);
});

test("a regional proposal lists everyone it would pay", async () => {
  const { sentence, parties } = await judge({
    "@type": "/metaearth.regiongov.MsgSubmitProposal",
    proposer: ann,
    kind: "PROPOSAL_KIND_TREASURY_WITHDRAW",
    title: "Node Staking Rewards",
    summary: "week 51",
    voting_period: "85312",
    treasury: { withdrawals: [{ region_id: "ken", receiver: ben, amount: [umec("1941485")] }] },
    replace_operator: null,
  });
  assert.equal(sentence, `${ann} proposes 1 payment out of regional treasuries, for the regions to vote on.`);
  assert.deepEqual(parties.map((p) => [p.role, p.amount]), [["Proposer", null], ["Paid by region ken if it passes", "0.01941485 MEC"]]);
});

test("every ME message has words that never leave a gap", async () => {
  for (const type of EXPLAINED_TYPES.filter((known) => known.startsWith("/metaearth."))) {
    const { sentence } = await judge({ "@type": type });
    assert.ok(sentence.length > 10 && !/undefined|\[object|NaN/.test(sentence), `${type}: ${sentence}`);
  }
  assert.deepEqual([...everAsked].filter((path) => /[/=]$/.test(path)), [], "nothing is read for an id the message leaves out");
});

test("every read made in these tests is on the list a proxy is given", () => assertListed(everAsked, 10));
