/**
 * One keeper tick.
 *
 * 1. Read the head. While no block has arrived for `stallSecs` of wall time
 *    the chain is reported as "ME Network paused" (with the upgrade plan it is
 *    waiting for, when there is one) and nothing is sent: a transaction would
 *    only sit in a mempool.
 * 2. Scan the new blocks for halts (gaps longer than `haltGapSecs`).
 * 3. Look up a broadcast whose outcome was unknown; while it is still unknown
 *    every send is held.
 * 4. Take candidates from the indexer and judge each against the chain at its
 *    latest state, by the chain's clock (the head's block time):
 *    - `resolve_expired` for a dispute still open, contested or escalated
 *      whose deadline has passed;
 *    - with `delegatedSettle` on (off by default), a settlement for each
 *      person who gave this keeper's address a settlement grant (authz on
 *      tab-book): only their own tabs whose oldest unsettled delivery is
 *      within `delegatedSettleMarginSecs` of its `settle_by`, only what fits
 *      in the grant's budget left, as `settle_own` (`settle_batch_own`) in
 *      `MsgExec` so the person pays and the keeper pays only the fee;
 *    - `mark_delinquent` for a tab not yet marked whose oldest unsettled `open`
 *      delivery is past its own `settle_by`, unless a halt ended less than that
 *      delivery's settlement window ago;
 *    - `pay` for an approved lines-mode round before `pay_by`, in chunks of
 *      at most 50 lines, halving the chunk after a refusal down to a single
 *      line; when that line alone is refused, `pay_lines` pays the pending
 *      lines after it (which leaves the cursor where it is), so one stuck
 *      payee does not hold up the rest;
 *    - `claim` for an approved Merkle-mode round before `pay_by`: the tree
 *      from the indexer, used only when it rebuilds to the chain round's
 *      sealed root, count, total and split version; pending leaves (from the
 *      contract's `claims` query) in batches of at most 50, a refused batch
 *      split down to single leaves, and skipped or refused leaves again at
 *      most every `claimRetrySecs` (see `claims.ts`);
 *    - `close_round` before `pay_by` only once every line or leaf is paid
 *      (none skipped: a skipped payee keeps the chance of a later
 *      `pay_lines` or `claim`), from `approve_by` without quorum, and from
 *      `pay_by` in any case;
 *    - `refresh_limit` for people in credit and not delinquent, only when it
 *      is worth a fee: the book's full recomputation is above the cached
 *      limit by at least `refreshMinGainBps` of it (age only raises it), or
 *      the person's open total is within `refreshHeadroomMarginBps` of the
 *      cached limit (so a stale cache never blocks a call a refresh would
 *      allow); and at most once per person and denom per
 *      `refreshMinIntervalSecs` of block time.
 *    - with a vault configured (phase two, testnet only), the vault stage in
 *      `vault.ts`: held vault hooks, the redemption queue, holdback owed to
 *      services, financed disputes the owner won, write-downs when due, and
 *      replaced vaults the bond can release.
 * 5. Simulate every action before sending it, and send at most `maxSends`.
 *
 * A tick never throws; each stage that fails is reported and the others run.
 */

import { FEE_BUDGET_ERROR, type BlockStamp, type FeeBudgetStatus, type TabBookContractTypes, type TabRoundsContractTypes } from "@tabai/chain/node";
import type { TabError } from "@tabai/shared";

import type { KeeperChain, OnBehalf, TabRef } from "./chain.js";
import { claimable, claimRound, DEFAULT_CLAIM_RETRY_SECS, pruneClaimMemory, type ClaimMemory } from "./claims.js";
import type { KeeperFeed } from "./feed.js";
import type { Halt, HaltTracker } from "./halts.js";
import type { Resolution, Sender } from "./sender.js";
import { DEFAULT_VAULT_RETRY_INTERVAL_SECS, runVaultStage } from "./vault.js";

export type ActionKind =
  | "resolve_expired"
  | "delegated_settle"
  | "mark_delinquent"
  | "pay"
  | "pay_lines"
  | "claim"
  | "close_round"
  | "refresh_limit"
  | "retry_vault_hook"
  | "process_queue"
  | "pay_service"
  | "recover_dispute"
  | "write_down"
  | "release_vaults";

export type ActionOutcome =
  /** Landed in a block. */
  | "sent"
  /** Simulated clean; this keeper does not broadcast. */
  | "would-send"
  /** No key to simulate with; the chain state says the action is due. */
  | "unverified"
  /** Not sent, for the reason given. */
  | "skipped"
  /** The simulation or the chain refused it. */
  | "refused"
  /** Broadcast; not seen in a block yet. Every later send waits for it. */
  | "pending"
  /** Not sent because an earlier broadcast's outcome is unknown. */
  | "held";

export interface ActionReport {
  readonly kind: ActionKind;
  readonly target: string;
  readonly outcome: ActionOutcome;
  readonly reason?: string;
  readonly txHash?: string;
  readonly height?: number;
  readonly error?: { readonly code: string; readonly message: string };
}

export interface TickReport {
  readonly at: BlockStamp | null;
  /** Unix seconds by this machine's clock. */
  readonly wallTime: number;
  readonly chain: "ok" | "ME Network paused" | "unknown";
  readonly upgradePlan: { readonly name: string; readonly height: number } | null;
  readonly halts: readonly Halt[];
  readonly pending: Resolution | null;
  readonly actions: readonly ActionReport[];
  readonly errors: readonly { readonly stage: string; readonly code: string; readonly message: string }[];
}

export interface TickOptions {
  readonly broadcast: boolean;
  readonly stallSecs: number;
  readonly maxSends: number;
  readonly maxRefreshes: number;
  /** Least gain, in basis points of the cached limit, that makes a refresh worth sending. Default 100 (1%). */
  readonly refreshMinGainBps?: number;
  /** A refresh is also sent when the open total is within this share of the cached limit. Default 1000 (10%). */
  readonly refreshHeadroomMarginBps?: number;
  /** Least block time between two refreshes of one person in one denom. Default 300 s. */
  readonly refreshMinIntervalSecs?: number;
  /** Least block time between two `retry_vault_hook` of one held hook. Default 600 s. */
  readonly vaultRetryIntervalSecs?: number;
  /** Least block time between two claims of one skipped or refused Merkle leaf. Default 1800 s. */
  readonly claimRetrySecs?: number;
  /** Settle for people who gave this keeper a settlement grant. Default off. */
  readonly delegatedSettle?: boolean;
  /** Settle a granted tab once its oldest unsettled delivery is within this many seconds of settle_by. Default 120. */
  readonly delegatedSettleMarginSecs?: number;
}

export const DEFAULT_REFRESH_MIN_GAIN_BPS = 100;
export const DEFAULT_REFRESH_HEADROOM_MARGIN_BPS = 1_000;
export const DEFAULT_REFRESH_MIN_INTERVAL_SECS = 300;
export const DEFAULT_DELEGATED_SETTLE_MARGIN_SECS = 120;

/**
 * Whether a refresh is worth sending: a gain of at least `minGainBps` of the
 * cached limit, or an open total within `marginBps` of it. `open` is read only
 * when the gain alone does not decide, so it is passed lazily.
 */
export async function refreshWorthIt(
  cached: bigint,
  computed: bigint,
  open: () => Promise<bigint | null>,
  minGainBps: number,
  marginBps: number,
): Promise<"gain" | "headroom" | null> {
  if (computed <= cached) return null;
  if ((computed - cached) * 10_000n >= cached * BigInt(minGainBps)) return "gain";
  const total = await open();
  if (total !== null && total * 10_000n >= cached * BigInt(10_000 - Math.min(10_000, marginBps))) return "headroom";
  return null;
}

export interface TickDeps {
  readonly chain: KeeperChain;
  readonly feed: KeeperFeed;
  /** `null` when no key is configured: nothing is simulated or sent. */
  readonly sender: Sender | null;
  readonly halts: HaltTracker;
  readonly book: string;
  readonly rounds: string | undefined;
  /** Unix milliseconds. */
  readonly now?: () => number;
  /** Block time of the last refresh sent per `did/denom`, kept across ticks by the caller. */
  readonly refreshed?: Map<string, number>;
  /** Tab Vault (phase two); absent, the vault stage does not run. */
  readonly vault?: string | undefined;
  /** tab-bond, for `release_vaults`. */
  readonly bond?: string | undefined;
  /** Block time of the last `retry_vault_hook` per hook, kept across ticks by the caller. */
  readonly retried?: Map<string, number>;
  /**
   * Merkle rounds' accepted trees and leaf retry times, kept across ticks by
   * the caller. Required: without it a skipped or refused leaf would be
   * claimed again on every tick.
   */
  readonly claims: ClaimMemory;
  /** The key's daily fee budget, when one applies (mainnet); its status is shown on the health route. */
  readonly feeBudget?: { status(): FeeBudgetStatus };
}

/** Most lines one `pay` or `pay_lines` processes. */
export const MAX_PAY_LIMIT = 50;
const LINE_PAGE = 100;
const DELIVERY_PAGE = 30;
const LIVE_DISPUTE = new Set(["open", "contested", "escalated"]);
const BEFORE_QUORUM = new Set(["open", "drafting", "sealed"]);

/**
 * `pay` runs while a lines-mode round is approved, before `pay_by`, with
 * lines left that no call has processed and the cursor short of the end
 * (`pay` walks from the cursor and passes over lines `pay_lines` already
 * processed). A Merkle round's cursor stays 0 and it is paid by `claim`
 * (see `claims.ts`); the contract refuses `pay` for it.
 */
export const payable = (round: TabRoundsContractTypes.RoundInfo, now: number): boolean =>
  round.mode !== "merkle" && round.status === "approved" && now < round.pay_by && round.processed < round.line_count && round.cursor < round.line_count;

/**
 * `close_round` is due: before `pay_by` only for an approved round whose every
 * line (or Merkle leaf) is paid (all processed and none skipped, because a
 * skipped payee keeps the chance of a later `pay_lines` or `claim` until
 * `pay_by`); from `approve_by` for a round without quorum; from `pay_by` for
 * any open round. A window is open while block time is before its deadline.
 * The same rule holds in both modes, as the contract's `close_round` applies.
 */
export const closable = (round: TabRoundsContractTypes.RoundInfo, now: number): boolean => {
  if (round.status === "closed" || round.status === "cancelled") return false;
  if (now >= round.pay_by) return true;
  if (BEFORE_QUORUM.has(round.status)) return now >= round.approve_by;
  return round.status === "approved" && round.processed >= round.line_count && BigInt(round.skipped) === 0n;
};

const errorOf = (error: TabError) => ({ code: error.code, message: error.message });
/** A refusal by the key's daily fee budget (`@tabai/chain`'s FEE_BUDGET_*), made before anything was signed. */
const isFeeBudgetRefusal = (error: TabError): boolean => error.code === FEE_BUDGET_ERROR.exhausted || error.code === FEE_BUDGET_ERROR.unreadable;

const tabTarget = (ref: TabRef, seq?: number) => `${ref.did}/${ref.serviceId}/${ref.denom}${seq === undefined ? "" : `#${seq}`}`;

export async function runTick(deps: TickDeps, options: TickOptions): Promise<TickReport> {
  const wallMs = (deps.now ?? (() => Date.now()))();
  const wallTime = Math.floor(wallMs / 1000);
  const actions: ActionReport[] = [];
  const errors: { stage: string; code: string; message: string }[] = [];
  const base = { wallTime, upgradePlan: null, halts: deps.halts.halts, pending: null };

  const head = await deps.chain.head();
  if (!head.ok) return { ...base, at: null, chain: "unknown", actions, errors: [{ stage: "head", ...errorOf(head.error) }] };
  const now = head.value.time;

  if (wallTime - now > options.stallSecs) {
    const plan = await deps.chain.upgradePlan();
    return { ...base, at: head.value, chain: "ME Network paused", upgradePlan: plan.ok ? plan.value : null, actions, errors };
  }

  const scanned = await deps.halts.observe(head.value, (height) => deps.chain.blockTime(height));
  if (!scanned.ok) errors.push({ stage: "halts", ...errorOf(scanned.error) });
  const pending = deps.sender === null ? null : await deps.sender.resolvePending();

  let sends = 0;
  // Set once the key's daily fee budget refuses a send: nothing else is simulated or sent this tick.
  let budgetSpent: string | null = null;
  const act = async (kind: ActionKind, target: string, contract: string, msg: unknown, on?: OnBehalf): Promise<ActionReport> => {
    const report = (outcome: ActionOutcome, extra: Partial<ActionReport> = {}): ActionReport => {
      const entry: ActionReport = { kind, target, outcome, ...extra };
      actions.push(entry);
      return entry;
    };
    if (deps.sender === null) return report("unverified", { reason: "no key is configured, so nothing is simulated or sent" });
    if (deps.sender.pending !== null) return report("held", { reason: `waiting for ${deps.sender.pending.hash ?? "a broadcast whose hash was not reported"}`, ...(deps.sender.pending.hash === null ? {} : { txHash: deps.sender.pending.hash }) });
    if (sends >= options.maxSends) return report("skipped", { reason: `this tick's send budget of ${options.maxSends} is used` });
    if (budgetSpent !== null) return report("skipped", { reason: budgetSpent });
    const simulated = await deps.sender.simulate(contract, msg, on);
    if (!simulated.ok) return report("refused", { reason: "the simulation refused it", error: errorOf(simulated.error) });
    if (!options.broadcast) return report("would-send", { reason: `simulated at ${simulated.value} gas` });
    sends += 1;
    const sent = await deps.sender.send(contract, msg, `${kind} ${target}`, on);
    switch (sent.kind) {
      case "sent":
        return report("sent", { txHash: sent.tx.hash, height: sent.tx.height });
      case "pending":
        return report("pending", {
          ...(sent.pending.hash === null ? {} : { txHash: sent.pending.hash }),
          reason: sent.pending.hash === null ? "broadcast with no hash reported; held until the account's sequence or the hold time says what became of it, never sent again blindly" : "broadcast, not yet seen in a block; it is looked up by hash, never sent again",
        });
      case "held":
        return report("held", { reason: `waiting for ${sent.pending.hash ?? "a broadcast whose hash was not reported"}`, ...(sent.pending.hash === null ? {} : { txHash: sent.pending.hash }) });
      case "refused":
        if (isFeeBudgetRefusal(sent.error)) {
          // Not the chain's answer: nothing was signed. Every other send waits for the budget, not just this one.
          budgetSpent = `the key's daily fee budget refused it (${sent.error.code}); nothing more is sent this tick`;
          errors.push({ stage: "fee budget", ...errorOf(sent.error) });
          return report("skipped", { reason: budgetSpent, error: errorOf(sent.error) });
        }
        return report("refused", { reason: "the chain refused it", error: errorOf(sent.error) });
    }
  };
  const skip = (kind: ActionKind, target: string, reason: string): void => {
    actions.push({ kind, target, outcome: "skipped", reason });
  };

  // ------------------------------------------------------------ disputes
  const disputes = await deps.feed.disputes(now);
  if (!disputes.ok) errors.push({ stage: "disputes", ...errorOf(disputes.error) });
  for (const hint of disputes.ok ? disputes.value : []) {
    const target = tabTarget(hint, hint.seq);
    const dispute = await deps.chain.dispute(hint, hint.seq);
    if (!dispute.ok) {
      errors.push({ stage: `dispute ${target}`, ...errorOf(dispute.error) });
      continue;
    }
    if (dispute.value === null) skip("resolve_expired", target, "the book holds no such dispute");
    else if (!LIVE_DISPUTE.has(dispute.value.status)) skip("resolve_expired", target, `the dispute is already ${dispute.value.status}`);
    else if (now <= dispute.value.deadline) skip("resolve_expired", target, `the deadline ${dispute.value.deadline} has not passed at ${now}`);
    else {
      const msg = { resolve_expired: { did: hint.did, service_id: hint.serviceId, denom: hint.denom, seq: hint.seq } } satisfies TabBookContractTypes.ExecuteMsg;
      await act("resolve_expired", target, deps.book, msg);
    }
  }

  // ------------------------------------------------- delegated settlement
  // Before delinquency marks: a person who granted this keeper settlement is
  // paid up from their own balance before their oldest delivery falls due.
  if (options.delegatedSettle === true && deps.sender !== null && deps.sender.address !== null) {
    const keeper = deps.sender.address;
    const grants = await deps.chain.settlementGrants(keeper);
    if (!grants.ok) errors.push({ stage: "settlement grants", ...errorOf(grants.error) });
    for (const grant of grants.ok ? grants.value : []) {
      const entry = grant.grants.find((candidate) => candidate.contract === deps.book);
      if (entry === undefined || (entry.limit.kind !== "max_funds" && entry.limit.kind !== "combined")) continue;
      for (const { denom } of entry.limit.amounts) {
        const target = `${grant.granter}/${denom}`;
        const plan = await deps.chain.planDelegated(grant.granter, keeper, denom, now);
        if (!plan.ok) {
          errors.push({ stage: `delegated ${target}`, ...errorOf(plan.error) });
          continue;
        }
        const p = plan.value;
        for (const item of p.leftOut) skip("delegated_settle", `${target} ${item.serviceId}`, `${item.due} due does not fit in the grant's ${p.allowance.remaining} left; the owner settles it`);
        if (p.items.length === 0 || p.did === null) {
          if (p.reason !== null && !/nothing is due/.test(p.reason)) skip("delegated_settle", target, p.reason);
          continue;
        }
        const margin = options.delegatedSettleMarginSecs ?? DEFAULT_DELEGATED_SETTLE_MARGIN_SECS;
        const urgent: typeof p.items[number][] = [];
        for (const item of p.items) {
          const ref = { did: p.did, serviceId: item.serviceId, denom };
          const tab = await deps.chain.tab(ref);
          if (!tab.ok || tab.value === null) {
            if (!tab.ok) errors.push({ stage: `tab ${tabTarget(ref)}`, ...errorOf(tab.error) });
            continue;
          }
          const oldest = await deps.chain.deliveries(ref, tab.value.settled_seq, 1);
          if (!oldest.ok) {
            errors.push({ stage: `deliveries ${tabTarget(ref)}`, ...errorOf(oldest.error) });
            continue;
          }
          const first = oldest.value[0];
          if (first !== undefined && now >= first.settle_by - margin) urgent.push(item);
          else skip("delegated_settle", tabTarget(ref), `not due within ${margin} s of its settle_by yet`);
        }
        if (urgent.length === 0) continue;
        const total = urgent.reduce((sum, item) => sum + item.due, 0n);
        const single = urgent.length === 1 && p.allowance.covered ? urgent[0] : undefined;
        const msg =
          single !== undefined
            ? ({ settle_own: { did: p.did, service_id: single.serviceId, denom, through_seq: single.throughSeq } } satisfies TabBookContractTypes.ExecuteMsg)
            : ({ settle_batch_own: { items: urgent.map((item) => ({ did: p.did as string, service_id: item.serviceId, denom, through_seq: item.throughSeq })) } } satisfies TabBookContractTypes.ExecuteMsg);
        await act("delegated_settle", `${target} ${urgent.map((item) => `${item.serviceId}#${item.throughSeq}`).join(",")} (${total})`, deps.book, msg, {
          owner: grant.granter,
          funds: [{ denom, amount: total.toString(10) }],
        });
      }
    }
  }

  // --------------------------------------------------------- delinquency
  const overdue = await deps.feed.overdue(now);
  if (!overdue.ok) errors.push({ stage: "overdue", ...errorOf(overdue.error) });
  const seenTabs = new Set<string>();
  for (const hint of overdue.ok ? overdue.value : []) {
    const target = tabTarget(hint);
    if (seenTabs.has(target)) continue;
    seenTabs.add(target);
    const tab = await deps.chain.tab(hint);
    if (!tab.ok) {
      errors.push({ stage: `tab ${target}`, ...errorOf(tab.error) });
      continue;
    }
    if (tab.value === null) {
      skip("mark_delinquent", target, "the book holds no such tab");
      continue;
    }
    if (tab.value.delinquent_seq !== null && tab.value.delinquent_seq !== undefined) {
      skip("mark_delinquent", target, `already marked at delivery ${tab.value.delinquent_seq}`);
      continue;
    }
    const deliveries = await deps.chain.deliveries(hint, tab.value.settled_seq, DELIVERY_PAGE);
    if (!deliveries.ok) {
      errors.push({ stage: `deliveries ${target}`, ...errorOf(deliveries.error) });
      continue;
    }
    const due = deliveries.value.find((d) => d.state === "open" && !d.settled && now > d.settle_by);
    if (due === undefined) {
      skip("mark_delinquent", target, "no unsettled open delivery is past its settle_by on chain");
      continue;
    }
    const halt = deps.halts.skipsMark(now, due.settle_by - due.at);
    if (halt.skip) {
      skip(
        "mark_delinquent",
        tabTarget(hint, due.seq),
        `the chain halted for ${halt.halt?.gapSeconds ?? 0} s until ${halt.halt?.after.time ?? 0}; marks wait one settlement window, until ${halt.until ?? 0}`,
      );
      continue;
    }
    const msg = { mark_delinquent: { did: hint.did, service_id: hint.serviceId, denom: hint.denom, seq: due.seq } } satisfies TabBookContractTypes.ExecuteMsg;
    await act("mark_delinquent", tabTarget(hint, due.seq), deps.book, msg);
  }

  // -------------------------------------------------------------- rounds
  /**
   * Pays the pending lines after a stuck one with `pay_lines`, 50 at a time.
   * The cursor does not move under `pay_lines`, so the walk follows line
   * indices. Returns what happened, for the stuck line's report.
   */
  const payAround = async (roundId: number, stuck: number): Promise<string> => {
    const contract = deps.rounds as string;
    let after = stuck;
    let paid = 0;
    for (;;) {
      const page = await deps.chain.lines(roundId, after, LINE_PAGE);
      if (!page.ok) {
        errors.push({ stage: `round ${roundId} lines`, ...errorOf(page.error) });
        return "its later lines could not be read";
      }
      const indices = page.value.filter((line) => line.state === "pending" && line.index > stuck).map((line) => line.index).slice(0, MAX_PAY_LIMIT);
      if (indices.length === 0) {
        const last = page.value.at(-1);
        if (page.value.length < LINE_PAGE || last === undefined) break;
        after = last.index;
        continue;
      }
      const msg = { pay_lines: { round_id: roundId, indices } } satisfies TabRoundsContractTypes.ExecuteMsg;
      const outcome = await act("pay_lines", `round ${roundId} lines ${indices.join(",")}`, contract, msg);
      if (outcome.outcome !== "sent") {
        return outcome.outcome === "refused"
          ? `pay_lines around it was refused (${outcome.error?.message ?? "refused"}), so the round waits until pay_by and close_round returns the rest`
          : `pay_lines around it: ${outcome.outcome}`;
      }
      paid += indices.length;
      after = indices.at(-1) as number;
    }
    return paid === 0 ? "no pending line follows it; close_round returns its amount after pay_by" : `${paid} later lines were paid around it with pay_lines`;
  };

  if (deps.rounds !== undefined) {
    const roundsContract = deps.rounds;
    const rounds = await deps.feed.rounds();
    if (!rounds.ok) errors.push({ stage: "rounds", ...errorOf(rounds.error) });
    else pruneClaimMemory(deps.claims, new Set(rounds.value));
    for (const roundId of rounds.ok ? rounds.value : []) {
      const target = `round ${roundId}`;
      const read = await deps.chain.round(roundId);
      if (!read.ok) {
        errors.push({ stage: target, ...errorOf(read.error) });
        continue;
      }
      let round: TabRoundsContractTypes.RoundInfo | null = read.value;
      if (round === null) {
        skip("pay", target, "the rounds contract holds no such round");
        continue;
      }
      if (round.mode === "merkle") {
        // Claimed from the indexer's tree, checked against this chain round; never `pay`.
        if (claimable(round, now)) {
          const landed = await claimRound(
            {
              chain: deps.chain,
              feed: deps.feed,
              memory: deps.claims,
              contract: roundsContract,
              now,
              retrySecs: options.claimRetrySecs ?? DEFAULT_CLAIM_RETRY_SECS,
              act: (claimTarget, msg) => act("claim", claimTarget, roundsContract, msg),
              skip: (claimTarget, reason) => skip("claim", claimTarget, reason),
              error: (stage, error) => errors.push({ stage, code: error.code, message: error.message }),
            },
            round,
          );
          if (landed) {
            const again = await deps.chain.round(roundId);
            if (!again.ok) {
              errors.push({ stage: target, ...errorOf(again.error) });
              continue;
            }
            round = again.value;
          }
        }
        if (round !== null && closable(round, now)) await act("close_round", target, roundsContract, { close_round: { round_id: roundId } });
        continue;
      }
      // Pay in chunks while lines remain, the deadline holds and the budget allows.
      let limit = Math.min(MAX_PAY_LIMIT, Math.max(1, round.line_count - round.cursor));
      while (round !== null && payable(round, now)) {
        const msg = { pay: { round_id: roundId, limit } } satisfies TabRoundsContractTypes.ExecuteMsg;
        const outcome = await act("pay", `${target} lines ${round.cursor}..${Math.min(round.line_count, round.cursor + limit) - 1}`, roundsContract, msg);
        if (outcome.outcome === "refused") {
          if (limit === 1) {
            const stuck = round.cursor;
            const around = await payAround(roundId, stuck);
            actions.push({
              kind: "pay",
              target,
              outcome: "skipped",
              reason: `line ${stuck} cannot be paid on its own (${outcome.error?.message ?? "refused"}); ${around}`,
            });
            break;
          }
          limit = Math.max(1, Math.floor(limit / 2));
          continue;
        }
        if (outcome.outcome !== "sent") break;
        const again = await deps.chain.round(roundId);
        if (!again.ok) {
          errors.push({ stage: target, ...errorOf(again.error) });
          round = null;
          break;
        }
        round = again.value;
        if (round !== null) limit = Math.min(MAX_PAY_LIMIT, Math.max(1, round.line_count - round.cursor));
      }
      if (round === null) continue;
      if (closable(round, now)) {
        const msg = { close_round: { round_id: roundId } } satisfies TabRoundsContractTypes.ExecuteMsg;
        await act("close_round", target, roundsContract, msg);
      }
    }
  }

  // -------------------------------------------------------------- limits
  if (options.maxRefreshes > 0) {
    const people = await deps.feed.limits();
    if (!people.ok) errors.push({ stage: "limits", ...errorOf(people.error) });
    let refreshes = 0;
    for (const hint of people.ok ? people.value : []) {
      if (refreshes >= options.maxRefreshes) break;
      const target = `${hint.did}/${hint.denom}`;
      const limit = await deps.chain.creditLimit(hint.did, hint.denom);
      if (!limit.ok) {
        errors.push({ stage: `credit ${target}`, ...errorOf(limit.error) });
        continue;
      }
      const cached = BigInt(limit.value.cached?.value ?? "0");
      const computed = BigInt(limit.value.computed);
      if (limit.value.delinquent || limit.value.tier !== "credit" || computed <= cached) continue;
      const last = deps.refreshed?.get(target);
      if (last !== undefined && now - last < (options.refreshMinIntervalSecs ?? DEFAULT_REFRESH_MIN_INTERVAL_SECS)) continue;
      const why = await refreshWorthIt(
        cached,
        computed,
        async () => {
          const headroom = await deps.chain.headroom(hint.did, hint.denom);
          if (headroom.ok) return BigInt(headroom.value.open);
          errors.push({ stage: `headroom ${target}`, ...errorOf(headroom.error) });
          return null;
        },
        options.refreshMinGainBps ?? DEFAULT_REFRESH_MIN_GAIN_BPS,
        options.refreshHeadroomMarginBps ?? DEFAULT_REFRESH_HEADROOM_MARGIN_BPS,
      );
      if (why === null) continue;
      refreshes += 1;
      const msg = { refresh_limit: { did: hint.did, denom: hint.denom } } satisfies TabBookContractTypes.ExecuteMsg;
      const sent = await act("refresh_limit", `${target} ${cached} -> ${computed} (${why})`, deps.book, msg);
      if (sent.outcome === "sent" || sent.outcome === "pending") deps.refreshed?.set(target, now);
    }
  }

  // --------------------------------------------------------------- vault
  if (deps.vault !== undefined) {
    await runVaultStage({
      chain: deps.chain,
      feed: deps.feed,
      book: deps.book,
      vault: deps.vault,
      bond: deps.bond,
      now,
      retried: deps.retried,
      retryIntervalSecs: options.vaultRetryIntervalSecs ?? DEFAULT_VAULT_RETRY_INTERVAL_SECS,
      act,
      skip,
      error: (stage, error) => errors.push({ stage, ...errorOf(error) }),
    });
  }

  return { ...base, at: head.value, chain: "ok", halts: deps.halts.halts, pending, actions, errors };
}
