/** What every `/v1` route shares: how a request is read, how a failure leaves, and a small cache for the answers that cost most. */

import { httpStatusOf, type Result, type TabError } from "@tabai/shared";
import type { Context } from "hono";
import { z } from "zod";

/** A failure on its way out. Thrown anywhere under `/v1` and answered in the one error shape. */
export class Refusal extends Error {
  readonly error: TabError;
  readonly status: number;
  readonly retryAfterSeconds: number | undefined;

  constructor(error: TabError, options: { readonly status?: number; readonly retryAfterSeconds?: number } = {}) {
    super(error.message);
    this.error = error;
    this.status = options.status ?? httpStatusOf(error);
    this.retryAfterSeconds = options.retryAfterSeconds;
  }
}

export const refuse = (field: string, message: string, code = `${field.replace(/([A-Z])/g, "_$1").toUpperCase()}_INVALID`): Refusal =>
  new Refusal({ category: "VALIDATION", code, message, retryable: false, details: { field } });

export const missing = (code: string, message: string): Refusal => new Refusal({ category: "NOT_FOUND", code, message, retryable: false });

export const busy = (code: string, message: string, retryAfterSeconds: number): Refusal =>
  new Refusal({ category: "UNAVAILABLE", code, message, retryable: true }, { retryAfterSeconds });

/** A result's value, or its error as a refusal that names the parameter it is about. */
export function unwrapResult<T>(result: Result<T>, field: string): T {
  if (result.ok) return result.value;
  throw new Refusal({ ...result.error, details: { field, ...result.error.details } });
}

/** The one error shape. `no-store`, so no cache keeps a failure. */
export function failure(c: Context, refusal: Refusal): Response {
  const { category, code, message, retryable, details } = refusal.error;
  c.header("Cache-Control", "no-store");
  if (refusal.retryAfterSeconds !== undefined) c.header("Retry-After", String(refusal.retryAfterSeconds));
  return c.json({ error: { category, code, message, retryable, ...(details === undefined ? {} : { details }) } }, refusal.status as 400);
}

/** Whether a schema, under any `optional`, is of this kind: what text in a URL is turned into before it is checked. */
function reads(schema: z.ZodType, kind: "number" | "boolean"): boolean {
  const inner = schema instanceof z.ZodOptional ? (schema.unwrap() as z.ZodType) : schema;
  return kind === "number" ? inner instanceof z.ZodNumber : inner instanceof z.ZodBoolean;
}

/** Checks the text of a URL's parameters against a schema: unknown names, repeats and empty values are refused. */
export function readParameters<S extends z.ZodObject>(schema: S, given: Readonly<Record<string, readonly string[] | string>>): z.output<S> {
  const values: Record<string, unknown> = {};
  for (const [name, raw] of Object.entries(given)) {
    if (typeof raw !== "string" && raw.length > 1) throw refuse(name, `${name} is given more than once`);
    const text = typeof raw === "string" ? raw : (raw[0] ?? "");
    const field = (schema.shape as Record<string, z.ZodType>)[name];
    if (field === undefined) throw refuse(name, `there is no parameter ${name.slice(0, 40)} here`, "PARAMETER_UNKNOWN");
    values[name] = reads(field, "number") && /^\d{1,15}$/.test(text) ? Number(text) : reads(field, "boolean") && /^(true|false)$/.test(text) ? text === "true" : text;
  }
  return check(schema, values);
}

/** Parses `value`, or refuses it naming the first field that is wrong. */
export function check<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const parsed = schema.safeParse(value);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const field = issue?.path.join(".") || (issue?.code === "unrecognized_keys" ? (issue.keys[0] ?? "body") : "body");
  const at = issue?.path.reduce<unknown>((inner, key) => (inner as Record<PropertyKey, unknown> | undefined)?.[key], value);
  throw refuse(field.split(".")[0] ?? "body", issue?.code === "invalid_type" && at === undefined ? `${field} is required` : `${field}: ${issue?.message ?? "not valid"}`);
}

/**
 * Remembers answers for a moment, and asks once when several callers want the
 * same one at the same time. Failures are not remembered.
 */
export class Remembered<T> {
  readonly #entries = new Map<string, { readonly until: number; readonly value: Promise<T> }>();
  readonly #ttlMs: number;
  readonly #max: number;
  readonly #now: () => number;
  #running = 0;

  constructor(ttlMs: number, options: { readonly max?: number; readonly now?: () => number } = {}) {
    this.#ttlMs = ttlMs;
    this.#max = options.max ?? 1000;
    this.#now = options.now ?? Date.now;
  }

  /** Lookups being worked out now. */
  get running(): number {
    return this.#running;
  }

  has(key: string): boolean {
    const entry = this.#entries.get(key);
    return entry !== undefined && entry.until > this.#now();
  }

  get(key: string, work: () => Promise<T>): Promise<T> {
    const known = this.#entries.get(key);
    if (known !== undefined && known.until > this.#now()) return known.value;
    this.#running += 1;
    const value = work().finally(() => {
      this.#running -= 1;
    });
    // Set again at the end, so the first entries of the map are the oldest.
    this.#entries.delete(key);
    this.#entries.set(key, { until: this.#now() + this.#ttlMs, value });
    value.catch(() => {
      if (this.#entries.get(key)?.value === value) this.#entries.delete(key);
    });
    for (const oldest of this.#entries.keys()) {
      if (this.#entries.size <= this.#max) break;
      this.#entries.delete(oldest);
    }
    return value;
  }
}
