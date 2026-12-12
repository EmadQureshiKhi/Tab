/**
 * Byte helpers: SHA-256, RIPEMD-160, hex, base64 and UTF-8, all pure and
 * browser-safe. Hashing comes from `@noble/hashes`; nothing here touches the
 * network or a platform buffer type.
 */

import { ripemd160 } from "@noble/hashes/legacy.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, utf8ToBytes } from "@noble/hashes/utils.js";

/** The UTF-8 bytes of `text`. */
export const utf8Bytes = (text: string): Uint8Array => utf8ToBytes(text);

/** Lowercase hex of `bytes`. */
export const toHex = (bytes: Uint8Array): string => bytesToHex(bytes);

/** SHA-256 of `data` (a string is hashed as its UTF-8 bytes). */
export const sha256Bytes = (data: string | Uint8Array): Uint8Array =>
  sha256(typeof data === "string" ? utf8ToBytes(data) : data);

/** Lowercase hex SHA-256 of `data` (a string is hashed as its UTF-8 bytes). */
export const sha256Hex = (data: string | Uint8Array): string => bytesToHex(sha256Bytes(data));

/** RIPEMD-160 of SHA-256 of `bytes`: the Cosmos account hash of a secp256k1 public key. */
export const hash160 = (bytes: Uint8Array): Uint8Array => ripemd160(sha256(bytes));

const HEX = /^(?:[0-9a-fA-F]{2})*$/;

/** The bytes of an even-length hex string (either case), or `undefined`. */
export function fromHex(text: string): Uint8Array | undefined {
  if (!HEX.test(text)) return undefined;
  const out = new Uint8Array(text.length / 2);
  for (let index = 0; index < out.length; index += 1) {
    out[index] = Number.parseInt(text.slice(index * 2, index * 2 + 2), 16);
  }
  return out;
}

const BASE64_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
const BASE64_SHAPE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/**
 * The bytes of a standard, padded base64 string (what CosmWasm `Binary` uses),
 * or `undefined` for anything else, including non-canonical trailing bits.
 */
export function fromBase64(text: string): Uint8Array | undefined {
  if (!BASE64_SHAPE.test(text)) return undefined;
  const padding = text.endsWith("==") ? 2 : text.endsWith("=") ? 1 : 0;
  const out = new Uint8Array((text.length / 4) * 3 - padding);
  let bits = 0;
  let value = 0;
  let index = 0;
  for (const char of text) {
    if (char === "=") break;
    value = (value << 6) | BASE64_ALPHABET.indexOf(char);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      if (index < out.length) out[index] = (value >>> bits) & 0xff;
      index += 1;
    }
  }
  if ((value & ((1 << bits) - 1)) !== 0) return undefined;
  return out;
}

/** Standard, padded base64 of `bytes`. */
export function toBase64(bytes: Uint8Array): string {
  let out = "";
  for (let index = 0; index < bytes.length; index += 3) {
    const a = bytes[index] ?? 0;
    const b = bytes[index + 1] ?? 0;
    const c = bytes[index + 2] ?? 0;
    const triple = (a << 16) | (b << 8) | c;
    out += BASE64_ALPHABET.charAt((triple >>> 18) & 63);
    out += BASE64_ALPHABET.charAt((triple >>> 12) & 63);
    out += index + 1 < bytes.length ? BASE64_ALPHABET.charAt((triple >>> 6) & 63) : "=";
    out += index + 2 < bytes.length ? BASE64_ALPHABET.charAt(triple & 63) : "=";
  }
  return out;
}
