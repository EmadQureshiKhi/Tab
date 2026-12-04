/**
 * Sponsored fees: the ops wallet grants an owner, approver or agent a fee
 * allowance that pays only for contract executions.
 *
 * The grant is `AllowedMsgAllowance{ BasicAllowance{ spend_limit, expiration },
 * ["/cosmwasm.wasm.v1.MsgExecuteContract"] }` (for example 0.05 MEC for seven
 * days). A sponsored transaction names the granter in its fee; the signing
 * client does that when given `feeGranter`. When the allowance runs out the
 * transaction fails with `FEE_GRANT_EXHAUSTED` and the caller falls back to
 * paying its own fee.
 *
 * A second grant for the same pair is refused by the chain, so `grant` with
 * `replace: true` revokes any existing allowance in the same transaction first.
 */

import type { EncodeObject, Registry } from "@cosmjs/proto-signing";
import { MsgGrantAllowance, MsgRevokeAllowance } from "cosmjs-types/cosmos/feegrant/v1beta1/tx";
import { isMeAddress, ok, type Result } from "@tabai/shared";

import { CHAIN_ERROR, chainFail, invalidInput } from "./errors.js";
import type { MeChainClient } from "./client.js";
import { restGet } from "./rest.js";
import type { MeSigningClient, TxOutcome } from "./tx/signing-client.js";

/** The one message type Tab sponsors. */
export const EXECUTE_CONTRACT_TYPE_URL = "/cosmwasm.wasm.v1.MsgExecuteContract";

/** What a grant allows. */
export interface FeeAllowanceTerms {
  /** Most the grantee may spend on fees, in base units of `denom`. */
  readonly spendLimit: bigint;
  readonly denom: string;
  /** When the allowance ends; `undefined` for never (Tab always sets one). */
  readonly expiration?: Date;
  /** Message type URLs the allowance pays for. Default: contract executions only. */
  readonly allowedMessages?: readonly string[];
}

/** An allowance as read from the chain. */
export interface FeeAllowance {
  readonly granter: string;
  readonly grantee: string;
  /** What is left, per denom; empty means no limit. */
  readonly spendLimit: readonly { readonly denom: string; readonly amount: bigint }[];
  readonly expiration: Date | null;
  /** `null` when the allowance is not restricted to message types. */
  readonly allowedMessages: readonly string[] | null;
}

function toTimestamp(date: Date): { seconds: bigint; nanos: number } {
  const ms = date.getTime();
  return { seconds: BigInt(Math.floor(ms / 1000)), nanos: (ms % 1000) * 1_000_000 };
}

/** The `MsgGrantAllowance` for `terms`. */
export function grantAllowanceMessage(registry: Registry, granter: string, grantee: string, terms: FeeAllowanceTerms): Result<EncodeObject> {
  if (!isMeAddress(granter) || !isMeAddress(grantee)) return invalidInput("granter and grantee must be me1 addresses");
  if (granter === grantee) return invalidInput("an account cannot grant a fee allowance to itself");
  if (terms.spendLimit <= 0n) return invalidInput("a spend limit must be above zero");
  if (terms.expiration !== undefined && Number.isNaN(terms.expiration.getTime())) return invalidInput("the expiration is not a valid date");
  const allowedMessages = [...(terms.allowedMessages ?? [EXECUTE_CONTRACT_TYPE_URL])];
  if (allowedMessages.length === 0) return invalidInput("an allowance must name at least one message type");
  const basic = registry.encodeAsAny({
    typeUrl: "/cosmos.feegrant.v1beta1.BasicAllowance",
    value: {
      spendLimit: [{ denom: terms.denom, amount: terms.spendLimit.toString(10) }],
      ...(terms.expiration === undefined ? {} : { expiration: toTimestamp(terms.expiration) }),
    },
  });
  const allowance = registry.encodeAsAny({
    typeUrl: "/cosmos.feegrant.v1beta1.AllowedMsgAllowance",
    value: { allowance: basic, allowedMessages },
  });
  return ok({
    typeUrl: "/cosmos.feegrant.v1beta1.MsgGrantAllowance",
    value: MsgGrantAllowance.fromPartial({ granter, grantee, allowance }),
  });
}

/** The `MsgRevokeAllowance` for a pair. */
export function revokeAllowanceMessage(granter: string, grantee: string): Result<EncodeObject> {
  if (!isMeAddress(granter) || !isMeAddress(grantee)) return invalidInput("granter and grantee must be me1 addresses");
  return ok({ typeUrl: "/cosmos.feegrant.v1beta1.MsgRevokeAllowance", value: MsgRevokeAllowance.fromPartial({ granter, grantee }) });
}

interface RestAllowance {
  readonly "@type"?: string;
  readonly allowance?: RestAllowance;
  readonly allowed_messages?: readonly string[];
  readonly spend_limit?: readonly { readonly denom: string; readonly amount: string }[];
  readonly expiration?: string | null;
}

function readAllowance(granter: string, grantee: string, raw: RestAllowance): Result<FeeAllowance> {
  let allowedMessages: readonly string[] | null = null;
  let basic = raw;
  if (raw["@type"] === "/cosmos.feegrant.v1beta1.AllowedMsgAllowance") {
    allowedMessages = raw.allowed_messages ?? [];
    if (raw.allowance === undefined) return chainFail("UPSTREAM", CHAIN_ERROR.malformedResponse, "an AllowedMsgAllowance with no inner allowance");
    basic = raw.allowance;
  }
  if (basic["@type"] !== "/cosmos.feegrant.v1beta1.BasicAllowance") {
    return chainFail("UPSTREAM", CHAIN_ERROR.malformedResponse, `allowance type ${String(basic["@type"])} is not one Tab grants`);
  }
  const spendLimit = [];
  for (const coin of basic.spend_limit ?? []) {
    if (!/^[0-9]+$/.test(coin.amount)) return chainFail("UPSTREAM", CHAIN_ERROR.malformedResponse, "a spend limit amount is not a whole number");
    spendLimit.push({ denom: coin.denom, amount: BigInt(coin.amount) });
  }
  const expiration = basic.expiration ? new Date(basic.expiration) : null;
  if (expiration !== null && Number.isNaN(expiration.getTime())) {
    return chainFail("UPSTREAM", CHAIN_ERROR.malformedResponse, "the allowance expiration is not a date");
  }
  return ok({ granter, grantee, spendLimit, expiration, allowedMessages });
}

/** The allowance `granter` gives `grantee`, or `null` when there is none. */
export async function queryFeeAllowance(chain: MeChainClient, granter: string, grantee: string): Promise<Result<FeeAllowance | null>> {
  if (!isMeAddress(granter) || !isMeAddress(grantee)) return invalidInput("granter and grantee must be me1 addresses");
  let answer;
  try {
    answer = await restGet(chain.config, `/cosmos/feegrant/v1beta1/allowance/${granter}/${grantee}`);
  } catch (error) {
    return chainFail("UPSTREAM", CHAIN_ERROR.readFailed, `reading the fee allowance failed: ${String(error)}`, { retryable: true });
  }
  const body = answer.body as { allowance?: { allowance?: RestAllowance }; message?: string } | null;
  if (answer.status === 200 && body?.allowance?.allowance !== undefined) {
    return readAllowance(granter, grantee, body.allowance.allowance);
  }
  // The node answers a missing allowance with gRPC code 13 and this text (checked live on testnet).
  if (typeof body?.message === "string" && /^fee-grant not found\b/.test(body.message)) return ok(null);
  return chainFail("UPSTREAM", CHAIN_ERROR.malformedResponse, `the fee allowance read answered ${answer.status}`, {
    details: { status: answer.status },
  });
}

/** Grants an allowance from the signing client's account; with `replace`, revokes an existing one in the same transaction. */
export async function grantFeeAllowance(
  signing: MeSigningClient,
  grantee: string,
  terms: FeeAllowanceTerms,
  options: { readonly replace?: boolean } = {},
): Promise<Result<TxOutcome>> {
  const grant = grantAllowanceMessage(signing.registry, signing.address, grantee, terms);
  if (!grant.ok) return grant;
  const messages: EncodeObject[] = [];
  if (options.replace === true) {
    const existing = await queryFeeAllowance(signing.chain, signing.address, grantee);
    if (!existing.ok) return existing;
    if (existing.value !== null) {
      const revoke = revokeAllowanceMessage(signing.address, grantee);
      if (!revoke.ok) return revoke;
      messages.push(revoke.value);
    }
  }
  messages.push(grant.value);
  return signing.send(messages, { feeGranter: null });
}

/** Revokes the allowance the signing client's account gives `grantee`. */
export async function revokeFeeAllowance(signing: MeSigningClient, grantee: string): Promise<Result<TxOutcome>> {
  const revoke = revokeAllowanceMessage(signing.address, grantee);
  if (!revoke.ok) return revoke;
  return signing.send([revoke.value], { feeGranter: null });
}
