/**
 * The execute messages of the five Tab contracts, as strict shapes.
 *
 * Each shape follows `contracts/schema/<contract>/raw/execute.json` (generated
 * from `tab-types`), joined with the older release still live, so a sheet
 * can say which release refuses what: tab-book 0.5.0's `return_credit` is
 * here, and the fields version 2 added are optional. Every object refuses
 * unknown fields, as the contracts do, an `Option` field may be absent or
 * `null`, a `Uint128` is a canonical decimal string, a `u64` a whole JSON
 * number at or below 2^53 - 1, a `HexBinary` an even-length hex string and a
 * `Binary` padded base64.
 * Meaning (a valid address, a 32-byte hash, a known service) is judged by the
 * explainer, which says what the contract will refuse; only a message these
 * shapes refuse is one Tab cannot explain at all.
 */

import { z } from "zod";

import { fromBase64, fromHex } from "./bytes.js";
import { parseUint128 } from "./canonical.js";
import type { ExplainedKind } from "./queries.js";

const MAX_U32 = 4_294_967_295;

const text = z.string();
const u64 = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const u32 = z.number().int().min(0).max(MAX_U32);
const u8 = z.number().int().min(0).max(255);
const uint128 = z.string().refine((value) => parseUint128(value) !== undefined, {
  message: "must be a whole number of base units written as a decimal string",
});
const hex = z.string().refine((value) => fromHex(value) !== undefined, { message: "must be hex" });
const binary = z.string().refine((value) => fromBase64(value) !== undefined, { message: "must be padded base64" });
const optional = <T extends z.ZodType>(schema: T) => schema.nullable().optional();

const tabRef = { did: text, service_id: text, denom: text };
const deliveryRef = { ...tabRef, seq: u64 };

const agentCap = z.strictObject({ denom: text, max_spend: uint128 });
const deliveryItem = z.strictObject({
  agent: text,
  service_id: text,
  denom: text,
  tool: text,
  units: u64,
  expected_unit_price: uint128,
  issued_at: u64,
  nonce: u64,
  delegate_pubkey: optional(binary),
  signature: binary,
  request_hash: optional(hex),
});
const settleItem = z.strictObject({ ...tabRef, through_seq: u64 });
const denomCredit = z.strictObject({
  denom: text,
  tier_two: z.strictObject({ baseline: uint128, ceiling: uint128 }),
  min_counterparty_contribution: optional(uint128),
  min_bond: uint128.optional(),
});
/** tab-book's terms in the shape of its instantiate message (`set_terms`). */
const bookTerms = z.strictObject({
  registry: text,
  bond: text,
  curation: text,
  treasury: text,
  protocol_fee_bps: u32,
  cover_share_bps: u32,
  claim_max_age_secs: u64,
  response_window_secs: u64,
  escalation_window_secs: u64,
  ruling_window_secs: u64,
  dispute_cap_bps: u32,
  max_open_disputes: u32,
  lost_dispute_cooldown_secs: u64,
  credit: z.array(denomCredit),
  growth_factor_bps: u32,
  ramp_secs: u64,
  min_settlement_window_secs: u64,
  min_dispute_window_secs: u64,
});

export const BOOK_MESSAGES = {
  register_owner: z.strictObject({ guardian: optional(text) }),
  set_guardian: z.strictObject({ guardian: optional(text) }),
  add_agent: z.strictObject({
    agent: text,
    pubkey: binary,
    caps: z.array(agentCap),
    expiry: u64,
    label: text,
    signature: binary,
    services: optional(z.array(text)),
  }),
  update_agent: z.strictObject({
    agent: text,
    caps: optional(z.array(agentCap)),
    expiry: optional(u64),
    label: optional(text),
    services: optional(z.array(text)),
  }),
  revoke_agent: z.strictObject({ agent: text }),
  remove_counterparty: z.strictObject({ denom: text, service_id: text }),
  freeze: z.strictObject({ did: optional(text) }),
  unfreeze: z.strictObject({}),
  authorise: z.strictObject({ service_id: text, denom: text, max: uint128, expiry: u64 }),
  revoke_authorisation: z.strictObject({ service_id: text, denom: text }),
  set_delegate: z.strictObject({ pubkey: binary, expiry: u64 }),
  revoke_delegate: z.strictObject({ pubkey: binary }),
  record_deliveries: z.strictObject({ items: z.array(deliveryItem) }),
  settle: z.strictObject({ ...tabRef, through_seq: u64 }),
  settle_batch: z.strictObject({ items: z.array(settleItem) }),
  settle_own: z.strictObject({ ...tabRef, through_seq: u64 }),
  settle_batch_own: z.strictObject({ items: z.array(settleItem) }),
  prepay: z.strictObject({ service_id: text, ref: text }),
  mark_delinquent: z.strictObject(deliveryRef),
  refresh_limit: z.strictObject({ did: text, denom: text }),
  /** tab-book 0.5.0 only: pays a tab's legacy prepaid credit back to its owner. 0.6.0 has no prepaid credit and refuses it. */
  return_credit: z.strictObject({ ...tabRef }),
  open_dispute: z.strictObject({ ...deliveryRef, reason_hash: hex }),
  accept_dispute: z.strictObject(deliveryRef),
  contest_dispute: z.strictObject({ ...deliveryRef, reason_hash: hex }),
  escalate_dispute: z.strictObject(deliveryRef),
  rule_dispute: z.strictObject({ ...deliveryRef, for_owner: z.boolean() }),
  resolve_expired: z.strictObject(deliveryRef),
  retry_vault_hook: z.strictObject({ id: u64 }),
  set_financed: z.strictObject({ ...tabRef, through_seq: u64 }),
  set_vault: z.strictObject({ vault: text }),
  accept_vault: z.strictObject({}),
  cancel_vault: z.strictObject({}),
  set_terms: z.strictObject({ terms: bookTerms }),
  fund_cover: z.strictObject({}),
  claim_cover: z.strictObject({ ...tabRef }),
};

const collection = z.strictObject({ denom: text, address: text });
const price = z.strictObject({ tool: text, denom: text, unit_price: uint128 });
const priceUpdate = z.strictObject({ tool: text, denom: text, unit_price: optional(uint128) });

const changeTarget = z.union([
  z.strictObject({ service: z.strictObject({ service_id: text }) }),
  z.strictObject({ config: z.strictObject({}) }),
]);

export const CHANGES = {
  set_prices: z.strictObject({ prices: z.array(priceUpdate) }),
  set_collections: z.strictObject({ collections: z.array(collection) }),
  set_windows: z.strictObject({ settlement_window_secs: u64, dispute_window_secs: u64 }),
  set_operator: z.strictObject({ operator: text }),
  set_tier: z.strictObject({ tier: z.enum(["permissionless", "curated"]), owner_did: text }),
  set_paused: z.strictObject({ paused: z.boolean() }),
  set_timelock: z.strictObject({ timelock_secs: u64 }),
  set_max_settlement_window: z.strictObject({ max_settlement_window_secs: u64 }),
  set_curation: z.strictObject({ curation: text }),
  set_tab_contracts: z.strictObject({ contracts: z.array(text) }),
  migrate: z.strictObject({ contract: text, new_code_id: u64, msg: binary }),
  renounce_upgrades: z.strictObject({}),
  set_book_terms: z.strictObject({
    book: text,
    terms: z.strictObject({
      treasury: optional(text),
      protocol_fee_bps: optional(u32),
      cover_share_bps: optional(u32),
      claim_max_age_secs: optional(u64),
      response_window_secs: optional(u64),
      escalation_window_secs: optional(u64),
      ruling_window_secs: optional(u64),
      min_settlement_window_secs: optional(u64),
      min_dispute_window_secs: optional(u64),
      dispute_cap_bps: optional(u32),
      max_open_disputes: optional(u32),
      lost_dispute_cooldown_secs: optional(u64),
      credit: optional(z.array(denomCredit)),
      growth_factor_bps: optional(u32),
      ramp_secs: optional(u64),
    }),
  }),
};

export type ChangeKind = keyof typeof CHANGES;
export type Change = { [K in ChangeKind]: { kind: K; value: z.infer<(typeof CHANGES)[K]> } }[ChangeKind];
export type ChangeTarget = z.infer<typeof changeTarget>;

/** A registry change as a one-key object, for example `{"set_tier":{"tier":"curated"}}`. */
const change = z.unknown().transform((value, context): Change => {
  const decoded = decodeVariant(CHANGES, value, "a change the registry takes");
  if (!decoded.ok) {
    context.addIssue({ code: "custom", message: decoded.reason });
    return z.NEVER;
  }
  return { kind: decoded.variant, value: decoded.value } as Change;
});

export const REGISTRY_MESSAGES = {
  register_service: z.strictObject({
    service_id: text,
    operator: text,
    collections: z.array(collection),
    prices: z.array(price),
    settlement_window_secs: u64,
    dispute_window_secs: u64,
  }),
  queue_change: z.strictObject({ target: changeTarget, change }),
  apply_change: z.strictObject({ change_id: u64 }),
  cancel_change: z.strictObject({ change_id: u64 }),
  prune_change: z.strictObject({ change_id: u64 }),
};

export const BOND_MESSAGES = {
  deposit: z.strictObject({ service_id: text }),
  request_withdraw: z.strictObject({ service_id: text, denom: text, amount: uint128 }),
  cancel_withdraw: z.strictObject({ service_id: text, denom: text }),
  withdraw: z.strictObject({ service_id: text, denom: text }),
  take: z.strictObject({ service_id: text, denom: text, amount: uint128, to: text }),
  propose_vault: z.strictObject({ vault: text }),
  accept_vault: z.strictObject({}),
  cancel_vault: z.strictObject({}),
  release_vaults: z.strictObject({}),
  propose_removal: z.strictObject({ vault: text, service_id: text, denom: text }),
  remove_vault: z.strictObject({}),
};

const roundRef = { round_id: u64 };

export const ROUNDS_MESSAGES = {
  create_round: z.strictObject({
    region: text,
    min_kyc: optional(u8),
    denom: text,
    approvers: z.array(text),
    quorum: u32,
    approve_by: u64,
    pay_by: u64,
    refund_to: text,
    title: text,
    purpose_hash: hex,
    mode: optional(z.enum(["lines", "merkle"])),
  }),
  fund: z.strictObject(roundRef),
  propose_split: z.strictObject({ ...roundRef, records_hash: hex, draft_hash: hex }),
  append_lines: z.strictObject({
    ...roundRef,
    lines: z.array(z.strictObject({ address: text, amount: uint128, note_hash: hex })),
  }),
  seal_split: z.strictObject(roundRef),
  seal_tree: z.strictObject({ ...roundRef, root: hex, line_count: u32, total: uint128, tree_version: optional(u32), top_hash: optional(hex) }),
  approve_split: z.strictObject({ ...roundRef, split_hash: hex }),
  revoke_approval: z.strictObject(roundRef),
  pay: z.strictObject({ ...roundRef, limit: optional(u32) }),
  pay_lines: z.strictObject({ ...roundRef, indices: z.array(u32) }),
  claim: z.strictObject({
    ...roundRef,
    claims: z.array(
      z.strictObject({ index: u32, address: text, did: text, amount: uint128, note_hash: hex, proof: z.array(hex) }),
    ),
  }),
  close_round: z.strictObject(roundRef),
  cancel_round: z.strictObject(roundRef),
};

const vaultParams = z.strictObject({
  advance_bps: z.number().int().min(0).max(65_535),
  discount_bps: z.number().int().min(0).max(65_535),
  bond_cover_bps: z.number().int().min(0).max(65_535),
  did_cap_bps: z.number().int().min(0).max(65_535),
  treasury_share_bps: z.number().int().min(0).max(65_535),
  write_down_windows: u32,
  min_hold_secs: u64,
});
const shareExpiry = z.union([
  z.strictObject({ at_height: u64 }),
  z.strictObject({ at_time: uint128 }),
  z.strictObject({ never: z.strictObject({}) }),
]);
const tabOfService = { did: text, service_id: text };

export const VAULT_MESSAGES = {
  deposit: z.strictObject({}),
  request_redeem: z.strictObject({ shares: uint128 }),
  withdraw: z.strictObject({ limit: optional(u32) }),
  process_queue: z.strictObject({ limit: optional(u32) }),
  claim_recovery: z.strictObject({ write_down_id: u64 }),
  advance: z.strictObject({ service_id: text, did: text, denom: text, through_seq: u64 }),
  pay_service: z.strictObject({ service_id: text }),
  recover_dispute: z.strictObject({ ...tabOfService, seq: u64 }),
  write_down: z.strictObject({ ...tabOfService, seq: u64 }),
  on_settlement: z.strictObject({ ...tabRef, through_seq: u64 }),
  on_dispute_release: z.strictObject(deliveryRef),
  on_dispute_refund: z.strictObject(deliveryRef),
  propose_params: z.strictObject({ params: vaultParams }),
  apply_params: z.strictObject({}),
  cancel_params: z.strictObject({}),
  transfer: z.strictObject({ recipient: text, amount: uint128 }),
  send: z.strictObject({ contract: text, amount: uint128, msg: binary }),
  increase_allowance: z.strictObject({ spender: text, amount: uint128, expires: optional(shareExpiry) }),
  decrease_allowance: z.strictObject({ spender: text, amount: uint128, expires: optional(shareExpiry) }),
  transfer_from: z.strictObject({ owner: text, recipient: text, amount: uint128 }),
  send_from: z.strictObject({ owner: text, contract: text, amount: uint128, msg: binary }),
};

export const MESSAGES = {
  "tab-book": BOOK_MESSAGES,
  "tab-registry": REGISTRY_MESSAGES,
  "tab-bond": BOND_MESSAGES,
  "tab-rounds": ROUNDS_MESSAGES,
  "tab-vault": VAULT_MESSAGES,
} as const satisfies Record<ExplainedKind, Record<string, z.ZodType>>;

export type Messages<T extends Record<string, z.ZodType>> = { [K in keyof T]: z.infer<T[K]> };
export type BookMessages = Messages<typeof BOOK_MESSAGES>;
export type RegistryMessages = Messages<typeof REGISTRY_MESSAGES>;
export type BondMessages = Messages<typeof BOND_MESSAGES>;
export type RoundsMessages = Messages<typeof ROUNDS_MESSAGES>;
export type VaultMessages = Messages<typeof VAULT_MESSAGES>;

export type Decoded<T extends Record<string, z.ZodType>> =
  | { ok: true; variant: keyof T & string; value: Messages<T>[keyof T & string] }
  | { ok: false; code: "UNKNOWN_MESSAGE" | "MALFORMED_MESSAGE"; reason: string };

/** Decodes a one-key message object against a table of variants. */
export function decodeVariant<T extends Record<string, z.ZodType>>(
  table: T,
  value: unknown,
  noun: string = "a message this contract takes",
): Decoded<T> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return { ok: false, code: "MALFORMED_MESSAGE", reason: "the message is not a JSON object" };
  }
  const keys = Object.keys(value);
  if (keys.length !== 1) {
    return {
      ok: false,
      code: "MALFORMED_MESSAGE",
      reason: `the message has ${keys.length} top-level keys; a Tab message has exactly one`,
    };
  }
  const variant = keys[0] ?? "";
  if (!Object.prototype.hasOwnProperty.call(table, variant)) {
    return { ok: false, code: "UNKNOWN_MESSAGE", reason: `\`${variant}\` is not ${noun}` };
  }
  const schema = table[variant] as z.ZodType;
  const parsed = schema.safeParse((value as Record<string, unknown>)[variant]);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue === undefined || issue.path.length === 0 ? variant : `${variant}.${issue.path.join(".")}`;
    return {
      ok: false,
      code: "MALFORMED_MESSAGE",
      reason: `\`${where}\` ${issue?.message ?? "does not match the contract's message"}`,
    };
  }
  return { ok: true, variant: variant as keyof T & string, value: parsed.data as Messages<T>[keyof T & string] };
}
