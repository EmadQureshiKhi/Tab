/**
 * Metering claims and payout splits, byte for byte as the contracts build them.
 *
 * A claim is eleven lines joined by `\n`, no trailing newline:
 * `tab-on-me/claim/v1`, chain id, tab-book address, service id, agent, denom,
 * tool, units, unit price, issued-at seconds, nonce. Numbers are plain decimal.
 * A claim bound to its request (tab-book 0.6.0 on) carries `requestHash`
 * ({@link requestHash}): its first line is `tab-on-me/claim/v2` and a twelfth
 * line holds the hash as 64 lowercase hex digits. Send one only to a book that
 * takes them (`bookCapabilities`); an older book refuses the whole batch.
 * The agent (or an unexpired delegate) signs SHA-256 of those bytes with a
 * standard secp256k1 key: 64 bytes, `r` then `s`, low-S, RFC 6979. The chain's
 * verifier also accepts high-S signatures, and so does {@link verifyClaim}, so
 * the gateway refuses exactly what the contract refuses.
 *
 * Agent addresses are `bech32("me", RIPEMD-160(SHA-256(pubkey)))`: agents and
 * delegates are always standard keys, never the EVM style.
 *
 * `contracts/packages/tab-types/golden/claims.json` holds the vectors the
 * tests match: bytes, digests, signatures and key-to-address cases.
 */

import { Secp256k1, Secp256k1Signature, sha256 } from "@cosmjs/crypto";
import { toHex, toUtf8 } from "@cosmjs/encoding";
import { isMeAddress, ok, UINT128_MAX, UINT64_MAX, type Result } from "@tabai/shared";

import { invalidInput } from "./errors.js";
import { addressOf, isCompressedPubkey } from "./address.js";

/** First line of every claim. */
export const CLAIM_DOMAIN = "tab-on-me/claim/v1";
/** First line of a claim bound to its request. */
export const CLAIM_DOMAIN_V2 = "tab-on-me/claim/v2";
/** First line of the bytes a request hash is taken over. */
export const REQUEST_DOMAIN = "tab-on-me/request/v1";
/** First line of every payout split. */
export const SPLIT_DOMAIN = "tab-on-me/split/v1";
/** How far `issued_at` may be ahead of block time before the book refuses it. */
export const CLAIM_MAX_FUTURE_SECS = 60n;
/** The book's `claim_max_age_secs` at instantiation. */
export const CLAIM_MAX_AGE_SECS = 300n;

/** Everything an agent signs for one delivery. */
export interface Claim {
  readonly chainId: string;
  /** The tab-book contract address. */
  readonly book: string;
  readonly serviceId: string;
  readonly agent: string;
  readonly denom: string;
  readonly tool: string;
  /** u64. */
  readonly units: bigint;
  /** Uint128, base units per unit. */
  readonly unitPrice: bigint;
  /** u64 seconds. */
  readonly issuedAt: bigint;
  /** u64, strictly rising per (agent, service). */
  readonly nonce: bigint;
  /** 32 bytes, {@link requestHash} of the request this claim pays for; makes the claim v2. */
  readonly requestHash?: Uint8Array;
}

/** A key that can sign a claim: a standard secp256k1 key. */
export interface ClaimKey {
  readonly kind: "secp256k1" | "ethsecp256k1";
  /** 33-byte compressed public key. */
  readonly pubkey: Uint8Array;
  signDigest(digest: Uint8Array): Uint8Array;
}

function checkText(value: string, label: string): Result<string> {
  if (typeof value !== "string" || value.length === 0) return invalidInput(`claim ${label} must be a non-empty string`);
  if (/[\n\r]/.test(value)) return invalidInput(`claim ${label} must not contain a line break`);
  return ok(value);
}

function checkInteger(value: bigint, label: string, max: bigint): Result<string> {
  if (typeof value !== "bigint") return invalidInput(`claim ${label} must be a bigint`);
  if (value < 0n || value > max) return invalidInput(`claim ${label} must be between 0 and ${max}`);
  return ok(value.toString(10));
}

/** The exact bytes an agent signs (hashed first). */
export function claimBytes(claim: Claim): Result<Uint8Array> {
  if (claim.requestHash !== undefined && (!(claim.requestHash instanceof Uint8Array) || claim.requestHash.length !== 32)) {
    return invalidInput("a claim's requestHash must be 32 bytes");
  }
  const lines: string[] = [claim.requestHash === undefined ? CLAIM_DOMAIN : CLAIM_DOMAIN_V2];
  for (const [value, label] of [
    [claim.chainId, "chainId"],
    [claim.book, "book"],
    [claim.serviceId, "serviceId"],
    [claim.agent, "agent"],
    [claim.denom, "denom"],
    [claim.tool, "tool"],
  ] as const) {
    const checked = checkText(value, label);
    if (!checked.ok) return checked;
    lines.push(checked.value);
  }
  for (const [value, label, max] of [
    [claim.units, "units", UINT64_MAX],
    [claim.unitPrice, "unitPrice", UINT128_MAX],
    [claim.issuedAt, "issuedAt", UINT64_MAX],
    [claim.nonce, "nonce", UINT64_MAX],
  ] as const) {
    const checked = checkInteger(value, label, max);
    if (!checked.ok) return checked;
    lines.push(checked.value);
  }
  if (claim.requestHash !== undefined) lines.push(toHex(claim.requestHash));
  return ok(toUtf8(lines.join("\n")));
}

/** The parts of an HTTP request a claim can be bound to. */
export interface BoundRequest {
  /** The HTTP method; upper-cased before hashing. */
  readonly method: string;
  /** The request target exactly as sent: the path from `/`, with any `?query`. */
  readonly path: string;
  /** The raw body; empty when there is none. */
  readonly body: Uint8Array;
}

/**
 * SHA-256 of `tab-on-me/request/v1\n<METHOD>\n<path>\n<body>`, as
 * `tab_types::claim::request_hash` takes it: the method upper-cased, the path
 * as sent (starting with `/`, keeping the query), the body raw.
 */
export function requestHash(request: BoundRequest): Result<Uint8Array> {
  const method = request.method.toUpperCase();
  if (!/^[A-Z]+$/.test(method)) return invalidInput("a request method is letters only");
  if (!request.path.startsWith("/") || /[\n\r]/.test(request.path)) {
    return invalidInput("a request path starts with / and holds no line break");
  }
  const head = toUtf8(`${REQUEST_DOMAIN}\n${method}\n${request.path}\n`);
  const bytes = new Uint8Array(head.length + request.body.length);
  bytes.set(head);
  bytes.set(request.body, head.length);
  return ok(sha256(bytes));
}

/** SHA-256 of {@link claimBytes}; the book stores its hex as `claim_hash`. */
export function claimDigest(claim: Claim): Result<Uint8Array> {
  const bytes = claimBytes(claim);
  return bytes.ok ? ok(sha256(bytes.value)) : bytes;
}

/** `claim_hash` as events and the book show it: lowercase hex of the digest. */
export function claimHashHex(claim: Claim): Result<string> {
  const digest = claimDigest(claim);
  return digest.ok ? ok(toHex(digest.value)) : digest;
}

/** Signs a claim: 64 bytes, `r` then `s`, low-S. Refuses an EVM-style key, which the book never accepts for an agent. */
export function signClaim(claim: Claim, key: ClaimKey): Result<Uint8Array> {
  if (key.kind !== "secp256k1") return invalidInput("claims are signed with a standard secp256k1 key; agent keys are never EVM style");
  const digest = claimDigest(claim);
  if (!digest.ok) return digest;
  return ok(key.signDigest(digest.value));
}

/**
 * Whether `signature` by `pubkey` signs `claim`, as `secp256k1_verify` on chain
 * decides it (high-S accepted). Malformed input is an error, a wrong signature `ok(false)`.
 */
export function verifyClaim(claim: Claim, pubkey: Uint8Array, signature: Uint8Array): Result<boolean> {
  if (!isCompressedPubkey(pubkey)) return invalidInput("a claim key must be 33 bytes, compressed secp256k1");
  if (signature.length !== 64) return invalidInput("a claim signature must be 64 bytes");
  const digest = claimDigest(claim);
  if (!digest.ok) return digest;
  try {
    return ok(Secp256k1.verifySignature(Secp256k1Signature.fromFixedLength(signature), digest.value, pubkey));
  } catch {
    return ok(false);
  }
}

/** The agent address of a 33-byte key, as the book derives it. */
export function agentAddressFromPubkey(pubkey: Uint8Array, prefix?: string): Result<string> {
  return addressOf("secp256k1", pubkey, prefix);
}

// ---------------------------------------------------------------- payout splits

/** One payee line of a split. */
export interface SplitLine {
  readonly address: string;
  /** Base units. */
  readonly amount: bigint;
  /** SHA-256 of the line's note, 64 lowercase hex digits. */
  readonly noteHash: string;
}

/** What approvers approve: a round, a split version and its lines in index order. */
export interface Split {
  readonly roundId: bigint;
  readonly splitVersion: bigint;
  readonly lines: readonly SplitLine[];
}

/** `tab-on-me/split/v1`, round id, split version, then `<address> <amount> <note hash hex>` per line. */
export function splitBytes(split: Split): Result<Uint8Array> {
  const round = checkInteger(split.roundId, "roundId", UINT64_MAX);
  if (!round.ok) return round;
  const version = checkInteger(split.splitVersion, "splitVersion", UINT64_MAX);
  if (!version.ok) return version;
  const lines = [SPLIT_DOMAIN, round.value, version.value];
  for (const [index, line] of split.lines.entries()) {
    if (!isMeAddress(line.address)) return invalidInput(`split line ${index} address is not a me1 address`);
    const amount = checkInteger(line.amount, `line ${index} amount`, UINT128_MAX);
    if (!amount.ok) return amount;
    if (!/^[0-9a-f]{64}$/.test(line.noteHash)) return invalidInput(`split line ${index} note hash must be 64 lowercase hex digits`);
    lines.push(`${line.address} ${amount.value} ${line.noteHash}`);
  }
  return ok(toUtf8(lines.join("\n")));
}

/** SHA-256 of {@link splitBytes}, lowercase hex, as `tab_split_sealed` shows it. */
export function splitHash(split: Split): Result<string> {
  const bytes = splitBytes(split);
  return bytes.ok ? ok(toHex(sha256(bytes.value))) : bytes;
}
