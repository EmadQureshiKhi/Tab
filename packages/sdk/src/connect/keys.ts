/**
 * The keys a website holds for its customers, all made from one secret.
 *
 * Each connection of each customer has a key of its own: per use has one, and so
 * has every plan. tab-book takes a key once and never again, so a connection that
 * ended goes on with the next key, its next `generation`. Nothing needs storing:
 * the same secret makes the same keys on every server and after every restart.
 *
 * The key signs what a customer is charged, and only the service's operator can
 * record it, so neither the secret nor the operator's key is enough alone.
 *
 * The note a request carries for this server (`ref`) is sealed with the same
 * secret. Tab and the relay pass it on and cannot read it.
 */

import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";

import { MeKey } from "@tabai/chain";
import { ok, type Result } from "@tabai/shared";

import { validationError } from "../errors.js";

const KEY_DOMAIN = "tab-on-me/connect-key/v1";
const READ_DOMAIN = "tab-on-me/connect-read-key/v1";
const NOTE_DOMAIN = "tab-on-me/connect-note/v1";
const CHARGE_DOMAIN = "tab-on-me/connect-charge/v1";

const MIN_SECRET_BYTES = 32;
const MAX_CUSTOMER_BYTES = 200;

/** One key of one customer: which connection it is for, and which of its keys. */
export interface KeyRef {
  /** The website's own id of the customer. */
  readonly customer: string;
  /** `usage`, or `plan:` and the plan's id. */
  readonly connection: string;
  /** From 1. */
  readonly generation: number;
}

export interface CustomerKey extends KeyRef {
  readonly key: MeKey;
  /** What reads at the relay who wants to approve this key. */
  readonly readKey: string;
}

/** What a request tells the server that made it, once it comes back. */
export interface RequestNote extends KeyRef {
  /** The request's own nonce. */
  readonly nonce: string;
  /** Unix seconds. */
  readonly expiresAt: number;
}

export interface CustomerKeys {
  keyOf(ref: KeyRef): CustomerKey;
  seal(note: RequestNote): string;
  /** The note, when this server sealed it. */
  open(sealed: string): RequestNote | undefined;
  /**
   * What marks one charge on chain, as the claim's request hash: made of the
   * customer and the website's own id for the charge, so one made before is found
   * again, under whichever of their keys. Nobody without the secret can tell what
   * it stands for.
   */
  chargeMark(customer: string, id: string): Uint8Array;
}

/** What is wrong with a customer id, or undefined. */
export function customerProblem(id: unknown): string | undefined {
  if (typeof id !== "string" || id === "") return "a customer is named by the id your app knows them by, as text";
  return Buffer.byteLength(id) > MAX_CUSTOMER_BYTES ? `a customer id is at most ${MAX_CUSTOMER_BYTES} bytes` : undefined;
}

const secretBytes = (secret: string | Uint8Array): Uint8Array => (typeof secret === "string" ? Buffer.from(secret, "utf8") : secret);

/** The keys of one service on one book. */
export function createCustomerKeys(secret: string | Uint8Array, scope: { readonly chainId: string; readonly book: string; readonly serviceId: string }): Result<CustomerKeys> {
  const bytes = secretBytes(secret);
  if (bytes.length < MIN_SECRET_BYTES || new Set(bytes).size < 8) {
    return validationError("CONNECT_SECRET_WEAK", `the connect secret is ${MIN_SECRET_BYTES} random bytes or more, for example the output of \`openssl rand -hex 32\`; every customer key is made from it, so keep it as you keep the operator's key, and never change it`);
  }
  const { chainId, book, serviceId } = scope;
  // Written as JSON, so no two different lists of parts can read as one text.
  const mac = (domain: string, ...parts: readonly (string | number)[]): Buffer =>
    createHmac("sha256", bytes).update(JSON.stringify([domain, chainId, book, serviceId, ...parts])).digest();
  const noteKey = mac(NOTE_DOMAIN);

  return ok({
    keyOf({ customer, connection, generation }) {
      for (let counter = 0; ; counter += 1) {
        const made = MeKey.fromPrivateKey(mac(KEY_DOMAIN, customer, connection, generation, counter));
        // Fewer than one in 2^127 of all 32-byte values is no key.
        if (made.ok) return { customer, connection, generation, key: made.value, readKey: mac(READ_DOMAIN, customer, connection, generation).toString("base64url") };
      }
    },
    seal({ customer, connection, generation, nonce, expiresAt }) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", noteKey, iv);
      const text = Buffer.concat([cipher.update(JSON.stringify([customer, connection, generation, nonce, expiresAt]), "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), text]).toString("base64url");
    },
    open(sealed) {
      try {
        const all = Buffer.from(sealed, "base64url");
        const decipher = createDecipheriv("aes-256-gcm", noteKey, all.subarray(0, 12), { authTagLength: 16 });
        decipher.setAuthTag(all.subarray(12, 28));
        const text = Buffer.concat([decipher.update(all.subarray(28)), decipher.final()]).toString("utf8");
        const [customer, connection, generation, nonce, expiresAt] = JSON.parse(text) as [string, string, number, string, number];
        return { customer, connection, generation, nonce, expiresAt };
      } catch {
        return undefined;
      }
    },
    chargeMark: (customer, id) => mac(CHARGE_DOMAIN, customer, id),
  });
}
