/**
 * The optional AI-written paragraph on the explain screen, and the check that
 * keeps it from ever supplying a number.
 *
 * The paragraph is accepted only when every token that contains a digit is
 * copied verbatim from the deterministic explanation (so an amount, a date, a
 * hash or an address can only be repeated, never introduced or altered), and
 * every number word it uses also appears there. Otherwise it is dropped; the
 * deterministic explanation always stands on its own.
 */

import type { Explanation } from "./explanation.js";

/** The label the app shows above an accepted paragraph. */
export const AI_SUMMARY_LABEL = "AI-written summary";
/** Longest paragraph accepted, in characters. */
export const AI_SUMMARY_MAX_CHARS = 1200;

export type SummaryCheck =
  | { readonly status: "accepted"; readonly label: typeof AI_SUMMARY_LABEL; readonly text: string }
  | { readonly status: "dropped"; readonly reason: string };

/** Words that state a quantity. "one" is left out on purpose: it is also a pronoun ("no one"). */
const NUMBER_WORDS = new Set([
  "zero",
  "two",
  "three",
  "four",
  "five",
  "six",
  "seven",
  "eight",
  "nine",
  "ten",
  "eleven",
  "twelve",
  "thirteen",
  "fourteen",
  "fifteen",
  "sixteen",
  "seventeen",
  "eighteen",
  "nineteen",
  "twenty",
  "thirty",
  "forty",
  "fifty",
  "sixty",
  "seventy",
  "eighty",
  "ninety",
  "hundred",
  "thousand",
  "million",
  "billion",
  "trillion",
  "half",
  "halves",
  "quarter",
  "quarters",
  "third",
  "thirds",
  "double",
  "twice",
  "triple",
  "dozen",
  "percent",
  "point",
]);

/**
 * A run of letters and numerals, joined by `.`, `,`, `:`, `-`, `_` or `/` (so
 * `1,234.5` and addresses stay whole), with a trailing `%` kept (so `1%` is
 * not the `1` of "1 call"). Numerals are every Unicode number, not only the
 * decimal digits: a fraction sign, a circled or a Roman numeral states a
 * quantity just as well.
 */
const TOKEN = /[\p{L}\p{N}]+(?:[.,:\-_/][\p{L}\p{N}]+)*%?/gu;
const DIGIT = /\p{N}/u;
const WORD = /\p{L}+/gu;

/** Every piece of text the explanation shows. */
export function explanationText(explanation: Explanation): string {
  if (explanation.status === "cannot_explain") return [explanation.sentence, explanation.reason, explanation.message_hash ?? ""].join("\n");
  const parts: string[] = [explanation.sentence, explanation.fee.sentence, explanation.canonical.message_hash, explanation.sender];
  for (const { label, amount } of explanation.amounts) parts.push(label, amount.display, amount.words, amount.base);
  for (const line of [...explanation.recipients, ...explanation.parties]) {
    parts.push(line.role, line.address, line.note ?? "");
    if (line.amount !== null) parts.push(line.amount.display, line.amount.words, line.amount.base);
    if (line.me_id?.status === "active" || line.me_id?.status === "inactive") {
      parts.push(line.me_id.did, line.me_id.region, `KYC level ${line.me_id.kyc_level}`, `tier ${line.me_id.tier}`);
    }
  }
  for (const fact of explanation.facts) parts.push(fact.label, fact.value);
  for (const warning of explanation.warnings) parts.push(warning.message);
  return parts.join("\n");
}

const tokensOf = (text: string): Set<string> => new Set(text.match(TOKEN) ?? []);
const wordsOf = (text: string): Set<string> => new Set(text.toLowerCase().match(WORD) ?? []);

/** Checks an AI paragraph against the explanation it summarises. */
export function checkAiSummary(paragraph: string, explanation: Explanation): SummaryCheck {
  if (explanation.status !== "explained") return { status: "dropped", reason: "there is no explanation to summarise" };
  return checkSummaryText(paragraph, explanationText(explanation));
}

/**
 * Checks an AI paragraph against `corpus`, every piece of text a deterministic
 * answer shows: the same rules as {@link checkAiSummary}, for answers that are
 * not a Tab sign sheet (for example a whole transaction explained by a paid
 * service).
 */
export function checkSummaryText(paragraph: string, corpus: string): SummaryCheck {
  const text = paragraph.trim();
  if (text.length === 0) return { status: "dropped", reason: "the paragraph is empty" };
  if (text.length > AI_SUMMARY_MAX_CHARS) return { status: "dropped", reason: `the paragraph is longer than ${AI_SUMMARY_MAX_CHARS} characters` };
  if (/\n\s*\n/.test(text)) return { status: "dropped", reason: "the summary is more than one paragraph" };
  const allowedTokens = tokensOf(corpus);
  for (const token of text.match(TOKEN) ?? []) {
    if (DIGIT.test(token) && !allowedTokens.has(token)) {
      return { status: "dropped", reason: `the paragraph states "${token}", which the explanation does not` };
    }
  }
  const allowedWords = wordsOf(corpus);
  for (const word of text.toLowerCase().match(WORD) ?? []) {
    if (NUMBER_WORDS.has(word) && !allowedWords.has(word)) {
      return { status: "dropped", reason: `the paragraph uses the number word "${word}", which the explanation does not` };
    }
  }
  return { status: "accepted", label: AI_SUMMARY_LABEL, text: text.replace(/\s+/g, " ") };
}
