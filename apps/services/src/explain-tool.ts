/**
 * `tab.explain`: plain-language explanations of ME Network transactions.
 *
 * - `explain.tx` reads a transaction by hash and explains what it did: each
 *   message, who received what (from the chain's own transfer events), the
 *   ME ID status of the people involved, the fee and how ME Network split it,
 *   and the chain's error when it failed.
 * - `explain.msgs` explains messages before they are signed and predicts
 *   whether the chain would refuse them (balances, module accounts,
 *   validators, proposals, channels, grants, bridge tokens, Tab's own rules).
 *
 * Both can add a short AI-written summary when the service has an Anthropic
 * key; the summary is checked so it never states a number the deterministic
 * explanation does not, and the explanation never depends on it.
 */

import { amountOf, type Deployment } from "@trytabai/explain";
import { err, isMeAddress, ok, type Result } from "@tabai/shared";

import { explainMessage, holderOf, readPartyIds, type MessageExplanation, type PartyLine } from "./messages.js";
import { attributesOf, eventsOf, invalid, txAbsent, txHashOf, upstream, type ChainReads, type NetworkReads } from "./reads.js";
import { summarise, type SummaryClient, type SummaryResult } from "./summary.js";

/** At most this many messages are explained per call. */
export const MAX_MESSAGES = 20;

export interface ExplainDeps {
  readonly networks: NetworkReads;
  /** Tab's contracts per chain id, for explaining calls to them. */
  readonly deployments: Readonly<Record<string, Deployment>>;
  /** Present when the service has an Anthropic key. */
  readonly summary?: SummaryClient | undefined;
}

export interface Transfer {
  readonly from: string;
  readonly to: string;
  readonly amount: string;
}

export interface TxExplanation {
  readonly network: string;
  readonly hash: string;
  readonly status: "succeeded" | "failed";
  readonly height: number;
  readonly time: string | null;
  readonly sentence: string;
  readonly fee: { readonly amount: string; readonly payer: string | null; readonly granter: string | null; readonly split: readonly { readonly to: string; readonly role: string; readonly amount: string }[] };
  readonly gas: { readonly wanted: number; readonly used: number };
  readonly memo: string | null;
  readonly error: string | null;
  readonly messages: readonly MessageExplanation[];
  /** Every bank transfer the transaction made, fee included, from the chain's events. */
  readonly transfers: readonly Transfer[];
  readonly people: readonly PartyLine[];
  readonly link: string;
  readonly note: string;
  readonly aiSummary: SummaryResult | null;
}

const text = (value: unknown): string => (typeof value === "string" ? value : typeof value === "number" ? String(value) : "");

/** Amounts like `100umec,5uusdt` in readable form. */
export function amountsText(raw: string): string {
  const parts = raw
    .split(",")
    .map((part) => /^(\d+)([a-zA-Z][a-zA-Z0-9/:._-]*)$/.exec(part.trim()))
    .filter((match): match is RegExpExecArray => match !== null)
    .map((match) => amountOf(match[2] ?? "", BigInt(match[1] ?? "0")).display);
  return parts.length === 0 ? raw : parts.join(" and ");
}

const FEE_ROLES: Readonly<Record<string, string>> = {
  dev_operator: "the app developer's share",
  kyc_region_owner: "the region's share",
  global_dao_fee_pool: "the global DAO fee pool",
};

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
export async function explainTx(body: Record<string, unknown>, deps: ExplainDeps): Promise<Result<TxExplanation>> {
  const hash = txHashOf(body["hash"]);
  if (hash === undefined) return err(invalid("HASH_INVALID", 'send {"hash": "<64 hex digits>"} and optionally "network": "testnet" or "mainnet"'));
  const picked = deps.networks.pick(body["network"]);
  if (!picked.ok) return picked;
  const reads = picked.value;
  const answer = await reads.rest(`/cosmos/tx/v1beta1/txs/${hash}`);
  if (!answer.ok) return answer;
  if (answer.value.status !== 200) {
    if (!txAbsent(answer.value)) return err(upstream("CHAIN_READ_FAILED", `${reads.network.name} answered HTTP ${answer.value.status} for ${hash}; the transaction could not be read`));
    return err({
      category: "NOT_FOUND",
      code: "TX_NOT_FOUND",
      message: `${hash} is not in a block on ${reads.network.name}; it may still be pending or was never accepted (ask tab.watch's watch.tx)`,
      retryable: true,
    });
  }
  const document = answer.value.body as { tx?: Record<string, unknown>; tx_response?: Record<string, unknown> };
  const tx = document.tx ?? {};
  const response = document.tx_response ?? {};
  const txBody = (tx["body"] as Record<string, unknown> | undefined) ?? {};
  const authInfo = (tx["auth_info"] as Record<string, unknown> | undefined) ?? {};
  const feeInfo = (authInfo["fee"] as Record<string, unknown> | undefined) ?? {};
  const code = Number(response["code"] ?? 0);
  const ctx = { reads, predict: false, deployment: deps.deployments[reads.network.chainId] ?? {} };
  const rawMessages = Array.isArray(txBody["messages"]) ? txBody["messages"] : [];
  const messages: MessageExplanation[] = [];
  for (const [index, raw] of rawMessages.slice(0, MAX_MESSAGES).entries()) messages.push(await explainMessage(raw, index, ctx));

  const events = eventsOf(response);
  const transfers: Transfer[] = events
    .filter((e) => e.type === "transfer")
    .map(attributesOf)
    .filter((a) => a["recipient"] !== undefined && a["amount"] !== undefined)
    .map((a) => ({ from: a["sender"] ?? "", to: a["recipient"] ?? "", amount: amountsText(a["amount"] ?? "") }));
  const split = events
    .filter((e) => e.type === "fee_to_receivers")
    .flatMap((e) => {
      const a = attributesOf(e);
      return Object.keys(FEE_ROLES)
        .filter((role) => a[role] !== undefined)
        .map((role) => ({ to: a[role] ?? "", role: FEE_ROLES[role] ?? role, amount: amountsText(a[`${role}_amount`] ?? "") }));
    });

  const people: PartyLine[] = [];
  const seen = new Set<string>();
  const add = (role: string, address: string, amount: string | null): void => {
    if (address === "" || seen.has(address)) return;
    seen.add(address);
    people.push({ role, address, amount, holder: holderOf(address) });
  };
  for (const m of messages) for (const p of m.parties) add(p.role, p.address, p.amount);
  for (const t of transfers) add("Received a transfer", t.to, t.amount);
  await readPartyIds(reads, people);

  const feeCoins = Array.isArray(feeInfo["amount"]) ? (feeInfo["amount"] as { denom?: unknown; amount?: unknown }[]) : [];
  const feeText = feeCoins.length === 0 ? "no fee" : feeCoins.map((coin) => amountOf(text(coin.denom), BigInt(text(coin.amount) || "0")).display).join(" and ");
  const kinds = messages.map((m) => m.sentence).filter(Boolean);
  const sentence =
    code === 0
      ? `This transaction succeeded at block ${text(response["height"])}: ${kinds.length === 1 ? kinds[0] : `${kinds.length} messages ran.`}`
      : `This transaction failed at block ${text(response["height"])}, so none of its messages took effect; only the fee was charged.`;
  const explanation: Omit<TxExplanation, "aiSummary"> = {
    network: reads.network.chainId,
    hash,
    status: code === 0 ? "succeeded" : "failed",
    height: Number(response["height"] ?? 0),
    time: text(response["timestamp"]) || null,
    sentence,
    fee: { amount: feeText, payer: text(feeInfo["payer"]) || null, granter: text(feeInfo["granter"]) || null, split },
    gas: { wanted: Number(response["gas_wanted"] ?? 0), used: Number(response["gas_used"] ?? 0) },
    memo: text(txBody["memo"]) || null,
    error: code === 0 ? null : text(response["raw_log"]).slice(0, 600) || `code ${code}`,
    messages,
    transfers,
    people,
    link: `${reads.network.explorerUrl}/en-US/transactions/${hash}`,
    note:
      rawMessages.length > MAX_MESSAGES
        ? `Only the first ${MAX_MESSAGES} of ${rawMessages.length} messages are explained.`
        : "ME ID status and contract state are read now, not as they were at the transaction's block.",
  };
  const aiSummary = wantsSummary(body)
    ? await summarise(deps.summary, corpusOf(sentence, messages, [feeText, ...transfers.flatMap((t) => [t.from, t.to, t.amount]), explanation.error ?? "", ...split.flatMap((s) => [s.role, s.amount])]))
    : null;
  return ok({ ...explanation, aiSummary });
}

export interface MessagesExplanation {
  readonly network: string;
  readonly signer: string | null;
  /** `refused` when any message is predicted to be refused, `caution` when something needs checking, else `ok`. */
  readonly verdict: "refused" | "caution" | "ok";
  readonly sentence: string;
  readonly messages: readonly MessageExplanation[];
  readonly people: readonly PartyLine[];
  readonly refusals: readonly string[];
  readonly note: string;
  readonly aiSummary: SummaryResult | null;
}

/** `explain.msgs`: messages not yet signed, with refusal predictions. */
export async function explainMessages(body: Record<string, unknown>, deps: ExplainDeps): Promise<Result<MessagesExplanation>> {
  const list = body["messages"] ?? (body["message"] === undefined ? undefined : [body["message"]]);
  if (!Array.isArray(list) || list.length === 0) {
    return err(invalid("MESSAGES_MISSING", 'send {"messages": [{"@type": "/cosmos.bank.v1beta1.MsgSend", ...}]} (chain JSON) or cosmjs {"typeUrl", "value"} objects'));
  }
  if (list.length > MAX_MESSAGES) return err(invalid("TOO_MANY_MESSAGES", `send at most ${MAX_MESSAGES} messages`));
  const signer = typeof body["signer"] === "string" && body["signer"].trim() !== "" ? body["signer"].trim() : undefined;
  if (signer !== undefined && !isMeAddress(signer)) return err(invalid("SIGNER_INVALID", "signer must be an me1 address"));
  const picked = deps.networks.pick(body["network"]);
  if (!picked.ok) return picked;
  const reads: ChainReads = picked.value;
  const latest = await reads.restOk("/cosmos/base/tendermint/v1beta1/blocks/latest", "the latest block");
  const blockTime = latest.ok ? Date.parse(String((latest.value as { block?: { header?: { time?: unknown } } }).block?.header?.time ?? "")) : Number.NaN;
  const ctx = { reads, predict: true, deployment: deps.deployments[reads.network.chainId] ?? {}, signer, now: Number.isFinite(blockTime) ? Math.floor(blockTime / 1000) : undefined };
  const messages: MessageExplanation[] = [];
  for (const [index, raw] of list.entries()) messages.push(await explainMessage(raw, index, ctx));
  const people: PartyLine[] = [];
  const seen = new Set<string>();
  for (const m of messages) for (const p of m.parties) if (!seen.has(p.address)) (seen.add(p.address), people.push({ ...p }));
  await readPartyIds(reads, people);
  for (const m of messages) for (const p of m.parties) p.meId = people.find((q) => q.address === p.address)?.meId;
  const all = (ms: readonly MessageExplanation[]): MessageExplanation[] => ms.flatMap((m) => [m, ...all(m.inner ?? [])]);
  const warnings = all(messages).flatMap((m) => m.warnings);
  const refusals = messages.flatMap((m) => m.warnings.filter((w) => w.level === "refused").map((w) => `Message ${m.index + 1}: ${w.message}`));
  const verdict = refusals.length > 0 ? "refused" : warnings.some((w) => w.level === "danger" || w.level === "caution") ? "caution" : "ok";
  const sentence =
    verdict === "refused"
      ? `The chain would refuse this: ${refusals[0] ?? ""}`
      : messages.length === 1
        ? (messages[0]?.sentence ?? "")
        : `${messages.length} messages, run together: if one fails, none takes effect.`;
  const aiSummary = wantsSummary(body) ? await summarise(deps.summary, corpusOf(sentence, messages, refusals)) : null;
  return ok({
    network: reads.network.chainId,
    signer: signer ?? null,
    verdict,
    sentence,
    messages,
    people,
    refusals,
    note: "Predictions read the chain now; the network fee is not included in balance checks, and a state change before the message lands can change the outcome.",
    aiSummary,
  });
}
