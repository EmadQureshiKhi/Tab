/**
 * ME Network's own messages: staking, fixed deposits, ME ID, groups, activity
 * records, NFTs, regional governance, rollups and bridge relayers.
 *
 * Staking here is not stock Cosmos staking, and the words follow what the
 * chain does (me-hub v2.0.20): it stakes with the validator of the staker's
 * own region whatever validator the message names, pays unstaked MEC back at
 * once to a holder of an ME ID and after 7 days to anyone else, keeps the MEC
 * it staked for a new ME ID locked, and refuses to cancel an unstake.
 */

import { MEC } from "@tabai/shared";

import { cut } from "../text.js";
import { absent, checkBalance, coinOf, coinsOf, coinsText, display, isRecord, line, party, text, timeOf, VOTE_WORDS, type Draft, type Explainer } from "./draft.js";
import { meIdReaderOf } from "./source.js";

const DAY_MS = 86_400_000;

/** The least a stake or a fixed deposit may be, and the least that may stay staked: 0.01 MEC. */
const MIN_STAKE = 1_000_000n;

/** One REST object, `null` when the chain says there is none, or `undefined` when it could not be read. */
async function readObject(d: Draft, path: string, key: string): Promise<Record<string, unknown> | null | undefined> {
  const answer = await d.ctx.source.rest(path);
  if (!answer.ok) return undefined;
  if (absent(answer.value)) return null;
  const found = answer.value.status === 200 && isRecord(answer.value.body) ? answer.value.body[key] : undefined;
  return isRecord(found) ? found : undefined;
}

/** The region the chain files an address under: its ME ID's, or the one for people without an ME ID. */
async function regionOf(d: Draft, address: string): Promise<{ readonly id: string; readonly hasMeId: boolean } | undefined> {
  const answer = await meIdReaderOf(d.ctx.source).read(address);
  if (!answer.ok) return undefined;
  if (!answer.value.found || answer.value.record.region === "") return { id: "experience_region", hasMeId: false };
  return { id: answer.value.record.region.toLowerCase(), hasMeId: true };
}

// ------------------------------------------------------------------ staking

/** Says which validator a stake really goes to, and what is wrong with it. */
async function checkRegionValidator(d: Draft, who: string, named: string): Promise<void> {
  const region = await regionOf(d, who);
  const record = region === undefined ? undefined : await readObject(d, `/metaearth/wstaking/region/${encodeURIComponent(region.id)}`, "region");
  const validator = text(record?.["operator_address"]);
  if (region === undefined || validator === "") return d.warn("caution", "REGION_UNREAD", `The region ${who} belongs to could not be read, so which validator this stake goes to is unknown.`);
  const info = await readObject(d, `/cosmos/staking/v1beta1/validators/${encodeURIComponent(validator)}`, "validator");
  const moniker = text((info?.["description"] as Record<string, unknown> | undefined)?.["moniker"]);
  d.fact("Validator", `${moniker === "" ? validator : `${moniker} (${validator})`}, the one of ${region.hasMeId ? `region ${region.id}` : "accounts without an ME ID"}`);
  if (named !== "" && named !== validator) d.warn("info", "VALIDATOR_REPLACED", `The message names ${named}, but ME Network always stakes with the validator of the staker's own region, ${moniker || validator}.`);
  if (info?.["jailed"] === true) d.warn("caution", "VALIDATOR_JAILED", `${moniker || validator} is jailed: it signs no blocks until it is unjailed.`);
}

const delegate: Explainer = async (d, m) => {
  const coin = coinOf(m["amount"]);
  const who = text(m["delegator_address"]);
  d.sentence = `${who} stakes ${coin ? display(coin) : "an amount"} with the validator of its region.`;
  if (coin) d.amounts.push(line("Staked", coin));
  d.parties.push(party("Staker", who));
  if (!d.ctx.predict) return d.fact("Validator named in the message", text(m["validator_address"]));
  if (coin && BigInt(coin.amount) < MIN_STAKE) d.warn("refused", "STAKE_TOO_SMALL", "ME Network stakes at least 0.01 MEC; the chain refuses less.");
  await checkRegionValidator(d, who, text(m["validator_address"]));
  if (coin) await checkBalance(d, who, [coin]);
};

const undelegate: Explainer = async (d, m) => {
  const coin = coinOf(m["amount"]);
  const who = text(m["delegator_address"]);
  d.sentence = `${who} unstakes ${coin ? display(coin) : "an amount"} and collects the rewards earned so far.`;
  if (coin) d.amounts.push(line("Unstaked", coin));
  d.parties.push(party("Staker (receives the MEC)", who));
  if (!d.ctx.predict) return;
  const region = await regionOf(d, who);
  const answer = await d.ctx.source.rest(`/metaearth/wstaking/delegation/${encodeURIComponent(who)}`);
  const stake = answer.ok && answer.value.status === 200 ? (answer.value.body as { delegation_response?: { delegation?: unknown } } | null)?.delegation_response?.delegation : undefined;
  if (region === undefined || !answer.ok || (!isRecord(stake) && !absent(answer.value))) return d.warn("caution", "STAKE_UNREAD", `What ${who} has staked could not be read.`);
  const held = isRecord(stake) ? text(region.hasMeId ? stake["amount"] : stake["unMeidAmount"]) : "0";
  const locked = isRecord(stake) ? text(stake["unmovable"]) : "0";
  if (/^[1-9]\d*$/.test(locked)) d.fact("Staked for the ME ID, and locked", display({ denom: MEC.denom, amount: locked }));
  if (!/^[1-9]\d*$/.test(held)) return d.warn("refused", "NO_STAKE", `${who} has nothing staked that can be taken out; the chain refuses this.`);
  d.fact("Staked, and free to take out", display({ denom: MEC.denom, amount: held }));
  d.fact("Paid back", region.hasMeId ? "at once, because the staker has an ME ID" : "after 7 days, because the staker has no ME ID");
  if (coin === undefined) return;
  const left = BigInt(held) - BigInt(coin.amount);
  if (left < 0n) d.warn("info", "UNSTAKE_CAPPED", `Only ${display({ denom: MEC.denom, amount: held })} is staked, so that is what comes back.`);
  else if (left > 0n && left < MIN_STAKE) d.warn("info", "UNSTAKE_ROUNDED", "Less than 0.01 MEC would stay staked, so the chain returns all of it.");
};

const redelegate: Explainer = async (d, m) => {
  const coin = coinOf(m["amount"]);
  d.sentence = `${text(m["delegator_address"])} asks to move ${coin ? display(coin) : "a stake"} from validator ${text(m["validator_src_address"])} to ${text(m["validator_dst_address"])}.`;
  if (coin) d.amounts.push(line("Moved", coin));
  d.parties.push(party("Staker", text(m["delegator_address"])));
  if (d.ctx.predict) d.warn("refused", "RESTAKE_UNSUPPORTED", "On ME Network a stake follows its holder's region and holds no validator shares, so there is nothing to move; the chain refuses this.");
};

const cancelUnstake: Explainer = async (d, m) => {
  const coin = coinOf(m["amount"]);
  d.sentence = `${text(m["delegator_address"])} asks to cancel unstaking ${coin ? display(coin) : "an amount"}.`;
  d.parties.push(party("Staker", text(m["delegator_address"])));
  if (d.ctx.predict) d.warn("refused", "CANCEL_UNSUPPORTED", "ME Network does not support cancelling an unstake; the chain refuses this.");
};

const collectRewards: Explainer = async (d, m) => {
  const who = text(m["delegator_address"]);
  d.sentence = `${who} collects its staking rewards.`;
  d.parties.push(party("Staker (receives the rewards)", who));
  if (!d.ctx.predict) return;
  const answer = await d.ctx.source.rest(`/metaearth/wstaking/delegation-rewards/${encodeURIComponent(who)}`);
  const rewards = answer.ok && answer.value.status === 200 ? (answer.value.body as { rewards?: unknown } | null)?.rewards : undefined;
  if (!Array.isArray(rewards)) return d.warn("caution", "REWARDS_UNREAD", `The rewards waiting for ${who} could not be read.`);
  const waiting = coinsOf(rewards.filter(isRecord).map((coin) => ({ ...coin, amount: text(coin["amount"]).split(".")[0] })));
  d.fact("Waiting now", coinsText(waiting));
};

// ----------------------------------------------------------- fixed deposits

const days = (term: string): string => `${term} day${term === "1" ? "" : "s"}`;
/** `0.0675` as `6.75%`. */
const percent = (rate: string): string => (/^\d+(\.\d+)?$/.test(rate) ? `${(Number(rate) * 100).toFixed(4).replace(/\.?0+$/, "")}%` : rate);

const fixedDeposit: Explainer = async (d, m) => {
  const coin = coinOf(m["principal"]);
  const who = text(m["account"]);
  const term = text(m["term"]);
  d.sentence = `${who} locks ${coin ? display(coin) : "an amount"} in a fixed deposit for ${days(term)}.`;
  if (coin) d.amounts.push(line("Locked", coin));
  d.parties.push(party("Depositor", who));
  if (!d.ctx.predict) return;
  d.warn("caution", "DEPOSIT_LOCKED", `Nothing can be taken out before the ${days(term)} are over.`);
  if (coin && BigInt(coin.amount) < MIN_STAKE) d.warn("refused", "DEPOSIT_TOO_SMALL", "A fixed deposit is at least 0.01 MEC; the chain refuses less.");
  if (coin) await checkBalance(d, who, [coin]);
  const region = await regionOf(d, who);
  if (region === undefined) return d.warn("caution", "REGION_UNREAD", `The ME ID of ${who} could not be read, so the interest it would earn is unknown.`);
  if (!region.hasMeId) return d.warn("refused", "NO_ME_ID", `Fixed deposits are for people with an ME ID, and ${who} has none; the chain refuses this.`);
  const answer = await d.ctx.source.rest("/metaearth/wstaking/fixed_deposit_cfg");
  const regions = answer.ok && answer.value.status === 200 ? (answer.value.body as Record<string, unknown> | null)?.["RegionFixedDepositCfgs"] : undefined;
  if (!Array.isArray(regions)) return d.warn("caution", "RATES_UNREAD", "The interest rates could not be read.");
  const offers = regions.filter(isRecord).find((entry) => entry["regionId"] === region.id)?.["RegionFixedDepositCfg"];
  const offer = (Array.isArray(offers) ? offers.filter(isRecord) : []).find((entry) => text(entry["term"]) === term);
  if (offer === undefined || text(offer["status"]) !== "FIXED_DEPOSIT_CFG_ACTIVE") return d.warn("refused", "NO_SUCH_TERM", `Region ${region.id} offers no fixed deposit of ${days(term)} now; the chain refuses this.`);
  d.fact("Interest", `${percent(text(offer["rate"]))} a year`);
};

const fixedDepositOut: Explainer = async (d, m) => {
  const who = text(m["account"]);
  const id = text(m["id"]);
  d.sentence = `${who} takes out fixed deposit ${id} with its interest.`;
  d.parties.push(party("Depositor (receives the MEC)", who));
  if (!d.ctx.predict) return;
  const found = await readObject(d, `/metaearth/wstaking/fixed_deposit/${encodeURIComponent(id)}`, "FixedDeposit");
  if (found === undefined) return d.warn("caution", "DEPOSIT_UNREAD", `Fixed deposit ${id} could not be read.`);
  if (found === null) return d.warn("refused", "DEPOSIT_NOT_FOUND", `There is no fixed deposit ${id}; the chain refuses this.`);
  coinsOf(found["principal"]).forEach((coin) => d.amounts.push(line("Deposit returned", coin)));
  coinsOf(found["interest"]).forEach((coin) => d.amounts.push(line("Interest", coin)));
  const end = timeOf(found["end_time"]) ?? "";
  d.fact("Ends", end);
  if (text(found["account"]) !== who) d.warn("refused", "NOT_THE_DEPOSITOR", `Fixed deposit ${id} belongs to ${text(found["account"])}; the chain refuses this.`);
  const now = d.ctx.now === undefined ? Date.now() : d.ctx.now * 1000;
  if (Date.parse(end) > now) d.warn("refused", "DEPOSIT_NOT_ENDED", `Fixed deposit ${id} ends in ${days(String(Math.ceil((Date.parse(end) - now) / DAY_MS)))}; the chain refuses this until then.`);
};

// -------------------------------------------------------------------- ME ID

const level = (value: unknown): string => ({ KYC_LEVEL_ONE: "1", KYC_LEVEL_TWO: "2", KYC_LEVEL_THREE: "3", KYC_LEVEL_FOUR: "4", KYC_LEVEL_FIVE: "5" })[text(value)] ?? text(value);

const linkAddress: Explainer = async (d, m) => {
  const linked = text(m["sub_account"]);
  d.sentence = `${text(m["creator"])} links ${linked} to its ME ID as its second address.`;
  d.parties.push(party("Holder of the ME ID", text(m["creator"])), party("Linked address", linked));
  if (d.ctx.predict) d.warn("caution", "LINK_IS_FINAL", "An ME ID takes one linked address, and the chain has no message to change it later.");
};

const removeId: Explainer = async (d, m) => {
  d.sentence = `The ME ID issuer ${text(m["issuer"])} removes ME ID ${text(m["did"])}.`;
  d.parties.push(party("Issuer", text(m["issuer"])));
  if (d.ctx.predict) d.warn("danger", "ME_ID_REMOVED", "Its holder loses the ME ID and everything on ME Network that asks for one.");
};

// ------------------------------------------------------ regions and the rest

const regionProposal: Explainer = async (d, m) => {
  const treasury = isRecord(m["treasury"]) ? m["treasury"]["withdrawals"] : undefined;
  const payments = Array.isArray(treasury) ? treasury.filter(isRecord) : [];
  const operator = isRecord(m["replace_operator"]) ? m["replace_operator"] : undefined;
  const what =
    payments.length > 0
      ? `${payments.length} payment${payments.length === 1 ? "" : "s"} out of regional treasuries`
      : operator !== undefined
        ? `${text(operator["new_operator"])} as the new operator of region ${text(operator["region_id"])}`
        : text(m["kind"]);
  d.sentence = `${text(m["proposer"])} proposes ${what}, for the regions to vote on.`;
  d.parties.push(party("Proposer", text(m["proposer"])));
  for (const payment of payments) d.parties.push(party(`Paid by region ${text(payment["region_id"])} if it passes`, text(payment["receiver"]), coinsText(coinsOf(payment["amount"]))));
  d.checkPayees();
  d.fact("Title", cut(text(m["title"])));
  d.fact("Summary", cut(text(m["summary"])));
};

const regionVote: Explainer = async (d, m) => {
  const id = text(m["proposal_id"]);
  d.sentence = `${text(m["voter"])} votes ${VOTE_WORDS[text(m["option"])] ?? text(m["option"])} on regional proposal ${id}.`;
  d.parties.push(party("Voter", text(m["voter"])));
};

const freeGas: Explainer = async (d, m) => {
  const accounts = Array.isArray(m["accounts"]) ? m["accounts"].filter(isRecord) : [];
  const free = accounts.filter((account) => account["is_free"] === true).length;
  d.sentence = `${text(m["creator"])} changes who pays no transaction fees: ${free} account${free === 1 ? "" : "s"} added, ${accounts.length - free} removed.`;
  d.parties.push(party("Sent by", text(m["creator"])));
  for (const account of accounts) d.parties.push(party(account["is_free"] === true ? "Pays no fees from now on" : "Pays fees again", text(account["address"])));
};

const joinGroup: Explainer = async (d, m) => {
  const who = text(m["applicant_address"]);
  const by = text(m["creator"]);
  d.sentence = by === who || who === "" ? `${by} joins group ${text(m["group_id"])}.` : `${by} adds ${who} to group ${text(m["group_id"])}.`;
  d.parties.push(party("Sent by", by), party("New member", who || by));
};

const nftSend: Explainer = async (d, m) => {
  const nft = `NFT ${text(m["class_id"])}/${text(m["id"])}`;
  d.sentence = `${text(m["sender"])} sends ${nft} to ${text(m["receiver"])}.`;
  d.parties.push(party("Sender", text(m["sender"])), party("Recipient", text(m["receiver"]), nft));
  if (d.parties[1]?.holder === "invalid") d.checkPayees();
};

/** A message whose fields say everything: a sentence, who is in it, what moves and what else to show. */
const says =
  (sentence: (field: (key: string) => string, m: Record<string, unknown>) => string, roles: Readonly<Record<string, string>>, options: { readonly amount?: string; readonly facts?: readonly string[] } = {}): Explainer =>
  async (d, m) => {
    const coins = options.amount === undefined ? [] : coinsOf(m[options.amount]);
    d.sentence = sentence((key) => (key === options.amount ? coinsText(coins) : text(m[key])), m);
    for (const coin of coins) d.amounts.push(line("Amount", coin));
    for (const [key, role] of Object.entries(roles)) if (text(m[key]) !== "") d.parties.push(party(role, text(m[key])));
    for (const key of options.facts ?? []) d.fact(key.replace(/^_/, "").replace(/_/g, " "), text(m[key]));
  };

const issuer = { issuer: "ME ID issuer" };
const regionalEquity = (what: string): Explainer =>
  says((f, m) => `${f("proposer")} proposes to ${what} ${Array.isArray(m["addresses"]) ? m["addresses"].length : 0} accounts in region ${f("region_id")}.`, { proposer: "Proposer" });
const authorityOver = (what: (f: (key: string) => string, m: Record<string, unknown>) => string): Explainer => says((f, m) => `The authority ${f("authority")} ${what(f, m)}.`, { authority: "Authority", address: "Account" });
const list = (value: unknown): string => (Array.isArray(value) ? value.map(text).join(", ") : text(value));

const depositRate = (who: string): Explainer =>
  says((f) => `${f(who)} sets the interest on ${days(f("term"))} fixed deposits in region ${f("region_id")} to ${percent(f("rate"))} a year.`, { [who]: "Sent by" });

/** Every ME message with words of its own, by type: a short kind and its explainer. */
export const ME_EXPLAINERS: Readonly<Record<string, readonly [string, Explainer]>> = {
  "/cosmos.staking.v1beta1.MsgDelegate": ["stake", delegate],
  "/cosmos.staking.v1beta1.MsgUndelegate": ["unstake", undelegate],
  "/cosmos.staking.v1beta1.MsgBeginRedelegate": ["restake", redelegate],
  "/cosmos.staking.v1beta1.MsgCancelUnbondingDelegation": ["unstake_cancel", cancelUnstake],
  "/cosmos.distribution.v1beta1.MsgWithdrawDelegatorReward": ["collect_rewards", collectRewards],
  "/metaearth.wstaking.MsgWithdrawDelegatorReward": ["collect_rewards", collectRewards],
  "/metaearth.wstaking.MsgStake": ["node_stake", says((f) => `The global DAO ${f("staker_address")} stakes ${f("amount")} on the node ${f("validator_address")}.`, { staker_address: "Global DAO" }, { amount: "amount" })],
  "/metaearth.wstaking.MsgUnstake": ["node_unstake", says((f) => `The global DAO ${f("staker_address")} takes ${f("amount")} off the node ${f("validator_address")}.`, { staker_address: "Global DAO" }, { amount: "amount" })],

  "/metaearth.wstaking.MsgDoFixedDeposit": ["fixed_deposit", fixedDeposit],
  "/metaearth.wstaking.MsgDoFixedDepositForSctPrompt": ["fixed_deposit", fixedDeposit],
  "/metaearth.wstaking.MsgWithdrawFixedDeposit": ["fixed_deposit_out", fixedDepositOut],
  "/metaearth.wstaking.MsgNewFixedDepositCfg": ["fixed_deposit_rate", depositRate("dao")],
  "/metaearth.wstaking.MsgFixedDepositCfg": ["fixed_deposit_rate", depositRate("admin")],
  "/metaearth.wstaking.MsgSetFixedDepositCfgRate": ["fixed_deposit_rate", depositRate("admin")],

  "/metaearth.kyc.MsgApprove": ["me_id_issue", says((f, m) => `The ME ID issuer ${f("issuer")} gives ${f("address")} ME ID ${f("did")}, at KYC level ${level(m["level"])} in region ${f("region_id")}.`, { ...issuer, address: "New holder", inviter: "Invited by" })],
  "/metaearth.kyc.MsgUpdate": ["me_id_update", says((f, m) => `The ME ID issuer ${f("issuer")} sets ME ID ${f("did")} to KYC level ${level(m["level"])} in region ${f("region_id")}.`, { ...issuer, inviter: "Invited by" })],
  "/metaearth.kyc.MsgRemove": ["me_id_remove", removeId],
  "/metaearth.kyc.MsgCreateSubAccount": ["me_id_link", linkAddress],
  "/metaearth.kyc.MsgCreateSBT": ["me_id_token", says((f) => `The ME ID issuer ${f("issuer")} attaches a token to ME ID ${f("did")} that cannot be passed on.`, issuer, { facts: ["uri"] })],
  "/metaearth.kyc.MsgUpdateSBT": ["me_id_token", says((f) => `The ME ID issuer ${f("issuer")} updates the token attached to ME ID ${f("did")}.`, issuer, { facts: ["uri"] })],
  "/metaearth.kyc.MsgDeleteSBT": ["me_id_token", says((f) => `The ME ID issuer ${f("issuer")} removes the token attached to ME ID ${f("did")}.`, issuer)],
  "/metaearth.kyc.MsgUpdateKycIssuer": ["me_id_issuers", says((f, m) => `${f("creator")} ${f("option_type") === "1" ? "stops" : "lets"} ${list(m["addresses"])} ${f("option_type") === "1" ? "issuing" : "issue"} ME IDs.`, { creator: "Sent by" })],

  "/metaearth.megroup.MsgCreateGroup": ["group_create", says((f) => `${f("creator")} creates a group.`, { creator: "Sent by" })],
  "/metaearth.megroup.MsgUpdateGroup": ["group_update", says((f) => `${f("creator")} changes group ${f("id")}.`, { creator: "Sent by" })],
  "/metaearth.megroup.MsgDeleteGroup": ["group_delete", says((f) => `${f("creator")} deletes group ${f("id")}.`, { creator: "Sent by" })],
  "/metaearth.megroup.MsgJoinGroup": ["group_join", joinGroup],
  "/metaearth.megroup.MsgLeaveGroupRequest": ["group_leave", says((f) => `${f("creator")} leaves group ${f("group_id")}.`, { creator: "Member" })],

  "/metaearth.wstaking.MsgNewRecord": ["activity_record", says((f) => `${f("from")} records activity ${f("action_number")} on the chain, with a link.`, { from: "Sent by" }, { facts: ["action_url"] })],
  "/metaearth.wstaking.MsgReviewRecord": ["activity_review", says((f) => `${f("from")} reviews activity ${f("action_number")} of ${f("reviewed_address")}: ${f("review_result").replace("REVIEW_", "").toLowerCase()}.`, { from: "Reviewer", reviewed_address: "Reviewed" }, { facts: ["record_hash"] })],

  "/metaearth.wnft.MsgSend": ["nft_send", nftSend],
  "/metaearth.wnft.MsgMintNFT": ["nft_mint", says((f) => `${f("creator")} creates NFT ${f("class_id")}/${f("token_id")} for ${f("receiver")}.`, { creator: "Creator", receiver: "Recipient" }, { facts: ["uri"] })],
  "/metaearth.wnft.MsgNewClass": ["nft_class", says((f) => `${f("sender")} opens the NFT collection ${f("class_id")}, "${f("name")}", of ${f("total_supply")} at most.`, { sender: "Creator" }, { facts: ["symbol", "description", "uri"] })],

  "/metaearth.regiongov.MsgSubmitProposal": ["region_proposal", regionProposal],
  "/metaearth.regiongov.MsgVote": ["region_vote", regionVote],
  "/metaearth.regiongov.MsgSubmitEquityUpdate": ["region_equity", regionalEquity("set the voting equity of")],
  "/metaearth.regiongov.MsgSubmitFreezeEquity": ["region_equity", regionalEquity("freeze the voting equity of")],
  "/metaearth.regiongov.MsgSubmitUnfreezeEquity": ["region_equity", regionalEquity("unfreeze the voting equity of")],
  "/metaearth.regiongov.MsgApprovePendingAction": ["region_action", authorityOver((f) => `approves pending action ${f("action_id")}`)],
  "/metaearth.regiongov.MsgRejectPendingAction": ["region_action", authorityOver((f) => `rejects pending action ${f("action_id")}`)],
  "/metaearth.regiongov.MsgFreezeRegion": ["region_freeze", authorityOver((_, m) => `freezes the regions ${list(m["region_ids"])}`)],
  "/metaearth.regiongov.MsgUnfreezeRegion": ["region_freeze", authorityOver((_, m) => `unfreezes the regions ${list(m["region_ids"])}`)],
  "/metaearth.regiongov.MsgFreezeEquity": ["region_equity", authorityOver((f) => `freezes the voting equity of ${f("address")} in region ${f("region_id")}`)],
  "/metaearth.regiongov.MsgUnfreezeEquity": ["region_equity", authorityOver((f) => `unfreezes the voting equity of ${f("address")} in region ${f("region_id")}`)],
  "/metaearth.wstaking.MsgNewRegion": ["region_new", says((f) => `${f("creator")} opens region ${f("name")}, run by the validator ${f("operator_address")}.`, { creator: "Sent by" })],
  "/metaearth.wstaking.MsgRemoveRegion": ["region_remove", says((f) => `${f("creator")} removes region ${f("region_id")}.`, { creator: "Sent by" })],
  "/metaearth.wstaking.MsgIbcTransferFromRegionTreasure": ["region_ibc_transfer", says((f) => `${f("creator")} sends ${f("token")} out of region ${f("region_id")}'s treasury over IBC channel ${f("source_channel")}.`, { creator: "Sent by" }, { amount: "token", facts: ["memo"] })],
  "/metaearth.wstaking.MsgSendToModule": ["module_send", says((f) => `${f("sender")} sends ${f("amount")} to the chain's own ${f("receiver")} account.`, { sender: "Sender" }, { amount: "amount" })],
  "/metaearth.wstaking.MsgWithdrawFromGlobalDaoFeePool": ["dao_withdraw", says((f) => `${f("withdrawer")} takes ${f("amount")} out of the global DAO's fee pool.`, { withdrawer: "Receives the MEC" }, { amount: "amount" })],
  "/metaearth.dao.MsgFreeGasAccount": ["free_fees", freeGas],

  "/metaearth.rollapp.MsgCreateRollapp": ["rollup_create", says((f) => `${f("creator")} registers the rollup ${f("rollapp_id")} on ME Network.`, { creator: "Sent by" })],
  "/metaearth.rollapp.MsgUpdateState": ["rollup_state", says((f) => `The sequencer ${f("creator")} reports ${f("num_blocks")} blocks of the rollup ${f("rollapp_id")}, from block ${f("start_height")}.`, { creator: "Sequencer" })],
  "/metaearth.sequencer.MsgCreateSequencer": ["rollup_sequencer", says((f) => `${f("creator")} becomes a sequencer of the rollup ${f("rollapp_id")}, putting up ${f("bond")}.`, { creator: "Sequencer" }, { amount: "bond" })],
  "/metaearth.sequencer.MsgUnbond": ["rollup_sequencer", says((f) => `The sequencer ${f("creator")} stops and takes back what it put up.`, { creator: "Sequencer" })],

  "/metaearth.gravity.v1.MsgCancelSendToExternal": ["bridge_cancel", says((f) => `${f("sender")} cancels bridge transfer ${f("transaction_id")} to ${f("chain_name")} and gets its tokens back.`, { sender: "Sender" })],
  "/metaearth.gravity.v1.MsgIncreaseBridgeFee": ["bridge_fee", says((f) => `${f("sender")} adds ${f("add_bridge_fee")} to the fee of bridge transfer ${f("transaction_id")} to ${f("chain_name")}.`, { sender: "Sender" }, { amount: "add_bridge_fee" })],
  "/metaearth.gravity.v1.MsgBondedRelayer": ["bridge_relayer", says((f) => `${f("relayer_address")} becomes a relayer of the ${f("chain_name")} bridge, putting up ${f("delegate_amount")}.`, { relayer_address: "Relayer" }, { amount: "delegate_amount", facts: ["external_address"] })],
  "/metaearth.gravity.v1.MsgUnbondedRelayer": ["bridge_relayer", says((f) => `${f("relayer_address")} stops being a relayer of the ${f("chain_name")} bridge.`, { relayer_address: "Relayer" })],
  "/metaearth.gravity.v1.MsgProposalRelayers": ["bridge_relayer", says((f, m) => `The authority ${f("authority")} names the relayers of the ${f("chain_name")} bridge: ${list(m["relayers"])}.`, { authority: "Authority" })],
};
