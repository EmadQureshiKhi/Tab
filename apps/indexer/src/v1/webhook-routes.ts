/**
 * The webhook operations as the mount, the OpenAPI document and the page read
 * them. How they work is in `webhooks/`.
 */

import { z } from "zod";

import * as s from "./schemas.js";

export type WebhookOperation = "add" | "list" | "test" | "rotate" | "remove";

export interface WebhookRoute {
  readonly id: string;
  readonly operation: WebhookOperation;
  readonly path: string;
  readonly summary: string;
  readonly notes?: string;
  readonly params: z.ZodObject;
  readonly body: z.ZodObject;
  readonly status: 200 | 201;
  readonly answer: z.ZodObject;
}

const ID = z.strictObject({ id: z.string().regex(/^wh_[0-9a-f]{32}$/).describe("The subscription.") });

const answer = (id: string, data: z.ZodType) => z.strictObject({ data }).meta({ id: `${id}Answer` });

export const WEBHOOK_ROUTES: readonly WebhookRoute[] = [
  {
    id: "addWebhook",
    operation: "add",
    path: "/webhooks",
    summary: "Subscribe an endpoint to events from now on.",
    notes:
      "The address must have a part in Tab: a service's owner or operator, a registered owner, an agent, or a round's creator or approver. " +
      "The endpoint is asked to repeat a challenge before the subscription exists. An address may hold five. " +
      "Every event the filter matches is sent, in the feed's order, except a `credit.limit_set` that changes neither the limit nor the tier.",
    params: z.strictObject({}),
    body: s.NewWebhook,
    status: 201,
    answer: answer("AddWebhook", s.WebhookSecret),
  },
  {
    id: "listWebhooks",
    operation: "list",
    path: "/webhooks/list",
    summary: "The subscriptions of the address that signed.",
    params: z.strictObject({}),
    body: s.SignedRequest,
    status: 200,
    answer: answer("ListWebhooks", z.array(s.Webhook)),
  },
  {
    id: "testWebhook",
    operation: "test",
    path: "/webhooks/{id}/test",
    summary: "Send one `webhook.test` message now; when it is taken, a paused subscription goes on from where it stopped.",
    params: ID,
    body: s.SignedRequest,
    status: 200,
    answer: answer("TestWebhook", s.WebhookTest),
  },
  {
    id: "rotateWebhookSecret",
    operation: "rotate",
    path: "/webhooks/{id}/rotate",
    summary: "Replace the signing secret; for a day, messages are signed with both.",
    params: ID,
    body: s.SignedRequest,
    status: 200,
    answer: answer("RotateWebhookSecret", s.WebhookSecret),
  },
  {
    id: "removeWebhook",
    operation: "remove",
    path: "/webhooks/{id}/remove",
    summary: "End a subscription.",
    params: ID,
    body: s.SignedRequest,
    status: 200,
    answer: answer("RemoveWebhook", s.WebhookRemoved),
  },
];
