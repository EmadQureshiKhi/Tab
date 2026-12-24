/**
 * Signing secrets and signatures, as the Standard Webhooks specification has
 * them, so a receiver can check a message with any of its libraries.
 *
 * A secret is `whsec_` and 32 bytes in base64. It is not stored anywhere: it is
 * the HMAC of the chain, the subscription's id and its secret's version under
 * the service's own key, so a copy of the database gives no one a secret.
 */

import { createHmac } from "node:crypto";

export const SECRET_PREFIX = "whsec_";
const DOMAIN = "tab-on-me/webhook-secret/v1";

/** After a rotation, how long messages are signed with the previous secret too. */
export const ROTATION_OVERLAP_SECS = 24 * 60 * 60;

export interface SecretOf {
  readonly chainId: string;
  readonly id: string;
  readonly version: number;
}

export const deriveSecret = (masterKey: string, { chainId, id, version }: SecretOf): string =>
  SECRET_PREFIX + createHmac("sha256", masterKey).update([DOMAIN, chainId, id, String(version)].join("\n"), "utf8").digest("base64");

/** `v1,<base64>` over `<id>.<timestamp>.<body>`. */
export const signMessage = (secret: string, id: string, timestamp: number, body: string): string =>
  `v1,${createHmac("sha256", Buffer.from(secret.slice(SECRET_PREFIX.length), "base64")).update(`${id}.${timestamp}.${body}`, "utf8").digest("base64")}`;

/** The headers of one message; a signature per secret in force, separated by spaces. */
export const messageHeaders = (secrets: readonly string[], id: string, timestamp: number, body: string): Record<string, string> => ({
  "webhook-id": id,
  "webhook-timestamp": String(timestamp),
  "webhook-signature": secrets.map((secret) => signMessage(secret, id, timestamp, body)).join(" "),
});
