/**
 * The explain endpoint's work: the deterministic explanation, then, only when
 * asked for, one Claude call for a paragraph that is shown labelled as
 * AI-written and dropped unless every number in it is copied from the
 * explanation. The explanation never depends on the paragraph.
 */

import type { Result } from "@tabai/shared";
import {
  checkAiSummary,
  explain,
  type ChainReader,
  type Deployment,
  type ExecuteToSign,
  type ExplainedMessage,
  type Explanation,
  type MeIdReader,
  type PaymentHistoryReader,
  type RoundTreeReader,
} from "@trytabai/explain";

import { askStructured, SUMMARY_OUTPUT, type ClaudeClient, type ModelAnswer } from "./claude.js";

export type AiSummary =
  | { readonly status: "accepted"; readonly label: string; readonly text: string; readonly served_by: string }
  | { readonly status: "dropped"; readonly reason: string }
  | { readonly status: "unavailable"; readonly reason: string };

export const SUMMARY_SYSTEM_PROMPT = [
  "You write the optional summary paragraph on Tab's explain-before-you-sign screen, shown under a label that says it is AI-written, beside a deterministic explanation of the transaction.",
  "Write one paragraph of two to four short sentences in plain English for the person about to sign: what happens, who receives money, and anything the warnings say to check.",
  "Use only facts in the explanation you are given. Prefer no numbers at all. If you mention an amount, date, address or hash, copy it character for character from the explanation; never compute, round, convert or estimate a number. Do not spell numbers out in words unless the explanation does.",
  "Never tell the person whether to sign, never predict prices, returns or yields, and never add facts of your own.",
].join("\n");

/** The explanation as the model sees it: the shown text only. */
export function summaryPrompt(explanation: ExplainedMessage): string {
  const view = {
    sentence: explanation.sentence,
    amounts: explanation.amounts.map(({ label, amount }) => ({ label, amount: amount.display })),
    recipients: explanation.recipients.map((line) => ({
      role: line.role,
      amount: line.amount?.display ?? null,
      me_id: line.me_id?.status ?? null,
      first_payment: line.first_payment,
      note: line.note,
    })),
    parties: explanation.parties.map((line) => ({ role: line.role, me_id: line.me_id?.status ?? null, note: line.note })),
    facts: explanation.facts,
    warnings: explanation.warnings.map((warning) => ({ level: warning.level, message: warning.message })),
    fee: explanation.fee.sentence,
    complete: explanation.complete,
  };
  return `<explanation>\n${JSON.stringify(view, null, 2)}\n</explanation>`;
}

export interface ExplainDeps {
  readonly meIds: MeIdReader;
  readonly chain: ChainReader & { latestBlockTime?: () => Promise<Result<number>> };
  readonly payments?: PaymentHistoryReader | undefined;
  /** Published Merkle trees, for the seal and approve sheets of Merkle rounds. */
  readonly trees?: RoundTreeReader | undefined;
  readonly deployment: Deployment;
  readonly claude: ClaudeClient | null;
  /** Asks the model for the paragraph; defaults to the one structured Claude call. */
  readonly ask?: (claude: ClaudeClient, explanation: ExplainedMessage) => Promise<Result<ModelAnswer>>;
}

const askClaude = (claude: ClaudeClient, explanation: ExplainedMessage): Promise<Result<ModelAnswer>> =>
  askStructured(claude, {
    schema: SUMMARY_OUTPUT,
    system: SUMMARY_SYSTEM_PROMPT,
    user: summaryPrompt(explanation),
    effort: "low",
    maxTokens: 4_000,
    timeoutMs: 2 * 60 * 1000,
  });

/** The AI paragraph for an explanation, checked; never throws and never changes the explanation. */
export async function aiSummary(explanation: Explanation, deps: ExplainDeps): Promise<AiSummary> {
  if (explanation.status !== "explained") return { status: "unavailable", reason: "Tab cannot explain this message, so there is nothing to summarise" };
  if (deps.claude === null) return { status: "unavailable", reason: "no Anthropic API key is configured" };
  const answer = await (deps.ask ?? askClaude)(deps.claude, explanation);
  if (!answer.ok) return { status: "unavailable", reason: answer.error.message };
  const output = answer.value.output as { paragraph?: unknown } | null;
  const keys = output !== null && typeof output === "object" ? Object.keys(output) : [];
  if (typeof output?.paragraph !== "string" || keys.length !== 1) return { status: "dropped", reason: "the model's answer is not one paragraph field" };
  const checked = checkAiSummary(output.paragraph, explanation);
  return checked.status === "accepted" ? { ...checked, served_by: answer.value.served_by } : checked;
}

export interface ExplainResponse {
  readonly explanation: Explanation;
  readonly ai_summary: AiSummary | null;
}

/** Explains one message with live chain reads, and adds the AI paragraph when asked for. */
export async function explainMessage(input: ExecuteToSign, wantSummary: boolean, deps: ExplainDeps): Promise<ExplainResponse> {
  const now = deps.chain.latestBlockTime === undefined ? undefined : await deps.chain.latestBlockTime();
  const explanation = await explain(input, {
    meId: deps.meIds,
    chain: deps.chain,
    payments: deps.payments,
    trees: deps.trees,
    deployment: deps.deployment,
    now: now?.ok ? now.value : undefined,
  });
  return { explanation, ai_summary: wantSummary ? await aiSummary(explanation, deps) : null };
}
