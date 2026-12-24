/**
 * `tab.watch`: where a transaction, an address or a bridge transfer stands on
 * ME Network, read live.
 *
 * - `watch.tx`: pending (in the node's mempool), completed or failed (in a
 *   block, with height, time, fee, gas, confirmations and its events), or not
 *   found.
 * - `watch.address`: an address's balances and its latest transactions, sent
 *   and received, each in one line.
 * - `watch.bridge`: a transfer over ME Network's bridge (BNB Smart Chain and
 *   Tron). Outbound, by the ME transaction hash or the bridge's outgoing
 *   transfer id: waiting for a batch, batched and waiting for relayers, or
 *   executed on the other chain. Inbound, by the ME receiver: each recent
 *   deposit minted on ME Network, and deposits relayers have reported that
 *   are not minted yet. Read from the chain's gravity module
 *   (`/gravity/v1/...`) and its events; a stage that cannot be read is
 *   `unknown`, never assumed.
 */

import { createHash } from "node:crypto";

import { amountsText, BRIDGE_CHAINS } from "@trytabai/explain";
import { attributesOf, err, eventsOf, isMeAddress, ok, txAbsent, txHashOf, type ChainEvent, type Result } from "@tabai/shared";

import { invalid, upstream, type ChainReads, type NetworkReads } from "./reads.js";

const text = (value: unknown): string => (typeof value === "string" ? value : typeof value === "number" ? String(value) : "");
const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

async function latestHeight(reads: ChainReads): Promise<number | null> {
  const answer = await reads.restOk("/cosmos/base/tendermint/v1beta1/blocks/latest", "the latest block");
  if (!answer.ok) return null;
  const height = Number((answer.value as { block?: { header?: { height?: unknown } } }).block?.header?.height);
  return Number.isSafeInteger(height) ? height : null;
}

/** Message types of a decoded transaction, short (`MsgSend`). */
const actionsOf = (tx: unknown): string[] => {
  const messages = (tx as { body?: { messages?: unknown[] } } | null)?.body?.messages;
  return Array.isArray(messages) ? messages.map((m) => text((m as { "@type"?: unknown })["@type"]).split(".").pop() ?? "").filter(Boolean) : [];
};

/** The events worth showing: transfers and contract events in full, the rest counted. */
function eventSummary(events: readonly ChainEvent[]): { readonly key: readonly { type: string; attributes: Record<string, string> }[]; readonly counts: Record<string, number> } {
  const counts: Record<string, number> = {};
  const key: { type: string; attributes: Record<string, string> }[] = [];
  for (const event of events) {
    counts[event.type] = (counts[event.type] ?? 0) + 1;
    if (event.type === "transfer" || event.type.startsWith("wasm-") || event.type === "send_to_external" || event.type === "outgoing_batch" || event.type === "contract_event_claim") {
      if (key.length < 40) key.push({ type: event.type, attributes: attributesOf(event) });
    }
  }
  return { key, counts };
}

export interface TxWatch {
  readonly network: string;
  readonly hash: string;
  readonly status: "pending" | "completed" | "failed" | "not_found";
  readonly sentence: string;
  readonly height: number | null;
  readonly time: string | null;
  readonly confirmations: number | null;
  readonly fee: string | null;
  readonly gas: { readonly wanted: number; readonly used: number } | null;
  readonly actions: readonly string[];
  readonly error: string | null;
  readonly events: ReturnType<typeof eventSummary> | null;
  readonly link: string;
}

/** The SHA-256 of a mempool entry's bytes, upper-case hex: its transaction hash. */
export const mempoolHash = (base64: string): string => createHash("sha256").update(Buffer.from(base64, "base64")).digest("hex").toUpperCase();

/** `watch.tx`. */
export async function watchTx(body: Record<string, unknown>, networks: NetworkReads): Promise<Result<TxWatch>> {
  const hash = txHashOf(body["hash"]);
  if (hash === undefined) return err(invalid("HASH_INVALID", 'send {"hash": "<64 hex digits>"} and optionally "network"'));
  const picked = networks.pick(body["network"]);
  if (!picked.ok) return picked;
  const reads = picked.value;
  const link = `${reads.network.explorerUrl}/en-US/transactions/${hash}`;
  const answer = await reads.rest(`/cosmos/tx/v1beta1/txs/${hash}`);
  if (!answer.ok) return answer;
  if (answer.value.status === 200) {
    const document = answer.value.body as { tx?: Record<string, unknown>; tx_response?: Record<string, unknown> };
    const response = document.tx_response ?? {};
    const height = Number(response["height"] ?? 0);
    const code = response["code"];
    // Without a result code, or about another transaction, the answer says nothing about this one: never a success.
    if (typeof code !== "number" || height === 0 || text(response["txhash"]).toUpperCase() !== hash) {
      return err(upstream("CHAIN_READ_FAILED", `${reads.network.name} answered for ${hash} without that transaction and its result`));
    }
    const head = await latestHeight(reads);
    const fee = ((document.tx?.["auth_info"] as { fee?: { amount?: { denom?: unknown; amount?: unknown }[] } } | undefined)?.fee?.amount ?? [])
      .map((coin) => `${text(coin.amount)}${text(coin.denom)}`)
      .join(",");
    const actions = actionsOf(document.tx);
    return ok({
      network: reads.network.chainId,
      hash,
      status: code === 0 ? "completed" : "failed",
      sentence:
        code === 0
          ? `Completed in block ${height}${head === null ? "" : ` (${head - height + 1} confirmations)`}: ${actions.join(", ") || "no messages"}.`
          : `Failed in block ${height} with code ${code}; nothing it asked for happened, and the fee was charged.`,
      height,
      time: text(response["timestamp"]) || null,
      confirmations: head === null ? null : Math.max(1, head - height + 1),
      fee: fee === "" ? null : amountsText(fee),
      gas: { wanted: Number(response["gas_wanted"] ?? 0), used: Number(response["gas_used"] ?? 0) },
      actions,
      error: code === 0 ? null : text(response["raw_log"]).slice(0, 600) || `code ${code}`,
      events: eventSummary(eventsOf(response)),
      link,
    });
  }
  if (!txAbsent(answer.value)) return err(upstream("CHAIN_READ_FAILED", `${reads.network.name} answered HTTP ${answer.value.status} for ${hash}; whether it is in a block could not be read`));
  const pool = await reads.rpc("unconfirmed_txs", { limit: 100 });
  if (pool.ok) {
    const txs = (pool.value as { txs?: unknown[] } | null)?.txs ?? [];
    if (txs.some((tx) => typeof tx === "string" && mempoolHash(tx) === hash)) {
      return ok({ network: reads.network.chainId, hash, status: "pending", sentence: "Waiting in the mempool: accepted by the node but not in a block yet.", height: null, time: null, confirmations: 0, fee: null, gas: null, actions: [], error: null, events: null, link });
    }
  }
  return ok({
    network: reads.network.chainId,
    hash,
    status: "not_found",
    sentence: `Not in any block on ${reads.network.name}${pool.ok ? " and not in the node's mempool" : ""}: it was never broadcast, was refused before entering a block, or was sent to another network.`,
    height: null,
    time: null,
    confirmations: null,
    fee: null,
    gas: null,
    actions: [],
    error: null,
    events: null,
    link,
  });
}

export interface AddressActivity {
  readonly hash: string;
  readonly height: number;
  readonly time: string | null;
  readonly status: "completed" | "failed";
  readonly actions: readonly string[];
  readonly sentence: string;
}

/** `watch.address`. */
export async function watchAddress(body: Record<string, unknown>, networks: NetworkReads): Promise<Result<unknown>> {
  const address = typeof body["address"] === "string" ? body["address"].trim() : "";
  if (!isMeAddress(address)) return err(invalid("ADDRESS_INVALID", 'send {"address": "me1..."} and optionally "limit" (1 to 20) and "network"'));
  const limit = typeof body["limit"] === "number" && Number.isInteger(body["limit"]) ? Math.min(20, Math.max(1, body["limit"])) : 10;
  const picked = networks.pick(body["network"]);
  if (!picked.ok) return picked;
  const reads = picked.value;
  const balances = await reads.restOk(`/cosmos/bank/v1beta1/balances/${address}`, `the balances of ${address}`);
  if (!balances.ok) return balances;
  const search = (condition: string) =>
    reads.restOk(`/cosmos/tx/v1beta1/txs?events=${encodeURIComponent(condition)}&order_by=ORDER_BY_DESC&limit=${limit}&page=1`, `the transactions of ${address}`);
  const [sent, received] = await Promise.all([search(`message.sender='${address}'`), search(`transfer.recipient='${address}'`)]);
  if (!sent.ok) return sent;
  if (!received.ok) return received;
  const byHash = new Map<string, AddressActivity>();
  for (const document of [sent.value, received.value] as { txs?: unknown[]; tx_responses?: Record<string, unknown>[] }[]) {
    for (const [index, response] of (document.tx_responses ?? []).entries()) {
      const hash = text(response["txhash"]);
      if (hash === "" || byHash.has(hash)) continue;
      const transfers = eventsOf(response)
        .filter((e) => e.type === "transfer")
        .map(attributesOf);
      const out = transfers.filter((t) => t["sender"] === address && t["recipient"] !== undefined);
      const into = transfers.filter((t) => t["recipient"] === address);
      const actions = actionsOf(document.txs?.[index]);
      const parts: string[] = [];
      if (out.length > 0) parts.push(`sent ${out.map((t) => `${amountsText(t["amount"] ?? "")} to ${t["recipient"]}`).slice(0, 3).join("; ")}`);
      if (into.length > 0) parts.push(`received ${into.map((t) => `${amountsText(t["amount"] ?? "")}${t["sender"] ? ` from ${t["sender"]}` : ""}`).slice(0, 3).join("; ")}`);
      const code = response["code"];
      if (typeof code !== "number") return err(upstream("CHAIN_READ_FAILED", `${reads.network.name} listed ${hash} without its result`));
      byHash.set(hash, {
        hash,
        height: Number(response["height"] ?? 0),
        time: text(response["timestamp"]) || null,
        status: code === 0 ? "completed" : "failed",
        actions,
        sentence: `${code === 0 ? "" : "Failed: "}${actions.join(", ") || "transaction"}${parts.length > 0 ? `; ${parts.join("; ")}` : ""}.`,
      });
    }
  }
  const activity = [...byHash.values()].sort((a, b) => b.height - a.height).slice(0, limit);
  const coins = ((balances.value as { balances?: { denom?: unknown; amount?: unknown }[] }).balances ?? []).map((coin) => amountsText(`${text(coin.amount)}${text(coin.denom)}`));
  return ok({
    network: reads.network.chainId,
    address,
    sentence: `${address} holds ${coins.length === 0 ? "nothing" : coins.join(", ")}; ${activity.length === 0 ? "no recent transactions" : `its latest transaction was at block ${activity[0]?.height ?? 0}`}.`,
    balances: coins,
    latest: activity,
    note: "Transfers counted here are the chain's own bank transfer events, network fee payments included.",
    link: `${reads.network.explorerUrl}/en-US/accountDetails/${address}`,
  });
}

// ---------------------------------------------------------------- bridge

type Stage = "waiting_for_batch" | "batched" | "executed" | "minted" | "reported" | "unknown" | "not_found";

export interface BridgeOutbound {
  readonly direction: "outbound";
  readonly network: string;
  readonly chain: string;
  readonly outgoingTxId: string;
  readonly status: "pending" | "completed" | "unknown" | "not_found";
  readonly stage: Stage;
  readonly sentence: string;
  readonly send: { readonly hash: string; readonly height: number; readonly sender: string; readonly receiver: string; readonly amount: string; readonly bridgeFee: string } | null;
  readonly batch: { readonly nonce: string; readonly hash: string; readonly height: number; readonly timeoutExternalHeight: string; readonly tokenContract: string; readonly projectedExternalHeight: string | null } | null;
  readonly execution: { readonly hash: string; readonly height: number; readonly time: string | null; readonly externalBlockHeight: string; readonly eventNonce: string } | null;
}

const chainOf = (value: unknown): string | undefined => {
  const chain = typeof value === "string" ? value.trim().toLowerCase() : "";
  return chain === "" ? undefined : chain;
};

/** Claim details read at once while looking for the one that executed a batch. */
const EXECUTION_READS_AT_ONCE = 6;

/** The first item (in order) for which `read` answers, reading `atOnce` items in parallel. */
async function firstMatching<T, R>(items: readonly T[], atOnce: number, read: (item: T) => Promise<R | undefined>): Promise<R | undefined> {
  for (let start = 0; start < items.length; start += atOnce) {
    const answers = await Promise.all(items.slice(start, start + atOnce).map(read));
    const hit = answers.find((answer) => answer !== undefined);
    if (hit !== undefined) return hit;
  }
  return undefined;
}

async function searchRpc(reads: ChainReads, query: string, options: { perPage?: number; order?: "asc" | "desc" } = {}): Promise<Result<{ hash: string; height: number; events: readonly ChainEvent[] }[]>> {
  const answer = await reads.rpc("tx_search", { query, per_page: String(options.perPage ?? 30), page: "1", order_by: options.order ?? "desc" });
  if (!answer.ok) return answer;
  const txs = (answer.value as { txs?: unknown[] } | null)?.txs ?? [];
  return ok(
    txs.filter(isRecord).map((tx) => ({ hash: text(tx["hash"]).toUpperCase(), height: Number(tx["height"] ?? 0), events: eventsOf(tx["tx_result"]) })),
  );
}

async function outbound(reads: ChainReads, chain: string, id: string, knownSend?: { hash: string; height: number; attributes: Record<string, string> }): Promise<Result<BridgeOutbound>> {
  const base = { direction: "outbound" as const, network: reads.network.chainId, chain, outgoingTxId: id };
  let send = knownSend;
  if (send === undefined) {
    const found = await searchRpc(reads, `send_to_external.outgoing_tx_id='${id}' AND send_to_external.module='${chain}'`, { perPage: 5 });
    if (!found.ok) return found;
    const tx = found.value[0];
    const event = tx?.events.find((e) => e.type === "send_to_external" && attributesOf(e)["outgoing_tx_id"] === id);
    if (tx !== undefined && event !== undefined) send = { hash: tx.hash, height: tx.height, attributes: attributesOf(event) };
  }
  const sendView =
    send === undefined
      ? null
      : {
          hash: send.hash,
          height: send.height,
          sender: send.attributes["sender"] ?? "",
          receiver: send.attributes["receiver"] ?? "",
          amount: amountsText(send.attributes["amount"] ?? ""),
          bridgeFee: amountsText(send.attributes["bridge_fee"] ?? ""),
        };
  const where = BRIDGE_CHAINS[chain] ?? chain;

  const pool = await reads.rest(`/gravity/v1/unbatched_txs?chain_name=${encodeURIComponent(chain)}`);
  if (pool.ok && pool.value.status === 200) {
    const txs = ((pool.value.body as { txs?: unknown[] }).txs ?? []).filter(isRecord);
    if (txs.some((tx) => text(tx["id"]) === id)) {
      return ok({ ...base, status: "pending", stage: "waiting_for_batch", sentence: `Burned on ME Network and waiting in the pool for a relayer to put it in a batch for ${where}.`, send: sendView, batch: null, execution: null });
    }
  }

  const batches = await searchRpc(reads, `outgoing_batch.outgoing_tx_ids CONTAINS '${id}' AND outgoing_batch.module='${chain}'`, { perPage: 20 });
  if (!batches.ok) return batches;
  let batch: { nonce: string; hash: string; height: number; timeout: string; token: string } | undefined;
  for (const tx of batches.value) {
    for (const event of tx.events.filter((e) => e.type === "outgoing_batch")) {
      const a = attributesOf(event);
      if (a["module"] === chain && (a["outgoing_tx_ids"] ?? "").split(",").map((s) => s.trim()).includes(id) && (batch === undefined || tx.height > batch.height)) {
        batch = { nonce: a["batch_nonce"] ?? "", hash: tx.hash, height: tx.height, timeout: a["outgoing_batch_timeout"] ?? "", token: a["token_contract"] ?? "" };
      }
    }
  }
  if (batch === undefined) {
    if (sendView === null) return ok({ ...base, status: "not_found", stage: "not_found", sentence: `No bridge transfer ${id} to ${where} was found on ${reads.network.name}.`, send: null, batch: null, execution: null });
    return ok({ ...base, status: "unknown", stage: "unknown", sentence: "The transfer was sent, but neither the pool nor any batch lists it; its stage could not be read.", send: sendView, batch: null, execution: null });
  }

  const projected = await reads.rest(`/gravity/v1/projected_batch_timeout_height?chain_name=${encodeURIComponent(chain)}`);
  const projectedHeight = projected.ok && projected.value.status === 200 ? text((projected.value.body as { projectedCurrentExternalHeight?: unknown }).projectedCurrentExternalHeight) || null : null;
  const batchView = { nonce: batch.nonce, hash: batch.hash, height: batch.height, timeoutExternalHeight: batch.timeout, tokenContract: batch.token, projectedExternalHeight: projectedHeight };

  const pending = await reads.rest(`/gravity/v1/outgoing_tx_batches?chain_name=${encodeURIComponent(chain)}`);
  if (pending.ok && pending.value.status === 200) {
    const list = ((pending.value.body as { batches?: unknown[] }).batches ?? []).filter(isRecord);
    if (list.some((b) => text(b["batch_nonce"]) === batch.nonce)) {
      return ok({ ...base, status: "pending", stage: "batched", sentence: `In batch ${batch.nonce}, waiting for relayers to execute it on ${where} before its timeout at ${where} block ${batch.timeout}.`, send: sendView, batch: batchView, execution: null });
    }
  }

  const claims = await searchRpc(reads, `contract_event_claim.claim_type='CLAIM_TYPE_SEND_TO_EXTERNAL' AND contract_event_claim.module='${chain}' AND tx.height>=${batch.height}`, { perPage: 30, order: "asc" });
  if (claims.ok) {
    // Only claims the relayers confirmed can name this batch; their details are read a few at a time, so the scan stays inside the gateway's deadline.
    const confirmed = claims.value.filter((claim) => attributesOf(claim.events.find((e) => e.type === "contract_event_claim") ?? { attributes: [] })["state_success"] === "true");
    const executed = await firstMatching(confirmed, EXECUTION_READS_AT_ONCE, async (claim) => {
      const detail = await reads.rest(`/cosmos/tx/v1beta1/txs/${claim.hash}`);
      if (!detail.ok || detail.value.status !== 200) return undefined;
      const messages = ((detail.value.body as { tx?: { body?: { messages?: unknown[] } } }).tx?.body?.messages ?? []).filter(isRecord);
      const message = messages.find((m) => text(m["batch_nonce"]) === batch.nonce && text(m["chain_name"]) === chain);
      if (message === undefined) return undefined;
      return { claim, message, time: text((detail.value.body as { tx_response?: { timestamp?: unknown } }).tx_response?.timestamp) || null };
    });
    if (executed !== undefined) {
      const { claim, message, time } = executed;
      const event = attributesOf(claim.events.find((e) => e.type === "contract_event_claim") ?? { attributes: [] });
      return ok({
        ...base,
        status: "completed",
        stage: "executed",
        sentence: `Executed on ${where} in batch ${batch.nonce} at ${where} block ${text(message["block_height"])}; ME Network's relayers confirmed it at ME block ${claim.height}.`,
        send: sendView,
        batch: batchView,
        execution: {
          hash: claim.hash,
          height: claim.height,
          time,
          externalBlockHeight: text(message["block_height"]),
          eventNonce: event["event_nonce"] ?? text(message["event_nonce"]),
        },
      });
    }
  }
  return ok({
    ...base,
    status: "unknown",
    stage: "unknown",
    sentence: `Batch ${batch.nonce} is no longer pending, but no confirmation of its execution on ${where} was found; it may have timed out and returned to the pool.`,
    send: sendView,
    batch: batchView,
    execution: null,
  });
}

interface Deposit {
  readonly chain: string;
  readonly eventNonce: string;
  readonly status: "completed" | "pending";
  readonly stage: "minted" | "reported";
  readonly externalSender: string;
  readonly externalBlockHeight: string;
  readonly token: string;
  readonly amount: string;
  readonly mintedOnMe: string | null;
  readonly hash: string;
  readonly height: number;
  readonly time: string | null;
  readonly relayerReports: number;
}

async function inbound(reads: ChainReads, receiver: string, onlyChain: string | undefined): Promise<Result<unknown>> {
  const observed: Record<string, bigint> = {};
  const tokens: Record<string, { symbol: string; decimals: number }> = {};
  for (const chain of Object.keys(BRIDGE_CHAINS)) {
    if (onlyChain !== undefined && chain !== onlyChain) continue;
    const last = await reads.rest(`/gravity/v1/last_observed_block_height?chain_name=${chain}`);
    if (last.ok && last.value.status === 200) observed[chain] = BigInt(text((last.value.body as { last_observed_event_nonce?: unknown }).last_observed_event_nonce) || "0");
    const list = await reads.rest(`/gravity/v1/bridge_tokens?chain_name=${chain}`);
    if (list.ok && list.value.status === 200) {
      for (const token of ((list.value.body as { bridge_tokens?: unknown[] }).bridge_tokens ?? []).filter(isRecord)) {
        tokens[`${chain}:${text(token["contract_address"]).toLowerCase()}`] = { symbol: text(token["symbol"]), decimals: Number(token["decimal"] ?? 0) };
      }
    }
  }
  const search = (condition: string) => reads.restOk(`/cosmos/tx/v1beta1/txs?events=${encodeURIComponent(condition)}&order_by=ORDER_BY_DESC&limit=50&page=1`, "recent bridge claims");
  const [attested, reported] = await Promise.all([search("contract_event_claim.claim_type='CLAIM_TYPE_SEND_TO_ME'"), search("message.action='/metaearth.gravity.v1.MsgSendToMeClaim'")]);
  if (!attested.ok) return attested;
  const deposits = new Map<string, Deposit>();
  const humanAmount = (chain: string, contract: string, raw: string): string => {
    const token = tokens[`${chain}:${contract.toLowerCase()}`];
    if (token === undefined || !/^\d+$/.test(raw) || !Number.isInteger(token.decimals)) return `${raw} base units of ${contract}`;
    const scale = 10n ** BigInt(token.decimals);
    const fraction = (BigInt(raw) % scale).toString().padStart(token.decimals, "0").replace(/0+$/, "");
    return `${(BigInt(raw) / scale).toString()}${fraction === "" ? "" : `.${fraction}`} ${token.symbol}`;
  };
  const visit = (document: unknown, minted: boolean): void => {
    const doc = document as { txs?: unknown[]; tx_responses?: Record<string, unknown>[] };
    for (const [index, response] of (doc.tx_responses ?? []).entries()) {
      const messages = ((doc.txs?.[index] as { body?: { messages?: unknown[] } } | undefined)?.body?.messages ?? []).filter(isRecord);
      for (const m of messages) {
        if (!text(m["@type"]).endsWith("MsgSendToMeClaim") || text(m["receiver"]) !== receiver) continue;
        const chain = text(m["chain_name"]);
        if (onlyChain !== undefined && chain !== onlyChain) continue;
        const key = `${chain}:${text(m["event_nonce"])}`;
        const existing = deposits.get(key);
        const coinbase = eventsOf(response).filter((e) => e.type === "coinbase").map(attributesOf).map((a) => a["amount"] ?? "")[0];
        const isObserved = minted || (observed[chain] !== undefined && BigInt(text(m["event_nonce"]) || "0") <= (observed[chain] ?? 0n));
        if (existing !== undefined) {
          deposits.set(key, { ...existing, relayerReports: existing.relayerReports + (minted ? 0 : 1) });
          continue;
        }
        deposits.set(key, {
          chain,
          eventNonce: text(m["event_nonce"]),
          status: isObserved ? "completed" : "pending",
          stage: isObserved ? "minted" : "reported",
          externalSender: text(m["sender"]),
          externalBlockHeight: text(m["block_height"]),
          token: text(m["token_contract"]),
          amount: humanAmount(chain, text(m["token_contract"]), text(m["amount"])),
          mintedOnMe: minted && coinbase ? amountsText(coinbase) : null,
          hash: text(response["txhash"]),
          height: Number(response["height"] ?? 0),
          time: text(response["timestamp"]) || null,
          relayerReports: minted ? 0 : 1,
        });
      }
    }
  };
  visit(attested.value, true);
  if (reported.ok) visit(reported.value, false);
  const list = [...deposits.values()].sort((a, b) => b.height - a.height);
  return ok({
    direction: "inbound",
    network: reads.network.chainId,
    receiver,
    chains: Object.keys(observed),
    deposits: list,
    sentence:
      list.length === 0
        ? `No recent bridge deposit to ${receiver} was found on ${reads.network.name}.`
        : `${list.filter((d) => d.status === "completed").length} deposit(s) minted on ME Network and ${list.filter((d) => d.status === "pending").length} reported but not minted yet.`,
    note: "Searches the 50 latest minted deposits and the 50 latest relayer reports on this network; an older deposit may not be listed.",
  });
}

/** `watch.bridge`. */
export async function watchBridge(body: Record<string, unknown>, networks: NetworkReads): Promise<Result<unknown>> {
  const picked = networks.pick(body["network"]);
  if (!picked.ok) return picked;
  const reads = picked.value;
  const chain = chainOf(body["chain"]);
  if (chain !== undefined && BRIDGE_CHAINS[chain] === undefined) return err(invalid("BRIDGE_CHAIN_UNKNOWN", `chain must be one of ${Object.keys(BRIDGE_CHAINS).join(", ")}`));
  const hash = txHashOf(body["hash"]);
  if (hash !== undefined) {
    const answer = await reads.rest(`/cosmos/tx/v1beta1/txs/${hash}`);
    if (!answer.ok) return answer;
    if (answer.value.status !== 200) {
      if (!txAbsent(answer.value)) return err(upstream("CHAIN_READ_FAILED", `${reads.network.name} answered HTTP ${answer.value.status} for ${hash}; whether it is in a block could not be read`));
      return err({ category: "NOT_FOUND", code: "TX_NOT_FOUND", message: `${hash} is not in a block on ${reads.network.name}`, retryable: true });
    }
    const response = (answer.value.body as { tx_response?: Record<string, unknown> }).tx_response ?? {};
    const event = eventsOf(response).find((e) => e.type === "send_to_external");
    if (event === undefined) return err(invalid("NOT_A_BRIDGE_TRANSFER", `${hash} sent nothing over the bridge (it has no send_to_external event); for deposits into ME Network send {"receiver": "me1..."}`));
    const a = attributesOf(event);
    return outbound(reads, a["module"] ?? "", a["outgoing_tx_id"] ?? "", { hash, height: Number(response["height"] ?? 0), attributes: a });
  }
  const id = text(body["outgoingTxId"]).trim();
  if (id !== "") {
    if (!/^\d{1,20}$/.test(id)) return err(invalid("OUTGOING_TX_ID_INVALID", "outgoingTxId is the bridge's whole-number transfer id"));
    if (chain === undefined) return err(invalid("BRIDGE_CHAIN_MISSING", `send "chain" (${Object.keys(BRIDGE_CHAINS).join(" or ")}) with outgoingTxId`));
    return outbound(reads, chain, id);
  }
  const receiver = typeof body["receiver"] === "string" ? body["receiver"].trim() : "";
  if (isMeAddress(receiver)) return inbound(reads, receiver, chain);
  return err(
    invalid(
      "BRIDGE_QUERY_MISSING",
      'send {"hash": "<ME tx that bridged out>"}, {"chain": "bsc", "outgoingTxId": "881"} or {"receiver": "me1..."} for deposits into ME Network; add "network": "mainnet" for the live bridge',
    ),
  );
}
