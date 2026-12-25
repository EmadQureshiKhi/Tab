/**
 * The OpenAPI 3.1 document of `/v1`, generated from the route lists and the
 * schemas, never written by hand.
 *
 * Answers are published without `additionalProperties: false`: a client must
 * accept fields added later. The tests hold real answers to the strict
 * schemas, so nothing undocumented leaves.
 */

import { z } from "zod";

import { PUBLIC_TYPES } from "../events.js";
import { CONNECT_ROUTES, type ConnectRoute } from "./connect-routes.js";
import type { Route } from "./routes.js";
import * as s from "./schemas.js";
import { WEBHOOK_ROUTES, type WebhookRoute } from "./webhook-routes.js";

type Json = Record<string, unknown>;

export const API_VERSION = "1.0.0";
const REF = "#/components/schemas/";
const ref = (name: string): Json => ({ $ref: `${REF}${name}` });
/** Bodies a caller sends stay closed, so a misspelt field is refused rather than ignored. */
const CLOSED: ReadonlySet<string> = new Set(["ConnectAsk", "ConnectConsent", "NewConnectRequest", "NewWebhook", "SignedRequest", "WebhookFilter"]);

const idOf = (schema: z.ZodType): string => {
  const id = schema.meta()?.id;
  if (id === undefined) throw new Error("a schema the document names has no id");
  return id;
};

/** What zod writes and this document does not promise. */
function tidy({ jsonSchema }: { jsonSchema: Json }): void {
  if (jsonSchema["additionalProperties"] === false) delete jsonSchema["additionalProperties"];
  if (jsonSchema["maximum"] === Number.MAX_SAFE_INTEGER) delete jsonSchema["maximum"];
  if (jsonSchema["minimum"] === Number.MIN_SAFE_INTEGER) delete jsonSchema["minimum"];
  if (jsonSchema["format"] === "date-time") delete jsonSchema["pattern"];
}

const OPTIONS = { uri: (id: string) => `${REF}${id}`, override: tidy as never } as const;

/** Every named schema, by name. Reading the modules has registered each schema that has an id. */
export function components(): Record<string, Json> {
  const { schemas } = z.toJSONSchema(z.globalRegistry, OPTIONS);
  const out: Record<string, Json> = {};
  for (const name of Object.keys(schemas).sort()) {
    const { $schema: _schema, $id: _id, ...schema } = schemas[name] as Json;
    out[name] = CLOSED.has(name) ? { ...schema, additionalProperties: false } : schema;
  }
  out["Event"] = {
    ...out["Event"],
    discriminator: { propertyName: "type", mapping: Object.fromEntries(PUBLIC_TYPES.map((type) => [type, `${REF}${s.pascal(type)}Event`])) },
  };
  return out;
}

/** The parameters of a URL, from the schema that checks them. */
function parameters(schema: z.ZodObject, where: "path" | "query"): Json[] {
  return Object.entries(schema.shape as Record<string, z.ZodType>).map(([name, field]) => {
    const optional = field instanceof z.ZodOptional;
    const inner = optional ? (field.unwrap() as z.ZodType) : field;
    const id = inner.meta()?.id;
    const { $schema: _schema, description, ...json } = z.toJSONSchema(inner, { override: tidy as never }) as Json;
    return {
      name,
      in: where,
      required: !optional,
      description: field.meta()?.description ?? inner.meta()?.description ?? description,
      schema: id === undefined ? json : ref(id),
    };
  });
}

const FAILURES: Readonly<Record<string, string>> = {
  "400": "The request is not valid; `details.field` names the part that is wrong.",
  "404": "There is no such thing in the index.",
  "409": "The request conflicts with how things are now.",
  "429": "The client used up its minute; `Retry-After` says when to come back.",
  "500": "This service failed.",
  "503": "This service cannot answer that right now.",
};
const failures = (...statuses: string[]): Json =>
  Object.fromEntries(statuses.map((status) => [status, { description: FAILURES[status], content: { "application/json": { schema: ref("Error") } } }]));

const RATE_HEADERS: Json = {
  "RateLimit-Policy": { description: "The client's allowance: `q` points in `w` seconds.", schema: { type: "string" } },
  RateLimit: { description: "What is left of it: `r` points, for `t` more seconds.", schema: { type: "string" } },
};

const operation = (route: Route): Json => {
  const params = parameters(route.params, "path");
  const statuses = ["400", ...(params.length > 0 ? ["404"] : []), ...(route.id === "listEvents" ? ["409"] : []), "429", "500", "503"];
  return {
    operationId: route.id,
    tags: [route.tag],
    summary: route.summary,
    ...(route.notes === undefined ? {} : { description: route.notes }),
    ...(params.length + Object.keys(route.query.shape).length === 0 ? {} : { parameters: [...params, ...parameters(route.query, "query")] }),
    responses: {
      "200": { description: "The answer.", headers: RATE_HEADERS, content: { "application/json": { schema: ref(idOf(route.answer)) } } },
      ...failures(...statuses),
    },
    "x-rate-limit-cost": route.cost,
  };
};

const webhookOperation = (route: WebhookRoute, cost: number): Json => {
  const params = parameters(route.params, "path");
  return {
    operationId: route.id,
    tags: ["Webhooks"],
    summary: route.summary,
    ...(route.notes === undefined ? {} : { description: route.notes }),
    ...(params.length === 0 ? {} : { parameters: params }),
    requestBody: { required: true, content: { "application/json": { schema: ref(idOf(route.body)) } } },
    responses: {
      [String(route.status)]: { description: "Done.", headers: RATE_HEADERS, content: { "application/json": { schema: ref(idOf(route.answer)) } } },
      ...failures("400"),
      "403": { description: "The signature is wrong, out of date or already used, or the address has no part in Tab.", content: { "application/json": { schema: ref("Error") } } },
      ...failures("404", "409", "429", "500", "503"),
    },
    "x-rate-limit-cost": cost,
  };
};

const connectOperation = (route: ConnectRoute): Json => {
  const params = parameters(route.params, "path");
  return {
    operationId: route.id,
    tags: ["Connect"],
    summary: route.summary,
    ...(route.notes === undefined ? {} : { description: route.notes }),
    ...(params.length === 0 ? {} : { parameters: params }),
    ...(route.body === undefined ? {} : { requestBody: { required: true, content: { "application/json": { schema: ref(idOf(route.body)) } } } }),
    ...(route.readKey === "none" ? {} : { security: [...(route.readKey === "optional" ? [{}] : []), { readKey: [] }] }),
    responses: {
      [String(route.status)]: { description: "Done.", headers: RATE_HEADERS, content: { "application/json": { schema: ref(idOf(route.answer)) } } },
      ...failures("400"),
      "403": { description: "The signature or the read key is not the one this takes.", content: { "application/json": { schema: ref("Error") } } },
      ...failures("404", "409", "429", "500", "503"),
    },
  };
};

export interface DocumentOptions {
  readonly routes: readonly Route[];
  readonly chainId: string;
  readonly perMinute: number;
  readonly webhookCost: number;
}

export function openApiDocument({ routes, chainId, perMinute, webhookCost }: DocumentOptions): Json {
  const paths: Record<string, Json> = {};
  for (const route of routes) paths[`/v1${route.path}`] = { get: operation(route) };
  for (const route of WEBHOOK_ROUTES) paths[`/v1${route.path}`] = { post: webhookOperation(route, webhookCost) };
  for (const route of CONNECT_ROUTES) paths[`/v1${route.path}`] = { ...paths[`/v1${route.path}`], [route.method.toLowerCase()]: connectOperation(route) };
  return {
    openapi: "3.1.0",
    info: {
      title: "Tab data API",
      version: API_VERSION,
      summary: "Everything Tab's contracts on ME Network record, readable by anyone.",
      description: [
        `Services, people, tabs, deliveries, settlements, disputes and payout rounds, read from the chain (\`${chainId}\`) and served with where each row came from.`,
        "Fields may be added to an answer and values to a list of names; nothing is removed, renamed or given another meaning within `/v1`.",
        "Amounts are decimal strings in base units, with their denom.",
        "Times are unix seconds, except an event's `timestamp`.",
        "Every answer's `index` says how far the chain has been read.",
        `A client has ${perMinute} points a minute; a request costs one unless \`x-rate-limit-cost\` says more.`,
        "Any web page may call the GET routes, and those of Connect.",
      ].join("\n\n"),
    },
    servers: [{ url: "/" }],
    tags: [
      { name: "Network", description: "The index and the whole network." },
      { name: "Services", description: "Who bills through Tab, at what price, with what Bond." },
      { name: "People", description: "Owners, their credit and their agents." },
      { name: "Billing", description: "Tabs, deliveries, settlements and disputes." },
      { name: "Rounds", description: "Payout rounds and who was paid." },
      { name: "Events", description: "The feed of everything that happened." },
      { name: "Webhooks", description: "The same events, sent to an endpoint of yours. Every request is signed with an ME key." },
      { name: "Connect", description: "Where a website or an agent that asks to charge a person, and the page on which the person approves it, meet for a quarter of an hour. Approving happens on chain." },
    ],
    paths,
    webhooks: {
      event: {
        post: {
          summary: "What a subscribed endpoint receives.",
          description:
            "Signed as the Standard Webhooks specification describes: check `webhook-signature` over `webhook-id`, `webhook-timestamp` and the exact body. " +
            "`webhook-id` is the event's `id`, the same on every attempt.",
          requestBody: { required: true, content: { "application/json": { schema: ref("Event") } } },
          responses: { "2XX": { description: "Taken. Anything else, or no answer in five seconds, is tried again; `410` pauses the subscription at once." } },
        },
      },
      test: {
        post: {
          summary: "What the endpoint receives when its owner asks for a test; signed as an event is.",
          requestBody: { required: true, content: { "application/json": { schema: ref("WebhookTestMessage") } } },
          responses: { "2XX": { description: "Taken." } },
        },
      },
      challenge: {
        post: {
          summary: "What an endpoint receives before a subscription is made.",
          requestBody: { required: true, content: { "application/json": { schema: ref("WebhookChallengeMessage") } } },
          responses: { "2XX": { description: "The challenge, as text or as `{\"challenge\": ...}` and nothing else.", content: { "text/plain": { schema: { type: "string" } } } } },
        },
      },
    },
    components: {
      schemas: components(),
      securitySchemes: { readKey: { type: "http", scheme: "bearer", description: "The text whose SHA-256 the request was made with (`readKeyHash`)." } },
    },
  };
}
