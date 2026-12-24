/**
 * The optional AI-written summary on the sign sheet.
 *
 * The app asks its own `/api/ai/explain`, which calls the AI service with the
 * server-held token. The paragraph is shown only when every check passes:
 * the service accepted it, the service explained exactly the message the sheet
 * explains (the same message hash), and `@trytabai/explain`'s own check accepts
 * it against the sheet's deterministic explanation, so it states no number the
 * explanation does not. Anything else shows nothing. The explanation stays the
 * source of every figure.
 */

import { checkAiSummary, type ExecuteToSign, type Explanation } from "@trytabai/explain";

export type SummaryFetch = (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<{ readonly ok: boolean; json(): Promise<unknown> }>;

interface ExplainAnswer {
  readonly explanation?: { readonly status?: string; readonly canonical?: { readonly message_hash?: string } };
  readonly ai_summary?: { readonly status?: string; readonly text?: unknown } | null;
}

/** The checked paragraph, or `undefined` when there is none to show. */
export async function requestSummary(input: ExecuteToSign, local: Explanation, fetchImpl: SummaryFetch): Promise<string | undefined> {
  if (local.status !== "explained") return undefined;
  let answer: ExplainAnswer;
  try {
    const response = await fetchImpl("/api/ai/explain", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...input, fee_granter: input.fee_granter ?? null, ai_summary: true }),
    });
    if (!response.ok) return undefined;
    answer = (await response.json()) as ExplainAnswer;
  } catch {
    return undefined;
  }
  const summary = answer.ai_summary;
  if (summary?.status !== "accepted" || typeof summary.text !== "string") return undefined;
  if (answer.explanation?.status !== "explained" || answer.explanation.canonical?.message_hash !== local.canonical.message_hash) return undefined;
  const checked = checkAiSummary(summary.text, local);
  return checked.status === "accepted" ? checked.text : undefined;
}
