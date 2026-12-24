/**
 * An ME address from a public key, in both of the network's styles.
 *
 * Kept apart from `keys.ts`, which holds private keys: reading an address needs
 * three hash functions, and a page that only checks what a wallet signed should
 * not load a signing library for it.
 */

import { ripemd160 } from "@noble/hashes/legacy.js";
import { sha256 } from "@noble/hashes/sha2.js";
import { keccak_256 } from "@noble/hashes/sha3.js";
import { ME_BECH32_PREFIX, ok, toBech32, type Result } from "@tabai/shared";

import { invalidInput } from "./errors.js";

/** The two key styles ME accounts use. */
export type MeKeyKind = "secp256k1" | "ethsecp256k1";

/** The public key type URL a transaction must carry for each kind. */
export const PUBKEY_TYPE_URL = {
  secp256k1: "/cosmos.crypto.secp256k1.PubKey",
  ethsecp256k1: "/ethermint.crypto.v1.ethsecp256k1.PubKey",
} as const satisfies Record<MeKeyKind, string>;

/** Length of a compressed secp256k1 public key. */
export const COMPRESSED_PUBKEY_LENGTH = 33;

/** Checks a 33-byte compressed secp256k1 key. */
export function isCompressedPubkey(pubkey: Uint8Array): boolean {
  return pubkey.length === COMPRESSED_PUBKEY_LENGTH && (pubkey[0] === 0x02 || pubkey[0] === 0x03);
}

/** secp256k1's field prime. */
const P = 2n ** 256n - 2n ** 32n - 977n;

function powMod(base: bigint, exponent: bigint): bigint {
  let result = 1n;
  let square = base % P;
  for (let bits = exponent; bits > 0n; bits >>= 1n) {
    if ((bits & 1n) === 1n) result = (result * square) % P;
    square = (square * square) % P;
  }
  return result;
}

/**
 * The 64 bytes `x || y` of a compressed key, or `undefined` when no point of
 * the curve has that x. Public keys only, so nothing here needs constant time.
 */
function uncompressed(compressedPubkey: Uint8Array): Uint8Array | undefined {
  let x = 0n;
  for (const byte of compressedPubkey.subarray(1)) x = (x << 8n) | BigInt(byte);
  if (x >= P) return undefined;
  const square = (((x * x) % P) * x + 7n) % P;
  // P is 3 modulo 4, so this is a square root when there is one.
  let y = powMod(square, (P + 1n) / 4n);
  if ((y * y) % P !== square) return undefined;
  if ((y & 1n) !== BigInt((compressedPubkey[0] ?? 0) & 1)) y = P - y;
  const out = new Uint8Array(64);
  out.set(compressedPubkey.subarray(1));
  for (let i = 63; i >= 32; i -= 1, y >>= 8n) out[i] = Number(y & 0xffn);
  return out;
}

/** The 20 address bytes of a compressed key, by kind; `undefined` when an EVM-style key is not a point of the curve. */
function addressBytes(kind: MeKeyKind, compressedPubkey: Uint8Array): Uint8Array | undefined {
  if (kind === "secp256k1") return ripemd160(sha256(compressedPubkey));
  const point = uncompressed(compressedPubkey);
  return point === undefined ? undefined : keccak_256(point).slice(-20);
}

/** The 20 address bytes of a compressed key, by kind. Throws for an EVM-style key that is not on the curve. */
export function rawAddressOf(kind: MeKeyKind, compressedPubkey: Uint8Array): Uint8Array {
  const bytes = addressBytes(kind, compressedPubkey);
  if (bytes === undefined) throw new RangeError("the public key is not a point of secp256k1");
  return bytes;
}

/** The `me1...` address of a compressed key, by kind. */
export function addressOf(kind: MeKeyKind, compressedPubkey: Uint8Array, prefix: string = ME_BECH32_PREFIX): Result<string> {
  if (!isCompressedPubkey(compressedPubkey)) {
    return invalidInput(`a public key must be ${COMPRESSED_PUBKEY_LENGTH} bytes, compressed secp256k1 (0x02 or 0x03 first)`);
  }
  const bytes = addressBytes(kind, compressedPubkey);
  return bytes === undefined ? invalidInput("the public key is not a point of secp256k1") : ok(toBech32(prefix, bytes));
}

/** The kind an account reports, from its `algo` (`eth_secp256k1` and `ethsecp256k1` both mean the EVM style). */
export function keyKindOfAccount(account: { readonly algo: string }): MeKeyKind | undefined {
  if (account.algo === "secp256k1") return "secp256k1";
  if (account.algo === "eth_secp256k1" || account.algo === "ethsecp256k1") return "ethsecp256k1";
  return undefined;
}
