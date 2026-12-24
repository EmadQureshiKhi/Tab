/**
 * Plain-language explanations of the messages ME Network carries in practice:
 * bank sends, governance, authz and fee grants, IBC transfers, contract calls
 * (Tab's own through its sign sheets, any other through a
 * {@link ContractExplainer} the host adds) and the gravity bridge. Staking,
 * fixed deposits, ME ID, groups and the rest of the chain's own modules are in
 * `me-messages.ts`.
 * A type it does not know is said to be unknown, with its fields listed,
 * never guessed.
 *
 * With `predict` on (a message not yet signed), each explainer also reads the
 * chain for the reasons it would be refused: a recipient the bank refuses, too
 * little balance, a validator, proposal, channel, grant or bridge token that is
 * not there. A prediction that could not be read says so; it never passes a
 * message it could not check.
 */

import { isMeAddress, type Result } from "@tabai/shared";

import { fromBase64, toBase64 } from "../bytes.js";
import type { Coin } from "../canonical.js";
import { explain } from "../explain.js";
import type { WarningLevel } from "../explanation.js";
import { EXPLAINED_KINDS, type ExplainedKind } from "../queries.js";
import { absent, checkBalance, clean, cleaned, coinsOf, coinsText, display, Draft, holderOf, isRecord, line, MAX_MESSAGES, normaliseMessage, party, signerOf, text, timeOf, VOTE_WORDS, type ExplainContext, type Explainer, type MeIdBrief, type MessageExplanation, type PartyLine } from "./draft.js";
import { ME_EXPLAINERS } from "./me-messages.js";
import { chainReaderOf, meIdReaderOf, smartQuery, type ChainSource } from "./source.js";

/** `MsgExec` inside `MsgExec` is followed this deep. */
const MAX_DEPTH = 3;

// ---------------------------------------------------------------- explainers

const bankSend: Explainer = async (d, m) => {
  const from = text(m["from_address"]);
  const to = text(m["to_address"]);
  const coins = coinsOf(m["amount"]);
  d.sentence = `${from} sends ${coinsText(coins)} to ${to}.`;
  coins.forEach((coin) => d.amounts.push(line("Sent", coin)));
  d.parties.push(party("Sender", from), party("Recipient", to, coinsText(coins)));
  d.checkPayees();
  if (from === to) d.warn("info", "SEND_TO_SELF", "The sender and the recipient are the same address.");
  await checkBalance(d, from, coins);
};

const multiSend: Explainer = async (d, m) => {
  const inputs = Array.isArray(m["inputs"]) ? m["inputs"].filter(isRecord) : [];
  const outputs = Array.isArray(m["outputs"]) ? m["outputs"].filter(isRecord) : [];
  d.sentence = `${inputs.length} sender${inputs.length === 1 ? "" : "s"} pay ${outputs.length} recipient${outputs.length === 1 ? "" : "s"} in one transfer.`;
  for (const input of inputs) {
    const coins = coinsOf(input["coins"]);
    d.parties.push(party("Sender", text(input["address"])));
    coins.forEach((coin) => d.amounts.push(line(`From ${text(input["address"])}`, coin)));
    await checkBalance(d, text(input["address"]), coins);
  }
  for (const output of outputs) d.parties.push(party("Recipient", text(output["address"]), coinsText(coinsOf(output["coins"]))));
  d.checkPayees();
};

const setWithdrawAddress: Explainer = async (d, m) => {
  const who = text(m["delegator_address"]);
  const to = text(m["withdraw_address"]);
  d.sentence = `${who} sends all its future staking rewards to ${to}.`;
  d.parties.push(party("Delegator", who), party("New reward address", to, "all future staking rewards"));
  d.checkPayees();
  if (who !== to) d.warn("danger", "REWARDS_REDIRECTED", `From now on every reward goes to ${to}, not to ${who}, until this is changed again.`);
};

const PROPOSAL_STATUS: Record<string, string> = {
  PROPOSAL_STATUS_DEPOSIT_PERIOD: "waiting for its deposit",
  PROPOSAL_STATUS_VOTING_PERIOD: "in its voting period",
  PROPOSAL_STATUS_PASSED: "passed",
  PROPOSAL_STATUS_REJECTED: "rejected",
  PROPOSAL_STATUS_FAILED: "failed",
};

async function checkProposal(d: Draft, id: string, wanted: readonly string[]): Promise<void> {
  if (!d.ctx.predict) return;
  const answer = await d.ctx.source.rest(`/cosmos/gov/v1/proposals/${encodeURIComponent(id)}`);
  if (!answer.ok) return d.warn("caution", "PROPOSAL_UNREAD", `Proposal ${id} could not be read.`);
  const proposal = (answer.value.body as { proposal?: Record<string, unknown> } | null)?.proposal;
  if (answer.value.status !== 200 && !absent(answer.value)) return d.warn("caution", "PROPOSAL_UNREAD", `Proposal ${id} could not be read (HTTP ${answer.value.status}).`);
  if (answer.value.status !== 200 || proposal === undefined) return d.warn("refused", "PROPOSAL_NOT_FOUND", `There is no proposal ${id}; the chain refuses this.`);
  const status = text(proposal["status"]);
  d.fact("Proposal status", PROPOSAL_STATUS[status] ?? status);
  const title = text(proposal["title"]);
  if (title !== "") d.fact("Proposal title", title.slice(0, 200));
  if (!wanted.includes(status)) d.warn("refused", "PROPOSAL_CLOSED", `Proposal ${id} is ${PROPOSAL_STATUS[status] ?? status}; the chain refuses this now.`);
}

const vote: Explainer = async (d, m) => {
  const id = text(m["proposal_id"]);
  d.sentence = `${text(m["voter"])} votes ${VOTE_WORDS[text(m["option"])] ?? text(m["option"])} on governance proposal ${id}.`;
  d.parties.push(party("Voter", text(m["voter"])));
  await checkProposal(d, id, ["PROPOSAL_STATUS_VOTING_PERIOD"]);
};

const deposit: Explainer = async (d, m) => {
  const id = text(m["proposal_id"]);
  const coins = coinsOf(m["amount"]);
  d.sentence = `${text(m["depositor"])} deposits ${coinsText(coins)} on governance proposal ${id}.`;
  coins.forEach((coin) => d.amounts.push(line("Deposit", coin)));
  d.parties.push(party("Depositor", text(m["depositor"])));
  d.warn("caution", "DEPOSIT_AT_RISK", "A deposit can be burned if the proposal is vetoed or fails to reach quorum.");
  await checkProposal(d, id, ["PROPOSAL_STATUS_DEPOSIT_PERIOD", "PROPOSAL_STATUS_VOTING_PERIOD"]);
  await checkBalance(d, text(m["depositor"]), coins);
};

/** One authz authorisation in plain words, with its risk. */
export function authorisationWords(authorization: unknown): { readonly words: string; readonly risk: WarningLevel; readonly note: string | null } {
  if (!isRecord(authorization)) return { words: "an authorisation of an unknown shape", risk: "caution", note: null };
  if (authorization["@type"] === undefined) {
    const encoded = text(authorization["typeUrl"]) || text(authorization["type_url"]);
    return { words: `use ${encoded || "an authorisation of an unknown type"}, whose limits are still encoded`, risk: "danger", note: "What this grant allows, and up to how much, cannot be read from its encoded form; decode it before signing." };
  }
  const type = text(authorization["@type"]);
  if (type.endsWith("GenericAuthorization")) {
    const msg = text(authorization["msg"]);
    const risky = /MsgSend$|MsgMultiSend$|MsgExec$|MsgGrant$|MsgExecuteContract$|MsgSendToExternal$|MsgTransfer$|MsgUndelegate$|MsgSetWithdrawAddress$/.test(msg);
    return {
      words: `send any ${msg} on the granter's behalf, with no amount limit`,
      risk: risky ? "danger" : "caution",
      note: risky ? `${msg} can move the granter's funds, and a generic grant has no spending limit.` : null,
    };
  }
  if (type.endsWith("SendAuthorization")) {
    const limit = coinsOf(authorization["spend_limit"]);
    const allow = Array.isArray(authorization["allow_list"]) ? authorization["allow_list"].map(text).filter(Boolean) : [];
    return {
      words: `send up to ${coinsText(limit)} of the granter's funds${allow.length > 0 ? ` to ${allow.join(", ")} only` : " to anyone"}`,
      risk: allow.length > 0 ? "caution" : "danger",
      note: allow.length > 0 ? null : "The grantee may send that much to any address.",
    };
  }
  if (type.endsWith("StakeAuthorization")) {
    const max = coinsOf(authorization["max_tokens"]);
    const kind = text(authorization["authorization_type"]).replace("AUTHORIZATION_TYPE_", "").toLowerCase();
    return { words: `${kind || "stake"} the granter's tokens${max.length > 0 ? ` up to ${coinsText(max)}` : " with no limit"}`, risk: "caution", note: null };
  }
  if (type.endsWith("ContractExecutionAuthorization") || type.endsWith("ContractMigrationAuthorization")) {
    const grants = Array.isArray(authorization["grants"]) ? authorization["grants"].filter(isRecord) : [];
    const contracts = grants.map((grant) => text(grant["contract"])).filter(Boolean);
    return { words: `${type.endsWith("MigrationAuthorization") ? "migrate" : "call"} the contract${contracts.length === 1 ? "" : "s"} ${contracts.join(", ")} on the granter's behalf`, risk: "danger", note: "Contract calls can attach the granter's funds within the grant's limits." };
  }
  if (type.endsWith("TransferAuthorization")) return { words: "send the granter's tokens over IBC within the listed channel limits", risk: "danger", note: null };
  return { words: `an authorisation of type ${type || "unknown"}`, risk: "caution", note: null };
}

const authzGrant: Explainer = async (d, m) => {
  const grant = isRecord(m["grant"]) ? m["grant"] : {};
  const what = authorisationWords(grant["authorization"]);
  const expiry = timeOf(grant["expiration"]);
  d.sentence = `${text(m["granter"])} lets ${text(m["grantee"])} ${what.words}${expiry === null ? ", with no expiry" : ` until ${expiry}`}.`;
  d.parties.push(party("Granter", text(m["granter"])), party("Grantee (may act for the granter)", text(m["grantee"])));
  if (what.note !== null) d.warn(what.risk, "AUTHZ_SCOPE", what.note);
  if (expiry === null) d.warn("caution", "AUTHZ_NO_EXPIRY", "The grant never expires; it lasts until the granter revokes it.");
};

/** Whether what `path` names is on chain. When the node cannot say, that is a caution about `what`, and the answer is `undefined`. */
async function onChain(d: Draft, path: string, code: string, what: string): Promise<boolean | undefined> {
  const answer = await d.ctx.source.rest(path);
  if (answer.ok && answer.value.status === 200) return true;
  if (answer.ok && absent(answer.value)) return false;
  d.warn("caution", code, `${what} could not be read${answer.ok ? ` (HTTP ${answer.value.status})` : ""}.`);
  return undefined;
}

const allowancePath = (m: Record<string, unknown>): string => `/cosmos/feegrant/v1beta1/allowance/${encodeURIComponent(text(m["granter"]))}/${encodeURIComponent(text(m["grantee"]))}`;

const authzRevoke: Explainer = async (d, m) => {
  d.sentence = `${text(m["granter"])} withdraws ${text(m["grantee"])}'s permission to send ${text(m["msg_type_url"])} on its behalf.`;
  d.parties.push(party("Granter", text(m["granter"])), party("Grantee", text(m["grantee"])));
  if (d.ctx.predict) {
    const path = `/cosmos/authz/v1beta1/grants?granter=${encodeURIComponent(text(m["granter"]))}&grantee=${encodeURIComponent(text(m["grantee"]))}&msg_type_url=${encodeURIComponent(text(m["msg_type_url"]))}`;
    if ((await onChain(d, path, "AUTHZ_UNREAD", "The grant being revoked")) === false) d.warn("refused", "AUTHZ_NOT_FOUND", "There is no such grant to revoke; the chain refuses this.");
  }
};

const authzExec: Explainer = async (d, m) => {
  const grantee = text(m["grantee"]);
  const msgs = Array.isArray(m["msgs"]) ? m["msgs"] : [];
  d.sentence = `${grantee} runs ${msgs.length} message${msgs.length === 1 ? "" : "s"} on another account's behalf, under an authz grant.`;
  d.parties.push(party("Grantee (signs)", grantee));
  d.inner = [];
  const depth = (d.ctx.depth ?? 0) + 1;
  const shown = depth > MAX_DEPTH ? [] : msgs.slice(0, MAX_MESSAGES);
  if (shown.length < msgs.length) d.warn("danger", "MESSAGES_NOT_EXPLAINED", `${msgs.length - shown.length} of the ${msgs.length} messages inside are not explained here; read every one before signing.`);
  for (const [index, raw] of shown.entries()) {
    // Inside an exec each message is signed for by its granter, not by the grantee.
    const inner = await explainMessage(raw, index, { ...d.ctx, signer: undefined, depth });
    d.inner.push(inner);
    for (const warning of inner.warnings) if (warning.level === "refused") d.warn("refused", warning.code, `Inner message ${index + 1}: ${warning.message}`);
    const normal = normaliseMessage(raw);
    if (d.ctx.predict && normal.ok) {
      const granter = signerOf(normal.value.body);
      if (granter !== "" && isMeAddress(granter)) {
        const answer = await d.ctx.source.rest(`/cosmos/authz/v1beta1/grants?granter=${encodeURIComponent(granter)}&grantee=${encodeURIComponent(grantee)}&msg_type_url=${encodeURIComponent(normal.value.type)}`);
        if (!answer.ok) d.warn("caution", "AUTHZ_UNREAD", `Whether ${granter} granted ${grantee} ${normal.value.type} could not be read.`);
        else if (answer.value.status !== 200 && !absent(answer.value)) d.warn("caution", "AUTHZ_UNREAD", `Whether ${granter} granted ${grantee} ${normal.value.type} could not be read (HTTP ${answer.value.status}).`);
        else if (absent(answer.value) || ((answer.value.body as { grants?: unknown[] } | null)?.grants ?? []).length === 0) {
          d.warn("refused", "AUTHZ_MISSING", `${granter} has not granted ${grantee} ${normal.value.type}; the chain refuses this.`);
        }
      }
    }
  }
};

/** A fee allowance in plain words. */
export function allowanceWords(allowance: unknown): { readonly words: string; readonly unlimited: boolean; readonly expiry: string | null; readonly messages: readonly string[] } {
  if (!isRecord(allowance)) return { words: "an allowance of an unknown shape", unlimited: false, expiry: null, messages: [] };
  if (allowance["@type"] === undefined) return { words: "pay fees within limits that are still encoded", unlimited: false, expiry: null, messages: [] };
  const type = text(allowance["@type"]);
  if (type.endsWith("AllowedMsgAllowance")) {
    const inner = allowanceWords(allowance["allowance"]);
    const messages = Array.isArray(allowance["allowed_messages"]) ? allowance["allowed_messages"].map(text) : [];
    return { ...inner, words: `${inner.words}, only for ${messages.join(", ")}`, messages };
  }
  if (type.endsWith("PeriodicAllowance")) {
    const basic = isRecord(allowance["basic"]) ? allowance["basic"] : {};
    const limit = coinsOf(allowance["period_spend_limit"]);
    const total = coinsOf(basic["spend_limit"]);
    return {
      words: `pay up to ${coinsText(limit)} in fees every ${text(allowance["period"]) || "period"}${total.length > 0 ? `, ${coinsText(total)} in all` : ""}`,
      unlimited: false,
      expiry: timeOf(basic["expiration"]),
      messages: [],
    };
  }
  const limit = coinsOf(allowance["spend_limit"]);
  return { words: limit.length === 0 ? "pay any amount of fees" : `pay up to ${coinsText(limit)} in fees`, unlimited: limit.length === 0, expiry: timeOf(allowance["expiration"]), messages: [] };
}

const feeGrant: Explainer = async (d, m) => {
  const words = allowanceWords(m["allowance"]);
  d.sentence = `${text(m["granter"])} lets ${text(m["grantee"])} ${words.words} from the granter's balance${words.expiry === null ? ", with no expiry" : ` until ${words.expiry}`}.`;
  d.parties.push(party("Granter (pays the fees)", text(m["granter"])), party("Grantee", text(m["grantee"])));
  if (!isRecord(m["allowance"]) || m["allowance"]["@type"] === undefined) d.warn("danger", "FEEGRANT_ENCODED", "How much the grantee may spend, and until when, cannot be read from the encoded allowance; decode it before signing.");
  if (words.unlimited) d.warn("danger", "FEEGRANT_UNLIMITED", "There is no spending limit: the grantee's fees can drain the granter's balance.");
  if (d.ctx.predict) {
    if ((await onChain(d, allowancePath(m), "FEEGRANT_UNREAD", "Whether this granter already pays this grantee's fees")) === true) d.warn("refused", "FEEGRANT_EXISTS", "This granter already pays this grantee's fees; the chain refuses a second allowance until the first is revoked.");
  }
};

const feeRevoke: Explainer = async (d, m) => {
  d.sentence = `${text(m["granter"])} stops paying ${text(m["grantee"])}'s fees.`;
  d.parties.push(party("Granter", text(m["granter"])), party("Grantee", text(m["grantee"])));
  if (d.ctx.predict) {
    if ((await onChain(d, allowancePath(m), "FEEGRANT_UNREAD", "The allowance being revoked")) === false) d.warn("refused", "FEEGRANT_NOT_FOUND", "There is no allowance to revoke; the chain refuses this.");
  }
};

const ibcTransfer: Explainer = async (d, m) => {
  const coin = coinsOf(m["token"])[0];
  const port = text(m["source_port"]) || "transfer";
  const channel = text(m["source_channel"]);
  d.sentence = `${text(m["sender"])} sends ${coin ? display(coin) : "tokens"} over IBC channel ${channel} to ${text(m["receiver"])} on another chain.`;
  if (coin) d.amounts.push(line("Sent over IBC", coin));
  d.parties.push(party("Sender", text(m["sender"])), { role: "Receiver on the other chain", address: text(m["receiver"]), amount: coin ? display(coin) : null, holder: "external" });
  d.fact("Channel", `${port}/${channel}`);
  if (text(m["memo"]) !== "") d.fact("Memo", text(m["memo"]).slice(0, 200));
  if (d.ctx.predict) {
    const answer = await d.ctx.source.rest(`/ibc/core/channel/v1/channels/${encodeURIComponent(channel)}/ports/${encodeURIComponent(port)}`);
    if (!answer.ok) d.warn("caution", "CHANNEL_UNREAD", `Channel ${channel} could not be read.`);
    else if (absent(answer.value)) d.warn("refused", "CHANNEL_NOT_FOUND", `There is no channel ${port}/${channel}; the chain refuses this.`);
    else if (answer.value.status !== 200) d.warn("caution", "CHANNEL_UNREAD", `Channel ${channel} could not be read (HTTP ${answer.value.status}).`);
    else {
      const state = text((answer.value.body as { channel?: { state?: unknown } }).channel?.state);
      if (state !== "STATE_OPEN") d.warn("refused", "CHANNEL_CLOSED", `Channel ${channel} is ${state}, not open; the chain refuses this.`);
    }
    if (coin) await checkBalance(d, text(m["sender"]), [coin]);
  }
};

/** A contract message from chain JSON (an object) or cosmjs (its UTF-8 bytes, base64 or JSON text). */
function contractMsgOf(value: unknown): Record<string, unknown> | undefined {
  if (isRecord(value)) return value;
  const parse = (json: string): Record<string, unknown> | undefined => {
    try {
      const parsed = JSON.parse(json) as unknown;
      return isRecord(parsed) ? parsed : undefined;
    } catch {
      return undefined;
    }
  };
  const decode = (bytes: Uint8Array | undefined) => (bytes === undefined ? undefined : parse(new TextDecoder().decode(bytes)));
  if (value instanceof Uint8Array) return decode(value);
  return typeof value === "string" ? (parse(value) ?? decode(fromBase64(value))) : undefined;
}

/** A call to one of Tab's contracts, in the words of its sign sheet. */
async function tabCall(d: Draft, kind: ExplainedKind, contract: string, sender: string, name: string, msg: unknown, funds: readonly Coin[]): Promise<void> {
  const sheet = await explain(
    { chain_id: d.ctx.source.network.chainId, contract, kind, sender, msg, funds },
    { meId: meIdReaderOf(d.ctx.source), chain: chainReaderOf(d.ctx.source), deployment: d.ctx.tab, now: d.ctx.now },
  );
  // The sheet judges the message against the contracts' state now. Before
  // signing that is the point; for a transaction already in a block its
  // warnings describe today (a settled tab "would be refused"), so only its
  // description is kept.
  d.tab = d.ctx.predict || sheet.status !== "explained" ? sheet : { ...sheet, warnings: [] };
  if (sheet.status === "explained") {
    d.sentence = sheet.sentence;
    if (d.ctx.predict) d.warnings.push(...sheet.warnings);
    for (const recipient of sheet.recipients) d.parties.push({ role: recipient.role, address: recipient.address, amount: recipient.amount?.display ?? null, holder: holderOf(recipient.address) });
    for (const fact of sheet.facts) d.fact(fact.label, fact.value);
  } else {
    d.sentence = `${sender} calls \`${name}\` on Tab's ${kind} contract ${contract}.`;
    d.warn("caution", "TAB_CANNOT_EXPLAIN", `${sheet.sentence} (${sheet.reason})`);
  }
}

/** A call in the words the host supplied for that contract; false when it has none for this message. */
async function hostedCall(d: Draft, contract: string, sender: string, name: string, msg: Record<string, unknown>, funds: readonly Coin[]): Promise<boolean> {
  const own = Object.hasOwn(d.ctx.contracts, contract) ? d.ctx.contracts[contract] : undefined;
  if (own === undefined) return false;
  const words = await own.explain({ contract, sender, name, msg, funds, predict: d.ctx.predict, query: (query, other = contract) => smartQuery(d.ctx.source, other, query) });
  if (words === undefined) return false;
  d.sentence = words.sentence;
  d.fact("Contract", own.name);
  d.facts.push(...(words.facts ?? []));
  d.warnings.push(...(words.warnings ?? []));
  for (const { role, address, amount } of words.recipients ?? []) d.parties.push(party(role, address, display(amount)));
  return true;
}

const wasmExecute: Explainer = async (d, m) => {
  const contract = text(m["contract"]);
  const sender = text(m["sender"]);
  const funds = coinsOf(m["funds"]);
  const msg = contractMsgOf(m["msg"]);
  const name = msg === undefined ? "unreadable" : (Object.keys(msg)[0] ?? "unknown");
  const kind = EXPLAINED_KINDS.find((known) => d.ctx.tab[known] === contract);
  d.parties.push(party("Caller", sender));
  funds.forEach((coin) => d.amounts.push(line("Attached to the call", coin)));
  if (kind !== undefined && msg !== undefined) {
    await tabCall(d, kind, contract, sender, name, msg, funds);
  } else if (msg === undefined || !(await hostedCall(d, contract, sender, name, msg, funds))) {
    d.sentence = `${sender} calls \`${name}\` on contract ${contract}${funds.length > 0 ? `, attaching ${coinsText(funds)}` : ""}.`;
    d.warn("caution", "CONTRACT_NOT_EXPLAINED", "Only the call's name and attached funds are explained; what this contract does with them is up to its code.");
    if (d.ctx.predict) {
      const info = await d.ctx.source.rest(`/cosmwasm/wasm/v1/contract/${encodeURIComponent(contract)}`);
      if (info.ok && info.value.status === 200) {
        const about = (info.value.body as { contract_info?: { label?: unknown; code_id?: unknown } } | null)?.contract_info;
        d.fact("Contract label", text(about?.label));
        d.fact("Contract code", text(about?.code_id));
      } else if (info.ok && absent(info.value)) d.warn("refused", "CONTRACT_NOT_FOUND", `There is no contract at ${contract}; the chain refuses this.`);
      else d.warn("caution", "CONTRACT_UNREAD", `The contract at ${contract} could not be read.`);
    }
  }
  if (funds.length > 0) {
    d.parties.push({ role: "Contract (receives the attached funds)", address: contract, amount: coinsText(funds), holder: holderOf(contract) });
    await checkBalance(d, sender, funds);
  }
};

const wasmInstantiate: Explainer = async (d, m) => {
  const funds = coinsOf(m["funds"]);
  const admin = text(m["admin"]);
  d.sentence = `${text(m["sender"])} creates a new contract from code ${text(m["code_id"])} labelled "${text(m["label"]).slice(0, 80)}".`;
  d.parties.push(party("Creator", text(m["sender"])));
  if (admin !== "") {
    d.parties.push(party("Admin (may replace the contract's code)", admin));
    d.warn("caution", "CONTRACT_ADMIN", `${admin} will be able to migrate the contract to new code.`);
  } else d.fact("Admin", "none: the contract's code can never be replaced");
  funds.forEach((coin) => d.amounts.push(line("Attached", coin)));
  await checkBalance(d, text(m["sender"]), funds);
};

const wasmMigrate: Explainer = async (d, m) => {
  d.sentence = `${text(m["sender"])} replaces the code of contract ${text(m["contract"])} with code ${text(m["code_id"])}.`;
  d.parties.push(party("Admin", text(m["sender"])));
  d.warn("danger", "CONTRACT_MIGRATED", "A migration changes what the contract does from now on, including how it holds funds.");
};

const wasmAdmin: Explainer = async (d, m) => {
  const next = text(m["new_admin"]);
  d.sentence = next === "" ? `${text(m["sender"])} removes the admin of contract ${text(m["contract"])}; its code can never be replaced.` : `${text(m["sender"])} makes ${next} the admin of contract ${text(m["contract"])}.`;
  d.parties.push(party("Current admin", text(m["sender"])));
  if (next !== "") {
    d.parties.push(party("New admin", next));
    d.warn("danger", "CONTRACT_ADMIN_CHANGED", `${next} will be able to replace the contract's code.`);
  }
};

const storeCode: Explainer = async (d, m) => {
  d.sentence = `${text(m["sender"])} uploads new contract code to the chain.`;
  d.parties.push(party("Uploader", text(m["sender"])));
};

/** The bridge's own chain names on ME Network. */
export const BRIDGE_CHAINS: Readonly<Record<string, string>> = { bsc: "BNB Smart Chain", tron: "Tron" };

const bridgeOut: Explainer = async (d, m) => {
  const chain = text(m["chain_name"]);
  const amount = coinsOf(m["amount"])[0];
  const fee = coinsOf(m["bridge_fee"])[0];
  const chainWords = BRIDGE_CHAINS[chain] ?? chain;
  d.sentence = `${text(m["sender"])} bridges ${amount ? display(amount) : "tokens"} out of ME Network to ${text(m["dest"])} on ${chainWords}, paying ${fee ? display(fee) : "a bridge fee"} to the relayers.`;
  if (amount) d.amounts.push(line("Bridged out", amount));
  if (fee) d.amounts.push(line("Bridge fee", fee));
  d.parties.push(party("Sender", text(m["sender"])), { role: `Receiver on ${chainWords}`, address: text(m["dest"]), amount: amount ? display(amount) : null, holder: "external" });
  d.fact("Bridge", chain);
  d.warn("info", "BRIDGE_BURN", "The tokens are burned on ME Network now; they are released on the other chain only after a relayer batch is executed there.");
  if (d.ctx.predict) {
    const params = await d.ctx.source.rest(`/gravity/v1/params?chain_name=${encodeURIComponent(chain)}`);
    if (params.ok && absent(params.value)) d.warn("refused", "BRIDGE_UNKNOWN", `ME Network's bridge has no chain called ${chain}; the chain refuses this.`);
    const tokens = await d.ctx.source.rest(`/gravity/v1/bridge_tokens?chain_name=${encodeURIComponent(chain)}`);
    if (tokens.ok && tokens.value.status === 200 && amount) {
      const list = ((tokens.value.body as { bridge_tokens?: unknown[] }).bridge_tokens ?? []).filter(isRecord);
      const token = list.find((entry) => entry["denom"] === amount.denom);
      if (token === undefined) d.warn("refused", "BRIDGE_TOKEN_UNKNOWN", `${amount.denom} cannot be bridged to ${chainWords} on ${d.ctx.source.network.name}; the chain refuses this.`);
      else d.fact("Token on the other chain", `${text(token["symbol"])} ${text(token["contract_address"])}`);
    }
    await checkBalance(d, text(m["sender"]), [amount, fee].filter((coin): coin is Coin => coin !== undefined));
  }
};

const bridgeRelayer =
  (what: string): Explainer =>
  async (d, m) => {
    d.sentence = `Bridge relayer ${text(m["relayer_address"]) || text(m["sender"])} reports ${what} for the ${BRIDGE_CHAINS[text(m["chain_name"])] ?? text(m["chain_name"])} bridge.`;
    d.parties.push(party("Relayer", text(m["relayer_address"]) || text(m["sender"])));
    for (const key of ["event_nonce", "batch_nonce", "block_height", "token_contract", "sender", "receiver", "amount"]) d.fact(key.replace(/_/g, " "), text(m[key]));
  };

const ibcRelayer =
  (what: string): Explainer =>
  async (d, m) => {
    d.sentence = `IBC relayer ${text(m["signer"])} brings ME Network ${what}.`;
    d.parties.push(party("Relayer", text(m["signer"])));
    const packet = isRecord(m["packet"]) ? m["packet"] : {};
    for (const key of ["source_channel", "destination_channel", "sequence"]) d.fact(key.replace(/_/g, " "), text(packet[key]));
  };

const EXPLAINERS: Readonly<Record<string, readonly [string, Explainer]>> = {
  "/cosmos.bank.v1beta1.MsgSend": ["bank_send", bankSend],
  "/cosmos.bank.v1beta1.MsgMultiSend": ["bank_multi_send", multiSend],
  "/cosmos.distribution.v1beta1.MsgSetWithdrawAddress": ["reward_address", setWithdrawAddress],
  "/cosmos.gov.v1beta1.MsgVote": ["vote", vote],
  "/cosmos.gov.v1.MsgVote": ["vote", vote],
  "/cosmos.gov.v1beta1.MsgDeposit": ["deposit", deposit],
  "/cosmos.gov.v1.MsgDeposit": ["deposit", deposit],
  "/cosmos.authz.v1beta1.MsgGrant": ["authz_grant", authzGrant],
  "/cosmos.authz.v1beta1.MsgRevoke": ["authz_revoke", authzRevoke],
  "/cosmos.authz.v1beta1.MsgExec": ["authz_exec", authzExec],
  "/cosmos.feegrant.v1beta1.MsgGrantAllowance": ["fee_grant", feeGrant],
  "/cosmos.feegrant.v1beta1.MsgRevokeAllowance": ["fee_grant_revoke", feeRevoke],
  "/ibc.applications.transfer.v1.MsgTransfer": ["ibc_transfer", ibcTransfer],
  "/cosmwasm.wasm.v1.MsgExecuteContract": ["contract_call", wasmExecute],
  "/cosmwasm.wasm.v1.MsgInstantiateContract": ["contract_create", wasmInstantiate],
  "/cosmwasm.wasm.v1.MsgInstantiateContract2": ["contract_create", wasmInstantiate],
  "/cosmwasm.wasm.v1.MsgMigrateContract": ["contract_migrate", wasmMigrate],
  "/cosmwasm.wasm.v1.MsgUpdateAdmin": ["contract_admin", wasmAdmin],
  "/cosmwasm.wasm.v1.MsgClearAdmin": ["contract_admin", wasmAdmin],
  "/cosmwasm.wasm.v1.MsgStoreCode": ["contract_upload", storeCode],
  "/metaearth.gravity.v1.MsgSendToExternal": ["bridge_out", bridgeOut],
  "/metaearth.gravity.v1.MsgRequestBatch": ["bridge_batch_request", bridgeRelayer("a request to batch pending transfers")],
  "/metaearth.gravity.v1.MsgConfirmBatch": ["bridge_batch_confirm", bridgeRelayer("its signature on a transfer batch")],
  "/metaearth.gravity.v1.MsgSendToMeClaim": ["bridge_in_claim", bridgeRelayer("a deposit seen on the other chain, to be minted on ME Network")],
  "/metaearth.gravity.v1.MsgSendToExternalClaim": ["bridge_out_claim", bridgeRelayer("a transfer batch executed on the other chain")],
  "/metaearth.gravity.v1.MsgRelayerSetConfirm": ["bridge_relayers_confirm", bridgeRelayer("its signature on a new set of relayers")],
  "/metaearth.gravity.v1.MsgRelayerSetUpdateClaim": ["bridge_relayers_claim", bridgeRelayer("a new set of relayers seen on the other chain")],
  "/metaearth.gravity.v1.MsgBridgeTokenClaim": ["bridge_token_claim", bridgeRelayer("a token added to the bridge on the other chain")],
  "/ibc.core.client.v1.MsgUpdateClient": ["ibc_relay", ibcRelayer("a newer block of a connected chain")],
  "/ibc.core.channel.v1.MsgRecvPacket": ["ibc_relay", ibcRelayer("a packet sent from a connected chain")],
  "/ibc.core.channel.v1.MsgAcknowledgement": ["ibc_relay", ibcRelayer("the answer to a packet ME Network sent")],
  "/ibc.core.channel.v1.MsgTimeout": ["ibc_relay", ibcRelayer("proof that a packet was never received in time")],
  ...ME_EXPLAINERS,
};

/** Every message type explained in its own words. */
export const EXPLAINED_TYPES: readonly string[] = Object.keys(EXPLAINERS);

/** One field of a message this explainer does not know, as text: bigints and bytes included. */
const fieldText = (value: unknown): string =>
  (text(value) || (JSON.stringify(value, (_key, inner: unknown) => (typeof inner === "bigint" ? inner.toString() : inner instanceof Uint8Array ? `base64:${toBase64(inner)}` : inner)) ?? "")).slice(0, 200);

const unknownMessage: Explainer = async (d, m) => {
  const signer = signerOf(m);
  d.sentence = `${signer || "The signer"} sends a message of a type this explainer does not know.`;
  if (signer !== "") d.parties.push(party("Signer", signer));
  for (const [key, value] of Object.entries(m).slice(0, 12)) d.fact(key, fieldText(value));
  d.warn("caution", "TYPE_NOT_EXPLAINED", "This message type is not one this explainer knows; read its fields before signing.");
};

/** Reads the ME ID of each account among `parties` and notes on each what it is (at most `limit` distinct reads). */
export async function readPartyIds(source: ChainSource, parties: readonly PartyLine[], limit = 12): Promise<void> {
  const reader = meIdReaderOf(source);
  const cache = new Map<string, Promise<MeIdBrief>>();
  const NOT_PEOPLE = { contract: "a contract", module_account: "a module account", external: "an address on another chain", invalid: "not a valid address" } as const;
  for (const p of parties) {
    if (p.holder !== "account") {
      p.meId = { status: "not_a_person", reason: NOT_PEOPLE[p.holder] };
      continue;
    }
    if (!cache.has(p.address)) {
      if (cache.size >= limit) {
        p.meId = { status: "unread", reason: `only the first ${limit} addresses are read` };
        continue;
      }
      cache.set(
        p.address,
        reader.read(p.address).then((answer): MeIdBrief => {
          if (!answer.ok) return { status: "unread", reason: answer.error.message };
          if (!answer.value.found) return { status: "none" };
          const { did, status, kyc_level: kycLevel, region } = answer.value.record;
          return { status, did, kycLevel, region: region === "" ? null : region };
        }),
      );
    }
    p.meId = await (cache.get(p.address) as Promise<MeIdBrief>);
  }
}

/** Explains one message. Never throws: a failure inside becomes a warning. */
export async function explainMessage(raw: unknown, index: number, ctx: ExplainContext): Promise<MessageExplanation> {
  const normal = normaliseMessage(raw);
  if (!normal.ok) {
    const { code, message } = normal.error;
    const encoded = code === "MESSAGE_ENCODED";
    return { index, type: "unknown", kind: encoded ? "encoded" : "invalid", sentence: "This message could not be read.", amounts: [], parties: [], facts: [], warnings: [{ level: encoded ? "danger" : "refused", code, message }] };
  }
  const { type, body } = normal.value;
  const [kind, explainer] = (Object.hasOwn(EXPLAINERS, type) ? EXPLAINERS[type] : undefined) ?? ["unknown", unknownMessage];
  const d = new Draft(ctx, kind);
  try {
    await explainer(d, body);
  } catch (cause) {
    d.sentence ||= `This ${type} could not be explained.`;
    d.warn("danger", "EXPLAINER_FAILED", `Explaining this message failed, so parts of it are missing here: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  if (ctx.signer !== undefined && ctx.predict) {
    const own = signerOf(body);
    if (own !== "" && own !== ctx.signer && kind !== "authz_exec" && kind !== "unknown") {
      d.warn("refused", "SIGNER_MISMATCH", `This message must be signed by ${own}, not ${ctx.signer}; the chain refuses it.`);
    }
  }
  return {
    index,
    type,
    kind,
    sentence: clean(d.sentence),
    amounts: d.amounts.map(cleaned),
    parties: d.parties,
    facts: d.facts.map(cleaned),
    warnings: d.warnings.map(cleaned),
    ...(d.tab === undefined ? {} : { tab: d.tab }),
    ...(d.inner === undefined ? {} : { inner: d.inner }),
  };
}
