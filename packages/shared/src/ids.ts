/**
 * The identifiers Tab passes around: account addresses, service ids, tool names
 * and bank denoms.
 *
 * Every one of them is a plain string on the wire and in contract messages, so
 * they are typed as string aliases here and checked by the `is*` guards below at
 * every boundary that accepts one from outside.
 *
 * Addresses are bech32 with the `me` prefix. The codec is written out here (it is
 * small and fully specified by BIP-173) rather than pulled in as a dependency.
 * Only the original bech32 checksum is accepted, which is what Cosmos SDK
 * account addresses use.
 */

/** The bech32 prefix of every ME Network account address. */
export const ME_BECH32_PREFIX = "me" as const;

/** A bech32 account address, for example `me1...`. */
export type MeAddress = string;

/** A Tab service id as the registry stores it: lower-case letters, digits, `.`, `_` and `-`, 3 to 64 characters. */
export type ServiceId = string;

/** A priced tool name inside a service's price list. */
export type ToolName = string;

/** A Cosmos bank denom, for example `umec` or `uusdt`. */
export type Denom = string;

export const SERVICE_ID_PATTERN = /^[a-z0-9._-]{3,64}$/;

export const TOOL_NAME_PATTERN = /^[a-z0-9._-]{1,64}$/;

/** The Cosmos SDK bank denom grammar. */
export const DENOM_PATTERN = /^[a-zA-Z][a-zA-Z0-9/:._-]{2,127}$/;

export const isServiceId = (value: unknown): value is ServiceId =>
  typeof value === "string" && SERVICE_ID_PATTERN.test(value);

export const isToolName = (value: unknown): value is ToolName =>
  typeof value === "string" && TOOL_NAME_PATTERN.test(value);

export const isDenom = (value: unknown): value is Denom =>
  typeof value === "string" && DENOM_PATTERN.test(value);

const CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";
const GENERATOR = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3] as const;
/** Cosmos addresses may exceed BIP-173's 90 characters only for module accounts we never accept, so 90 is the bound. */
const MAX_LENGTH = 90;

function polymod(values: readonly number[]): number {
  let checksum = 1;
  for (const value of values) {
    const top = checksum >>> 25;
    checksum = ((checksum & 0x1ffffff) << 5) ^ value;
    for (let i = 0; i < 5; i += 1) {
      if (((top >>> i) & 1) === 1) checksum ^= GENERATOR[i] ?? 0;
    }
  }
  return checksum;
}

function expandPrefix(prefix: string): number[] {
  const high: number[] = [];
  const low: number[] = [];
  for (const char of prefix) {
    const code = char.charCodeAt(0);
    high.push(code >>> 5);
    low.push(code & 31);
  }
  return [...high, 0, ...low];
}

function convertBits(data: readonly number[], from: number, to: number, pad: boolean): number[] | undefined {
  let accumulator = 0;
  let bits = 0;
  const out: number[] = [];
  const max = (1 << to) - 1;
  for (const value of data) {
    if (value < 0 || value >> from !== 0) return undefined;
    accumulator = (accumulator << from) | value;
    bits += from;
    while (bits >= to) {
      bits -= to;
      out.push((accumulator >>> bits) & max);
    }
  }
  if (pad) {
    if (bits > 0) out.push((accumulator << (to - bits)) & max);
  } else if (bits >= from || ((accumulator << (to - bits)) & max) !== 0) {
    return undefined;
  }
  return out;
}

/** A decoded bech32 address: its prefix and the raw account bytes. */
export interface Bech32Parts {
  readonly prefix: string;
  readonly bytes: Uint8Array;
}

/**
 * Decodes a bech32 string, verifying its checksum, or returns `undefined`.
 *
 * Mixed case is refused, as BIP-173 requires.
 */
export function fromBech32(value: string): Bech32Parts | undefined {
  if (value.length < 8 || value.length > MAX_LENGTH) return undefined;
  if (value !== value.toLowerCase() && value !== value.toUpperCase()) return undefined;
  const lower = value.toLowerCase();
  const separator = lower.lastIndexOf("1");
  if (separator < 1 || separator + 7 > lower.length) return undefined;
  const prefix = lower.slice(0, separator);
  for (const char of prefix) {
    const code = char.charCodeAt(0);
    if (code < 33 || code > 126) return undefined;
  }
  const data: number[] = [];
  for (const char of lower.slice(separator + 1)) {
    const index = CHARSET.indexOf(char);
    if (index === -1) return undefined;
    data.push(index);
  }
  if (polymod([...expandPrefix(prefix), ...data]) !== 1) return undefined;
  const bytes = convertBits(data.slice(0, -6), 5, 8, false);
  if (bytes === undefined) return undefined;
  return { prefix, bytes: Uint8Array.from(bytes) };
}

/** Encodes raw account bytes as a bech32 string under `prefix`. */
export function toBech32(prefix: string, bytes: Uint8Array): string {
  const words = convertBits([...bytes], 8, 5, true) ?? [];
  const values = [...expandPrefix(prefix), ...words, 0, 0, 0, 0, 0, 0];
  const mod = polymod(values) ^ 1;
  const checksum: number[] = [];
  for (let i = 0; i < 6; i += 1) checksum.push((mod >>> (5 * (5 - i))) & 31);
  return `${prefix}1${[...words, ...checksum].map((word) => CHARSET.charAt(word)).join("")}`;
}

/**
 * True for a well-formed account address under `prefix` (default `me`): a valid
 * checksum, lower case, and a 20-byte or 32-byte payload.
 */
export function isMeAddress(value: unknown, prefix: string = ME_BECH32_PREFIX): value is MeAddress {
  if (typeof value !== "string" || value !== value.toLowerCase()) return false;
  const parts = fromBech32(value);
  if (parts === undefined || parts.prefix !== prefix) return false;
  return parts.bytes.length === 20 || parts.bytes.length === 32;
}
