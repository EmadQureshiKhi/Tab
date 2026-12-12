/**
 * The agent key's consent in `add_agent`, byte for byte as tab-book checks it.
 *
 * The agent key signs SHA-256 of four lines joined by `\n`, no trailing
 * newline: `tab-on-me/add-agent/v1`, the chain id, the tab-book address and
 * the owner's DID. The signature is 64-byte compact secp256k1 (`r` then `s`);
 * like `secp256k1_verify`, a high-S signature is accepted. A consent signed
 * for one chain, book or person does not verify for another.
 * `golden/claims.json` in tab-types (`add_agent`) holds the vectors.
 */

import { secp256k1 } from "@noble/curves/secp256k1.js";

import { sha256Bytes } from "./bytes.js";

/** First line of every add-agent consent. */
export const ADD_AGENT_DOMAIN = "tab-on-me/add-agent/v1";

/** The consent bytes as text, or `undefined` when a part holds a line break. */
export function addAgentConsentText(chainId: string, book: string, ownerDid: string): string | undefined {
  const parts = [chainId, book, ownerDid];
  if (parts.some((part) => part.length === 0 || /[\n\r]/.test(part))) return undefined;
  return [ADD_AGENT_DOMAIN, ...parts].join("\n");
}

/** Whether `signature` (64 bytes) by the 33-byte compressed `publicKey` signs the consent for this chain, book and person. */
export function verifyAddAgentConsent(chainId: string, book: string, ownerDid: string, publicKey: Uint8Array, signature: Uint8Array): boolean {
  const text = addAgentConsentText(chainId, book, ownerDid);
  if (text === undefined || publicKey.length !== 33 || signature.length !== 64) return false;
  try {
    return secp256k1.verify(signature, sha256Bytes(text), publicKey, { prehash: false, lowS: false, format: "compact" });
  } catch {
    return false;
  }
}
