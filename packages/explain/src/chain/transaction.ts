/**
 * Whole transactions in plain words.
 *
 * - {@link explainTransaction} reads a transaction by its hash and says what
 *   it did: each message, who paid whom (from the chain's own events), the
 *   ME ID status of the people involved, the fee and how ME Network split it,
 *   and the chain's error when it failed.
 * - {@link explainMessages} explains messages before they are signed and
 *   predicts whether the chain would refuse them.
 *
 * Neither throws, and neither fills a gap: what could not be read is said to
 * be unread.
 */

import { err, eventsOf, isMeAddress, isMeChainId, ok, TAB_DEPLOYMENTS, txAbsent, txHashOf, type Result } from "@tabai/shared";

import { EXPLAINED_KINDS, type Deployment } from "../queries.js";
import { clean, cleaned, cut } from "../text.js";
import { holderOf, isRecord, MAX_MESSAGES, type ContractExplainer, type ExplainContext, type MessageExplanation, type PartyLine } from "./draft.js";
import { explainMessage, nthInBlock, readPartyIds } from "./messages.js";
import { amountsText, feePaid, transfersOf, type FeePaid, type Transfer } from "./payments.js";
import { atHeight, boundedSource, type ChainSource } from "./source.js";

export interface ExplainOptions {
  /** Where chain facts are read, for example `restSource(ME_TESTNET)`. */
  readonly source: ChainSource;
  /** Tab's contracts, whose calls get their full sign sheet, for example `{ "tab-book": "me1..." }`. Default: the ones Tab deployed on `source`'s network. */
  readonly tab?: Deployment | undefined;
  /** Words for your own contracts, by address. */
  readonly contracts?: Readonly<Record<string, ContractExplainer>> | undefined;
}

export interface TransactionFee extends FeePaid {
  /** The fee the transaction offered. */
  readonly amount: string;
  /** Who the transaction named to pay it for the signer. */
  readonly granter: string | null;
}

export interface TransactionExplanation {
  /** The chain id. */
  readonly network: string;
  readonly hash: string;
  readonly status: "succeeded" | "failed";
  readonly height: number;
  readonly time: string | null;
  readonly sentence: string;
  readonly fee: TransactionFee;
  readonly gas: { readonly wanted: number; readonly used: number };
  readonly memo: string | null;
  readonly error: string | null;
  readonly messages: readonly MessageExplanation[];
  /** Every bank transfer the transaction made, fee included, from the chain's events. */
  readonly transfers: readonly Transfer[];
  readonly people: readonly PartyLine[];
  /** The transaction on ME Network's explorer. */
  readonly link: string;
  readonly note: string;
}

export interface MessagesExplanation {
  /** The chain id. */
  readonly network: string;
  readonly signer: string | null;
  /** `refused` when any message is predicted to be refused, `caution` when something needs checking, else `ok`. */
  readonly verdict: "refused" | "caution" | "ok";
  readonly sentence: string;
  readonly messages: readonly MessageExplanation[];
  readonly people: readonly PartyLine[];
  readonly refusals: readonly string[];
  readonly note: string;
}

const text = (value: unknown): string => (typeof value === "string" ? value : typeof value === "number" ? String(value) : "");
const recordOf = (value: unknown): Record<string, unknown> => (typeof value === "object" && value !== null ? (value as Record<string, unknown>) : {});
const invalid = (code: string, message: string): Result<never> => err({ category: "VALIDATION", code, message, retryable: false });

/** Tab's own contracts on a chain, by the names the sign sheets know them by. */
function tabOn(chainId: string): Deployment {
  if (!isMeChainId(chainId)) return {};
  return Object.fromEntries(Object.entries(TAB_DEPLOYMENTS[chainId]).map(([kind, address]) => [`tab-${kind}`, address]));
}

/** Why `tab` cannot be used, or `undefined` when it can. A name or an address that is not one would leave Tab's calls unexplained without a word. */
function tabProblem(tab: Deployment | undefined): string | undefined {
  const names = EXPLAINED_KINDS.map((kind) => `"${kind}"`).join(", ");
  if (tab === undefined) return undefined;
  if (!isRecord(tab)) return `tab must be an object that gives Tab's contracts by name: ${names}`;
  for (const [name, address] of Object.entries(tab)) {
    if (!(EXPLAINED_KINDS as readonly string[]).includes(name)) return `tab has no contract called "${name}"; the names are ${names}`;
    if (address !== undefined && !isMeAddress(address)) return `tab["${name}"] must be the contract's me1 address`;
  }
  return undefined;
}

function contextOf(options: ExplainOptions, predict: boolean): Result<ExplainContext> {
  const problem = tabProblem(options.tab);
  if (problem !== undefined) return invalid("TAB_INVALID", problem);
  return ok({
    source: boundedSource(options.source),
    predict,
    tab: options.tab ?? tabOn(options.source.network.chainId),
    contracts: options.contracts ?? {},
  });
}

/** Explains the transaction `hash`. A hash that is in no block is the error `TX_NOT_FOUND`. */
export async function explainTransaction(hash: string, options: ExplainOptions): Promise<Result<TransactionExplanation>> {
  const id = txHashOf(hash);
  if (id === undefined) return invalid("HASH_INVALID", "a transaction hash is 64 hex digits");
  const context = contextOf(options, false);
  if (!context.ok) return context;
  const { network } = context.value.source;
  const answer = await context.value.source.rest(`/cosmos/tx/v1beta1/txs/${id}`);
  if (!answer.ok) return answer;
  if (answer.value.status !== 200) {
    return txAbsent(answer.value)
      ? err({ category: "NOT_FOUND", code: "TX_NOT_FOUND", message: `${id} is not in a block on ${network.name}; it may still be pending or was never accepted`, retryable: true })
      : err({ category: "UPSTREAM", code: "CHAIN_READ_FAILED", message: `${network.name} answered HTTP ${answer.value.status} for ${id}; the transaction could not be read`, retryable: true });
  }
  const document = recordOf(answer.value.body);
  const response = recordOf(document["tx_response"]);
  const tx = recordOf(document["tx"]);
  const body = recordOf(tx["body"]);
  const fee = recordOf(recordOf(tx["auth_info"])["fee"]);
  const code = response["code"];
  const height = text(response["height"]);
  // Without a result code and a block, or about another transaction, the answer says nothing about this one: never a success.
  if (!/^[1-9][0-9]{0,14}$/.test(height) || typeof code !== "number" || txHashOf(response["txhash"]) !== id) {
    return err({ category: "UPSTREAM", code: "CHAIN_READ_FAILED", message: `${network.name} answered for ${id} without that transaction and its result`, retryable: true });
  }

  const raw = Array.isArray(body["messages"]) ? body["messages"] : [];
  const events = eventsOf(response);
  const offered = (Array.isArray(fee["amount"]) ? fee["amount"].map(recordOf) : []).map((coin) => `${text(coin["amount"])}${text(coin["denom"])}`).join(",");
  const paid = feePaid(offered, events);
  const ctx: ExplainContext = { ...context.value, feePayer: paid.payer };

  // The block before shows what this transaction found. Today's state would describe a payment that was made as one with nothing left to pay.
  const found = { ...ctx, source: atHeight(ctx.source, Math.max(Number(height) - 1, 1)) };
  const messages: MessageExplanation[] = [];
  for (const [index, message] of raw.slice(0, MAX_MESSAGES).entries()) messages.push(await explainMessage(message, index, nthInBlock(found, index)));

  const transfers = transfersOf(events);

  const people: PartyLine[] = [];
  const seen = new Set<string>();
  const add = (role: string, address: string, amount: string | null): void => {
    if (address === "" || seen.has(address)) return;
    seen.add(address);
    people.push(cleaned({ role, address, amount, holder: holderOf(address) }));
  };
  for (const message of messages) for (const p of message.parties) add(p.role, p.address, p.amount);
  for (const transfer of transfers) add("Received a transfer", transfer.to, transfer.amount);
  await readPartyIds(ctx.source, people);

  return ok({
    network: network.chainId,
    hash: id,
    status: code === 0 ? "succeeded" : "failed",
    height: Number(height),
    time: text(response["timestamp"]) || null,
    sentence:
      code === 0
        ? `This transaction succeeded at block ${height}: ${raw.length === 1 && messages[0] !== undefined ? messages[0].sentence : `${raw.length} messages ran.`}`
        : `This transaction failed at block ${height}, so none of its messages took effect${paid.split.length === 0 ? "" : "; only the fee was charged"}.`,
    fee: { amount: offered === "" ? "no fee" : amountsText(offered), granter: text(fee["granter"]) || null, ...paid },
    gas: { wanted: Number(response["gas_wanted"] ?? 0), used: Number(response["gas_used"] ?? 0) },
    memo: clean(text(body["memo"])) || null,
    error: code === 0 ? null : clean(cut(text(response["raw_log"]), 600)) || `code ${code}`,
    messages,
    transfers,
    people,
    link: `${network.explorerUrl}/en-US/transactions/${id}`,
    note: raw.length > MAX_MESSAGES ? `Only the first ${MAX_MESSAGES} of ${raw.length} messages are explained.` : "ME ID status and contract state are read now, not as they were at the transaction's block.",
  });
}

/**
 * Explains messages that are about to be signed, in the chain's JSON form
 * (`{"@type": ..., ...}`) or cosmjs's (`{typeUrl, value}`), and predicts
 * whether the chain would refuse them. With `signer`, a message somebody else
 * must sign is one of the refusals.
 */
export async function explainMessages(messages: readonly unknown[], options: ExplainOptions & { readonly signer?: string | undefined }): Promise<Result<MessagesExplanation>> {
  if (!Array.isArray(messages) || messages.length === 0) return invalid("MESSAGES_MISSING", "there is no message to explain");
  if (messages.length > MAX_MESSAGES) return invalid("TOO_MANY_MESSAGES", `at most ${MAX_MESSAGES} messages are explained at once`);
  const { signer } = options;
  if (signer !== undefined && !isMeAddress(signer)) return invalid("SIGNER_INVALID", "signer must be an me1 address");
  const context = contextOf(options, true);
  if (!context.ok) return context;
  const base = context.value;
  const { network } = base.source;
  const latest = await base.source.rest("/cosmos/base/tendermint/v1beta1/blocks/latest");
  const blockTime = latest.ok ? Date.parse(text(recordOf(recordOf(recordOf(latest.value.body)["block"])["header"])["time"])) : Number.NaN;
  const ctx: ExplainContext = { ...base, signer, now: Number.isFinite(blockTime) ? Math.floor(blockTime / 1000) : undefined, ledger: { spent: new Map(), paid: new Set(), mayPay: false } };

  let explained: readonly MessageExplanation[] = [];
  for (const [index, message] of messages.entries()) explained = [...explained, await explainMessage(message, index, ctx)];

  const people: PartyLine[] = [];
  const seen = new Map<string, PartyLine>();
  for (const p of explained.flatMap((message) => message.parties)) {
    if (!seen.has(p.address)) {
      const person = { ...p };
      seen.set(p.address, person);
      people.push(person);
    }
  }
  await readPartyIds(base.source, people);
  explained = explained.map((message) => {
    for (const p of message.parties) p.meId = seen.get(p.address)?.meId;
    const unread = [...new Set(message.parties.filter((p) => p.meId?.status === "unread").map((p) => p.address))];
    if (unread.length === 0) return message;
    return { ...message, warnings: [...message.warnings, { level: "caution", code: "ME_ID_UNREAD", message: `The ME ID of ${unread.join(" and ")} could not be read.` }] };
  });

  const everyMessage = (list: readonly MessageExplanation[]): readonly MessageExplanation[] => list.flatMap((message) => [message, ...everyMessage(message.inner ?? [])]);
  const warnings = everyMessage(explained).flatMap((message) => message.warnings);
  const refusals = explained.flatMap((message) => message.warnings.filter((w) => w.level === "refused").map((w) => `Message ${message.index + 1}: ${w.message}`));
  const verdict = refusals.length > 0 ? "refused" : warnings.some((w) => w.level === "danger" || w.level === "caution") ? "caution" : "ok";
  return ok({
    network: network.chainId,
    signer: signer ?? null,
    verdict,
    sentence:
      verdict === "refused"
        ? `The chain would refuse this: ${refusals[0] ?? ""}`
        : explained.length === 1
          ? (explained[0]?.sentence ?? "")
          : `${explained.length} messages, run together: if one fails, none takes effect.`,
    messages: explained,
    people,
    refusals,
    note: "Predictions read the chain now; the network fee is not included in balance checks, and a state change before the message lands can change the outcome.",
  });
}
