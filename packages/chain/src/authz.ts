/**
 * Delegated settlement: a person lets another address (their own spare key, a
 * keeper, a service they trust) settle tabs with the person's own funds,
 * without ever holding the person's key.
 *
 * It is the chain's authz module with wasm's `ContractExecutionAuthorization`,
 * so no Tab contract is involved in the permission itself:
 *
 * - the grant (`MsgGrant`, signed by the person) names exactly one contract,
 *   tab-book; an `AcceptedMessageKeysFilter` that lets through only messages
 *   whose top-level key is `settle_own` or `settle_batch_own`, which tab-book
 *   refuses for any tab but the sender's own; a `MaxFundsLimit` (or a
 *   `CombinedLimit` with a number of calls) that is a running budget, reduced
 *   by the funds of every accepted call and deleted when it reaches zero; and
 *   an expiry;
 * - the delegate sends `MsgExec` wrapping a `MsgExecuteContract` whose sender
 *   is the person: tab-book sees the person as the payer, the coins leave the
 *   person's balance, and the delegate pays only the network fee;
 * - `MsgRevoke` for `/cosmwasm.wasm.v1.MsgExecuteContract` ends it.
 *
 * The chain keeps one authorization per (granter, grantee, message type), so a
 * new grant to the same delegate replaces the old one, and the revoke removes
 * it whole.
 *
 * The filter cannot say whose tab, but the messages can: under `MsgExec` the
 * sender is the granter, and `settle_own` and `settle_batch_own` pay only the
 * sender's own tabs, so a delegate can spend the budget on the granter's tabs
 * and no one else's. A grant that lets plain `settle` or `settle_batch`
 * through (as Tab built them before tab-book 0.5.0) lets a delegate pay
 * anyone's tabs: Tab reads such a grant as legacy and asks for a new one.
 *
 * Checked live on ME testnet and read-only on mainnet (both app v2.0.20):
 * both run wasmd 0.43.0 on Cosmos SDK 0.47.13, and both nodes decode a
 * `MsgGrant` carrying these types.
 */

import type { EncodeObject, Registry } from "@cosmjs/proto-signing";
import { MsgExec, MsgGrant, MsgRevoke } from "cosmjs-types/cosmos/authz/v1beta1/tx";
import { isMeAddress, ok, type Result } from "@tabai/shared";

import { CHAIN_ERROR, chainFail, invalidInput } from "./errors.js";
import type { MeChainClient } from "./client.js";
import { restGet } from "./rest.js";
import { normaliseFunds, type CoinInput } from "./tx/raw.js";
import { executeMessage, type MeSigningClient, type SendOptions, type TxOutcome } from "./tx/signing-client.js";

/** The message type a contract execution authorization covers; also what `MsgRevoke` names. */
export const CONTRACT_EXECUTION_TYPE_URL = "/cosmwasm.wasm.v1.MsgExecuteContract";

export const AUTHZ_TYPE_URL = {
  grant: "/cosmos.authz.v1beta1.MsgGrant",
  revoke: "/cosmos.authz.v1beta1.MsgRevoke",
  exec: "/cosmos.authz.v1beta1.MsgExec",
  contractExecution: "/cosmwasm.wasm.v1.ContractExecutionAuthorization",
  maxCalls: "/cosmwasm.wasm.v1.MaxCallsLimit",
  maxFunds: "/cosmwasm.wasm.v1.MaxFundsLimit",
  combined: "/cosmwasm.wasm.v1.CombinedLimit",
  acceptedKeys: "/cosmwasm.wasm.v1.AcceptedMessageKeysFilter",
  acceptedMessages: "/cosmwasm.wasm.v1.AcceptedMessagesFilter",
  allowAll: "/cosmwasm.wasm.v1.AllowAllMessagesFilter",
} as const;

/** The only tab-book messages a settlement grant lets through: both pay the granter's own tabs only. */
export const SETTLE_MESSAGE_KEYS = ["settle_own", "settle_batch_own"] as const;
export type SettleMessageKey = (typeof SETTLE_MESSAGE_KEYS)[number];

/** Keys of a legacy settlement grant: they let a delegate pay anyone's tabs, so Tab never grants them and uses none. */
export const LEGACY_SETTLE_MESSAGE_KEYS = ["settle", "settle_batch"] as const;

/** Longest a settlement grant may run: one year. A grant without an expiry is never built. */
export const MAX_SETTLE_GRANT_SECS = 365 * 86_400;

/** What a settlement grant allows. */
export interface SettleGrantTerms {
  /** The tab-book contract; the grant covers no other. */
  readonly book: string;
  /** The budget: the most the delegate may spend from the granter's balance in total, per denom. */
  readonly maxFunds: readonly CoinInput[];
  /** At most this many calls as well (a `CombinedLimit`); omit for a budget alone (`MaxFundsLimit`). */
  readonly maxCalls?: bigint | number;
  readonly expiration: Date;
  /** Which of `settle_own` and `settle_batch_own`; default both. */
  readonly keys?: readonly SettleMessageKey[];
}

/** A coin as read from the chain. */
export interface ChainCoin {
  readonly denom: string;
  readonly amount: bigint;
}

/** The limit of one contract grant, as read from the chain. */
export type GrantLimit =
  | { readonly kind: "max_funds"; readonly amounts: readonly ChainCoin[] }
  | { readonly kind: "max_calls"; readonly remaining: bigint }
  | { readonly kind: "combined"; readonly callsRemaining: bigint; readonly amounts: readonly ChainCoin[] }
  | { readonly kind: "unknown"; readonly typeUrl: string };

/** The filter of one contract grant, as read from the chain. */
export type GrantFilter =
  | { readonly kind: "keys"; readonly keys: readonly string[] }
  | { readonly kind: "messages"; readonly count: number }
  | { readonly kind: "allow_all" }
  | { readonly kind: "unknown"; readonly typeUrl: string };

export interface ContractGrantView {
  readonly contract: string;
  readonly limit: GrantLimit;
  readonly filter: GrantFilter;
}

/** One authorization over contract executions, as read from the chain. */
export interface ContractExecutionGrant {
  readonly granter: string;
  readonly grantee: string;
  /** `null` for an authorization that never expires (Tab never grants one). */
  readonly expiration: Date | null;
  readonly grants: readonly ContractGrantView[];
}

function toTimestamp(date: Date): { seconds: bigint; nanos: number } {
  const ms = date.getTime();
  return { seconds: BigInt(Math.floor(ms / 1000)), nanos: (ms % 1000) * 1_000_000 };
}

/**
 * The `MsgGrant` of a settlement grant from `granter` to `grantee`. `now` is
 * the time the expiry is checked against (the chain refuses an expiry in the
 * past; Tab also refuses one more than a year out).
 */
export function settleGrantMessage(
  registry: Registry,
  granter: string,
  grantee: string,
  terms: SettleGrantTerms,
  now: Date = new Date(),
): Result<EncodeObject> {
  if (!isMeAddress(granter) || !isMeAddress(grantee)) return invalidInput("granter and grantee must be me1 addresses");
  if (granter === grantee) return invalidInput("an address cannot grant itself; the delegate must be another address");
  if (!isMeAddress(terms.book)) return invalidInput(`${terms.book} is not a me1 contract address`);
  const funds = normaliseFunds(terms.maxFunds);
  if (!funds.ok) return funds;
  if (funds.value.length === 0) return invalidInput("a settlement grant needs a budget of at least one coin");
  const expiry = terms.expiration.getTime();
  if (Number.isNaN(expiry)) return invalidInput("the expiry is not a valid date");
  if (expiry <= now.getTime()) return invalidInput("the expiry must be in the future");
  if (expiry > now.getTime() + MAX_SETTLE_GRANT_SECS * 1000) return invalidInput("a settlement grant may run at most one year");
  const keys = [...(terms.keys ?? SETTLE_MESSAGE_KEYS)];
  if (keys.length === 0 || keys.some((key) => !SETTLE_MESSAGE_KEYS.includes(key)) || new Set(keys).size !== keys.length) {
    return invalidInput("a settlement grant allows settle_own, settle_batch_own or both, each once");
  }
  let limit;
  if (terms.maxCalls === undefined) {
    limit = registry.encodeAsAny({ typeUrl: AUTHZ_TYPE_URL.maxFunds, value: { amounts: funds.value } });
  } else {
    const calls = BigInt(terms.maxCalls);
    if (calls <= 0n || calls > 1_000_000n) return invalidInput("the number of calls must be between 1 and 1,000,000");
    limit = registry.encodeAsAny({ typeUrl: AUTHZ_TYPE_URL.combined, value: { callsRemaining: calls, amounts: funds.value } });
  }
  const filter = registry.encodeAsAny({ typeUrl: AUTHZ_TYPE_URL.acceptedKeys, value: { keys } });
  const authorization = registry.encodeAsAny({
    typeUrl: AUTHZ_TYPE_URL.contractExecution,
    value: { grants: [{ contract: terms.book, limit, filter }] },
  });
  return ok({
    typeUrl: AUTHZ_TYPE_URL.grant,
    value: MsgGrant.fromPartial({ granter, grantee, grant: { authorization, expiration: toTimestamp(terms.expiration) } }),
  });
}

/** The `MsgRevoke` that ends every contract execution authorization `granter` gave `grantee`. */
export function revokeSettleGrantMessage(granter: string, grantee: string): Result<EncodeObject> {
  if (!isMeAddress(granter) || !isMeAddress(grantee)) return invalidInput("granter and grantee must be me1 addresses");
  return ok({ typeUrl: AUTHZ_TYPE_URL.revoke, value: MsgRevoke.fromPartial({ granter, grantee, msgTypeUrl: CONTRACT_EXECUTION_TYPE_URL }) });
}

/** A `MsgExec` in which `grantee` sends `inner` on the granters' authority. */
export function execMessage(registry: Registry, grantee: string, inner: readonly EncodeObject[]): Result<EncodeObject> {
  if (!isMeAddress(grantee)) return invalidInput("the grantee must be a me1 address");
  if (inner.length === 0) return invalidInput("MsgExec needs at least one message");
  let msgs;
  try {
    msgs = inner.map((message) => registry.encodeAsAny(message));
  } catch (error) {
    return invalidInput(`a message could not be encoded: ${error instanceof Error ? error.message : String(error)}`);
  }
  return ok({ typeUrl: AUTHZ_TYPE_URL.exec, value: MsgExec.fromPartial({ grantee, msgs }) });
}

/** A `MsgExec` in which `grantee` sends one tab-book message as `owner`, with `funds` from `owner`. */
export function execContractAs(
  registry: Registry,
  grantee: string,
  owner: string,
  contract: string,
  msg: unknown,
  funds: readonly CoinInput[],
): Result<EncodeObject> {
  if (!isMeAddress(owner) || !isMeAddress(contract)) return invalidInput("the owner and the contract must be me1 addresses");
  if (owner === grantee) return invalidInput("a delegate settles for someone else; the owner signs their own settlements directly");
  const coins = normaliseFunds(funds);
  if (!coins.ok) return coins;
  return execMessage(registry, grantee, [executeMessage(owner, contract, msg, coins.value)]);
}

// ---------------------------------------------------------------- reads

interface RestCoin {
  readonly denom?: string;
  readonly amount?: string;
}
interface RestTyped {
  readonly "@type"?: string;
  readonly [key: string]: unknown;
}
interface RestGrant {
  readonly granter?: string;
  readonly grantee?: string;
  readonly authorization?: RestTyped;
  readonly expiration?: string | null;
}

function coinsOf(raw: unknown): readonly ChainCoin[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const out: ChainCoin[] = [];
  for (const coin of raw as RestCoin[]) {
    if (typeof coin?.denom !== "string" || typeof coin.amount !== "string" || !/^[0-9]+$/.test(coin.amount)) return undefined;
    out.push({ denom: coin.denom, amount: BigInt(coin.amount) });
  }
  return out;
}

function limitOf(raw: RestTyped | undefined): GrantLimit | undefined {
  const type = raw?.["@type"];
  if (raw === undefined || typeof type !== "string") return undefined;
  if (type === AUTHZ_TYPE_URL.maxFunds) {
    const amounts = coinsOf(raw["amounts"]);
    return amounts === undefined ? undefined : { kind: "max_funds", amounts };
  }
  if (type === AUTHZ_TYPE_URL.maxCalls) {
    const remaining = raw["remaining"];
    return typeof remaining === "string" && /^[0-9]+$/.test(remaining) ? { kind: "max_calls", remaining: BigInt(remaining) } : undefined;
  }
  if (type === AUTHZ_TYPE_URL.combined) {
    const calls = raw["calls_remaining"];
    const amounts = coinsOf(raw["amounts"]);
    if (typeof calls !== "string" || !/^[0-9]+$/.test(calls) || amounts === undefined) return undefined;
    return { kind: "combined", callsRemaining: BigInt(calls), amounts };
  }
  return { kind: "unknown", typeUrl: type };
}

function filterOf(raw: RestTyped | undefined): GrantFilter | undefined {
  const type = raw?.["@type"];
  if (raw === undefined || typeof type !== "string") return undefined;
  if (type === AUTHZ_TYPE_URL.acceptedKeys) {
    const keys = raw["keys"];
    return Array.isArray(keys) && keys.every((key) => typeof key === "string") ? { kind: "keys", keys: keys as string[] } : undefined;
  }
  if (type === AUTHZ_TYPE_URL.acceptedMessages) {
    const messages = raw["messages"];
    return { kind: "messages", count: Array.isArray(messages) ? messages.length : 0 };
  }
  if (type === AUTHZ_TYPE_URL.allowAll) return { kind: "allow_all" };
  return { kind: "unknown", typeUrl: type };
}

/** Reads one REST grant entry; `null` for an authorization that is not over contract executions. */
export function readContractExecutionGrant(raw: RestGrant, granter?: string, grantee?: string): Result<ContractExecutionGrant | null> {
  const authorization = raw.authorization;
  if (authorization?.["@type"] !== AUTHZ_TYPE_URL.contractExecution) return ok(null);
  const from = raw.granter ?? granter;
  const to = raw.grantee ?? grantee;
  if (typeof from !== "string" || typeof to !== "string") {
    return chainFail("UPSTREAM", CHAIN_ERROR.malformedResponse, "an authz grant with no granter or grantee");
  }
  const list = authorization["grants"];
  if (!Array.isArray(list)) return chainFail("UPSTREAM", CHAIN_ERROR.malformedResponse, "a contract execution authorization with no grants");
  const grants: ContractGrantView[] = [];
  for (const entry of list as { contract?: unknown; limit?: RestTyped; filter?: RestTyped }[]) {
    const limit = limitOf(entry.limit);
    const filter = filterOf(entry.filter);
    if (typeof entry.contract !== "string" || limit === undefined || filter === undefined) {
      return chainFail("UPSTREAM", CHAIN_ERROR.malformedResponse, "a contract grant could not be read");
    }
    grants.push({ contract: entry.contract, limit, filter });
  }
  const expiration = raw.expiration ? new Date(raw.expiration) : null;
  if (expiration !== null && Number.isNaN(expiration.getTime())) {
    return chainFail("UPSTREAM", CHAIN_ERROR.malformedResponse, "the authz grant expiration is not a date");
  }
  return ok({ granter: from, grantee: to, expiration, grants });
}

/**
 * Every contract execution authorization given by `granter` or to `grantee`
 * (one of them is required; with both, only that pair). Other authz grants
 * (sends, staking) are skipped. Pages through the chain's answer.
 */
export async function queryContractExecutionGrants(
  chain: Pick<MeChainClient, "config">,
  by: { readonly granter?: string; readonly grantee?: string },
): Promise<Result<readonly ContractExecutionGrant[]>> {
  const { granter, grantee } = by;
  if (granter === undefined && grantee === undefined) return invalidInput("name a granter, a grantee or both");
  if ((granter !== undefined && !isMeAddress(granter)) || (grantee !== undefined && !isMeAddress(grantee))) {
    return invalidInput("granter and grantee must be me1 addresses");
  }
  const base =
    granter !== undefined && grantee !== undefined
      ? `/cosmos/authz/v1beta1/grants?granter=${granter}&grantee=${grantee}&msg_type_url=${encodeURIComponent(CONTRACT_EXECUTION_TYPE_URL)}`
      : granter !== undefined
        ? `/cosmos/authz/v1beta1/grants/granter/${granter}?`
        : `/cosmos/authz/v1beta1/grants/grantee/${grantee}?`;
  const out: ContractExecutionGrant[] = [];
  let nextKey: string | null = null;
  for (let page = 0; page < 50; page += 1) {
    const sep = base.endsWith("?") ? "" : "&";
    const path = `${base}${sep}pagination.limit=100${nextKey === null ? "" : `&pagination.key=${encodeURIComponent(nextKey)}`}`;
    let answer;
    try {
      answer = await restGet(chain.config, path);
    } catch (error) {
      return chainFail("UPSTREAM", CHAIN_ERROR.readFailed, `reading authz grants failed: ${String(error)}`, { retryable: true });
    }
    const body = answer.body as { grants?: RestGrant[]; pagination?: { next_key?: string | null }; message?: string } | null;
    if (answer.status !== 200 || !Array.isArray(body?.grants)) {
      // A pair with no grant at all answers "authorization not found" (gRPC code 5 or 13).
      if (typeof body?.message === "string" && /authorization not found/.test(body.message)) return ok(out);
      return chainFail("UPSTREAM", CHAIN_ERROR.malformedResponse, `the authz grants read answered ${answer.status}`, { details: { status: answer.status } });
    }
    for (const raw of body.grants) {
      const read = readContractExecutionGrant(raw, granter, grantee);
      if (!read.ok) return read;
      if (read.value !== null) out.push(read.value);
    }
    nextKey = body.pagination?.next_key ?? null;
    if (nextKey === null || nextKey === "") return ok(out);
  }
  return chainFail("UPSTREAM", CHAIN_ERROR.malformedResponse, "the authz grants read did not end after 50 pages");
}

/** What is left of a settlement grant on one tab-book, in one denom. */
export interface SettleAllowance {
  /** Whether the grant covers this book with a filter that lets `settle_own` (or the key asked) through. */
  readonly covered: boolean;
  /** Base units of `denom` the delegate may still spend; 0 when none. */
  readonly remaining: bigint;
  /** Calls left, when the grant counts them. */
  readonly callsRemaining: bigint | null;
  readonly expiration: Date | null;
  /** Why it is not covered, in words, when it is not. */
  readonly reason: string | null;
}

/**
 * Whether `grant` would let a delegate send `key` to `book` with `funds` of
 * `denom`, the way wasmd 0.43 judges it: the contract must match, the funds
 * must fit within the remaining budget in every denom, a call count must not
 * be used up, and the message key must be in the filter. Expiry is the
 * caller's to compare against block time (`expiration`).
 */
export function settleAllowance(grant: ContractExecutionGrant | undefined, book: string, denom: string, key: SettleMessageKey = "settle_own"): SettleAllowance {
  const none = (reason: string): SettleAllowance => ({ covered: false, remaining: 0n, callsRemaining: null, expiration: grant?.expiration ?? null, reason });
  if (grant === undefined) return none("no grant");
  const entry = grant.grants.find((candidate) => candidate.contract === book);
  if (entry === undefined) return none("the grant does not cover this tab-book");
  const filter = entry.filter;
  if (filter.kind === "keys" ? !filter.keys.includes(key) : filter.kind !== "allow_all") {
    return none(
      isLegacySettleGrant(grant, book)
        ? "the grant lets settle or settle_batch through, which pay anyone's tabs; grant again for settle_own and settle_batch_own"
        : `the grant's filter does not let ${key} through`,
    );
  }
  const limit = entry.limit;
  if (limit.kind === "max_calls") return none("a call-count limit alone refuses any call that carries funds, and a settlement always does");
  if (limit.kind === "unknown") return none(`the grant's limit ${limit.typeUrl} is not one Tab reads`);
  const remaining = limit.amounts.find((coin) => coin.denom === denom)?.amount ?? 0n;
  const calls = limit.kind === "combined" ? limit.callsRemaining : null;
  if (remaining === 0n) return { covered: false, remaining, callsRemaining: calls, expiration: grant.expiration, reason: `no budget left in ${denom}` };
  if (calls !== null && calls === 0n) return { covered: false, remaining, callsRemaining: calls, expiration: grant.expiration, reason: "no calls left" };
  return { covered: true, remaining, callsRemaining: calls, expiration: grant.expiration, reason: null };
}

/**
 * Whether `grant` lets plain `settle` or `settle_batch` through to `book`
 * (a keys filter naming either, or allow-all): a delegate holding it could
 * spend the budget on anyone's tab. Tab's own grants never do; one built
 * before tab-book 0.5.0 does, and should be revoked and granted again.
 */
export function isLegacySettleGrant(grant: ContractExecutionGrant | undefined, book: string): boolean {
  const entry = grant?.grants.find((candidate) => candidate.contract === book);
  if (entry === undefined) return false;
  if (entry.filter.kind === "allow_all") return true;
  return entry.filter.kind === "keys" && entry.filter.keys.some((key) => (LEGACY_SETTLE_MESSAGE_KEYS as readonly string[]).includes(key));
}

// ---------------------------------------------------------------- sends

/** Grants `grantee` a settlement grant from the signing client's account (replacing any it already holds). */
export async function grantSettlement(signing: MeSigningClient, grantee: string, terms: SettleGrantTerms, options: SendOptions = {}): Promise<Result<TxOutcome>> {
  const grant = settleGrantMessage(signing.registry, signing.address, grantee, terms);
  if (!grant.ok) return grant;
  return signing.send([grant.value], { feeGranter: null, ...options });
}

/** Revokes every contract execution authorization the signing client's account gave `grantee`. */
export async function revokeSettlement(signing: MeSigningClient, grantee: string, options: SendOptions = {}): Promise<Result<TxOutcome>> {
  const revoke = revokeSettleGrantMessage(signing.address, grantee);
  if (!revoke.ok) return revoke;
  return signing.send([revoke.value], { feeGranter: null, ...options });
}
