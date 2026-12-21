/**
 * Checks shared by the per-message explainers. Each one either records a
 * warning on the draft or returns a value; none of them guesses.
 */

import { isDenom, isMeAddress, isServiceId, isToolName } from "@tabai/shared";

import { blockedModuleAccount } from "./accounts.js";
import { amountOf, timeText, type Amount } from "./amounts.js";
import { fromBase64, fromHex } from "./bytes.js";
import { parseUint128 } from "./canonical.js";
import type { Draft, MeIdView, PersonLine } from "./explanation.js";

/** Longest free-text label (agent labels). */
export const LABEL_MAX_LEN = 64;
/** Longest round title. */
export const TITLE_MAX_LEN = 128;
/** Longest prepay reference. */
export const REF_MAX_LEN = 64;

const REGION = /^[a-z0-9_]{1,32}$/;
const REF = /^[A-Za-z0-9._:-]{1,64}$/;

export const isRegion = (value: string): boolean => REGION.test(value);
export const isRef = (value: string): boolean => REF.test(value);

/** UTF-8 byte length without platform helpers. */
function utf8Length(text: string): number {
  let length = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    length += code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
  }
  return length;
}

/** Printable text of at most `max` bytes with no control characters, as `tab_types::common::is_valid_text` checks. */
export function isValidText(text: string, max: number): boolean {
  return utf8Length(text) <= max && !/[\u0000-\u001f\u007f-\u009f]/.test(text);
}

/** User-written text (a label, a title) in double quotes, with any control character escaped. */
export const quoted = (text: string): string => JSON.stringify(text);

/** `this address` as `This address`. */
export const capitalised = (text: string): string => text.charAt(0).toUpperCase() + text.slice(1);

/** `ME ID 2612129581092`. */
export const didText = (did: string): string => `ME ID ${did}`;

/** Records that the message takes no funds when some are attached. */
export function noFunds(d: Draft): void {
  if (d.scope.funds.length === 0) return;
  const attached = d.scope.funds.map((coin) => amountOf(coin.denom, BigInt(coin.amount)).display).join(" and ");
  d.warn("refused", "FUNDS_NOT_EXPECTED", `This message takes no funds, yet ${attached} is attached. The contract will refuse it.`);
}

/** The single attached coin, recorded under `label`; warns when there is not exactly one or it is in the wrong denom. */
export function oneCoin(d: Draft, label: string, denom?: string): { denom: string; amount: bigint; shown: Amount } | undefined {
  const funds = d.scope.funds;
  if (funds.length !== 1) {
    d.warn(
      "refused",
      "FUNDS_NOT_ONE_COIN",
      funds.length === 0
        ? "This message needs exactly one coin attached, and none is. The contract will refuse it."
        : `This message takes exactly one coin, and ${funds.length} are attached. The contract will refuse it.`,
    );
    return undefined;
  }
  const coin = funds[0];
  if (coin === undefined) return undefined;
  const amount = BigInt(coin.amount);
  const shown = d.amount(label, coin.denom, amount);
  if (denom !== undefined && coin.denom !== denom) {
    d.warn("refused", "FUNDS_WRONG_DENOM", `The attached coin is in ${coin.denom}, but this message needs ${denom}. The contract will refuse it.`);
  }
  return { denom: coin.denom, amount, shown };
}

/** Warns when `address` is not a valid `me1` address. */
export function checkAddress(d: Draft, address: string, what: string): boolean {
  if (isMeAddress(address)) return true;
  d.warn("refused", "BAD_ADDRESS", `${what} (${address}) is not a valid me1 address. The contract will refuse it.`);
  return false;
}

/** Warns when an address that will receive funds is a module account the bank refuses to pay. */
export function checkPayable(d: Draft, address: string, what: string): boolean {
  if (!checkAddress(d, address, what)) return false;
  const module = blockedModuleAccount(address);
  if (module === undefined) return true;
  d.warn("refused", "MODULE_ACCOUNT", `${what} (${address}) is the ${module} module account, which the bank refuses to pay. The contract will refuse it.`);
  return false;
}

export function checkServiceId(d: Draft, serviceId: string): void {
  if (!isServiceId(serviceId)) {
    d.warn("refused", "BAD_SERVICE_ID", `"${serviceId}" is not a valid service id (3 to 64 of a-z, 0-9, dot, dash, underscore). The contract will refuse it.`);
  }
}

export function checkDenom(d: Draft, denom: string): void {
  if (!isDenom(denom)) d.warn("refused", "BAD_DENOM", `"${denom}" is not a valid denom. The contract will refuse it.`);
  else if (amountOf(denom, 0n).known === false) {
    d.warn("caution", "UNKNOWN_DENOM", `${denom} is neither MEC (umec) nor USDT (uusdt); amounts in it are shown in base units.`);
  }
}

export function checkTool(d: Draft, tool: string): void {
  if (!isToolName(tool)) d.warn("refused", "BAD_TOOL", `"${tool}" is not a valid tool name. The contract will refuse it.`);
}

/** Warns unless `hex` is a 32-byte hash. */
export function checkHash(d: Draft, hex: string, what: string): void {
  if (fromHex(hex)?.length !== 32) d.warn("refused", "BAD_HASH", `${what} is not a 32-byte SHA-256 hash. The contract will refuse it.`);
}

/** The 33-byte compressed secp256k1 key in `base64`, or `undefined` after a warning. */
export function compressedKey(d: Draft, base64: string, what: string): Uint8Array | undefined {
  const key = fromBase64(base64);
  if (key === undefined || key.length !== 33 || (key[0] !== 2 && key[0] !== 3)) {
    d.warn("refused", "BAD_KEY", `${what} is not a 33-byte compressed secp256k1 key. The contract will refuse it.`);
    return undefined;
  }
  return key;
}

/** Warns when `at` is not after the block time (only when the host gave one). */
export function checkFuture(d: Draft, at: number, what: string): void {
  const now = d.now();
  if (now !== undefined && at <= now) {
    d.warn("refused", "TIME_PASSED", `${what} (${timeText(at)}) is not in the future. The contract will refuse it.`);
  }
}

/** A canonical amount string as a bigint (the message shapes already checked it). */
export const big = (amount: string): bigint => parseUint128(amount) ?? 0n;

/**
 * What the contract requires of an ME ID it reads live, as warnings:
 * `active` needs an active ID; `tier` needs tier 1 or 2 (active, KYC level 1 or more).
 */
export function gateMeId(d: Draft, view: MeIdView, who: string, need: "active" | "tier"): void {
  switch (view.status) {
    case "none":
      d.warn("refused", "NO_ME_ID", `${capitalised(who)} has no ME ID; use the main ME Pass address that holds it. The contract will refuse it.`);
      return;
    case "inactive":
      d.warn("refused", "ME_ID_INACTIVE", `The ME ID of ${who} is not active. The contract will refuse it.`);
      return;
    case "unread":
      return;
    case "active":
      if (need === "tier" && view.tier === 0) {
        d.warn("refused", "KYC_LEVEL_ZERO", `The ME ID of ${who} has KYC level 0. The contract will refuse it.`);
      }
  }
}


/** A line for an agent or delegate key: keys hold no ME ID. */
export function keyLine(address: string, role: string, note: string | null = null): PersonLine {
  return { role, address, amount: null, holder: "agent_key", me_id: null, first_payment: null, note };
}

/** Plain list: `a`, `a and b`, `a, b and c`. */
export function listText(items: readonly string[]): string {
  if (items.length <= 1) return items[0] ?? "";
  return `${items.slice(0, -1).join(", ")} and ${items[items.length - 1] ?? ""}`;
}

/** `65536` as `65,536`. */
export const groupedDigits = (value: number): string => String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** `1 delivery`, `2 deliveries`. */
export const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;
