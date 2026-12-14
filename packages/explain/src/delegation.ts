/**
 * Delegated settlement, explained before it is signed: the three authz
 * messages a person or their delegate signs.
 *
 * - `grant` (`MsgGrant` with wasm's `ContractExecutionAuthorization`): the
 *   person lets a delegate settle on tab-book from the person's balance, with
 *   a key filter (`settle_own`, `settle_batch_own`, which tab-book refuses for
 *   any tab but the person's own), a budget and an expiry.
 * - `revoke` (`MsgRevoke` for contract executions): the person ends it.
 * - `exec` (`MsgExec` of a tab-book `settle_own` or `settle_batch_own`): the
 *   delegate settles as the person. The settlement itself is explained by tab-book's
 *   own explainer, as the book will see it (the person as the sender), and the
 *   grant is checked the way wasmd 0.43 checks it.
 *
 * These are not tab-book messages, so they have their own entry point and
 * their own golden cases. Grants are read through an injected
 * {@link DelegationReader}; this package reads nothing itself.
 */

import { isMeAddress, networkFor, type Result } from "@tabai/shared";

import { blockedModuleAccount } from "./accounts.js";
import { amountOf, symbolOf, timeText, type Amount } from "./amounts.js";
import type { Coin } from "./canonical.js";
import { didText, keyLine } from "./checks.js";
import { explain, type ExplainHost } from "./explain.js";
import {
  CANNOT_EXPLAIN_SENTENCE,
  Draft,
  limitReads,
  orderedWarnings,
  type CannotExplain,
  type CannotExplainCode,
  type ExplainedMessage,
  type Fact,
  type PersonLine,
  type Warning,
} from "./explanation.js";
import { TabQueries } from "./queries.js";

/** The keys a settlement grant may let through: both pay only the granter's own tabs. */
export const DELEGATED_SETTLE_KEYS = ["settle_own", "settle_batch_own"] as const;

/** The roles of the delegate's line on a grant and a revoke sheet; a host words a key in these roles as a delegate. */
export const DELEGATE_ROLES = { grant: "Delegate who may settle for you", revoke: "Delegate whose permission ends" } as const;

/** The message type every contract execution authorization covers. */
export const CONTRACT_EXECUTION = "/cosmwasm.wasm.v1.MsgExecuteContract";

/** One contract grant of an authorization in force, as the host reads it from the chain. */
export interface DelegatedContractGrant {
  readonly contract: string;
  readonly limit:
    | { readonly kind: "max_funds"; readonly amounts: readonly Coin[] }
    | { readonly kind: "combined"; readonly amounts: readonly Coin[]; readonly calls_remaining: string }
    | { readonly kind: "max_calls"; readonly calls_remaining: string }
    | { readonly kind: "unknown" };
  readonly filter: { readonly kind: "keys"; readonly keys: readonly string[] } | { readonly kind: "allow_all" } | { readonly kind: "other" };
}

/** The contract execution authorization a granter gives a grantee. */
export interface DelegatedGrant {
  /** Unix seconds; `null` for none. */
  readonly expiration: number | null;
  readonly grants: readonly DelegatedContractGrant[];
}

/** Reads the authorization in force for a pair, or `null` when there is none. */
export interface DelegationReader {
  grant(granter: string, grantee: string): Promise<Result<DelegatedGrant | null>>;
}

/** A delegated-settlement message about to be signed. */
export type DelegationToSign =
  | {
      readonly type: "grant";
      readonly chain_id: string;
      /** The person granting (the signer). */
      readonly sender: string;
      readonly grantee: string;
      /** The contract the grant names. */
      readonly contract: string;
      readonly keys: readonly string[];
      /** The budget. */
      readonly max_funds: readonly Coin[];
      /** A call count as well, or `null`. */
      readonly max_calls: number | null;
      /** Unix seconds. */
      readonly expiration: number;
    }
  | { readonly type: "revoke"; readonly chain_id: string; readonly sender: string; readonly grantee: string }
  | {
      readonly type: "exec";
      readonly chain_id: string;
      /** The delegate (the signer). */
      readonly sender: string;
      /** The person whose authority and funds the inner message uses. */
      readonly granter: string;
      readonly contract: string;
      readonly msg: unknown;
      readonly funds: readonly Coin[];
    };

export interface DelegationHost extends ExplainHost {
  readonly delegation: DelegationReader;
}

export interface ExplainedDelegation {
  readonly status: "explained";
  readonly message: "grant" | "revoke" | "exec";
  /** The authz message type signed. */
  readonly type_url: string;
  readonly network: { readonly chain_id: string; readonly name: string };
  readonly sender: string;
  readonly sentence: string;
  readonly amounts: readonly { readonly label: string; readonly amount: Amount }[];
  readonly recipients: readonly PersonLine[];
  readonly parties: readonly PersonLine[];
  readonly facts: readonly Fact[];
  readonly warnings: readonly Warning[];
  readonly fee: { readonly payer: string; readonly sponsored: false; readonly sentence: string };
  readonly complete: boolean;
  /** For `exec`: tab-book's explanation of the settlement, as the book will see it. */
  readonly inner: ExplainedMessage | null;
}

export type DelegationExplanation = ExplainedDelegation | CannotExplain;

const TYPE_URL = { grant: "/cosmos.authz.v1beta1.MsgGrant", revoke: "/cosmos.authz.v1beta1.MsgRevoke", exec: "/cosmos.authz.v1beta1.MsgExec" } as const;

const cannot = (code: CannotExplainCode, reason: string): CannotExplain => ({
  status: "cannot_explain",
  code,
  reason,
  sentence: CANNOT_EXPLAIN_SENTENCE,
  message_hash: null,
});

const big = (value: string): bigint => BigInt(value);
const amountsText = (coins: readonly Coin[]): string => coins.map((coin) => amountOf(coin.denom, big(coin.amount)).display).join(" and ");

/** What is left of `grant` on `contract` for a call with key `key` and `funds`, judged like wasmd 0.43. */
function judge(
  grant: DelegatedGrant | null,
  contract: string,
  key: string,
  funds: readonly Coin[],
  now: number | undefined,
): { readonly refusal: { code: string; message: string } | null; readonly left: readonly Coin[]; readonly calls: string | null } {
  const refuse = (code: string, message: string) => ({ refusal: { code, message }, left: [], calls: null });
  if (grant === null) return refuse("NO_GRANT", "There is no settlement grant from this person to you in force (never granted, revoked, or used up). The chain will refuse it.");
  if (grant.expiration !== null && now !== undefined && grant.expiration <= now) {
    return refuse("GRANT_EXPIRED", `The grant expired at ${timeText(grant.expiration)}. The chain will refuse it.`);
  }
  const entry = grant.grants.find((candidate) => candidate.contract === contract);
  if (entry === undefined) return refuse("GRANT_OTHER_CONTRACT", "The grant does not cover this contract. The chain will refuse it.");
  const filter = entry.filter;
  if (filter.kind === "other" || (filter.kind === "keys" && !filter.keys.includes(key))) {
    return refuse("NOT_ALLOWED_BY_GRANT", `The grant does not let ${key} through. The chain will refuse it.`);
  }
  const limit = entry.limit;
  if (limit.kind === "unknown") return refuse("GRANT_LIMIT_UNKNOWN", "The grant's limit is not one Tab reads, so whether the chain accepts this is unknown.");
  if (limit.kind === "max_calls") {
    if (funds.length > 0) return refuse("ABOVE_BUDGET", "The grant counts calls but allows no funds, and this call carries funds. The chain will refuse it.");
    return { refusal: big(limit.calls_remaining) === 0n ? { code: "NO_CALLS_LEFT", message: "The grant has no calls left. The chain will refuse it." } : null, left: [], calls: limit.calls_remaining };
  }
  const calls = limit.kind === "combined" ? limit.calls_remaining : null;
  if (calls !== null && big(calls) === 0n) return refuse("NO_CALLS_LEFT", "The grant has no calls left. The chain will refuse it.");
  for (const coin of funds) {
    const left = limit.amounts.find((candidate) => candidate.denom === coin.denom);
    if (left === undefined || big(left.amount) < big(coin.amount)) {
      const leftText = left === undefined ? `nothing in ${symbolOf(coin.denom)}` : amountOf(left.denom, big(left.amount)).display;
      return {
        refusal: { code: "ABOVE_BUDGET", message: `This pays ${amountOf(coin.denom, big(coin.amount)).display} but the grant has ${leftText} left. The chain will refuse it.` },
        left: limit.amounts,
        calls,
      };
    }
  }
  return { refusal: null, left: limit.amounts, calls };
}

function grantText(grant: DelegatedGrant): string {
  const entry = grant.grants[0];
  const budget = entry === undefined || entry.limit.kind === "unknown" || entry.limit.kind === "max_calls" ? "no readable budget" : `${amountsText(entry.limit.amounts)} left`;
  return `${budget}, ${grant.expiration === null ? "no expiry" : `until ${timeText(grant.expiration)}`}`;
}

/** Explains a delegated-settlement message. Never throws. */
export async function explainDelegation(input: DelegationToSign, host: DelegationHost): Promise<DelegationExplanation> {
  const network = networkFor(input.chain_id);
  if (network === undefined) return cannot("UNKNOWN_NETWORK", `${input.chain_id} is not an ME Network Tab runs on`);
  if (!isMeAddress(input.sender)) return cannot("BAD_SENDER", `the sender ${input.sender} is not a valid me1 address`);
  const book = host.deployment["tab-book"];
  if (book === undefined) return cannot("UNKNOWN_CONTRACT", `no tab-book address is known on ${network.name}`);

  const d = new Draft(
    { sender: input.sender, funds: [], contractAddress: book, chainId: input.chain_id, now: host.now, queries: new TabQueries(host.chain, host.deployment) },
    limitReads(host.meId),
    host.payments,
  );
  let inner: ExplainedMessage | null = null;
  // A delegate is often a key (a keeper, a spare key) and needs no ME ID: shown as a key then, not as a refusal.
  const delegateLine = async (address: string, role: string, note: string | null): Promise<PersonLine> => {
    const line = await d.party(address, role, note);
    return line.holder === "person" && line.me_id?.status === "none" ? keyLine(address, role, note) : line;
  };

  try {
    if (input.type === "grant") {
      if (input.contract !== book) return cannot("UNKNOWN_CONTRACT", `${input.contract} is not Tab's tab-book on ${network.name} (that is ${book})`);
      if (input.keys.length === 0 || input.keys.some((key) => !(DELEGATED_SETTLE_KEYS as readonly string[]).includes(key))) {
        return cannot("UNKNOWN_MESSAGE", "Tab explains only grants that let through settle_own and settle_batch_own, nothing else");
      }
      if (input.max_funds.length === 0) return cannot("MALFORMED_MESSAGE", "a settlement grant without a budget would let the delegate spend without limit");
      if (!isMeAddress(input.grantee)) d.warn("refused", "BAD_GRANTEE", `${input.grantee} is not a valid me1 address. The chain will refuse it.`);
      if (input.grantee === input.sender) d.warn("refused", "GRANTEE_IS_GRANTER", "You cannot grant yourself. The chain will refuse it.");
      const now = d.now();
      if (now !== undefined && input.expiration <= now) d.warn("refused", "EXPIRY_PAST", `The expiry ${timeText(input.expiration)} has passed. The chain will refuse it.`);
      const budget = input.max_funds.map((coin) => d.amount("Most the delegate can spend from your balance", coin.denom, big(coin.amount)));
      for (const coin of input.max_funds) {
        if (!network.assets.some((asset) => asset.denom === coin.denom)) {
          d.warn("caution", "DENOM_NOT_ON_NETWORK", `The budget names ${symbolOf(coin.denom)}, which Tab does not settle in on ${network.name}.`);
        }
      }
      const [existing, owner] = await Promise.all([
        d.read("the grant in force", host.delegation.grant(input.sender, input.grantee)),
        d.read("your owner record", d.queries.ownerByAddressOrNone(input.sender)),
      ]);
      if (existing !== undefined && existing !== null) {
        d.warn("caution", "REPLACES_GRANT", `This replaces the grant you already gave this address (${grantText(existing)}); the chain keeps one per delegate.`);
      }
      if (owner === null) d.warn("info", "NOT_AN_OWNER", "This address is not a registered owner on tab-book, so it has no tabs of its own to settle yet.");
      if (isMeAddress(input.grantee) && input.grantee !== input.sender) {
        if (blockedModuleAccount(input.grantee) !== undefined) d.warn("caution", "GRANTEE_MODULE", "The delegate is a module account, which cannot sign a transaction.");
        await d.addParties([delegateLine(input.grantee, DELEGATE_ROLES.grant, "Pays its own network fees; it never holds your key.")]);
      }
      const keys = input.keys.join(" and ");
      d.fact("Contract", `Tab's tab-book on ${network.name}: ${book}`);
      d.fact("Messages it lets through", `${keys} only; anything else is refused by the chain`);
      d.fact("Whose tabs", "Only yours: tab-book refuses these messages for any tab that is not your own ME ID's");
      d.fact("Budget", `${budget.map((amount) => amount.display).join(" and ")} in total, reduced by every settlement and gone once spent`);
      if (input.max_calls !== null) d.fact("Calls", `at most ${input.max_calls}`);
      d.fact("Expires", timeText(input.expiration));
      d.fact("Undo", "Revoke it at any time; a revoke takes effect in the next block.");
      d.sentence = `You let ${input.grantee} settle tabs on tab-book from your balance with ${keys}, up to ${budget.map((amount) => amount.display).join(" and ")} in total, until ${timeText(input.expiration)}.`;
    } else if (input.type === "revoke") {
      if (!isMeAddress(input.grantee)) return cannot("MALFORMED_MESSAGE", `${input.grantee} is not a valid me1 address`);
      const existing = await d.read("the grant in force", host.delegation.grant(input.sender, input.grantee));
      if (existing === null) d.warn("refused", "NO_GRANT", "You have given this address no contract grant to revoke. The chain will refuse it.");
      else if (existing !== undefined) d.fact("Grant ended", grantText(existing));
      await d.addParties([delegateLine(input.grantee, DELEGATE_ROLES.revoke, null)]);
      d.fact("Message type", `${CONTRACT_EXECUTION} (every contract grant you gave this address)`);
      d.sentence = `You end ${input.grantee}'s permission to settle tabs from your balance. No money moves.`;
    } else {
      if (input.contract !== book) return cannot("UNKNOWN_CONTRACT", `${input.contract} is not Tab's tab-book on ${network.name} (that is ${book})`);
      if (!isMeAddress(input.granter)) return cannot("MALFORMED_MESSAGE", `${input.granter} is not a valid me1 address`);
      if (input.granter === input.sender) return cannot("MALFORMED_MESSAGE", "a person settles their own tabs directly, not through a grant to themselves");
      const key = typeof input.msg === "object" && input.msg !== null ? Object.keys(input.msg)[0] : undefined;
      if (key === undefined || !(DELEGATED_SETTLE_KEYS as readonly string[]).includes(key)) {
        return cannot("UNKNOWN_MESSAGE", `Tab explains a delegate's settle_own and settle_batch_own only, not \`${String(key)}\``);
      }
      const explained = await explain(
        { chain_id: input.chain_id, contract: input.contract, kind: "tab-book", sender: input.granter, msg: input.msg, funds: input.funds, fee_granter: null },
        host,
      );
      if (explained.status === "cannot_explain") return explained;
      inner = explained;
      const [grant, owner] = await Promise.all([
        d.read("the grant in force", host.delegation.grant(input.granter, input.sender)),
        d.read("the owner record of the person", d.queries.ownerByAddressOrNone(input.granter)),
      ]);
      if (grant !== undefined) {
        const judged = judge(grant, input.contract, key, input.funds, d.now());
        if (judged.refusal !== null) d.warn("refused", judged.refusal.code, judged.refusal.message);
        else {
          // A grant that counts calls and allows no funds has no amounts to list.
          const budget = judged.left.length === 0 ? "no funds" : amountsText(judged.left);
          d.fact("Grant left before this", `${budget}${judged.calls === null ? "" : `, ${judged.calls} calls`}${grant?.expiration == null ? "" : `, until ${timeText(grant.expiration)}`}`);
        }
      }
      // tab-book's own explainer above already refuses a tab that is not the person's (NOT_OWN_TAB).
      if (owner === null) {
        d.warn("refused", "GRANTER_NOT_OWNER", `${input.granter} is not a registered owner, so they have no tabs of their own to settle. The contract will refuse it.`);
      }
      for (const warning of explained.warnings) d.warn(warning.level, warning.code, warning.message);
      // The book's "You pay" is the person here: the coins leave their balance, not the delegate's.
      d.amounts.push(...explained.amounts.map((line) => (line.label === "You pay" ? { ...line, label: "The person pays, from their balance" } : line)));
      d.recipients.push(...explained.recipients);
      d.parties.push(...explained.parties);
      await d.addParties([d.party(input.granter, "Person who pays, through their grant to you", null)]);
      for (const fact of explained.facts) d.fact(fact.label, fact.value);
      if (!explained.complete) d.complete = false;
      d.sentence = `As the delegate of ${input.granter}, you settle with their funds: ${explained.sentence.replace(/^You pay\b/, "they pay").replace(/\bOnly your own (tabs?)\b/, "Only their own $1")}`;
    }
  } catch (cause) {
    return cannot("EXPLAINER_FAILED", `explaining the ${input.type} failed (${cause instanceof Error ? cause.message : String(cause)})`);
  }

  if (d.timeUnchecked) {
    d.complete = false;
    d.warn("caution", "TIME_UNCHECKED", "The chain's current time could not be read, so expiries were not checked. Check them before signing.");
  }
  return {
    status: "explained",
    message: input.type,
    type_url: TYPE_URL[input.type],
    network: { chain_id: network.chainId, name: network.name },
    sender: input.sender,
    sentence: d.sentence,
    amounts: d.amounts,
    recipients: d.recipients,
    parties: d.parties,
    facts: d.facts,
    warnings: orderedWarnings(d.warnings),
    fee: {
      payer: input.sender,
      sponsored: false,
      sentence: input.type === "exec" ? "You, the delegate, pay the network fee in MEC; the settlement itself comes from the person's balance." : "You pay the network fee in MEC from this address.",
    },
    complete: d.complete,
    inner,
  };
}
