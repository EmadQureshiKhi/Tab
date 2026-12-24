/**
 * `tab.explain`: plain-language explanations of ME Network transactions,
 * sold per call. The explaining is `@trytabai/explain`'s; this adds the
 * network the caller names, Tab's tier for each person, and the optional
 * AI-written summary.
 *
 * - `explain.tx` explains a transaction by its hash.
 * - `explain.msgs` explains messages before they are signed and predicts
 *   whether the chain would refuse them.
 *
 * The summary is checked so it never states a number the deterministic
 * explanation does not, and the explanation never depends on it.
 */

import { explainMessages as explainUnsigned, explainTransaction, type Deployment, type MeIdBrief, type MessageExplanation, type MessagesExplanation, type PartyLine, type TransactionExplanation } from "@trytabai/explain";
import { tierOf } from "@tabai/chain";
import { err, ok, txHashOf, type Result } from "@tabai/shared";

import { invalid, type NetworkReads } from "./reads.js";
import { summarise, type SummaryClient, type SummaryResult } from "./summary.js";

export interface ExplainDeps {
  readonly networks: NetworkReads;
  /** Tab's contracts per chain id, for explaining calls to them. */
  readonly deployments: Readonly<Record<string, Deployment>>;
  /** Present when the service has an Anthropic key. */
  readonly summary?: SummaryClient | undefined;
}

/** A person's ME ID with the tier Tab gives it: 0 refused, 1 prepaid and payouts, 2 credit. */
type TieredMeId = MeIdBrief | (Extract<MeIdBrief, { readonly kycLevel: number }> & { readonly tabTier: 0 | 1 | 2 });
type Tiered<T> = Omit<T, "people" | "messages"> & { readonly people: readonly TieredParty[]; readonly messages: readonly TieredMessage[] };
type TieredParty = Omit<PartyLine, "meId"> & { readonly meId?: TieredMeId | undefined };
type TieredMessage = Omit<MessageExplanation, "parties"> & { readonly parties: readonly TieredParty[] };

const tieredParty = (party: PartyLine): TieredParty => {
  const { meId } = party;
  if (meId?.status !== "active" && meId?.status !== "inactive") return party;
  return { ...party, meId: { ...meId, tabTier: tierOf({ active: meId.status === "active", kycLevel: meId.kycLevel }) } };
};
const withTiers = <T extends TransactionExplanation | MessagesExplanation>(value: T): Tiered<T> => ({
  ...value,
  people: value.people.map(tieredParty),
  messages: value.messages.map((message) => ({ ...message, parties: message.parties.map(tieredParty) })),
});

const wantsSummary = (body: Record<string, unknown>): boolean => body["summary"] === true;

function corpusOf(sentence: string, messages: readonly MessageExplanation[], extra: readonly string[]): string {
  const parts = [sentence, ...extra];
  const walk = (list: readonly MessageExplanation[]): void => {
    for (const m of list) {
      parts.push(m.sentence, ...m.amounts.flatMap((a) => [a.label, a.display, a.base]), ...m.facts.flatMap((f) => [f.label, f.value]), ...m.warnings.map((w) => w.message));
      parts.push(...m.parties.flatMap((p) => [p.role, p.address, p.amount ?? ""]));
      if (m.inner) walk(m.inner);
    }
  };
  walk(messages);
  return parts.join("\n");
}

/** `explain.tx`: one transaction by hash. */
export async function explainTx(body: Record<string, unknown>, deps: ExplainDeps): Promise<Result<Tiered<TransactionExplanation> & { readonly aiSummary: SummaryResult | null }>> {
  const hash = txHashOf(body["hash"]);
  if (hash === undefined) return err(invalid("HASH_INVALID", 'send {"hash": "<64 hex digits>"} and optionally "network": "testnet" or "mainnet"'));
  const picked = deps.networks.pick(body["network"]);
  if (!picked.ok) return picked;
  const source = picked.value;
  const answer = await explainTransaction(hash, { source, tab: deps.deployments[source.network.chainId] });
  if (!answer.ok) return answer.error.code === "TX_NOT_FOUND" ? err({ ...answer.error, message: `${answer.error.message} (ask tab.watch's watch.tx)` }) : answer;
  const { sentence, messages, fee, transfers, error } = answer.value;
  const aiSummary = wantsSummary(body)
    ? await summarise(deps.summary, corpusOf(sentence, messages, [fee.amount, fee.unaccounted ?? "", ...transfers.flatMap((t) => [t.from ?? "", t.to, t.amount]), error ?? "", ...fee.split.flatMap((s) => [s.role, s.amount])]))
    : null;
  return ok({ ...withTiers(answer.value), aiSummary });
}

/** `explain.msgs`: messages not yet signed, with refusal predictions. */
export async function explainMessages(body: Record<string, unknown>, deps: ExplainDeps): Promise<Result<Tiered<MessagesExplanation> & { readonly aiSummary: SummaryResult | null }>> {
  const list = body["messages"] ?? (body["message"] === undefined ? undefined : [body["message"]]);
  if (!Array.isArray(list) || list.length === 0) {
    return err(invalid("MESSAGES_MISSING", 'send {"messages": [{"@type": "/cosmos.bank.v1beta1.MsgSend", ...}]} (chain JSON) or cosmjs {"typeUrl", "value"} objects'));
  }
  const picked = deps.networks.pick(body["network"]);
  if (!picked.ok) return picked;
  const source = picked.value;
  const signer = typeof body["signer"] === "string" && body["signer"].trim() !== "" ? body["signer"].trim() : undefined;
  const answer = await explainUnsigned(list, { source, tab: deps.deployments[source.network.chainId], signer });
  if (!answer.ok) return answer;
  const { sentence, messages, refusals } = answer.value;
  const aiSummary = wantsSummary(body) ? await summarise(deps.summary, corpusOf(sentence, messages, refusals)) : null;
  return ok({ ...withTiers(answer.value), aiSummary });
}
