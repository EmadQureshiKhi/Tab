/**
 * The AI service's HTTP surface on port 44040.
 *
 * - `GET /health`: the process is up, which network it reads, whether a model
 *   key and each contract address are configured.
 * - `POST /draft`: task records and a rule in, a checked split proposal out
 *   (see `drafter.ts`); `mode: "merkle"` drafts a Merkle tree for a round
 *   of thousands of payees.
 * - `POST /explain`: the exact execute message in, the deterministic
 *   explanation out, with an optional AI-written paragraph.
 *
 * The two POST routes sit behind `guard.ts`: the web app's origin only, a
 * per-IP rate limit, a shared bearer token, failing closed without one, and a
 * daily ceiling for everyone together.
 *
 * Bodies are JSON, at most 512 KiB (3 MiB for `/draft`, whose Merkle-mode
 * records run to thousands of rows), and validated strictly. Every failure has
 * the workspace's shape, `{ error: { category, code, message, retryable } }`,
 * under the category's HTTP status. Logs carry hashes, counts and timings;
 * never the task records, a model's text or the key.
 */

import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { assetFor, httpStatusOf, isDenom, type MeNetwork, type TabError } from "@tabai/shared";
import { EXPLAINED_KINDS, parseUint128, sha256Hex, type ExplainedKind } from "@trytabai/explain";
import { z } from "zod";

import { MODEL_ID } from "./claude.js";
import { MAX_CSV_ROWS } from "./csv.js";
import { draftSplit, type DrafterDeps } from "./drafter.js";
import { explainMessage, type ExplainDeps } from "./explainer.js";
import { bearerAuth, corsGuard, dailyCeiling, rateLimit, type GuardOptions } from "./guard.js";
import type { Logger } from "./log.js";

/** Largest request body. */
export const MAX_BODY_BYTES = 512 * 1024;
/** Largest task-record file of a lines-mode draft (at most 200 payees), in characters. */
export const MAX_CSV_CHARS = 256 * 1024;
/**
 * Largest task-record file of a Merkle-mode draft, in characters: up to 4,999
 * records (the CSV reader's 5,000 rows, header included), each a 41-character
 * address plus a name, a role, a task note and figures, run to about 150 to
 * 400 characters a record, past the lines-mode cap; 2 MiB leaves room without
 * letting one request hold the service.
 */
export const MAX_MERKLE_CSV_CHARS = 2 * 1024 * 1024;
/** Largest `/draft` body: the Merkle-mode records plus JSON quoting. */
export const MAX_DRAFT_BODY_BYTES = 3 * 1024 * 1024;
export const MAX_RULE_CHARS = 1_000;

export interface AiAppOptions {
  readonly network: MeNetwork;
  readonly drafter: DrafterDeps;
  readonly explainer: ExplainDeps;
  readonly log: Logger;
  readonly version?: string | undefined;
  /** CORS, rate limit, bearer token and daily ceiling for `/draft` and `/explain`. */
  readonly guard: GuardOptions;
}

const failure = (error: TabError) => ({
  error: {
    category: error.category,
    code: error.code,
    message: error.message,
    retryable: error.retryable,
    ...(error.retryAfterMs === undefined ? {} : { retry_after_ms: error.retryAfterMs }),
    ...(error.details === undefined ? {} : { details: error.details }),
  },
});

function send(c: Context, error: TabError): Response {
  return c.json(failure(error), httpStatusOf(error) as 400);
}

const invalid = (code: string, message: string): TabError => ({ category: "VALIDATION", code, message, retryable: false });

/** Printable text: no control characters other than tab, newline and carriage return. */
const printable = (value: string): boolean => !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(value);

function draftBody(network: MeNetwork) {
  return z
    .strictObject({
      /** The network the draft is for; refused when it is not the one this service reads. */
      chain_id: z.string().max(64).optional(),
      mode: z.enum(["lines", "merkle"]).default("lines"),
      csv: z.string().min(1, "csv is empty").max(MAX_MERKLE_CSV_CHARS, `csv is longer than ${MAX_MERKLE_CSV_CHARS} characters`),
      rule: z
        .string()
        .trim()
        .min(1, "rule is empty")
        .max(MAX_RULE_CHARS, `rule is longer than ${MAX_RULE_CHARS} characters`)
        .refine(printable, "rule holds control characters"),
      pool: z.string().refine((value) => (parseUint128(value) ?? 0n) > 0n, "pool must be a positive whole number of base units as a decimal string"),
      denom: z.string().refine((value) => isDenom(value) && assetFor(network, value) !== undefined, `denom must be one Tab settles in on ${network.name}`),
      region: z.string().regex(/^[a-z0-9_]{1,32}$/, "region must be a region id such as ken or me_earth"),
      min_kyc: z.number().int().min(1).max(5).default(1),
      round_id: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
      split_version: z.number().int().min(1).max(4_294_967_295),
      /** Merkle mode: the tree version to build (1 when absent); 2 only where the rounds contract lists it. */
      tree_version: z.union([z.literal(1), z.literal(2)]).optional(),
    })
    .superRefine((body, context) => {
      if (body.mode === "lines" && body.tree_version !== undefined) {
        context.addIssue({ code: "custom", path: ["tree_version"], message: "tree_version is for Merkle-mode drafts only" });
      }
      if (body.mode === "lines" && body.csv.length > MAX_CSV_CHARS) {
        context.addIssue({
          code: "custom",
          path: ["csv"],
          message: `csv is longer than ${MAX_CSV_CHARS} characters, the most a lines-mode draft takes; use mode "merkle" for larger records`,
        });
      }
    });
}

const explainBody = z.strictObject({
  chain_id: z.string().max(64).optional(),
  contract: z.string().min(1).max(128),
  kind: z.enum(EXPLAINED_KINDS as unknown as [ExplainedKind, ...ExplainedKind[]]),
  sender: z.string().min(1).max(128),
  msg: z.unknown(),
  funds: z
    .array(z.strictObject({ denom: z.string().max(128), amount: z.string().max(40) }))
    .max(8)
    .default([]),
  fee_granter: z.string().max(128).nullable().optional(),
  ai_summary: z.boolean().default(false),
});

/** Parses a JSON body against `schema`, or answers with a typed error. */
async function readBody<T>(c: Context, schema: z.ZodType<T>): Promise<{ ok: true; value: T } | { ok: false; response: Response }> {
  const type = c.req.header("content-type") ?? "";
  if (!/^application\/json\b/i.test(type)) {
    return { ok: false, response: c.json(failure(invalid("UNSUPPORTED_MEDIA_TYPE", "send the body as application/json")), 415) };
  }
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    return { ok: false, response: send(c, invalid("BODY_NOT_JSON", "the body is not valid JSON")) };
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue === undefined || issue.path.length === 0 ? "body" : issue.path.join(".");
    return { ok: false, response: send(c, invalid("BODY_INVALID", `${where}: ${issue?.message ?? "invalid"}`)) };
  }
  return { ok: true, value: parsed.data };
}

export function createAiApp(options: AiAppOptions): Hono {
  const app = new Hono();
  const log = options.log;

  app.use("*", async (c, next) => {
    const started = Date.now();
    await next();
    log.info("request", { method: c.req.method, path: c.req.path, status: c.res.status, ms: Date.now() - started });
  });

  const limit = (maxSize: number) =>
    bodyLimit({ maxSize, onError: (c) => c.json(failure(invalid("BODY_TOO_LARGE", `the body is larger than ${maxSize} bytes`)), 413) });
  const draftLimit = limit(MAX_DRAFT_BODY_BYTES);
  const otherLimit = limit(MAX_BODY_BYTES);
  app.use("*", (c, next) => (c.req.path === "/draft" ? draftLimit(c, next) : otherLimit(c, next)));

  // CORS first (a preflight carries no token), then the rate limit, then the token, then the day's ceiling.
  for (const path of ["/draft", "/explain"]) {
    app.use(path, corsGuard(options.guard), rateLimit(options.guard), bearerAuth(options.guard), dailyCeiling(options.guard));
  }

  app.get("/health", (c) =>
    c.json({
      status: "ok",
      chain_id: options.network.chainId,
      model: MODEL_ID,
      ai_configured: options.drafter.claude !== null,
      auth_configured: options.guard.token !== undefined,
      payment_history: options.explainer.payments !== undefined,
      contracts: Object.fromEntries(EXPLAINED_KINDS.map((kind) => [kind, options.explainer.deployment[kind] !== undefined])),
      limits: {
        body_bytes: MAX_BODY_BYTES,
        draft_body_bytes: MAX_DRAFT_BODY_BYTES,
        csv_chars: MAX_CSV_CHARS,
        merkle_csv_chars: MAX_MERKLE_CSV_CHARS,
        csv_rows: MAX_CSV_ROWS,
        per_day: options.guard.perDay,
      },
      ...(options.version === undefined ? {} : { version: options.version }),
    }),
  );

  const draftSchema = draftBody(options.network);
  app.post("/draft", async (c) => {
    const body = await readBody(c, draftSchema);
    if (!body.ok) return body.response;
    const { chain_id: chainId, ...request } = body.value;
    if (chainId !== undefined && chainId !== options.network.chainId) {
      return send(c, invalid("NETWORK_MISMATCH", `this service reads ${options.network.chainId}, not ${chainId}`));
    }
    const started = Date.now();
    const result = await draftSplit(request, options.drafter);
    const base = { mode: request.mode, records_hash: sha256Hex(request.csv), csv_chars: request.csv.length, round_id: request.round_id, ms: Date.now() - started };
    if (!result.ok) {
      log.warn("draft_failed", { ...base, code: result.error.code });
      return send(c, result.error);
    }
    log.info("draft", {
      ...base,
      draft_hash: result.value.draft_hash,
      lines: result.value.lines.length,
      flagged: result.value.flagged.length,
      ...(result.value.mode === "lines" ? { adjustment: result.value.adjustment } : { root: result.value.tree.root, unmatched: result.value.unmatched_records }),
      served_by: result.value.model.served_by,
      fallback: result.value.model.fallback,
    });
    // The network the payees were checked on, so a caller sees a draft read against the wrong one.
    return c.json({ chain_id: options.network.chainId, ...result.value });
  });

  app.post("/explain", async (c) => {
    const body = await readBody(c, explainBody);
    if (!body.ok) return body.response;
    const { ai_summary: wantSummary, chain_id: chainId, ...rest } = body.value;
    if (chainId !== undefined && chainId !== options.network.chainId) {
      return send(c, invalid("NETWORK_MISMATCH", `this service reads ${options.network.chainId}, not ${chainId}`));
    }
    const response = await explainMessage(
      {
        chain_id: options.network.chainId,
        contract: rest.contract,
        kind: rest.kind,
        sender: rest.sender,
        msg: rest.msg,
        funds: rest.funds,
        fee_granter: rest.fee_granter ?? null,
      },
      wantSummary,
      options.explainer,
    );
    log.info("explain", {
      status: response.explanation.status,
      message_hash: response.explanation.status === "explained" ? response.explanation.canonical.message_hash : response.explanation.message_hash,
      complete: response.explanation.status === "explained" ? response.explanation.complete : false,
      ai_summary: response.ai_summary?.status ?? "none",
    });
    return c.json(response);
  });

  app.notFound((c) => send(c, { category: "NOT_FOUND", code: "ROUTE_NOT_FOUND", message: `no route ${c.req.method} ${c.req.path}`, retryable: false }));
  app.onError((cause, c) => {
    log.warn("unhandled", { name: cause.name });
    return send(c, { category: "INTERNAL", code: "INTERNAL", message: "the AI service failed on this request", retryable: true });
  });
  return app;
}
