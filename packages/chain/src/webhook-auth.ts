/**
 * The signed request that manages webhook subscriptions of a Tab data API,
 * byte for byte as the service checks it.
 *
 * Whoever holds an ME key (either style) signs these lines joined by `\n`, no
 * trailing newline:
 *
 *   tab-on-me/webhook/v1
 *   <chain id>
 *   <audience: the service's own name, such as https://api.example>
 *   <action: add, list, test, rotate or remove>
 *   <address: the me1... address asking>
 *   <subscription id, or - for add and list>
 *   <url, or - for every action but add>
 *   <filter as JSON with its keys in this order, or ->
 *   <expiry, unix seconds>
 *   <nonce, 16 to 64 of A-Z a-z 0-9 _ ->
 *
 * The first line keeps the signature from meaning anything else: no
 * transaction and no other text Tab asks a key to sign begins with it. The
 * chain and the audience keep it from working at another service, the expiry
 * and the nonce keep it from working twice.
 *
 * The signature is 64-byte compact secp256k1 over SHA-256 of the bytes for a
 * standard key and over Keccak-256 for an EVM-style key, as each signs
 * everything else. The key's style is not sent: it is the one whose address,
 * from the public key, is the address that asks.
 */

import { keccak256, Secp256k1, Secp256k1Signature, sha256 } from "@cosmjs/crypto";
import { toUtf8 } from "@cosmjs/encoding";
import { isMeAddress, ok, type Result } from "@tabai/shared";

import { addressOf, isCompressedPubkey, type MeKeyKind } from "./address.js";
import { invalidInput } from "./errors.js";
import type { MeKey } from "./keys.js";

/** First line of every signed webhook request. */
export const WEBHOOK_DOMAIN = "tab-on-me/webhook/v1";

export const WEBHOOK_ACTIONS = ["add", "list", "test", "rotate", "remove"] as const;
export type WebhookAction = (typeof WEBHOOK_ACTIONS)[number];

/** The longest a signed request may be good for, seconds from now. */
export const WEBHOOK_REQUEST_MAX_AGE_SECS = 600;

/** Which events a subscription is sent; every part that is not null must match. */
export interface WebhookEventFilter {
  /** Event types, families such as `round.*`, or `*`. */
  readonly types: readonly string[];
  readonly service: string | null;
  readonly did: string | null;
  readonly round: number | null;
}

/** What one signature binds. */
export interface WebhookRequest {
  readonly chainId: string;
  /** The name the service goes by, as its `/v1/status` says. */
  readonly audience: string;
  readonly action: WebhookAction;
  readonly address: string;
  /** The subscription a `test`, `rotate` or `remove` is about. */
  readonly id: string | null;
  /** What an `add` asks for. */
  readonly url: string | null;
  readonly filter: WebhookEventFilter | null;
  /** Unix seconds. */
  readonly expiresAt: number;
  readonly nonce: string;
}

const NONCE = /^[A-Za-z0-9_-]{16,64}$/;

/** The filter's one spelling: its keys in a fixed order. */
const filterText = (filter: WebhookEventFilter): string =>
  JSON.stringify({ types: [...filter.types], service: filter.service, did: filter.did, round: filter.round });

/** The exact bytes that are signed (hashed first). */
export function webhookRequestBytes(request: WebhookRequest): Result<Uint8Array> {
  const { action, id, url, filter, nonce, expiresAt } = request;
  if (!WEBHOOK_ACTIONS.includes(action)) return invalidInput("a webhook request's action is add, list, test, rotate or remove");
  if (!isMeAddress(request.address)) return invalidInput("a webhook request names a me1... address");
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= 0) return invalidInput("a webhook request's expiry is a whole number of unix seconds");
  if (!NONCE.test(nonce)) return invalidInput("a webhook request's nonce is 16 to 64 letters, digits, - or _");
  if ((action === "add") !== (url !== null && filter !== null)) return invalidInput("a url and a filter belong to an add request, and only to one");
  if ((action === "add" || action === "list") !== (id === null)) return invalidInput("a subscription id belongs to a test, rotate or remove request, and only to one");
  const lines = [WEBHOOK_DOMAIN, request.chainId, request.audience, action, request.address, id ?? "-", url ?? "-", filter === null ? "-" : filterText(filter), String(expiresAt), nonce];
  if (lines.some((line) => line.length === 0 || /[\n\r]/.test(line))) return invalidInput("no part of a webhook request may be empty or hold a line break");
  return ok(toUtf8(lines.join("\n")));
}

const digestOf = (kind: MeKeyKind, bytes: Uint8Array): Uint8Array => (kind === "ethsecp256k1" ? keccak256(bytes) : sha256(bytes));

/** Signs a request with an ME key of either style: 64 bytes, low-S. The key must be the address that asks. */
export function signWebhookRequest(request: WebhookRequest, key: MeKey): Result<Uint8Array> {
  if (key.address !== request.address) return invalidInput("the key does not belong to the address the request names");
  const bytes = webhookRequestBytes(request);
  return bytes.ok ? ok(key.signDigest(digestOf(key.kind, bytes.value))) : bytes;
}

/** Whether `signature` by `pubkey` signs `request` and `pubkey` is the key of the address it names, in either style. */
export function verifyWebhookRequest(request: WebhookRequest, pubkey: Uint8Array, signature: Uint8Array): Result<boolean> {
  if (!isCompressedPubkey(pubkey)) return invalidInput("a public key must be 33 bytes, compressed secp256k1");
  if (signature.length !== 64) return invalidInput("a signature must be 64 bytes");
  const bytes = webhookRequestBytes(request);
  if (!bytes.ok) return bytes;
  try {
    const kind = (["secp256k1", "ethsecp256k1"] as const).find((style) => {
      const address = addressOf(style, pubkey);
      return address.ok && address.value === request.address;
    });
    if (kind === undefined) return ok(false);
    return ok(Secp256k1.verifySignature(Secp256k1Signature.fromFixedLength(signature), digestOf(kind, bytes.value), pubkey));
  } catch {
    // Bytes that are no point of the curve, or no signature.
    return ok(false);
  }
}
