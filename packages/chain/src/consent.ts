/**
 * The agent's consent to be added to an owner, byte for byte as tab-book
 * checks it in `add_agent`.
 *
 * An owner registers an agent by its public key, and the book requires the
 * agent key's own signature over four lines joined by `\n`, no trailing
 * newline: `tab-on-me/add-agent/v1`, the chain id, the tab-book address and the
 * owner's DID. So an owner cannot bind a key whose holder never agreed to bill
 * that person, and a consent signed for one chain, book or person does not
 * work for another.
 *
 * The signature is 64-byte compact secp256k1 (`r` then `s`, low-S, RFC 6979)
 * over SHA-256 of those bytes, by a standard key: agents are never EVM style.
 * `contracts/packages/tab-types/golden/claims.json` carries the `add_agent`
 * vectors the tests check against.
 */

import { Secp256k1, Secp256k1Signature, sha256 } from "@cosmjs/crypto";
import { toUtf8 } from "@cosmjs/encoding";
import { ok, type Result } from "@tabai/shared";

import type { ClaimKey } from "./claims.js";
import { invalidInput } from "./errors.js";
import { isCompressedPubkey } from "./address.js";

/** First line of every add-agent consent. */
export const ADD_AGENT_DOMAIN = "tab-on-me/add-agent/v1";

/** What one consent binds. */
export interface AddAgentConsent {
  readonly chainId: string;
  /** The tab-book contract address. */
  readonly book: string;
  /** The owner's ME ID number (DID). */
  readonly ownerDid: string;
}

/** The exact bytes the agent signs (hashed first). */
export function addAgentConsentBytes(consent: AddAgentConsent): Result<Uint8Array> {
  const lines: string[] = [ADD_AGENT_DOMAIN];
  for (const [value, label] of [
    [consent.chainId, "chainId"],
    [consent.book, "book"],
    [consent.ownerDid, "ownerDid"],
  ] as const) {
    if (typeof value !== "string" || value.length === 0) return invalidInput(`consent ${label} must be a non-empty string`);
    if (/[\n\r]/.test(value)) return invalidInput(`consent ${label} must not contain a line break`);
    lines.push(value);
  }
  return ok(toUtf8(lines.join("\n")));
}

/** SHA-256 of {@link addAgentConsentBytes}. */
export function addAgentConsentDigest(consent: AddAgentConsent): Result<Uint8Array> {
  const bytes = addAgentConsentBytes(consent);
  return bytes.ok ? ok(sha256(bytes.value)) : bytes;
}

/** Signs a consent with the agent's key: 64 bytes, low-S. Refuses an EVM-style key. */
export function signAddAgentConsent(consent: AddAgentConsent, key: ClaimKey): Result<Uint8Array> {
  if (key.kind !== "secp256k1") return invalidInput("an agent consents with a standard secp256k1 key; agent keys are never EVM style");
  const digest = addAgentConsentDigest(consent);
  if (!digest.ok) return digest;
  return ok(key.signDigest(digest.value));
}

/** Whether `signature` by `pubkey` signs `consent`, as `secp256k1_verify` decides it (high-S accepted). */
export function verifyAddAgentConsent(consent: AddAgentConsent, pubkey: Uint8Array, signature: Uint8Array): Result<boolean> {
  if (!isCompressedPubkey(pubkey)) return invalidInput("an agent key must be 33 bytes, compressed secp256k1");
  if (signature.length !== 64) return invalidInput("a consent signature must be 64 bytes");
  const digest = addAgentConsentDigest(consent);
  if (!digest.ok) return digest;
  try {
    return ok(Secp256k1.verifySignature(Secp256k1Signature.fromFixedLength(signature), digest.value, pubkey));
  } catch {
    return ok(false);
  }
}
