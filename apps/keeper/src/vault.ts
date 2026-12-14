/**
 * The keeper's Tab Vault stage (phase two, testnet only). Every action is
 * open to anyone on chain; the keeper only makes sure none of them waits on
 * a person remembering it.
 *
 * - `retry_vault_hook` (tab-book) for money the book holds after a failed
 *   vault hook (`tab_vault_hook_held`), at most once per hook per
 *   `vaultRetryIntervalSecs` of block time: a vault that keeps refusing
 *   leaves the money held and the transaction succeeds, so a retry every
 *   tick would only burn fees.
 * - `process_queue` while shares wait in the redemption queue and idle cash
 *   buys at least one of them.
 * - `pay_service` for each service the vault owes holdback or late recoveries.
 * - `recover_dispute` for a dispute the owner won on a delivery the vault
 *   financed, when the vault has not booked the loss (tab-book's
 *   `on_dispute_refund` failed): the indexer names candidates, the chain's
 *   dispute must read `refunded`, and the simulation is the final judge.
 * - `write_down` for a financed tab whose oldest delivery still owed in cash
 *   (open, not paid entirely from credit) is past its settlement window and
 *   `write_down_windows` windows old, by the chain's clock, naming that
 *   delivery (the vault checks it and scans no page of deliveries).
 * - `release_vaults` (tab-bond) once a replaced vault reports nothing
 *   advanced and nothing owed back.
 */

import type { TabBookContractTypes, TabVaultContractTypes } from "@tabai/chain/node";
import type { Result, TabError } from "@tabai/shared";

import type { KeeperChain, TabRef } from "./chain.js";
import type { KeeperFeed } from "./feed.js";
import type { ActionKind, ActionReport } from "./tick.js";

export const DEFAULT_VAULT_RETRY_INTERVAL_SECS = 600;
const POSITION_PAGE = 30;
const DELIVERY_PAGE = 30;
/** Pages of deliveries read to find the oldest one owed in cash (the contract reads at most ten). */
const DELIVERY_PAGES = 10;

export interface VaultStage {
  readonly chain: KeeperChain;
  readonly feed: KeeperFeed;
  readonly book: string;
  readonly vault: string;
  readonly bond: string | undefined;
  readonly now: number;
  /** Block time of the last `retry_vault_hook` per hook, kept across ticks by the caller. */
  readonly retried: Map<string, number> | undefined;
  readonly retryIntervalSecs: number;
  readonly act: (kind: ActionKind, target: string, contract: string, msg: unknown) => Promise<ActionReport>;
  readonly skip: (kind: ActionKind, target: string, reason: string) => void;
  readonly error: (stage: string, error: TabError) => void;
}

const big = (value: string | undefined | null): bigint => BigInt(value ?? "0");

/** Whether idle cash buys at least one queued share at the realised price (`idle * shares >= assets`). */
export const queueFillable = (pool: TabVaultContractTypes.PoolResponse): boolean =>
  big(pool.queued_shares) > 0n && big(pool.idle) > 0n && big(pool.idle) * big(pool.total_shares) >= big(pool.total_assets);

/**
 * When a financed tab may be written down: from `windows` settlement windows
 * after the oldest delivery still owed in cash, and never before one second
 * past its `settle_by` (the contract's own rule).
 */
export const writeDownFrom = (oldest: Pick<TabBookContractTypes.Delivery, "at" | "settle_by">, windows: number): number => {
  const window = Math.max(1, oldest.settle_by - oldest.at);
  return Math.max(oldest.at + window * windows, oldest.settle_by + 1);
};

/** The oldest financed delivery owed in cash: open and not paid entirely from credit, within (settled, financed]. */
export async function oldestOwed(chain: KeeperChain, ref: TabRef, after: number, through: number): Promise<Result<TabBookContractTypes.Delivery | null>> {
  let start = after;
  for (let page = 0; page < DELIVERY_PAGES; page += 1) {
    const read = await chain.deliveries(ref, start, DELIVERY_PAGE);
    if (!read.ok) return read;
    for (const d of read.value) {
      if (d.seq > through) return { ok: true, value: null };
      start = d.seq;
      if (d.state === "open" && big(d.from_prepaid) < big(d.amount)) return { ok: true, value: d };
    }
    if (read.value.length < DELIVERY_PAGE) break;
  }
  return { ok: true, value: null };
}

export async function runVaultStage(s: VaultStage): Promise<void> {
  const { chain, vault } = s;

  // ------------------------------------------------------------ held hooks
  const hooks = await s.feed.vaultHooks();
  if (!hooks.ok) s.error("vault hooks", hooks.error);
  const candidates = (hooks.ok ? hooks.value : []).filter((h) => h.contract === s.book);
  if (candidates.length > 0) {
    const held = await chain.heldVaultHooks();
    if (!held.ok) s.error("vault hooks on chain", held.error);
    const onChain = new Map((held.ok ? held.value : []).map((h) => [h.id, h]));
    for (const hint of candidates) {
      const target = `hook ${hint.id}`;
      if (!held.ok) continue;
      const hook = onChain.get(hint.id);
      if (hook === undefined) {
        s.skip("retry_vault_hook", target, "the book no longer holds it");
        continue;
      }
      const last = s.retried?.get(target);
      if (last !== undefined && s.now - last < s.retryIntervalSecs) {
        s.skip("retry_vault_hook", target, `retried at ${last}; the next try is from ${last + s.retryIntervalSecs}`);
        continue;
      }
      const sent = await s.act("retry_vault_hook", `${target} (${hook.amount} ${hook.denom} for ${hook.vault})`, s.book, { retry_vault_hook: { id: hook.id } });
      if (sent.outcome === "sent" || sent.outcome === "pending") s.retried?.set(target, s.now);
    }
  }

  // ------------------------------------------------------------ the queue
  const pool = await chain.vaultPool(vault);
  if (!pool.ok) s.error("vault pool", pool.error);
  else if (queueFillable(pool.value)) {
    await s.act("process_queue", `vault queue (${pool.value.queued_shares} shares queued, ${pool.value.idle} idle)`, vault, { process_queue: { limit: null } });
  }

  // ------------------------------------------------------------ holdback owed to services
  const services = await s.feed.vaultServices(vault);
  if (!services.ok) s.error("vault services", services.error);
  for (const serviceId of services.ok ? services.value : []) {
    const exposure = await chain.vaultService(vault, serviceId);
    if (!exposure.ok) {
      s.error(`vault service ${serviceId}`, exposure.error);
      continue;
    }
    if (big(exposure.value.payable) === 0n) continue;
    await s.act("pay_service", `${serviceId} (${exposure.value.payable} owed)`, vault, { pay_service: { service_id: serviceId } });
  }

  // ------------------------------------------------------------ financed disputes the owner won
  const refunds = await s.feed.vaultRefunds(vault);
  if (!refunds.ok) s.error("vault refunds", refunds.error);
  for (const hint of refunds.ok ? refunds.value : []) {
    const target = `${hint.did}/${hint.serviceId}/${hint.denom}#${hint.seq}`;
    const dispute = await chain.dispute(hint, hint.seq);
    if (!dispute.ok) {
      s.error(`dispute ${target}`, dispute.error);
      continue;
    }
    if (dispute.value === null || dispute.value.status !== "refunded") {
      s.skip("recover_dispute", target, `the dispute is ${dispute.value?.status ?? "not held by the book"}, not refunded`);
      continue;
    }
    await s.act("recover_dispute", target, vault, { recover_dispute: { did: hint.did, service_id: hint.serviceId, seq: hint.seq } });
  }

  // ------------------------------------------------------------ write-downs
  const params = await chain.vaultConfig(vault);
  if (!params.ok) s.error("vault config", params.error);
  else {
    let startAfter: TabVaultContractTypes.PositionKey | undefined;
    for (;;) {
      const page = await chain.vaultPositions(vault, startAfter, POSITION_PAGE);
      if (!page.ok) {
        s.error("vault positions", page.error);
        break;
      }
      for (const position of page.value) {
        if (position.written_down !== null && position.written_down !== undefined) continue;
        if (big(position.principal) === 0n) continue;
        const ref = { did: position.did, serviceId: position.service_id, denom: params.value.denom };
        const target = `${ref.did}/${ref.serviceId}/${ref.denom}`;
        const tab = await chain.tab(ref);
        if (!tab.ok) {
          s.error(`tab ${target}`, tab.error);
          continue;
        }
        if (tab.value === null || tab.value.settled_seq >= tab.value.financed_seq) continue;
        const oldest = await oldestOwed(chain, ref, tab.value.settled_seq, tab.value.financed_seq);
        if (!oldest.ok) {
          s.error(`deliveries ${target}`, oldest.error);
          continue;
        }
        if (oldest.value === null) continue;
        const from = writeDownFrom(oldest.value, params.value.params.write_down_windows);
        if (s.now < from) continue;
        await s.act("write_down", `${target} (delivery ${oldest.value.seq} owed since ${oldest.value.settle_by})`, vault, {
          write_down: { did: ref.did, service_id: ref.serviceId, seq: oldest.value.seq },
        });
      }
      const last = page.value.at(-1);
      if (page.value.length < POSITION_PAGE || last === undefined) break;
      startAfter = { did: last.did, service_id: last.service_id };
    }
  }

  // ------------------------------------------------------------ replaced vaults
  if (s.bond !== undefined) {
    const bond = await chain.bondVaults(s.bond);
    if (!bond.ok) s.error("bond vaults", bond.error);
    else {
      for (const retiring of bond.value.retiring) {
        const read = await chain.vaultPool(retiring);
        if (!read.ok) {
          s.error(`retiring vault ${retiring}`, read.error);
          continue;
        }
        if (big(read.value.advanced) === 0n && big(read.value.clawback) === 0n) {
          await s.act("release_vaults", `bond (${retiring} reports nothing out)`, s.bond, { release_vaults: {} });
          break;
        }
      }
    }
  }
}
