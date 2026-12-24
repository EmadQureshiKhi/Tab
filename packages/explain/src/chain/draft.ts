/**
 * What every message explainer shares: the shape of an explanation, reading
 * a message's fields in either JSON form, and the draft an explainer fills.
 */

import { err, fromBech32, isMeAddress, ok, type Result } from "@tabai/shared";

import { blockedModuleAccount } from "../accounts.js";
import { amountOf } from "../amounts.js";
import { toBase64 } from "../bytes.js";
import type { Coin } from "../canonical.js";
import type { Explanation, Fact, Warning, WarningLevel } from "../explanation.js";
import type { Deployment } from "../queries.js";
import { cut } from "../text.js";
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
  /** For a transaction in a block: who paid its network fee, `null` when the events name nobody. */
  readonly feePayer?: string | null | undefined;
  /** The chain's block time in seconds, for deadline checks before signing. */
  readonly now?: number | undefined;
  /** How many `MsgExec` this message is inside. */
  readonly depth?: number | undefined;
  /** What the messages explained so far did to balances, when they run in one transaction. */
  readonly ledger?: Ledger | undefined;
}

/** What earlier messages of the same transaction move. */
export interface Ledger {
  /** Base units sent out so far, by payer and denom. */
  readonly spent: Map<string, bigint>;
  /** Who an earlier send paid. */
  readonly paid: Set<string>;
  /** Whether an earlier message was not a plain send, and so may have paid anyone. */
  mayPay: boolean;
}

/** Messages explained in one transaction, and in one `MsgExec`; the rest are counted, not explained. */
export const MAX_MESSAGES = 20;

// ---------------------------------------------------------------- fields

export const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value) && !(value instanceof Uint8Array);
export const text = (value: unknown): string => (typeof value === "string" ? value : typeof value === "number" || typeof value === "bigint" ? String(value) : "");

/**
 * A part of a message that cannot be read for certain. Thrown rather than left
 * out: the message is then shown as a danger, never as `ok`.
 */
export class Unreadable extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

/** Any value of a message as text: bigints and bytes included. */
export const fieldText = (value: unknown, most?: number): string =>
  cut(text(value) || (JSON.stringify(value, (_key, inner: unknown) => (typeof inner === "bigint" ? inner.toString() : inner instanceof Uint8Array ? `base64:${toBase64(inner)}` : inner)) ?? ""), most);

/** Whether a field holds only what the chain leaves out as the default: nothing, zero, `false` or empty. */
export const isBlank = (value: unknown): boolean => {
  if (value instanceof Uint8Array) return value.length === 0;
  if (Array.isArray(value)) return value.length === 0;
  if (isRecord(value)) return Object.values(value).every(isBlank);
  return value === undefined || value === null || value === false || text(value) === "0" || value === "";
};

const camelToSnake = (key: string): string => key.replace(/[A-Z]/g, (letter, at: number) => `${at === 0 ? "" : "_"}${letter.toLowerCase()}`);

/**
 * Snake-cases every key, except inside a contract message (`msg`), which is the
 * contract's own JSON. Bytes stay bytes. A message with one field under two
 * spellings is unreadable: a wallet signs one of them and this could show the other.
 */
function snakeKeys(value: unknown, inContractMsg = false): unknown {
  if (Array.isArray(value)) return value.map((item) => snakeKeys(item, inContractMsg));
  if (value instanceof Date) return value.toISOString();
  if (!isRecord(value) || inContractMsg) return value;
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    const snake = key === "@type" || key === "typeUrl" ? key : camelToSnake(key);
    if (Object.hasOwn(out, snake) || snake === "__proto__") throw new Unreadable("MESSAGE_AMBIGUOUS", `it has the field ${snake} twice under different spellings, so what is signed may not be what is shown`);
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
  if (["@type", "typeUrl", "type_url"].filter((key) => Object.hasOwn(input, key)).length > 1) return refuse("MESSAGE_AMBIGUOUS", "this message names its type more than once, so what is signed may not be what is shown");
  const read = (type: string, fields: unknown): Result<{ readonly type: string; readonly body: Record<string, unknown> }> => {
    try {
      return ok({ type, body: snakeKeys(fields) as Record<string, unknown> });
    } catch (cause) {
      return refuse(cause instanceof Unreadable ? cause.code : "MESSAGE_UNREADABLE", `this ${type} cannot be read for certain: ${cause instanceof Error ? cause.message : String(cause)}`);
    }
  };
  if (typeof input["@type"] === "string") {
    const { "@type": type, ...rest } = input;
    return read(type as string, rest);
  }
  const type = input["typeUrl"] ?? input["type_url"];
  if (typeof type === "string" && type !== "") {
    if (input["value"] instanceof Uint8Array || typeof input["value"] === "string") {
      return refuse("MESSAGE_ENCODED", `this ${type} is still in its encoded form, so what it does cannot be read; decode it first`);
    }
    if (isRecord(input["value"])) return read(type, input["value"]);
  }
  return refuse("MESSAGE_INVALID", 'each message needs "@type" (chain JSON) or "typeUrl" and "value" (cosmjs)');
}

/**
 * The coins in a field, none when it is empty. The chain also takes `0x1f4`,
 * `+500`, `1_000` and `010` as amounts, each with a meaning of its own, so an
 * amount that is not plain digits is {@link Unreadable}, never left out.
 */
export const coinsOf = (value: unknown): Coin[] =>
  (Array.isArray(value) ? value : [value]).flatMap((coin: unknown) => {
    if (isBlank(coin)) return [];
    const [denom, amount] = isRecord(coin) ? [coin["denom"], text(coin["amount"])] : [undefined, ""];
    if (typeof denom !== "string" || denom === "" || !/^(?:0|[1-9]\d*)$/.test(amount)) {
      throw new Unreadable("AMOUNT_UNREADABLE", `An amount in this message, ${fieldText(coin)}, is not a currency and a plain number of base units, so how much it moves cannot be said for certain.`);
    }
    return [{ denom, amount }];
  });

/** The one coin of a field that takes one. */
export function coinOf(value: unknown): Coin | undefined {
  if (Array.isArray(value)) throw new Unreadable("AMOUNT_UNREADABLE", "This message has a list of amounts where the chain takes one, so how much it moves cannot be said for certain.");
  return coinsOf(value)[0];
}

export const display = (coin: Coin): string => amountOf(coin.denom, BigInt(coin.amount)).display;
export const coinsText = (coins: readonly Coin[]): string => (coins.length === 0 ? "nothing" : coins.map(display).join(" and "));
export const line = (label: string, coin: Coin): AmountLine => ({ label, denom: coin.denom, base: coin.amount, display: display(coin) });

/** Addresses on the chains ME Network's bridge reaches. */
export const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;
export const TRON_ADDRESS = /^T[1-9A-HJ-NP-Za-km-z]{33}$/;

/** What an address is, from its form alone. */
export function holderOf(address: string): PartyLine["holder"] {
  if (EVM_ADDRESS.test(address) || TRON_ADDRESS.test(address)) return "external";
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

  /** Warns about every address the bank would refuse to pay, that is not an address, or that is a contract paid without a call. */
  checkPayees(): void {
    for (const p of this.parties) {
      if (p.amount === null) continue;
      if (p.holder === "module_account") {
        this.warn("refused", "RECIPIENT_MODULE_ACCOUNT", `${p.address} is the chain's ${blockedModuleAccount(p.address)} module account; the bank refuses to pay it and the whole transaction fails.`);
      } else if (p.holder === "invalid") {
        this.warn("refused", "RECIPIENT_INVALID", `${p.address} is not a valid me1 address; the transaction is refused.`);
      } else if (p.holder === "contract") {
        this.warn("danger", "RECIPIENT_CONTRACT", `${p.address} is a contract. Coins sent to a contract without a call to it usually cannot be taken out again.`);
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

/** Predicts "too little balance" for what `payer` sends out in `coins`, on top of what earlier messages of the same transaction sent. */
export async function checkBalance(d: Draft, payer: string, coins: readonly Coin[]): Promise<void> {
  if (!d.ctx.predict || !isMeAddress(payer)) return;
  const { ledger } = d.ctx;
  const totals = new Map<string, bigint>();
  for (const coin of coins) totals.set(coin.denom, (totals.get(coin.denom) ?? 0n) + BigInt(coin.amount));
  for (const [denom, sent] of totals) {
    if (sent === 0n) continue;
    const before = ledger?.spent.get(`${payer} ${denom}`) ?? 0n;
    const need = before + sent;
    const have = await balanceOf(d.ctx.source, payer, denom);
    if (!have.ok) {
      d.warn("caution", "BALANCE_UNREAD", `The ${denom} balance of ${payer} could not be read, so whether it covers ${amountOf(denom, need).display} is unknown.`);
    } else if (have.value < need) {
      const short = `${payer} holds ${amountOf(denom, have.value).display}, less than the ${amountOf(denom, need).display} ${before === 0n ? "this sends" : "that this and the messages before it send"}`;
      if (ledger?.mayPay === true || ledger?.paid.has(payer) === true) d.warn("caution", "INSUFFICIENT_FUNDS", `${short}; it works only if an earlier message brings in the rest.`);
      else d.warn("refused", "INSUFFICIENT_FUNDS", `${short}; the chain refuses it.`);
    } else {
      ledger?.spent.set(`${payer} ${denom}`, need);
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
  // A bank multi-send is signed by whoever pays, listed among its inputs.
  const input = Array.isArray(m["inputs"]) ? (m["inputs"][0] as unknown) : undefined;
  return isRecord(input) ? text(input["address"]) : "";
}
