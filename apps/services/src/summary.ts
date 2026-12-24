/**
 * The optional AI-written summary for `tab.explain`: one Claude call, only
 * when the service has `ANTHROPIC_API_KEY`, and only when the caller asks
 * (`"summary": true`). The paragraph is accepted only when every number,
 * address and hash in it is copied from the deterministic explanation
 * (`checkSummaryText` in `@trytabai/explain`); otherwise it is dropped. The
 * explanation never depends on it, and a call without a key answers
 * `unavailable` instead of failing.
 *
 * The gateway drops an upstream call after 20 s, so the model gets one
 * attempt of at most {@link SUMMARY_TIMEOUT_MS}; a slow or failed answer is
 * `unavailable`, never a second question to the model.
 */

import Anthropic from "@anthropic-ai/sdk";
import { AI_SUMMARY_LABEL, checkSummaryText } from "@trytabai/explain";

export const SUMMARY_MODEL = "claude-opus-5-5";
export const FALLBACK_BETA = "server-side-fallback-2026-07-01";
/** The one model attempt's deadline, inside the gateway's 20 s upstream deadline. */
export const SUMMARY_TIMEOUT_MS = 15_000;

/** The narrow part of the SDK client the summary uses, so tests can pass a stand-in. */
export type SummaryClient = Pick<Anthropic, "beta">;

export type SummaryResult =
  | { readonly status: "accepted"; readonly label: typeof AI_SUMMARY_LABEL; readonly text: string; readonly servedBy: string }
  | { readonly status: "dropped"; readonly reason: string }
  | { readonly status: "unavailable"; readonly reason: string };

export const SUMMARY_SYSTEM_PROMPT = [
  "You write a short plain-English summary of an ME Network blockchain transaction for someone who is not technical, shown under a label that says it is AI-written, beside a deterministic explanation.",
  "Write one paragraph of two to four short sentences: what happened or will happen, who receives money, and anything the warnings say to check.",
  "Use only facts in the explanation you are given. Prefer no numbers at all. If you mention an amount, date, address or hash, copy it character for character; never compute, round, convert or estimate a number, and do not spell numbers out in words unless the explanation does.",
  "Never advise whether to sign or send, never predict prices, and never add facts of your own.",
].join("\n");

/** A client from `ANTHROPIC_API_KEY`, or undefined without one. */
export function summaryClientFromEnv(key: string | undefined): SummaryClient | undefined {
  const value = key?.trim();
  // No SDK retry: a retried call could ask the model twice for one paid call and outlive the gateway's deadline.
  return value === undefined || value === "" ? undefined : new Anthropic({ apiKey: value, maxRetries: 0 });
}

/** One summary of `corpus`, checked; never throws. */
export async function summarise(client: SummaryClient | undefined, corpus: string): Promise<SummaryResult> {
  if (client === undefined) return { status: "unavailable", reason: "this service has no Anthropic API key configured; the explanation above is complete without a summary" };
  let response;
  try {
    response = await client.beta.messages.create(
      {
        model: SUMMARY_MODEL,
        max_tokens: 4_000,
        betas: [FALLBACK_BETA],
        fallbacks: "default",
        thinking: { type: "adaptive" },
        output_config: { effort: "low" },
        system: SUMMARY_SYSTEM_PROMPT,
        messages: [{ role: "user", content: `<explanation>\n${corpus.slice(0, 60_000)}\n</explanation>` }],
      },
      { timeout: SUMMARY_TIMEOUT_MS },
    );
  } catch (cause) {
    if (cause instanceof Anthropic.AuthenticationError || cause instanceof Anthropic.PermissionDeniedError) return { status: "unavailable", reason: "the Anthropic API refused this service's credentials" };
    if (cause instanceof Anthropic.RateLimitError) return { status: "unavailable", reason: "the Anthropic API is rate limiting this service" };
    if (cause instanceof Anthropic.APIError) return { status: "unavailable", reason: `the Anthropic API answered ${String(cause.status ?? "an error")}` };
    return { status: "unavailable", reason: "the summary could not be written" };
  }
  if (response.stop_reason !== "end_turn") return { status: "dropped", reason: `the model stopped with ${String(response.stop_reason)}` };
  const paragraph = response.content
    .flatMap((block) => (block.type === "text" ? [block.text] : []))
    .join("")
    .trim();
  const checked = checkSummaryText(paragraph, corpus);
  return checked.status === "accepted" ? { ...checked, servedBy: response.model } : checked;
}
