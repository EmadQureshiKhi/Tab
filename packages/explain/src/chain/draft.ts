/**
 * What every message explainer shares: the shape of an explanation, reading
 * a message's fields in either JSON form, and the draft an explainer fills.
 */

import { err, fromBech32, isMeAddress, ok, type Result } from "@tabai/shared";

import { blockedModuleAccount } from "../accounts.js";
import { amountOf } from "../amounts.js";
import type { Coin } from "../canonical.js";
import type { Explanation, Fact, Warning, WarningLevel } from "../explanation.js";
import type { Deployment } from "../queries.js";
import type { ChainSource } from "./source.js";

export interface AmountLine {
  readonly label: string;
  readonly denom: string;
  /** Base units, decimal. */
  readonly base: string;
  /** For example `1.5 MEC`. */
  readonly display: string;
}

export type MeIdBrief =
  | { readonly status: "active" | "inactive"; readonly did: string; readonly kycLevel: number; readonly region: string | null }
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
  /** Filled once ME IDs are read. */
  meId?: MeIdBrief | undefined;
}

export interface MessageExplanation {
  readonly index: number;
  readonly type: string;
  /** A short name for the kind of message, for example `bank_send`. */
  readonly kind: string;
  readonly sentence: string;
  readonly amounts: readonly AmountLine[];
  readonly parties: readonly PartyLine[];
  readonly facts: readonly Fact[];
  readonly warnings: readonly Warning[];
  /** For a call to one of Tab's contracts: the full sign sheet. */
  readonly tab?: Explanation;
  /** For `MsgExec`: the messages run on the granter's behalf. */
  readonly inner?: readonly MessageExplanation[];
}

/** One call to a contract, as a {@link ContractExplainer} sees it. */
export interface ContractCall {
  readonly contract: string;
  readonly sender: string;
  /** The message's name, for example `transfer`. */
  readonly name: string;
  /** The whole contract message, `{ name: { fields } }`. */
  readonly msg: Readonly<Record<string, unknown>>;
  readonly funds: readonly Coin[];
  /** Whether the call is still to be signed (`true`) or already in a block. */
  readonly predict: boolean;
  /** Asks the contract, or another one, a smart query. */
  query(query: Record<string, unknown>, contract?: string): Promise<Result<unknown>>;
}

/** What a {@link ContractExplainer} says about a call. */
export interface ContractWords {
  readonly sentence: string;
  readonly facts?: readonly Fact[];
  readonly warnings?: readonly Warning[];
  /** Who receives what, beyond the attached funds. */
  readonly recipients?: readonly { readonly role: string; readonly address: string; readonly amount: Coin }[];
}

/** Words for calls to a contract this package does not know; the host supplies them for its own contracts. */
export interface ContractExplainer {
  /** The contract's name in plain words, for example `Kenya savings pool`. */
  readonly name: string;
  /** The call in plain words, or `undefined` for a message it does not know. */
  explain(call: ContractCall): ContractWords | undefined | Promise<ContractWords | undefined>;
}

/** What every explainer may use. */
export interface ExplainContext {
  readonly source: ChainSource;
  /** Read the chain for the reasons an unsigned message would be refused. */
  readonly predict: boolean;
  /** Tab's contracts on this network, when known. */
  readonly tab: Deployment;
  /** Words for other contracts, by address. */
  readonly contracts: Readonly<Record<string, ContractExplainer>>;
  /** Who signs, when the caller says so; otherwise each message's own sender field. */
  readonly signer?: string | undefined;
  /** The chain's block time in seconds, for deadline checks before signing. */
  readonly now?: number | undefined;
  /** How many `MsgExec` this message is inside. */
  readonly depth?: number | undefined;
}

/** Messages explained in one transaction, and in one `MsgExec`; the rest are counted, not explained. */
export const MAX_MESSAGES = 20;

// ---------------------------------------------------------------- fields

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Uint8Array);
export const text = (value: unknown): string => (typeof value === "string" ? value : typeof value === "number" || typeof value === "bigint" ? String(value) : "");

/**
 * Text for people, without the characters that could make it read as
 * something else: a validator's name, a contract's label and a memo are
 * written by strangers, and a direction mark or a line break in one could
 * rearrange the sentence around it.
 */
export const clean = (value: string): string => value.replace(/[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u2028-\u202e\u2060-\u2069\ufeff]+/g, " ").trim();
export const cleaned = <T extends object>(item: T): T => Object.fromEntries(Object.entries(item).map(([key, value]) => [key, typeof value === "string" ? clean(value) : value])) as T;

const camelToSnake = (key: string): string => key.replace(/[A-Z]/g, (letter, at: number) => `${at === 0 ? "" : "_"}${letter.toLowerCase()}`);

/** Snake-cases every key, except inside a contract message (`msg`), which is the contract's own JSON. Bytes stay bytes. */
function snakeKeys(value: unknown, inContractMsg = false): unknown {
  if (Array.isArray(value)) return value.map((item) => snakeKeys(item, inContractMsg));
  if (value instanceof Date) return value.toISOString();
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
  const refuse = (code: string, message: string): Result<never> => err({ category: "VALIDATION", code, message, retryable: false });
  if (!isRecord(input)) return refuse("MESSAGE_INVALID", "each message must be an object");
  if (typeof input["@type"] === "string") {
    const { "@type": type, ...rest } = input;
    return ok({ type: type as string, body: snakeKeys(rest) as Record<string, unknown> });
  }
  const type = input["typeUrl"] ?? input["type_url"];
  if (typeof type === "string" && type !== "") {
    if (input["value"] instanceof Uint8Array || typeof input["value"] === "string") {
      return refuse("MESSAGE_ENCODED", `this ${type} is still in its encoded form, so what it does cannot be read; decode it first`);
    }
    if (isRecord(input["value"])) return ok({ type, body: snakeKeys(input["value"]) as Record<string, unknown> });
  }
  return refuse("MESSAGE_INVALID", 'each message needs "@type" (chain JSON) or "typeUrl" and "value" (cosmjs)');
}

export const coinsOf = (value: unknown): Coin[] =>
  (Array.isArray(value) ? value : isRecord(value) ? [value] : []).flatMap((coin) =>
    isRecord(coin) && typeof coin["denom"] === "string" && /^\d+$/.test(text(coin["amount"])) ? [{ denom: coin["denom"], amount: text(coin["amount"]) }] : [],
  );

export const display = (coin: Coin): string => amountOf(coin.denom, BigInt(coin.amount)).display;
export const coinsText = (coins: readonly Coin[]): string => (coins.length === 0 ? "nothing" : coins.map(display).join(" and "));
export const line = (label: string, coin: Coin): AmountLine => ({ label, denom: coin.denom, base: coin.amount, display: display(coin) });

/** What an address is, from its form alone. */
export function holderOf(address: string): PartyLine["holder"] {
  if (/^0x[0-9a-fA-F]{40}$/.test(address) || /^T[1-9A-HJ-NP-Za-km-z]{33}$/.test(address)) return "external";
  if (!isMeAddress(address)) return "invalid";
  if (blockedModuleAccount(address) !== undefined) return "module_account";
  const bytes = fromBech32(address)?.bytes.length ?? 0;
  return bytes === 32 ? "contract" : "account";
}

export const party = (role: string, address: string, amount: string | null = null): PartyLine => ({ role, address, amount, holder: holderOf(address) });

/** A time as text: the chain's own, or cosmjs's `{ seconds, nanos }`. */
export const timeOf = (value: unknown): string | null => {
  const seconds = isRecord(value) ? Number(text(value["seconds"]) || Number.NaN) : Number.NaN;
  const t = Number.isFinite(seconds) && Math.abs(seconds) < 8.64e12 ? new Date(seconds * 1000).toISOString().replace(".000Z", "Z") : text(value);
  return t === "" || t.startsWith("0001-01-01") ? null : t;
};

export class Draft {
  sentence = "";
  readonly amounts: AmountLine[] = [];
  readonly parties: PartyLine[] = [];
  readonly facts: Fact[] = [];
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

  warn(level: WarningLevel, code: string, message: string): void {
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
export const absent = (answer: { readonly status: number; readonly body: unknown }): boolean => {
  if (answer.status === 200) return false;
  const message = (answer.body as { message?: unknown } | null)?.message;
  return typeof message === "string" && /not found|does(?:n.t| not) exist|no such/i.test(message);
};

/** The balance of `address` in `denom`, or why it could not be read. */
export async function balanceOf(source: ChainSource, address: string, denom: string): Promise<Result<bigint>> {
  const answer = await source.rest(`/cosmos/bank/v1beta1/balances/${encodeURIComponent(address)}/by_denom?denom=${encodeURIComponent(denom)}`);
  if (!answer.ok) return answer;
  const amount = text((answer.value.body as { balance?: { amount?: unknown } } | null)?.balance?.amount);
  if (answer.value.status === 200 && /^\d+$/.test(amount)) return ok(BigInt(amount));
  return err({ category: "UPSTREAM", code: "READ_FAILED", message: `the ${denom} balance of ${address} could not be read (HTTP ${answer.value.status})`, retryable: true });
}

/** Predicts "too little balance" for what `payer` sends out in `coins`. */
export async function checkBalance(d: Draft, payer: string, coins: readonly Coin[]): Promise<void> {
  if (!d.ctx.predict || !isMeAddress(payer)) return;
  const totals = new Map<string, bigint>();
  for (const coin of coins) totals.set(coin.denom, (totals.get(coin.denom) ?? 0n) + BigInt(coin.amount));
  for (const [denom, need] of totals) {
    if (need === 0n) continue;
    const have = await balanceOf(d.ctx.source, payer, denom);
    if (!have.ok) {
      d.warn("caution", "BALANCE_UNREAD", `The ${denom} balance of ${payer} could not be read, so whether it covers ${amountOf(denom, need).display} is unknown.`);
    } else if (have.value < need) {
      d.warn("refused", "INSUFFICIENT_FUNDS", `${payer} holds ${amountOf(denom, have.value).display}, less than the ${amountOf(denom, need).display} this sends; the chain refuses it.`);
    } else {
      d.fact(`Balance of ${denom} before`, amountOf(denom, have.value).display);
    }
  }
}

export const VOTE_WORDS: Record<string, string> = {
  VOTE_OPTION_YES: "yes",
  VOTE_OPTION_NO: "no",
  VOTE_OPTION_ABSTAIN: "abstain",
  VOTE_OPTION_NO_WITH_VETO: "no with veto",
  "1": "yes",
  "2": "abstain",
  "3": "no",
  "4": "no with veto",
};

/** Explains one kind of message: fills the draft from the message's fields (snake-cased). */
export type Explainer = (d: Draft, m: Record<string, unknown>) => Promise<void>;

/** The address that signs a message, from its usual sender fields. */
export function signerOf(m: Record<string, unknown>): string {
  for (const key of ["from_address", "sender", "delegator_address", "voter", "depositor", "granter", "grantee", "admin", "authority", "creator", "relayer_address", "issuer", "proposer", "account", "staker_address", "signer", "from"]) {
    const value = text(m[key]);
    if (value !== "") return value;
  }
  return "";
}
