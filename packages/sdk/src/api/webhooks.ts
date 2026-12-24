/**
 * Webhooks from both ends: the receiver's check of a message, and the signed
 * requests that make and look after a subscription.
 *
 * Messages follow the Standard Webhooks specification, so any of its libraries
 * can check them too.
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import { signWebhookRequest, type MeKey, type WebhookAction, type WebhookEventFilter } from "@tabai/chain";
import { ME_MAINNET, ME_TESTNET, ok, type Result } from "@tabai/shared";

import { fail, validationError } from "../errors.js";
import { createTabApi } from "./client.js";
import { apiOrigin, request, type TabApiTarget } from "./fetch.js";
import type { Event, EventType, Webhook, WebhookRemoved, WebhookSecret, WebhookTest, WebhookTestMessage } from "./schema.js";

// --------------------------------------------------------------- receiving

/** What a subscribed endpoint receives once it has the secret. */
export type TabWebhookMessage = Event | WebhookTestMessage;

/** `Headers`, or the plain object a Node server has. */
export type WebhookHeaders = { get(name: string): string | null } | Readonly<Record<string, string | readonly string[] | undefined>>;

export interface VerifyWebhookOptions {
  /** How far the message's time may be from this machine's, seconds. Defaults to 300. */
  readonly toleranceSecs?: number;
  /** Unix seconds; for tests. */
  readonly now?: () => number;
}

const headerOf = (headers: WebhookHeaders, name: string): string | undefined => {
  if (typeof (headers as { get?: unknown }).get === "function") return (headers as { get(name: string): string | null }).get(name) ?? undefined;
  const found = Object.entries(headers as Readonly<Record<string, string | readonly string[] | undefined>>).find(([key]) => key.toLowerCase() === name)?.[1];
  return typeof found === "string" ? found : undefined;
};

const refused = (code: string, message: string): Result<never> => fail("AUTHORISATION", code, message);

/**
 * Checks that a message is Tab's and hands it back read. Answer the request
 * 2xx once you have it, or it comes again; `id` is the same each time.
 *
 * `body` is the request's body exactly as it arrived, before any JSON parsing.
 * `secret` is the `whsec_...` shown when the webhook was made; pass the old one
 * and the new one while you change them over. An unset one is an error result.
 */
export function verifyTabWebhook(body: string | Uint8Array, headers: WebhookHeaders, secret: string | readonly string[] | undefined, options: VerifyWebhookOptions = {}): Result<TabWebhookMessage> {
  if (typeof body !== "string" && !(body instanceof Uint8Array)) return validationError("WEBHOOK_BODY_INVALID", "pass the body as it arrived, text or bytes, not what a framework parsed from it");
  const secrets = Array.isArray(secret) ? (secret as readonly string[]) : [secret as string];
  if (secrets.length === 0 || !secrets.every((one) => /^whsec_[A-Za-z0-9+/]{32,}={0,2}$/.test(one))) return validationError("WEBHOOK_SECRET_INVALID", "a webhook secret is `whsec_` and base64, as it was shown when the webhook was made");
  const id = headerOf(headers, "webhook-id");
  const time = headerOf(headers, "webhook-timestamp");
  const signatures = headerOf(headers, "webhook-signature");
  if (id === undefined || time === undefined || signatures === undefined) return refused("WEBHOOK_UNSIGNED", "the request has no webhook-id, webhook-timestamp and webhook-signature");

  const bytes = typeof body === "string" ? Buffer.from(body, "utf8") : Buffer.from(body.buffer, body.byteOffset, body.byteLength);
  const given = signatures.split(" ").flatMap((entry) => (entry.startsWith("v1,") ? [Buffer.from(entry.slice(3), "base64")] : []));
  const signed = secrets.some((one) => {
    const expected = createHmac("sha256", Buffer.from(one.slice("whsec_".length), "base64")).update(`${id}.${time}.`, "utf8").update(bytes).digest();
    return given.some((signature) => signature.length === expected.length && timingSafeEqual(signature, expected));
  });
  if (!signed) return refused("WEBHOOK_SIGNATURE_INVALID", "the signature is not this secret's over this message");
  const now = options.now?.() ?? Math.floor(Date.now() / 1000);
  if (!/^\d{1,12}$/.test(time) || Math.abs(now - Number(time)) > (options.toleranceSecs ?? 300)) return refused("WEBHOOK_TIME_INVALID", "the message was signed too long ago, or this machine's clock is wrong");
  try {
    return ok(JSON.parse(bytes.toString("utf8")) as TabWebhookMessage);
  } catch {
    return validationError("WEBHOOK_BODY_INVALID", "the message is not JSON");
  }
}

/**
 * The text to answer (with 200) when a request is the challenge an endpoint
 * gets before its webhook is made, or `undefined` when it is anything else.
 * The challenge is not signed: there is no secret yet.
 */
export function tabWebhookChallenge(body: string | Uint8Array): string | undefined {
  try {
    const message = JSON.parse(typeof body === "string" ? body : Buffer.from(body).toString("utf8")) as { type?: unknown; data?: { challenge?: unknown } };
    const challenge = message.data?.challenge;
    return message.type === "webhook.challenge" && typeof challenge === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(challenge) ? challenge : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------- managing

export interface TabWebhooksOptions extends TabApiTarget {
  /** The key of an address with a part in Tab: a service's owner or operator, a registered owner, an agent, or a round's creator or approver. */
  readonly key: MeKey;
  /** Unix seconds; for tests. */
  readonly now?: () => number;
}

export interface NewTabWebhook {
  /** An https address on port 443 that answers the challenge (`tabWebhookChallenge`). */
  readonly url: string;
  /** Event types, or families such as `round.*`. Every type without it. */
  readonly types?: readonly (EventType | `${string}.*`)[];
  /** Only events about this service, this person or this round. */
  readonly service?: string;
  readonly did?: string;
  readonly round?: number;
}

/** The webhooks of one address. Every call is signed with its key, which stays here; nothing goes on chain. */
export interface TabWebhooks {
  /** Makes one. Its secret is in this answer and is never shown again. */
  add(webhook: NewTabWebhook): Promise<Result<WebhookSecret>>;
  list(): Promise<Result<readonly Webhook[]>>;
  /** Sends a test message now. When it is taken, a paused webhook goes on from where it stopped. */
  test(id: string): Promise<Result<WebhookTest>>;
  /** A new secret. For a day messages are signed with the old one too. */
  rotate(id: string): Promise<Result<WebhookSecret>>;
  remove(id: string): Promise<Result<WebhookRemoved>>;
}

/** How long a signed request is good for. */
const GOOD_FOR_SECS = 120;

export function createTabWebhooks(options: TabWebhooksOptions): TabWebhooks {
  const { key } = options;
  const now = options.now ?? (() => Math.floor(Date.now() / 1000));

  const ask = async (action: WebhookAction, id: string | null = null, added: { url: string; filter: WebhookEventFilter } | null = null): Promise<Result<unknown>> => {
    const origin = apiOrigin(options);
    if (!origin.ok) return origin;
    if (id !== null && !/^[\w-]{1,64}$/.test(id)) return validationError("WEBHOOK_ID_INVALID", "a webhook's id looks like wh_0123...");
    const status = await createTabApi(options).getStatus();
    if (!status.ok) return status;
    const { chainId } = status.value.index;
    const { webhooks } = status.value.data;
    if (!webhooks.enabled) return fail("UNAVAILABLE", "WEBHOOKS_OFF", `${origin.value} does not send webhooks`);
    // The signature names the service it is for. That is the address this client was given, never what
    // the service says of itself, or one service could have a request signed that works at another.
    if (webhooks.audience !== origin.value) {
      return fail("CONFLICT", "AUDIENCE_MISMATCH", `${origin.value} takes signed requests as ${String(webhooks.audience)}; use that address as baseUrl if it is the one you mean`);
    }
    if (options.network !== undefined && chainId !== { testnet: ME_TESTNET, mainnet: ME_MAINNET }[options.network].chainId) return fail("CONFLICT", "CHAIN_MISMATCH", `${origin.value} reads ${chainId}, not ${options.network}`);
    const signedRequest = {
      chainId,
      audience: origin.value,
      action,
      address: key.address,
      id,
      url: added?.url ?? null,
      filter: added?.filter ?? null,
      expiresAt: now() + GOOD_FOR_SECS,
      nonce: randomBytes(18).toString("base64url"),
    };
    const signature = signWebhookRequest(signedRequest, key);
    if (!signature.ok) return signature;
    const answer = await request(options, "POST", `/v1/webhooks${id === null ? (action === "list" ? "/list" : "") : `/${id}/${action}`}`, {
      address: key.address,
      publicKey: Buffer.from(key.pubkey).toString("hex"),
      signature: Buffer.from(signature.value).toString("hex"),
      expiresAt: signedRequest.expiresAt,
      nonce: signedRequest.nonce,
      ...added,
    });
    return answer.ok ? ok(answer.value["data"]) : answer;
  };

  return {
    add: ({ url, types, service, did, round }) =>
      ask("add", null, { url, filter: { types: types ?? ["*"], service: service ?? null, did: did ?? null, round: round ?? null } }) as Promise<Result<WebhookSecret>>,
    list: () => ask("list") as Promise<Result<readonly Webhook[]>>,
    test: (id) => ask("test", id) as Promise<Result<WebhookTest>>,
    rotate: (id) => ask("rotate", id) as Promise<Result<WebhookSecret>>,
    remove: (id) => ask("remove", id) as Promise<Result<WebhookRemoved>>,
  };
}
