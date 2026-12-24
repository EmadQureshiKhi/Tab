/**
 * Tab's data API for a project that builds on it: typed reads, the events
 * feed, and webhooks from both ends. Its answers' types are under `TabApi`
 * (`TabApi.Settlement`, `TabApi.EventOf<"round.closed">`).
 */

export { createTabApi } from "./client.js";
export type { TabApiClient, TabEventsOptions } from "./client.js";
export { TAB_API_URLS } from "./fetch.js";
export type { ApiFetch, ApiResponse, TabApiTarget } from "./fetch.js";
export { createTabWebhooks, tabWebhookChallenge, verifyTabWebhook } from "./webhooks.js";
export type { NewTabWebhook, TabWebhookMessage, TabWebhooks, TabWebhooksOptions, VerifyWebhookOptions, WebhookHeaders } from "./webhooks.js";
export type * as TabApi from "./schema.js";

// The text a subscription request signs, for a client that makes its own.
export { signWebhookRequest, webhookRequestBytes, WEBHOOK_DOMAIN, WEBHOOK_REQUEST_MAX_AGE_SECS } from "@tabai/chain";
export type { WebhookAction, WebhookEventFilter, WebhookRequest } from "@tabai/chain";
