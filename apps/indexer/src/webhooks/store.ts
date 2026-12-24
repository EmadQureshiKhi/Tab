/** Webhook subscriptions as they are stored, and who may hold one. */

import type { WebhookEventFilter } from "@tabai/chain";

import type { Db } from "../db.js";
import { feedCursor } from "../feed.js";
import { ROTATION_OVERLAP_SECS } from "./secret.js";

export const MAX_PER_ADDRESS = 5;

export interface Subscription {
  readonly id: string;
  readonly address: string;
  readonly url: string;
  readonly types: readonly string[];
  readonly service_id: string | null;
  readonly did: string | null;
  readonly round_id: number | null;
  readonly secret_version: number;
  readonly rotated_at: number | null;
  readonly status: "active" | "paused";
  readonly paused_reason: string | null;
  readonly created_at: number;
  readonly position: number;
  readonly delivered_at: number | null;
  readonly delivered_id: string | null;
  readonly failures: number;
  readonly failing_since: number | null;
  readonly failure_reason: string | null;
  readonly failure_event: string | null;
  readonly next_attempt_at: number;
}

export const filterOf = (row: Subscription): WebhookEventFilter => ({ types: row.types, service: row.service_id, did: row.did, round: row.round_id });

/** The versions of the secret a message is signed with now: the current one, and for a day after a rotation the one before. */
export function versionsInForce(row: Subscription, now: number): readonly number[] {
  const both = row.secret_version > 1 && row.rotated_at !== null && now < row.rotated_at + ROTATION_OVERLAP_SECS;
  return both ? [row.secret_version, row.secret_version - 1] : [row.secret_version];
}

/** A subscription as its owner sees it (`Webhook` in `v1/schemas.ts`). */
export const subscriptionView = (row: Subscription, generation: string, now: number) => ({
  id: row.id,
  address: row.address,
  url: row.url,
  filter: filterOf(row),
  status: row.status,
  pausedReason: row.paused_reason,
  secretVersion: row.secret_version,
  previousSecretUntil: versionsInForce(row, now).length === 2 ? (row.rotated_at as number) + ROTATION_OVERLAP_SECS : null,
  createdAt: row.created_at,
  lastDeliveredAt: row.delivered_at,
  lastDeliveredId: row.delivered_id,
  failure:
    row.failing_since === null
      ? null
      : { since: row.failing_since, count: row.failures, reason: row.failure_reason ?? "", eventId: row.failure_event, nextAttemptAt: row.next_attempt_at },
  position: feedCursor(generation, row.position),
});

/** Whether the index knows an address as someone with a part in Tab: an owner, a service's owner or operator, an agent, or a round's creator or approver. */
export async function hasPart(sql: Db, address: string): Promise<boolean> {
  const rows = await sql<{ yes: boolean }[]>`SELECT
    EXISTS (SELECT 1 FROM indexer.owner WHERE main = ${address})
    OR EXISTS (SELECT 1 FROM indexer.service WHERE owner = ${address})
    OR EXISTS (SELECT 1 FROM indexer.service WHERE operator = ${address})
    OR EXISTS (SELECT 1 FROM indexer.agent WHERE agent = ${address} AND NOT revoked)
    OR EXISTS (SELECT 1 FROM indexer.round WHERE creator = ${address})
    OR EXISTS (SELECT 1 FROM indexer.round WHERE approvers @> ARRAY[${address}]::text[]) AS yes`;
  return rows[0]?.yes === true;
}

export const subscriptionsOf = (sql: Db, address: string): Promise<Subscription[]> =>
  sql<Subscription[]>`SELECT * FROM indexer.webhook WHERE address = ${address} ORDER BY created_at, id`;

/** Marks a signed request as taken. False when it was taken before. */
export async function takeRequest(sql: Db, digest: string, expiresAt: number, now: number): Promise<boolean> {
  await sql`DELETE FROM indexer.webhook_request WHERE expires_at < ${now}`;
  return (await sql`INSERT INTO indexer.webhook_request (digest, expires_at) VALUES (${digest}, ${expiresAt}) ON CONFLICT DO NOTHING`).count === 1;
}
