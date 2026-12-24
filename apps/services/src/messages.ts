/**
 * Plain-language explanations of ME Network messages, for `tab.explain`.
 *
 * One explainer per message type the chain carries in practice: bank sends,
 * staking and rewards, governance, authz and fee grants, IBC transfers,
 * CosmWasm calls (Tab's own contracts through `@trytabai/explain`), and the
 * gravity bridge. A type it does not know is said to be unknown, with its
 * fields listed, never guessed.
 *
 * With `predict` on (a message not yet signed), each explainer also reads the
 * chain for the reasons it would be refused: a recipient the bank refuses, too
 * little balance, a validator, proposal, channel, grant or bridge token that is
 * not there. A prediction that could not be read says so; it never passes a
 * message it could not check.
 */

import { contractVersion, readMeId, tierOf } from "@tabai/chain";
import { amountOf, blockedModuleAccount, explain, EXPLAINED_KINDS, type Deployment, type ExplainedKind, type Explanation, type MeIdLookup, type MeIdReader } from "@trytabai/explain";
import { fromBech32, isMeAddress, ok, type Result } from "@tabai/shared";

import type { ChainReads } from "./reads.js";

export interface Coin {
  readonly denom: string;
  readonly amount: string;
}

export interface AmountLine {
  readonly label: string;
  readonly denom: string;
  /** Base units, decimal. */
  readonly base: string;
  /** For example `1.5 MEC`. */
  readonly display: string;
}

export type MeIdBrief =
  | { readonly status: "active" | "inactive"; readonly kycLevel: number; readonly region: string | null; readonly tabTier: 0 | 1 | 2 }
  | { readonly status: "none" }
  | { readonly status: "unread"; readonly reason: string }
  | { readonly status: "not_a_person"; readonly reason: string };

export interface PartyLine {
  /** What the address is in this message, in plain words. */
  readonly role: string;
  readonly address: string;
  /** What it receives, when the message moves money to it. */
  readonly amount: string | null;
  /** `account`, `contract`, `module_account` (the bank refuses to pay it), `external` (another chain) or `invalid`. */
  readonly holder: "account" | "contract" | "module_account" | "external" | "invalid";
  /** Filled for accounts once ME IDs are read. */
  meId?: MeIdBrief | undefined;
}

export type Level = "refused" | "danger" | "caution" | "info";

export interface Warning {
  readonly level: Level;
  readonly code: string;
  readonly message: string;
}

export interface MessageExplanation {
  readonly index: number;
  readonly type: string;
  /** A short name for the kind of message, for example `bank_send`. */
  readonly kind: string;
  readonly sentence: string;
  readonly amounts: AmountLine[];
  readonly parties: PartyLine[];
  readonly facts: { readonly label: string; readonly value: string }[];
  readonly warnings: Warning[];
  /** For a call to one of Tab's contracts: the full sign sheet. */
  tab?: Explanation;
  /** For `MsgExec`: the messages run on the granter's behalf. */
  inner?: MessageExplanation[];
}

/** What every explainer may use. */
export interface ExplainContext {
  readonly reads: ChainReads;
  /** Read the chain for the reasons an unsigned message would be refused. */
  readonly predict: boolean;
  /** Tab's contracts on this network, when known. */
  readonly deployment: Deployment;
  /** Who signs, when the caller says so; otherwise each message's own sender field. */
  readonly signer?: string | undefined;
  /** The chain's block time in seconds, for Tab's deadline checks before signing. */
  readonly now?: number | undefined;
}

// ---------------------------------------------------------------- helpers

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const text = (value: unknown): string => (typeof value === "string" ? value : typeof value === "number" || typeof value === "bigint" ? String(value) : "");

const camelToSnake = (key: string): string => key.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);

/** Snake-cases every key, except inside a contract message (`msg`), which is the contract's own JSON. */
function snakeKeys(value: unknown, inContractMsg = false): unknown {
  if (Array.isArray(value)) return value.map((item) => snakeKeys(item, inContractMsg));
  if (!isRecord(value) || inContractMsg) return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    const snake = key === "@type" || key === "typeUrl" ? key : camelToSnake(key);
    out[snake] = snakeKeys(child, snake === "msg");
  }
  return out;
}

/**
 * One message in the chain's JSON form (`{"@type": ..., fields}` as REST
 * returns it), from either that form or cosmjs's `{typeUrl, value}`.
 */
export function normaliseMessage(input: unknown): Result<{ readonly type: string; readonly body: Record<string, unknown> }> {
  if (!isRecord(input)) return { ok: false, error: { category: "VALIDATION", code: "MESSAGE_INVALID", message: "each message must be an object", retryable: false } };
  if (typeof input["@type"] === "string") {
    const { "@type": type, ...rest } = input;
    return ok({ type: type as string, body: snakeKeys(rest) as Record<string, unknown> });
  }
  if (typeof input["typeUrl"] === "string" && isRecord(input["value"])) {
    return ok({ type: input["typeUrl"], body: snakeKeys(input["value"]) as Record<string, unknown> });
  }
  if (typeof input["type_url"] === "string" && isRecord(input["value"])) {
    return ok({ type: input["type_url"], body: snakeKeys(input["value"]) as Record<string, unknown> });
  }
  return { ok: false, error: { category: "VALIDATION", code: "MESSAGE_INVALID", message: 'each message needs "@type" (chain JSON) or "typeUrl" and "value" (cosmjs)', retryable: false } };
}

export const coinsOf = (value: unknown): Coin[] =>
  (Array.isArray(value) ? value : isRecord(value) ? [value] : []).flatMap((coin) =>
    isRecord(coin) && typeof coin["denom"] === "string" && /^\d+$/.test(text(coin["amount"])) ? [{ denom: coin["denom"], amount: text(coin["amount"]) }] : [],
  );

const display = (coin: Coin): string => amountOf(coin.denom, BigInt(coin.amount)).display;
const coinsText = (coins: readonly Coin[]): string => (coins.length === 0 ? "nothing" : coins.map(display).join(" and "));
const line = (label: string, coin: Coin): AmountLine => ({ label, denom: coin.denom, base: coin.amount, display: display(coin) });

/** What an address is, from its form alone. */
export function holderOf(address: string): PartyLine["holder"] {
  if (/^0x[0-9a-fA-F]{40}$/.test(address) || /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address)) return "external";
  if (!isMeAddress(address)) return "invalid";
  if (blockedModuleAccount(address) !== undefined) return "module_account";
  const bytes = fromBech32(address)?.bytes.length ?? 0;
  return bytes === 32 ? "contract" : "account";
}

const party = (role: string, address: string, amount: string | null = null): PartyLine => ({ role, address, amount, holder: holderOf(address) });

const timeOf = (value: unknown): string | null => {
  const t = text(value);
  return t === "" || t.startsWith("0001-01-01") ? null : t;
};

class Draft {
  sentence = "";
  readonly amounts: AmountLine[] = [];
  readonly parties: PartyLine[] = [];
  readonly facts: { label: string; value: string }[] = [];
  readonly warnings: Warning[] = [];
  tab?: Explanation;
  inner?: MessageExplanation[];

  readonly ctx: ExplainContext;
  readonly kind: string;

  constructor(ctx: ExplainContext, kind: string) {
    this.ctx = ctx;
    this.kind = kind;
  }

  fact(label: string, value: string): void {
    if (value !== "") this.facts.push({ label, value });
  }

  warn(level: Level, code: string, message: string): void {
    this.warnings.push({ level, code, message });
  }

  /** Warns, as a refusal, about every address the bank would refuse to pay or that is not an address. */
  checkPayees(): void {
    for (const p of this.parties) {
      if (p.amount === null) continue;
      if (p.holder === "module_account") {
        this.warn("refused", "RECIPIENT_MODULE_ACCOUNT", `${p.address} is the chain's ${blockedModuleAccount(p.address)} module account; the bank refuses to pay it and the whole transaction fails.`);
      } else if (p.holder === "invalid") {
        this.warn("refused", "RECIPIENT_INVALID", `${p.address} is not a valid me1 address; the transaction is refused.`);
      }
    }
  }
}

/** Whether a REST answer is the chain saying "there is no such thing" (not an outage or a refusal of another kind). */
const absent = (answer: { readonly status: number; readonly body: unknown }): boolean => {
  if (answer.status === 200) return false;
  const message = (answer.body as { message?: unknown } | null)?.message;
  return typeof message === "string" && /not found|does(?:n.t| not) exist|no such/i.test(message);
};

/** The balance of `address` in `denom`, or why it could not be read. */
async function balanceOf(reads: ChainReads, address: string, denom: string): Promise<Result<bigint>> {
  const answer = await reads.restOk(`/cosmos/bank/v1beta1/balances/${address}/by_denom?denom=${encodeURIComponent(denom)}`, `the ${denom} balance of ${address}`);
  if (!answer.ok) return answer;
  const amount = text((answer.value as { balance?: { amount?: unknown } }).balance?.amount);
  return ok(/^\d+$/.test(amount) ? BigInt(amount) : 0n);
}

/** Predicts "too little balance" for what `payer` sends out in `coins`. */
async function checkBalance(d: Draft, payer: string, coins: readonly Coin[]): Promise<void> {
  if (!d.ctx.predict || !isMeAddress(payer)) return;
  const totals = new Map<string, bigint>();
  for (const coin of coins) totals.set(coin.denom, (totals.get(coin.denom) ?? 0n) + BigInt(coin.amount));
  for (const [denom, need] of totals) {
    if (need === 0n) continue;
    const have = await balanceOf(d.ctx.reads, payer, denom);
    if (!have.ok) {
      d.warn("caution", "BALANCE_UNREAD", `The ${denom} balance of ${payer} could not be read, so whether it covers ${amountOf(denom, need).display} is unknown.`);
    } else if (have.value < need) {
      d.warn("refused", "INSUFFICIENT_FUNDS", `${payer} holds ${amountOf(denom, have.value).display}, less than the ${amountOf(denom, need).display} this sends; the chain refuses it.`);
    } else {
      d.fact(`Balance of ${denom} before`, amountOf(denom, have.value).display);
    }
  }
}

// ---------------------------------------------------------------- explainers

type Explainer = (d: Draft, m: Record<string, unknown>) => Promise<void>;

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

async function checkValidator(d: Draft, validator: string, role: string): Promise<void> {
  if (!d.ctx.predict) return;
  const answer = await d.ctx.reads.rest(`/cosmos/staking/v1beta1/validators/${validator}`);
  if (!answer.ok) return d.warn("caution", "VALIDATOR_UNREAD", `The ${role} validator ${validator} could not be read.`);
  const info = (answer.value.body as { validator?: Record<string, unknown> } | null)?.validator;
  if (answer.value.status !== 200 && !absent(answer.value)) return d.warn("caution", "VALIDATOR_UNREAD", `The ${role} validator ${validator} could not be read (HTTP ${answer.value.status}).`);
  if (answer.value.status !== 200 || info === undefined) return d.warn("refused", "VALIDATOR_NOT_FOUND", `There is no validator ${validator} on ${d.ctx.reads.network.name}; the chain refuses this.`);
  const moniker = text((info["description"] as Record<string, unknown> | undefined)?.["moniker"]);
  d.fact(`${role} validator`, moniker === "" ? validator : `${moniker} (${validator})`);
  if (info["jailed"] === true) d.warn("caution", "VALIDATOR_JAILED", `${moniker || validator} is jailed: it earns no rewards until it is unjailed.`);
  else if (text(info["status"]) !== "BOND_STATUS_BONDED") d.warn("caution", "VALIDATOR_NOT_BONDED", `${moniker || validator} is not in the active set (${text(info["status"])}).`);
}

const delegate: Explainer = async (d, m) => {
  const coin = coinsOf(m["amount"])[0];
  const who = text(m["delegator_address"]);
  const validator = text(m["validator_address"]);
  d.sentence = `${who} stakes ${coin ? display(coin) : "an amount"} with validator ${validator}.`;
  if (coin) d.amounts.push(line("Staked", coin));
  d.parties.push(party("Delegator", who));
  d.fact("Validator", validator);
  await checkValidator(d, validator, "Chosen");
  if (coin) await checkBalance(d, who, [coin]);
};

const undelegate: Explainer = async (d, m) => {
  const coin = coinsOf(m["amount"])[0];
  const who = text(m["delegator_address"]);
  const validator = text(m["validator_address"]);
  d.sentence = `${who} unstakes ${coin ? display(coin) : "an amount"} from validator ${validator}; it returns after the unbonding period.`;
  if (coin) d.amounts.push(line("Unstaked", coin));
  d.parties.push(party("Delegator", who));
  d.fact("Validator", validator);
  await checkValidator(d, validator, "Current");
  if (d.ctx.predict && coin) {
    const answer = await d.ctx.reads.rest(`/cosmos/staking/v1beta1/validators/${validator}/delegations/${who}`);
    if (answer.ok && answer.value.status === 200) {
      const staked = text((answer.value.body as { delegation_response?: { balance?: { amount?: unknown } } }).delegation_response?.balance?.amount);
      if (/^\d+$/.test(staked) && BigInt(staked) < BigInt(coin.amount)) {
        d.warn("refused", "DELEGATION_TOO_SMALL", `Only ${amountOf(coin.denom, BigInt(staked)).display} is staked with this validator; the chain refuses unstaking more.`);
      } else if (/^\d+$/.test(staked)) d.fact("Staked with this validator now", amountOf(coin.denom, BigInt(staked)).display);
    } else if (answer.ok && absent(answer.value)) {
      d.warn("refused", "NO_DELEGATION", `${who} has nothing staked with ${validator}; the chain refuses this.`);
    }
  }
};

const redelegate: Explainer = async (d, m) => {
  const coin = coinsOf(m["amount"])[0];
  const who = text(m["delegator_address"]);
  d.sentence = `${who} moves ${coin ? display(coin) : "a stake"} from validator ${text(m["validator_src_address"])} to ${text(m["validator_dst_address"])} without unbonding.`;
  if (coin) d.amounts.push(line("Moved", coin));
  d.parties.push(party("Delegator", who));
  await checkValidator(d, text(m["validator_dst_address"]), "New");
};

const withdrawRewards: Explainer = async (d, m) => {
  const who = text(m["delegator_address"]);
  d.sentence = `${who} collects its staking rewards from validator ${text(m["validator_address"])}.`;
  d.parties.push(party("Delegator (receives the rewards)", who));
  d.fact("Validator", text(m["validator_address"]));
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
  const answer = await d.ctx.reads.rest(`/cosmos/gov/v1/proposals/${encodeURIComponent(id)}`);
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

const VOTE_WORDS: Record<string, string> = {
  VOTE_OPTION_YES: "yes",
  VOTE_OPTION_NO: "no",
  VOTE_OPTION_ABSTAIN: "abstain",
  VOTE_OPTION_NO_WITH_VETO: "no with veto",
  "1": "yes",
  "2": "abstain",
  "3": "no",
  "4": "no with veto",
};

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
export function authorisationWords(authorization: unknown): { readonly words: string; readonly risk: Level; readonly note: string | null } {
  if (!isRecord(authorization)) return { words: "an authorisation of an unknown shape", risk: "caution", note: null };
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

const authzRevoke: Explainer = async (d, m) => {
  d.sentence = `${text(m["granter"])} withdraws ${text(m["grantee"])}'s permission to send ${text(m["msg_type_url"])} on its behalf.`;
  d.parties.push(party("Granter", text(m["granter"])), party("Grantee", text(m["grantee"])));
  if (d.ctx.predict) {
    const answer = await d.ctx.reads.rest(`/cosmos/authz/v1beta1/grants?granter=${text(m["granter"])}&grantee=${text(m["grantee"])}&msg_type_url=${encodeURIComponent(text(m["msg_type_url"]))}`);
    if (answer.ok && absent(answer.value)) d.warn("refused", "AUTHZ_NOT_FOUND", "There is no such grant to revoke; the chain refuses this.");
  }
};

/** The address that signs a message, from its usual sender fields. */
export function signerOf(m: Record<string, unknown>): string {
  for (const key of ["from_address", "sender", "delegator_address", "voter", "depositor", "granter", "grantee", "admin", "authority", "creator", "relayer_address"]) {
    const value = text(m[key]);
    if (value !== "") return value;
  }
  return "";
}

const authzExec: Explainer = async (d, m) => {
  const grantee = text(m["grantee"]);
  const msgs = Array.isArray(m["msgs"]) ? m["msgs"] : [];
  d.sentence = `${grantee} runs ${msgs.length} message${msgs.length === 1 ? "" : "s"} on another account's behalf, under an authz grant.`;
  d.parties.push(party("Grantee (signs)", grantee));
  d.inner = [];
  for (const [index, raw] of msgs.entries()) {
    // Inside an exec each message is signed for by its granter, not by the grantee.
    const inner = await explainMessage(raw, index, { ...d.ctx, signer: undefined });
    d.inner.push(inner);
    for (const warning of inner.warnings) if (warning.level === "refused") d.warn("refused", warning.code, `Inner message ${index + 1}: ${warning.message}`);
    const normal = normaliseMessage(raw);
    if (d.ctx.predict && normal.ok) {
      const granter = signerOf(normal.value.body);
      if (granter !== "" && isMeAddress(granter)) {
        const answer = await d.ctx.reads.rest(`/cosmos/authz/v1beta1/grants?granter=${granter}&grantee=${grantee}&msg_type_url=${encodeURIComponent(normal.value.type)}`);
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
  if (words.unlimited) d.warn("danger", "FEEGRANT_UNLIMITED", "There is no spending limit: the grantee's fees can drain the granter's balance.");
  if (d.ctx.predict) {
    const answer = await d.ctx.reads.rest(`/cosmos/feegrant/v1beta1/allowance/${text(m["granter"])}/${text(m["grantee"])}`);
    if (answer.ok && answer.value.status === 200) d.warn("refused", "FEEGRANT_EXISTS", "This granter already pays this grantee's fees; the chain refuses a second allowance until the first is revoked.");
  }
};

const feeRevoke: Explainer = async (d, m) => {
  d.sentence = `${text(m["granter"])} stops paying ${text(m["grantee"])}'s fees.`;
  d.parties.push(party("Granter", text(m["granter"])), party("Grantee", text(m["grantee"])));
  if (d.ctx.predict) {
    const answer = await d.ctx.reads.rest(`/cosmos/feegrant/v1beta1/allowance/${text(m["granter"])}/${text(m["grantee"])}`);
    if (answer.ok && absent(answer.value)) d.warn("refused", "FEEGRANT_NOT_FOUND", "There is no allowance to revoke; the chain refuses this.");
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
    const answer = await d.ctx.reads.rest(`/ibc/core/channel/v1/channels/${encodeURIComponent(channel)}/ports/${encodeURIComponent(port)}`);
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

/** A contract message from chain JSON (an object) or cosmjs (base64 or JSON text). */
function contractMsgOf(value: unknown): unknown {
  if (isRecord(value)) return value;
  if (typeof value === "string") {
    try {
      return JSON.parse(value) as unknown;
    } catch {
      try {
        return JSON.parse(Buffer.from(value, "base64").toString("utf8")) as unknown;
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/** Reads ME IDs in `@trytabai/explain`'s shape. */
const meIdReaderOf = (reads: ChainReads): MeIdReader => ({
  async read(address: string): Promise<Result<MeIdLookup>> {
    const answer = await readMeId(reads.config, address);
    if (!answer.ok) return answer;
    if (!answer.value.found) return ok({ found: false });
    const id = answer.value.id;
    return ok({ found: true, record: { did: id.did, address: id.address, status: id.active ? "active" : "inactive", kyc_level: id.kycLevel as 0 | 1 | 2 | 3 | 4 | 5, region: id.regionId } });
  },
});

/**
 * Raw contract-store reads over this app's REST reads, so the explain sheets
 * read each contract's cw2 version (raw key `contract_info`) and word the
 * rules that differ between a contract's live versions by the version it
 * reports. The node answers `{ "data": null }` for a key the contract does not
 * store; any other answer that is not `{ "data": <base64> }` is an error.
 */
const rawReaderOf = (reads: ChainReads): Parameters<typeof contractVersion>[0] => ({
  async rawQuery(address, key) {
    const answer = await reads.rest(`/cosmwasm/wasm/v1/contract/${address}/raw/${encodeURIComponent(Buffer.from(key).toString("base64"))}`);
    if (!answer.ok) return answer;
    const body = answer.value.body as { data?: unknown } | null;
    if (answer.value.status === 200 && body !== null && typeof body === "object" && "data" in body) {
      if (body.data === null || body.data === "") return ok(null);
      if (typeof body.data === "string") return ok(new Uint8Array(Buffer.from(body.data, "base64")));
    }
    return { ok: false, error: { category: "UPSTREAM", code: "READ_FAILED", message: `a raw read of ${address} answered HTTP ${answer.value.status}`, retryable: true } };
  },
});

const wasmExecute: Explainer = async (d, m) => {
  const contract = text(m["contract"]);
  const sender = text(m["sender"]);
  const funds = coinsOf(m["funds"]);
  const msg = contractMsgOf(m["msg"]);
  const variant = isRecord(msg) ? (Object.keys(msg)[0] ?? "unknown") : "unreadable";
  const kind = (Object.entries(d.ctx.deployment) as [ExplainedKind, string][]).find(([, address]) => address === contract)?.[0];
  d.parties.push(party("Caller", sender));
  funds.forEach((coin) => d.amounts.push(line("Attached to the call", coin)));
  if (kind !== undefined && EXPLAINED_KINDS.includes(kind) && msg !== undefined) {
    const sheet = await explain(
      { chain_id: d.ctx.reads.network.chainId, contract, kind, sender, msg, funds },
      { meId: meIdReaderOf(d.ctx.reads), chain: { smart: (address, query) => d.ctx.reads.smart(address, query), contractVersion: (address) => contractVersion(rawReaderOf(d.ctx.reads), address) }, deployment: d.ctx.deployment, now: d.ctx.now },
    );
    // The sheet judges the message against the contracts' state now. Before
    // signing that is the point; for a transaction already in a block its
    // warnings describe today (a settled tab "would be refused"), so only its
    // description is kept.
    d.tab = d.ctx.predict || sheet.status !== "explained" ? sheet : { ...sheet, warnings: [] };
    if (sheet.status === "explained") {
      d.sentence = sheet.sentence;
      if (d.ctx.predict) for (const warning of sheet.warnings) d.warn(warning.level, warning.code, warning.message);
      for (const recipient of sheet.recipients) d.parties.push({ role: recipient.role, address: recipient.address, amount: recipient.amount?.display ?? null, holder: holderOf(recipient.address) });
      for (const fact of sheet.facts) d.fact(fact.label, fact.value);
    } else {
      d.sentence = `${sender} calls \`${variant}\` on Tab's ${kind} contract ${contract}.`;
      d.warn("caution", "TAB_CANNOT_EXPLAIN", `${sheet.sentence} (${sheet.reason})`);
    }
  } else {
    d.sentence = `${sender} calls \`${variant}\` on contract ${contract}${funds.length > 0 ? `, attaching ${coinsText(funds)}` : ""}.`;
    d.warn("caution", "CONTRACT_NOT_EXPLAINED", "This contract is not one of Tab's, so only the call's name and attached funds are explained; what it does with them is up to the contract's code.");
    if (d.ctx.predict) {
      const info = await d.ctx.reads.rest(`/cosmwasm/wasm/v1/contract/${contract}`);
      if (info.ok && info.value.status === 200) {
        const label = text((info.value.body as { contract_info?: { label?: unknown; code_id?: unknown } }).contract_info?.label);
        d.fact("Contract label", label);
        d.fact("Contract code", text((info.value.body as { contract_info?: { code_id?: unknown } }).contract_info?.code_id));
      } else if (info.ok && absent(info.value)) d.warn("refused", "CONTRACT_NOT_FOUND", `There is no contract at ${contract}; the chain refuses this.`);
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
    const params = await d.ctx.reads.rest(`/gravity/v1/params?chain_name=${encodeURIComponent(chain)}`);
    if (params.ok && absent(params.value)) d.warn("refused", "BRIDGE_UNKNOWN", `ME Network's bridge has no chain called ${chain}; the chain refuses this.`);
    const tokens = await d.ctx.reads.rest(`/gravity/v1/bridge_tokens?chain_name=${encodeURIComponent(chain)}`);
    if (tokens.ok && tokens.value.status === 200 && amount) {
      const list = ((tokens.value.body as { bridge_tokens?: unknown[] }).bridge_tokens ?? []).filter(isRecord);
      const token = list.find((entry) => entry["denom"] === amount.denom);
      if (token === undefined) d.warn("refused", "BRIDGE_TOKEN_UNKNOWN", `${amount.denom} cannot be bridged to ${chainWords} on ${d.ctx.reads.network.name}; the chain refuses this.`);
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

const EXPLAINERS: Readonly<Record<string, readonly [string, Explainer]>> = {
  "/cosmos.bank.v1beta1.MsgSend": ["bank_send", bankSend],
  "/cosmos.bank.v1beta1.MsgMultiSend": ["bank_multi_send", multiSend],
  "/cosmos.staking.v1beta1.MsgDelegate": ["stake", delegate],
  "/cosmos.staking.v1beta1.MsgUndelegate": ["unstake", undelegate],
  "/cosmos.staking.v1beta1.MsgBeginRedelegate": ["restake", redelegate],
  "/cosmos.distribution.v1beta1.MsgWithdrawDelegatorReward": ["collect_rewards", withdrawRewards],
  "/metaearth.wstaking.MsgWithdrawDelegatorReward": ["collect_rewards", withdrawRewards],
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
};

/** Every message type `tab.explain` explains in its own words. */
export const EXPLAINED_TYPES: readonly string[] = Object.keys(EXPLAINERS);

const unknownMessage: Explainer = async (d, m) => {
  const signer = signerOf(m);
  d.sentence = `${signer || "The signer"} sends a message of a type this service does not explain.`;
  if (signer !== "") d.parties.push(party("Signer", signer));
  for (const [key, value] of Object.entries(m).slice(0, 12)) d.fact(key, typeof value === "string" ? value.slice(0, 200) : JSON.stringify(value).slice(0, 200));
  d.warn("caution", "TYPE_NOT_EXPLAINED", "This message type is not one this service explains; read its fields before signing.");
};

/** Reads the ME ID of each account party (at most `limit` distinct reads). */
export async function readPartyIds(reads: ChainReads, parties: readonly PartyLine[], limit = 12): Promise<void> {
  const cache = new Map<string, Promise<MeIdBrief>>();
  for (const p of parties) {
    if (p.holder !== "account") {
      p.meId = { status: "not_a_person", reason: p.holder === "contract" ? "a contract" : p.holder === "module_account" ? "a module account" : p.holder === "external" ? "an address on another chain" : "not a valid address" };
      continue;
    }
    if (!cache.has(p.address)) {
      if (cache.size >= limit) {
        p.meId = { status: "unread", reason: `only the first ${limit} addresses are read` };
        continue;
      }
      cache.set(
        p.address,
        readMeId(reads.config, p.address).then((answer): MeIdBrief => {
          if (!answer.ok) return { status: "unread", reason: answer.error.message };
          if (!answer.value.found) return { status: "none" };
          const id = answer.value.id;
          return { status: id.active ? "active" : "inactive", kycLevel: id.kycLevel, region: id.regionId === "" ? null : id.regionId, tabTier: tierOf(id) };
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
    return { index, type: "unknown", kind: "invalid", sentence: "This message could not be read.", amounts: [], parties: [], facts: [], warnings: [{ level: "refused", code: normal.error.code, message: normal.error.message }] };
  }
  const [kind, explainer] = EXPLAINERS[normal.value.type] ?? ["unknown", unknownMessage];
  const d = new Draft(ctx, kind);
  try {
    await explainer(d, normal.value.body);
  } catch (cause) {
    d.warn("caution", "EXPLAINER_FAILED", `Explaining this message failed: ${cause instanceof Error ? cause.message : String(cause)}`);
  }
  if (ctx.signer !== undefined && ctx.predict) {
    const own = signerOf(normal.value.body);
    if (own !== "" && own !== ctx.signer && kind !== "authz_exec" && kind !== "unknown") {
      d.warn("refused", "SIGNER_MISMATCH", `This message must be signed by ${own}, not ${ctx.signer}; the chain refuses it.`);
    }
  }
  return {
    index,
    type: normal.value.type,
    kind,
    sentence: d.sentence,
    amounts: d.amounts,
    parties: d.parties,
    facts: d.facts,
    warnings: d.warnings,
    ...(d.tab === undefined ? {} : { tab: d.tab }),
    ...(d.inner === undefined ? {} : { inner: d.inner }),
  };
}
