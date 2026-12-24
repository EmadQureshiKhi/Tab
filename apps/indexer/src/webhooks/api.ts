/**
 * What an address may do with its webhook subscriptions, each by one signed
 * request (`webhook-auth.ts` in `@tabai/chain` is the signed text).
 *
 * The checks run cheapest first, and nothing is stored or sent for anyone who
 * has no part in Tab: the shape and the URL's rules, the time left, the
 * signature, the address's part, that the request is new, then, for a new
 * subscription, that the endpoint repeats a challenge.
 */

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";

import { verifyWebhookRequest, webhookRequestBytes, WEBHOOK_REQUEST_MAX_AGE_SECS, type WebhookEventFilter, type WebhookRequest } from "@tabai/chain";
import type { MeNetwork } from "@tabai/shared";

import type { Sql } from "../db.js";
import { isTypeFilter } from "../events.js";
import { feedTip } from "../feed.js";
import { missing, refuse, Refusal } from "../v1/http.js";
import type { WebhookOperation } from "../v1/webhook-routes.js";
import { checkEndpoint, type Outbound } from "./outbound.js";
import { deriveSecret, messageHeaders } from "./secret.js";
import { hasPart, MAX_PER_ADDRESS, subscriptionsOf, subscriptionView, takeRequest, versionsInForce, type Subscription } from "./store.js";

/** A signed request's body, already checked against its schema. */
export interface SignedBody {
  readonly address: string;
  readonly publicKey: string;
  readonly signature: string;
  readonly expiresAt: number;
  readonly nonce: string;
  readonly url?: string;
  readonly filter?: WebhookEventFilter;
}

export interface WebhookApi {
  /** The name a signed request must carry. */
  readonly audience: string;
  handle(operation: WebhookOperation, id: string | null, body: SignedBody): Promise<unknown>;
}

export interface WebhookApiDeps {
  readonly sql: Sql;
  readonly network: MeNetwork;
  readonly masterKey: string;
  readonly audience: string;
  readonly outbound: Outbound;
  /** Unix seconds. */
  readonly now?: () => number;
  /** Told when there may be something to send. */
  readonly wake?: () => void;
}

/** A clock a little ahead of this one still signs a good request. */
const CLOCK_SLACK_SECS = 60;
/** Any fixed number: with an address's own hash, it orders that address's additions. */
const ADD_LOCK = 4_402_002;

const denied = (code: string, message: string): Refusal => new Refusal({ category: "AUTHORISATION", code, message, retryable: false });
const conflict = (code: string, message: string): Refusal => new Refusal({ category: "CONFLICT", code, message, retryable: false });

const same = (left: string, right: string): boolean => {
  const digest = (text: string) => createHash("sha256").update(text, "utf8").digest();
  return timingSafeEqual(digest(left), digest(right));
};

/**
 * Whether an answer is the challenge: the text itself, or `{"challenge": ...}`
 * and nothing more. An endpoint that sends back whatever it is sent has not
 * agreed to anything, and its answer holds more than the challenge.
 */
export function repeatsChallenge(answer: string, challenge: string): boolean {
  const text = answer.trim();
  if (same(text, challenge)) return true;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (typeof parsed === "string") return same(parsed, challenge);
    if (typeof parsed !== "object" || parsed === null || Object.keys(parsed).length !== 1) return false;
    const value = (parsed as Record<string, unknown>)["challenge"];
    return typeof value === "string" && same(value, challenge);
  } catch {
    return false;
  }
}

export function createWebhookApi(deps: WebhookApiDeps): WebhookApi {
  const { sql, network, masterKey, audience, outbound } = deps;
  const now = deps.now ?? (() => Math.floor(Date.now() / 1000));
  const wake = deps.wake ?? (() => {});
  const secretOf = (id: string, version: number): string => deriveSecret(masterKey, { chainId: network.chainId, id, version });
  const view = async (row: Subscription) => subscriptionView(row, (await feedTip(sql)).generation, now());

  /** Checks who signed what, and takes the request. */
  const authenticate = async (operation: WebhookOperation, id: string | null, body: SignedBody): Promise<void> => {
    const at = now();
    if (body.expiresAt <= at) throw denied("REQUEST_EXPIRED", "the signed request has run out; sign a new one");
    if (body.expiresAt > at + WEBHOOK_REQUEST_MAX_AGE_SECS + CLOCK_SLACK_SECS) {
      throw refuse("expiresAt", `a signed request may be good for at most ${WEBHOOK_REQUEST_MAX_AGE_SECS} seconds`);
    }
    const request: WebhookRequest = {
      chainId: network.chainId,
      audience,
      action: operation,
      address: body.address,
      id,
      url: body.url ?? null,
      filter: body.filter ?? null,
      expiresAt: body.expiresAt,
      nonce: body.nonce,
    };
    const bytes = webhookRequestBytes(request);
    if (!bytes.ok) throw refuse("body", bytes.error.message);
    const signed = verifyWebhookRequest(request, Buffer.from(body.publicKey, "hex"), Buffer.from(body.signature, "hex"));
    if (!signed.ok || !signed.value) {
      throw denied("SIGNATURE_INVALID", `the signature is not ${body.address}'s over this request for ${network.chainId} at ${audience}`);
    }
    // Who already holds one may always look after it, whatever became of their part since.
    if (!(await hasPart(sql, body.address)) && (operation === "add" || (await subscriptionsOf(sql, body.address)).length === 0)) {
      throw denied("NO_PART_IN_TAB", `${body.address} is no owner, agent, service or round member this index knows, so it cannot hold a webhook`);
    }
    if (!(await takeRequest(sql, createHash("sha256").update(bytes.value).digest("hex"), body.expiresAt, at))) {
      throw denied("REQUEST_REPLAYED", "this signed request was used before; sign a new one");
    }
  };

  const held = async (id: string | null, address: string): Promise<Subscription> => {
    const row = (await subscriptionsOf(sql, address)).find((entry) => entry.id === id);
    if (row === undefined) throw missing("WEBHOOK_NOT_FOUND", `${address} has no webhook ${String(id)}`);
    return row;
  };

  const full = () => conflict("TOO_MANY_WEBHOOKS", `an address may hold ${MAX_PER_ADDRESS} webhooks; remove one first`);

  const add = async ({ address, url, filter }: SignedBody & { url: string; filter: WebhookEventFilter }) => {
    if ((await subscriptionsOf(sql, address)).length >= MAX_PER_ADDRESS) throw full();
    const challenge = randomBytes(24).toString("base64url");
    const message = JSON.stringify({ type: "webhook.challenge", timestamp: new Date(now() * 1000).toISOString(), data: { challenge } });
    const sent = await outbound.post(url, message, {}, true);
    if (!sent.ok || !repeatsChallenge(sent.body, challenge)) {
      const why = sent.ok ? "it answered something else" : sent.reason;
      throw new Refusal({
        category: "CONFLICT",
        code: "CHALLENGE_FAILED",
        message: `the endpoint did not repeat the challenge: ${why}. Answer a webhook.challenge message with data.challenge alone, then ask again`,
        retryable: true,
      });
    }
    const id = `wh_${randomBytes(16).toString("hex")}`;
    const row = await sql.begin(async (tx) => {
      await tx`SELECT pg_advisory_xact_lock(${ADD_LOCK}, hashtext(${address}))`;
      if ((await subscriptionsOf(tx, address)).length >= MAX_PER_ADDRESS) return undefined;
      return (
        await tx<Subscription[]>`INSERT INTO indexer.webhook (id, address, url, types, service_id, did, round_id, created_at, position)
          SELECT ${id}, ${address}, ${url}, ${[...filter.types]}, ${filter.service}, ${filter.did}, ${filter.round}, ${now()}, last_seq FROM indexer.feed_state
          RETURNING *`
      )[0];
    });
    if (row === undefined) throw full();
    return { webhook: await view(row), secret: secretOf(id, 1) };
  };

  const test = async (row: Subscription) => {
    const at = now();
    const id = `test_${randomBytes(12).toString("hex")}`;
    const body = JSON.stringify({ id, type: "webhook.test", timestamp: new Date(at * 1000).toISOString(), data: { webhookId: row.id } });
    const secrets = versionsInForce(row, at).map((version) => secretOf(row.id, version));
    const sent = await outbound.post(row.url, body, messageHeaders(secrets, id, at, body));
    if (sent.ok) {
      // It answers again: go on from where it stopped, at once.
      await sql`UPDATE indexer.webhook SET status = 'active', paused_reason = NULL, failures = 0, failing_since = NULL, failure_reason = NULL,
        failure_event = NULL, next_attempt_at = 0 WHERE id = ${row.id}`;
      wake();
    }
    const after = (await sql<Subscription[]>`SELECT * FROM indexer.webhook WHERE id = ${row.id}`)[0] ?? row;
    return { webhook: await view(after), delivered: sent.ok, reason: sent.ok ? null : sent.reason };
  };

  return {
    audience,
    async handle(operation, id, body) {
      if (operation === "add") {
        const url = checkEndpoint(body.url ?? "", outbound.local);
        if (typeof url === "string") throw refuse("url", url);
        const unknown = body.filter?.types.find((type) => !isTypeFilter(type));
        if (unknown !== undefined) throw refuse("filter", `${JSON.stringify(unknown.slice(0, 60))} is no event type, no family such as round.*, and not *`);
      }
      await authenticate(operation, id, body);
      switch (operation) {
        case "add":
          return add(body as SignedBody & { url: string; filter: WebhookEventFilter });
        case "list":
          return Promise.all((await subscriptionsOf(sql, body.address)).map(view));
        case "test":
          return test(await held(id, body.address));
        case "rotate": {
          const row = await held(id, body.address);
          const [turned] = await sql<Subscription[]>`UPDATE indexer.webhook SET secret_version = secret_version + 1, rotated_at = ${now()} WHERE id = ${row.id} RETURNING *`;
          if (turned === undefined) throw missing("WEBHOOK_NOT_FOUND", `${body.address} has no webhook ${row.id}`);
          return { webhook: await view(turned), secret: secretOf(row.id, turned.secret_version) };
        }
        case "remove": {
          const row = await held(id, body.address);
          await sql`DELETE FROM indexer.webhook WHERE id = ${row.id}`;
          return { id: row.id, removed: true };
        }
      }
    },
  };
}
