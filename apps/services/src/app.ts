/**
 * One service as a Hono app: `POST /<tool>` does the work and
 * `GET /healthz` answers. The services do no metering of their own; the
 * gateway in front of them does, and when `DEMO_SERVICES_TOKEN` is set they
 * refuse any caller that does not present it, so nothing reaches them around
 * the gateway.
 */

import { timingSafeEqual, createHash } from "node:crypto";

import { Hono } from "hono";
import { httpStatusOf, type Result, type TabError } from "@tabai/shared";

export const GATEWAY_TOKEN_HEADER = "X-Tab-Gateway-Token";

/** One tool: the JSON body in, the answer or a typed error out. */
export type ToolHandler = (body: Record<string, unknown>) => Promise<Result<unknown>> | Result<unknown>;

export interface ServiceOptions {
  readonly serviceId: string;
  readonly name: string;
  readonly tools: Readonly<Record<string, ToolHandler>>;
  readonly token?: string;
  /** The largest body accepted, in bytes. Default 256 KiB. */
  readonly maxBodyBytes?: number;
}

const digest = (value: string): Buffer => createHash("sha256").update(value, "utf8").digest();

/** Constant-time comparison of two secrets of any length. */
export const sameSecret = (given: string, expected: string): boolean => timingSafeEqual(digest(given), digest(expected));

const failure = (error: TabError): Response =>
  new Response(JSON.stringify({ ok: false, error: { category: error.category, code: error.code, message: error.message, retryable: error.retryable } }), {
    status: httpStatusOf(error),
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });

export function createService(options: ServiceOptions): Hono {
  const app = new Hono();
  const limit = options.maxBodyBytes ?? 256 * 1024;

  app.get("/healthz", (c) => c.json({ status: "ok", serviceId: options.serviceId, tools: Object.keys(options.tools) }));

  app.post("/:tool", async (c) => {
    if (options.token !== undefined && !sameSecret(c.req.header(GATEWAY_TOKEN_HEADER) ?? "", options.token)) {
      return failure({ category: "AUTHORISATION", code: "GATEWAY_TOKEN_REQUIRED", message: "this service is reached through the Tab gateway", retryable: false });
    }
    const handler = options.tools[c.req.param("tool")];
    if (handler === undefined) return failure({ category: "NOT_FOUND", code: "TOOL_UNKNOWN", message: `${options.serviceId} has no tool ${c.req.param("tool")}`, retryable: false });
    const text = await c.req.text();
    if (Buffer.byteLength(text, "utf8") > limit) return failure({ category: "VALIDATION", code: "BODY_TOO_LARGE", message: `the body is larger than ${limit} bytes`, retryable: false });
    let body: unknown = {};
    if (text.trim() !== "") {
      try {
        body = JSON.parse(text) as unknown;
      } catch {
        return failure({ category: "VALIDATION", code: "BODY_NOT_JSON", message: "send a JSON object", retryable: false });
      }
    }
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return failure({ category: "VALIDATION", code: "BODY_NOT_OBJECT", message: "send a JSON object", retryable: false });
    }
    const answer = await handler(body as Record<string, unknown>);
    if (!answer.ok) return failure(answer.error);
    return c.json({ ok: true, service: options.serviceId, tool: c.req.param("tool"), result: answer.value });
  });

  app.notFound(() => failure({ category: "NOT_FOUND", code: "ROUTE_NOT_FOUND", message: "tools are POST /<tool>", retryable: false }));
  app.onError(() => failure({ category: "INTERNAL", code: "INTERNAL", message: `${options.name} failed on this request`, retryable: true }));
  return app;
}
