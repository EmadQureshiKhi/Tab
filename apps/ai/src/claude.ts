/**
 * The Claude calls: one structured-output request per draft, and one per
 * optional explain-screen summary. Neither is an agent and neither loops.
 *
 * Each request uses `client.beta.messages.parse()` with a zod schema in
 * `output_config.format` (the beta namespace, because server-side fallbacks
 * are a beta parameter), adaptive thinking with an explicit effort, and
 * `fallbacks: "default"` under `server-side-fallback-2026-07-01`, so a policy
 * decline is retried server-side on the model Anthropic recommends for that
 * category. The client-side parse never throws: it hands back the raw JSON,
 * which the caller checks with its own strict rules, because the model's
 * output is never trusted (a parse that strips unknown fields would hide an
 * injected one). `stop_reason` is checked before anything is read.
 */

import Anthropic from "@anthropic-ai/sdk";
import { betaZodOutputFormat } from "@anthropic-ai/sdk/helpers/beta/zod";
import { err, ok, type Result, type TabError } from "@tabai/shared";
import { z } from "zod";

export const MODEL_ID = "claude-opus-5-5";
export const FALLBACK_BETA = "server-side-fallback-2026-07-01";

/** The narrow part of the SDK client the service uses, so tests can hand in a client over a recorded fetch. */
export type ClaudeClient = Pick<Anthropic, "beta">;

/** What the drafter asks the model for: one line per payee. */
export const DRAFT_OUTPUT = z.object({
  lines: z
    .array(
      z.object({
        address: z.string().describe("The payee's me1 address, copied exactly from the task records."),
        amount: z.string().describe("Whole base units as a decimal string, for example 30000000. All amounts add up to the pool exactly."),
        reason: z.string().describe("One short plain sentence naming the work this pays for, at most 120 characters."),
      }),
    )
    .describe("One line per payee, in the order the people first appear in the records."),
});

/** What the summariser asks the model for. */
export const SUMMARY_OUTPUT = z.object({
  paragraph: z.string().describe("One short paragraph of plain English, two to four sentences."),
});

/** The raw JSON of a structured answer, or why it did not parse. Never throws. */
export type RawJson = { readonly ok: true; readonly value: unknown } | { readonly ok: false; readonly reason: string };

/** A zod-derived output format whose client-side parse returns the raw JSON instead of throwing or stripping fields. */
function rawFormat(schema: z.ZodType) {
  return {
    ...betaZodOutputFormat(schema),
    parse: (text: string): RawJson => {
      try {
        return { ok: true, value: JSON.parse(text) as unknown };
      } catch (cause) {
        return { ok: false, reason: cause instanceof Error ? cause.message : "not JSON" };
      }
    },
  };
}

/** One structured answer, with how it was served. */
export interface ModelAnswer {
  /** The parsed JSON, unchecked. */
  readonly output: unknown;
  /** The model that wrote the answer (a fallback model when one served it). */
  readonly served_by: string;
  readonly fallback: boolean;
  readonly stop_reason: string;
}

const modelError = (code: string, message: string, retryable: boolean, details?: Record<string, string | number | boolean>): TabError => ({
  category: "UPSTREAM",
  code,
  message,
  retryable,
  ...(details === undefined ? {} : { details }),
});

/** Maps an SDK failure to a typed error, most specific first. Messages never carry the key. */
export function claudeError(cause: unknown): TabError {
  if (cause instanceof Anthropic.AuthenticationError || cause instanceof Anthropic.PermissionDeniedError) {
    return { category: "UNAVAILABLE", code: "AI_CREDENTIALS_REFUSED", message: "the Anthropic API refused this service's credentials", retryable: false };
  }
  if (cause instanceof Anthropic.RateLimitError) {
    const after = Number(cause.headers?.get("retry-after"));
    return {
      category: "UNAVAILABLE",
      code: "AI_RATE_LIMITED",
      message: "the Anthropic API is rate limiting this service",
      retryable: true,
      ...(Number.isFinite(after) && after > 0 ? { retryAfterMs: after * 1000 } : {}),
    };
  }
  if (cause instanceof Anthropic.BadRequestError) {
    return { category: "INTERNAL", code: "AI_REQUEST_REFUSED", message: `the Anthropic API refused the request: ${cause.message}`.slice(0, 400), retryable: false };
  }
  if (cause instanceof Anthropic.APIConnectionError) {
    return modelError("AI_UNREACHABLE", "the Anthropic API could not be reached", true);
  }
  if (cause instanceof Anthropic.APIError) {
    return modelError("AI_FAILED", `the Anthropic API answered ${String(cause.status ?? "an error")}`, true, { status: cause.status ?? 0 });
  }
  return modelError("AI_FAILED", cause instanceof Error ? cause.message.slice(0, 300) : "the model call failed", false);
}

interface StructuredRequest {
  readonly schema: z.ZodType;
  readonly system: string;
  readonly user: string;
  readonly effort: "low" | "medium" | "high";
  readonly maxTokens: number;
  /**
   * How long the one request may take. Given per request, so the SDK accepts a
   * large non-streaming `max_tokens` whatever the client's own timeout is.
   */
  readonly timeoutMs: number;
}

/** Sends one structured request and checks how it stopped before reading it. */
export async function askStructured(client: ClaudeClient, request: StructuredRequest): Promise<Result<ModelAnswer>> {
  let response;
  try {
    response = await client.beta.messages.parse(
      {
        model: MODEL_ID,
        max_tokens: request.maxTokens,
        betas: [FALLBACK_BETA],
        fallbacks: "default",
        thinking: { type: "adaptive" },
        output_config: { effort: request.effort, format: rawFormat(request.schema) },
        system: request.system,
        messages: [{ role: "user", content: request.user }],
      },
      { timeout: request.timeoutMs },
    );
  } catch (cause) {
    return err(claudeError(cause));
  }
  const stopReason = response.stop_reason ?? "unknown";
  if (stopReason === "refusal") {
    const category = response.stop_details?.category ?? null;
    return err(
      modelError("MODEL_REFUSED", "the model declined this request, and no fallback model completed it; nothing was drafted", false, {
        refusal_category: category ?? "none",
      }),
    );
  }
  if (stopReason === "max_tokens" || stopReason === "model_context_window_exceeded") {
    return err(modelError("MODEL_TRUNCATED", "the model's answer was cut off before it finished; nothing was drafted", true));
  }
  if (stopReason !== "end_turn") {
    return err(modelError("MODEL_UNEXPECTED_STOP", `the model stopped with ${stopReason}; nothing was drafted`, true));
  }
  const parsed = response.parsed_output as RawJson | null;
  if (parsed === null) return err(modelError("MODEL_OUTPUT_INVALID", "the model's answer has no structured text", true));
  if (!parsed.ok) return err(modelError("MODEL_OUTPUT_INVALID", `the model's answer is not JSON (${parsed.reason})`, true));
  const iterations = (response.usage as { iterations?: { type?: string }[] | null }).iterations ?? [];
  return ok({
    output: parsed.value,
    served_by: response.model,
    fallback: iterations.some((entry) => entry.type === "fallback_message"),
    stop_reason: stopReason,
  });
}
