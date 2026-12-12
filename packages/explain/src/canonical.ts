/**
 * Canonical bytes of an execute message, and the message hash the explain
 * screen shows.
 *
 * Canonical JSON: object keys sorted by UTF-16 code unit, no whitespace,
 * strings as `JSON.stringify` writes them, numbers only as safe integers
 * (contract messages carry `u64` values as JSON numbers at or below
 * 2^53 - 1 and every amount as a decimal string, so a fraction or a larger
 * number never belongs in a Tab message). A signer that sends
 * `JSON.parse(msg_json)` puts exactly these bytes on chain, because every
 * key in a Tab message is a non-numeric name and keeps its sorted order.
 *
 * The execute bytes bind everything the signature covers in the message
 * itself, as these lines joined by `\n` with no trailing newline:
 *
 * ```text
 * tab-on-me/execute/v1
 * <chain id>
 * <contract address>
 * <sender address>
 * <funds as Cosmos coins sorted by denom, for example 5000umec; empty when none>
 * <canonical msg JSON>
 * ```
 *
 * The message hash is SHA-256 of those bytes, lowercase hex. After signing,
 * anyone can recompute it from the `MsgExecuteContract` in the transaction.
 */

import { err, isDenom, ok, UINT128_MAX, type Result } from "@tabai/shared";

import { sha256Hex } from "./bytes.js";

/** First line of the canonical execute bytes. */
export const EXECUTE_DOMAIN = "tab-on-me/execute/v1";

/** A native coin as a message carries it: a denom and a decimal amount string. */
export interface Coin {
  readonly denom: string;
  readonly amount: string;
}

const MAX_DEPTH = 32;

const refused = (message: string): Result<never> =>
  err({ category: "VALIDATION", code: "NOT_CANONICAL", message, retryable: false });

function write(value: unknown, depth: number, path: string): string {
  if (depth > MAX_DEPTH) throw new Error(`${path || "the message"} nests deeper than ${MAX_DEPTH} levels`);
  if (value === null) return "null";
  switch (typeof value) {
    case "boolean":
      return value ? "true" : "false";
    case "string":
      return JSON.stringify(value);
    case "number":
      if (!Number.isSafeInteger(value)) {
        throw new Error(`${path || "a value"} is the number ${String(value)}, which is not a whole number at or below 2^53 - 1`);
      }
      return String(value);
    case "object": {
      if (Array.isArray(value)) {
        return `[${value.map((item, index) => write(item, depth + 1, `${path}[${index}]`)).join(",")}]`;
      }
      const prototype = Object.getPrototypeOf(value) as unknown;
      if (prototype !== Object.prototype && prototype !== null) {
        throw new Error(`${path || "a value"} is not a plain JSON object`);
      }
      const entries = Object.entries(value as Record<string, unknown>)
        .filter(([, item]) => item !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
      return `{${entries
        .map(([key, item]) => `${JSON.stringify(key)}:${write(item, depth + 1, path ? `${path}.${key}` : key)}`)
        .join(",")}}`;
    }
    default:
      throw new Error(`${path || "a value"} is a ${typeof value}, which JSON cannot carry`);
  }
}

/** Canonical JSON text of `value`, or a `NOT_CANONICAL` error naming what cannot be written. */
export function canonicalJson(value: unknown): Result<string> {
  try {
    return ok(write(value, 0, ""));
  } catch (cause) {
    return refused(cause instanceof Error ? cause.message : String(cause));
  }
}

const AMOUNT = /^(0|[1-9][0-9]*)$/;

/** A canonical decimal amount (no sign, no leading zero) that fits in a `Uint128`, as a bigint. */
export function parseUint128(text: unknown): bigint | undefined {
  if (typeof text !== "string" || !AMOUNT.test(text) || text.length > 39) return undefined;
  const value = BigInt(text);
  return value <= UINT128_MAX ? value : undefined;
}

/**
 * The funds line: coins sorted by denom as `<amount><denom>` joined by commas.
 * Refuses a bad denom, an amount that is not a positive canonical integer, and
 * a denom listed twice, since the chain refuses all three.
 */
export function fundsLine(funds: readonly Coin[]): Result<string> {
  const seen = new Set<string>();
  for (const coin of funds) {
    if (!isDenom(coin.denom)) return refused(`funds name the denom ${JSON.stringify(coin.denom)}, which is not a valid denom`);
    const amount = parseUint128(coin.amount);
    if (amount === undefined || amount === 0n) {
      return refused(`funds carry ${JSON.stringify(coin.amount)} ${coin.denom}, which is not a positive whole number of base units`);
    }
    if (seen.has(coin.denom)) return refused(`funds list ${coin.denom} twice`);
    seen.add(coin.denom);
  }
  return ok(
    [...funds]
      .sort((a, b) => (a.denom < b.denom ? -1 : a.denom > b.denom ? 1 : 0))
      .map((coin) => `${coin.amount}${coin.denom}`)
      .join(","),
  );
}

/** What the canonical execute bytes cover. */
export interface ExecuteParts {
  readonly chainId: string;
  readonly contract: string;
  readonly sender: string;
  readonly funds: readonly Coin[];
  readonly msg: unknown;
}

export interface CanonicalExecute {
  /** The canonical JSON of the contract message: the bytes a signer should send. */
  readonly msg_json: string;
  /** The canonical execute bytes as text. */
  readonly bytes_text: string;
  /** SHA-256 of `bytes_text`, lowercase hex. */
  readonly message_hash: string;
}

const LINE_SAFE = /^[\x21-\x7e]+$/;

/** The canonical execute bytes and their hash, or `NOT_CANONICAL` when the parts cannot be written. */
export function canonicalExecute(parts: ExecuteParts): Result<CanonicalExecute> {
  for (const [name, value] of [
    ["chain id", parts.chainId],
    ["contract", parts.contract],
    ["sender", parts.sender],
  ] as const) {
    if (!LINE_SAFE.test(value)) return refused(`the ${name} must be printable text without spaces`);
  }
  const funds = fundsLine(parts.funds);
  if (!funds.ok) return funds;
  const msg = canonicalJson(parts.msg);
  if (!msg.ok) return msg;
  const bytesText = [EXECUTE_DOMAIN, parts.chainId, parts.contract, parts.sender, funds.value, msg.value].join("\n");
  return ok({ msg_json: msg.value, bytes_text: bytesText, message_hash: sha256Hex(bytesText) });
}
