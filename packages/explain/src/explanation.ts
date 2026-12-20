/**
 * The explanation the sign sheet renders, and the builder the per-message
 * explainers fill.
 *
 * An explanation is built only from the message and from chain facts the
 * injected readers return. When a read fails the explanation says so, marks
 * itself incomplete and never fills the gap with an assumption.
 */

import { fromBech32, isMeAddress, type Result } from "@tabai/shared";

import { blockedModuleAccount } from "./accounts.js";
import { amountOf, type Amount } from "./amounts.js";
import type { CanonicalExecute, Coin } from "./canonical.js";
import { tierOf, type KycLevel, type MeIdLookup, type MeIdReader } from "./me-id.js";
import type { ExplainedKind, PaymentHistoryReader, RoundTreeReader, TabQueries } from "./queries.js";

/**
 * - `refused`: the contract will refuse this message; the transaction fails and only the fee is spent.
 * - `danger`: money or control moves in a way that is hard to undo.
 * - `caution`: something to check before signing.
 * - `info`: context.
 */
export type WarningLevel = "refused" | "danger" | "caution" | "info";

export interface Warning {
  readonly level: WarningLevel;
  readonly code: string;
  readonly message: string;
}

export interface Fact {
  readonly label: string;
  readonly value: string;
}

/** A person's ME ID as the sheet shows it. */
export type MeIdView =
  | {
      readonly status: "active" | "inactive";
      readonly did: string;
      readonly kyc_level: KycLevel;
      readonly region: string;
      readonly tier: 0 | 1 | 2;
    }
  | { readonly status: "none" }
  | { readonly status: "unread"; readonly reason: string };

/** One address the message pays or names. */
export interface PersonLine {
  /** What this address is in plain words. */
  readonly role: string;
  readonly address: string;
  /** What this address receives in this message; `null` when it receives nothing now or the amount is not fixed yet. */
  readonly amount: Amount | null;
  /**
   * - `person`: an ordinary account, shown with its ME ID.
   * - `tab_contract`: one of Tab's contracts, which holds the money under its rules.
   * - `account`: an ordinary account that a contract's settings name, such as the fee address.
   * - `agent_key`: an agent or delegate key, which holds no ME ID.
   * - `module_account`: a module account the bank refuses to pay.
   * - `invalid`: not a valid `me1` address.
   */
  readonly holder: "person" | "tab_contract" | "account" | "agent_key" | "module_account" | "invalid";
  /** The live ME ID read; `null` for Tab contracts, keys, module accounts and invalid addresses. */
  readonly me_id: MeIdView | null;
  /** Whether this is the payer's first payment to this address; `null` when nothing is paid now or history is unknown. */
  readonly first_payment: boolean | null;
  readonly note: string | null;
}

export interface Network {
  readonly chain_id: string;
  readonly name: string;
}

export interface ExplainedMessage {
  readonly status: "explained";
  readonly contract: ExplainedKind;
  readonly contract_address: string;
  /** The message variant, for example `settle`. */
  readonly message: string;
  readonly network: Network;
  readonly sender: string;
  /** One plain-language sentence of what happens. */
  readonly sentence: string;
  readonly amounts: readonly { readonly label: string; readonly amount: Amount }[];
  /** Addresses that receive money in this message (or hold it for others). */
  readonly recipients: readonly PersonLine[];
  /** Other people and keys the message names: guardians, agents, approvers, operators. */
  readonly parties: readonly PersonLine[];
  readonly facts: readonly Fact[];
  readonly warnings: readonly Warning[];
  readonly fee: { readonly payer: string; readonly sponsored: boolean; readonly sentence: string };
  /** False when a chain read failed; the warnings say which. */
  readonly complete: boolean;
  readonly canonical: CanonicalExecute;
}

export type CannotExplainCode =
  | "UNKNOWN_NETWORK"
  | "UNKNOWN_CONTRACT"
  | "UNKNOWN_MESSAGE"
  | "MALFORMED_MESSAGE"
  | "NOT_CANONICAL"
  | "BAD_SENDER"
  | "EXPLAINER_FAILED";

export const CANNOT_EXPLAIN_SENTENCE = "Tab cannot explain this message. Do not sign it blindly.";

export interface CannotExplain {
  readonly status: "cannot_explain";
  readonly code: CannotExplainCode;
  readonly reason: string;
  readonly sentence: typeof CANNOT_EXPLAIN_SENTENCE;
  /** The message hash when the message could be written canonically, else `null`. */
  readonly message_hash: string | null;
}

export type Explanation = ExplainedMessage | CannotExplain;

/** What every per-message explainer receives. */
export interface ExplainScope {
  readonly sender: string;
  readonly funds: readonly Coin[];
  readonly contractAddress: string;
  /** The chain id the message is signed for. */
  readonly chainId: string;
  /** Block time in seconds, when the host knows it; time checks are skipped without it. */
  readonly now: number | undefined;
  readonly queries: TabQueries;
  /** The published trees of Merkle-mode rounds, when the host can read them. */
  readonly trees?: RoundTreeReader | undefined;
}

/** `text` ending in exactly one full stop. */
const sentenceEnd = (text: string): string => `${text.replace(/[.\s]+$/, "")}.`;

/** The parts of an explanation a per-message explainer writes. */
export class Draft {
  sentence = "";
  readonly amounts: { label: string; amount: Amount }[] = [];
  readonly recipients: PersonLine[] = [];
  readonly parties: PersonLine[] = [];
  readonly facts: Fact[] = [];
  readonly warnings: Warning[] = [];
  complete = true;
  private readonly meIds = new Map<string, Promise<Result<MeIdLookup>>>();

  readonly scope: ExplainScope;
  private readonly meIdReader: MeIdReader;
  private readonly payments: PaymentHistoryReader | undefined;

  constructor(scope: ExplainScope, meIdReader: MeIdReader, payments: PaymentHistoryReader | undefined) {
    this.scope = scope;
    this.meIdReader = meIdReader;
    this.payments = payments;
  }

  /** Whether a deadline or expiry check was skipped for want of the block time. */
  timeUnchecked = false;

  /**
   * The block time for a deadline or expiry check. When the host could not
   * give one, the check is skipped and the explanation says so.
   */
  now(): number | undefined {
    if (this.scope.now === undefined) this.timeUnchecked = true;
    return this.scope.now;
  }

  get queries(): TabQueries {
    return this.scope.queries;
  }

  /** Records an amount under `label` and returns it. */
  amount(label: string, denom: string, base: bigint): Amount {
    const amount = amountOf(denom, base);
    this.amounts.push({ label, amount });
    return amount;
  }

  fact(label: string, value: string): void {
    this.facts.push({ label, value });
  }

  warn(level: WarningLevel, code: string, message: string): void {
    this.warnings.push({ level, code, message });
  }

  /** The value of a read, or `undefined` after recording that `what` could not be read. */
  async read<T>(what: string, pending: Promise<Result<T>>): Promise<T | undefined> {
    const result = await pending;
    if (result.ok) return result.value;
    this.complete = false;
    this.warn("caution", "READ_FAILED", `Could not read ${what}: ${sentenceEnd(result.error.message)} Check it before signing.`);
    return undefined;
  }

  /** The live ME ID of `address`, read once per explanation. */
  private meId(address: string): Promise<Result<MeIdLookup>> {
    let pending = this.meIds.get(address);
    if (pending === undefined) {
      pending = this.meIdReader.read(address);
      this.meIds.set(address, pending);
    }
    return pending;
  }

  /** The ME ID view of `address`, read live (once per explanation). */
  async meIdView(address: string): Promise<MeIdView> {
    const lookup = await this.meId(address);
    if (!lookup.ok) {
      this.complete = false;
      this.warn("caution", "ME_ID_UNREAD", `Could not read the ME ID of ${address}: ${sentenceEnd(lookup.error.message)}`);
      return { status: "unread", reason: lookup.error.message };
    }
    if (!lookup.value.found) return { status: "none" };
    const record = lookup.value.record;
    return {
      status: record.status,
      did: record.did,
      kyc_level: record.kyc_level,
      region: record.region,
      tier: tierOf(lookup.value),
    };
  }

  /**
   * A line for an ordinary address: validity, module-account check, live ME
   * ID and, when it receives money now, whether this is the payer's first
   * payment to it.
   */
  async person(
    address: string,
    role: string,
    options: { amount?: Amount | null; payer?: string | null; note?: string | null } = {},
  ): Promise<PersonLine> {
    const amount = options.amount ?? null;
    const note = options.note ?? null;
    if (!isMeAddress(address)) {
      return { role, address, amount, holder: "invalid", me_id: null, first_payment: null, note };
    }
    const module = blockedModuleAccount(address);
    if (module !== undefined) {
      return {
        role,
        address,
        amount,
        holder: "module_account",
        me_id: null,
        first_payment: null,
        note: `The ${module} module account; the bank refuses to pay it.`,
      };
    }
    const [meId, firstPayment] = await Promise.all([this.meIdView(address), this.firstPayment(options.payer ?? null, address, amount)]);
    return { role, address, amount, holder: "person", me_id: meId, first_payment: firstPayment, note };
  }

  private async firstPayment(payer: string | null, to: string, amount: Amount | null): Promise<boolean | null> {
    if (payer === null || amount === null || amount.base === "0" || this.payments === undefined) return null;
    const paid = await this.payments.paidBefore(payer, to);
    return paid.ok ? !paid.value : null;
  }

  /** A line for one of Tab's own contracts holding money under its rules. */
  tabContract(address: string, role: string, amount: Amount | null, note: string | null): PersonLine {
    return { role, address, amount, holder: "tab_contract", me_id: null, first_payment: null, note };
  }

  /**
   * A line for an address a contract's own settings name, such as where the
   * protocol fee goes: a contract when the address is one (32 bytes), else an
   * ordinary account, and the line says which.
   */
  configured(address: string, role: string, amount: Amount | null, note: string | null): PersonLine {
    const contract = fromBech32(address)?.bytes.length === 32;
    return { role, address, amount, holder: contract ? "tab_contract" : "account", me_id: null, first_payment: null, note };
  }

  /** Adds recipient lines in the order given, however their reads finish. */
  async addRecipients(lines: readonly (PersonLine | Promise<PersonLine>)[]): Promise<PersonLine[]> {
    const done = await Promise.all(lines);
    this.recipients.push(...done);
    return done;
  }

  /** Adds party lines in the order given, however their reads finish. */
  async addParties(lines: readonly (PersonLine | Promise<PersonLine>)[]): Promise<PersonLine[]> {
    const done = await Promise.all(lines);
    this.parties.push(...done);
    return done;
  }

  /** A party line for `address` (no money moves to it in this message). */
  party(address: string, role: string, note: string | null = null): Promise<PersonLine> {
    return this.person(address, role, { note });
  }
}

/** How many ME ID reads one explanation keeps in flight. */
export const ME_ID_READS_IN_FLIGHT = 8;

/** Wraps a reader so at most `limit` reads run at once. */
export function limitReads(reader: MeIdReader, limit: number = ME_ID_READS_IN_FLIGHT): MeIdReader {
  let active = 0;
  const waiting: (() => void)[] = [];
  const release = (): void => {
    active -= 1;
    waiting.shift()?.();
  };
  return {
    async read(address) {
      if (active >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
      active += 1;
      try {
        return await reader.read(address);
      } finally {
        release();
      }
    },
  };
}

const LEVEL_ORDER: Record<WarningLevel, number> = { refused: 0, danger: 1, caution: 2, info: 3 };

/**
 * Warnings without repeats, in a fixed order (level, then code, then text), so
 * concurrent reads never reorder the sheet.
 */
export const orderedWarnings = (warnings: readonly Warning[]): Warning[] =>
  [...new Map(warnings.map((warning) => [`${warning.level}\n${warning.code}\n${warning.message}`, warning])).values()].sort(
    (a, b) =>
      LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level] ||
      (a.code < b.code ? -1 : a.code > b.code ? 1 : 0) ||
      (a.message < b.message ? -1 : a.message > b.message ? 1 : 0),
  );
