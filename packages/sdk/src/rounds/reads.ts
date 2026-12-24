/** What this module reads from a tab-rounds contract, page by page and in one shape for every version of it. */

import { CHAIN_ERROR, type MeChainClient, type TabRoundsContractTypes as Rounds } from "@tabai/chain";
import { ok, preferredTreeVersion, supportedTreeVersions, type Result, type TreeVersion } from "@tabai/shared";

import { notFoundError } from "../errors.js";
import type { MeIdReader } from "./standing.js";
import type { RoundInfo } from "./tree.js";

/** The chain reads a round needs: a connected `MeChainClient`, or a stand-in. */
export type RoundsChain = Pick<MeChainClient, "config" | "smartQuery" | "getAccount" | "getTx" | "getBalance">;

/** What every step works with. */
export interface RoundsContext {
  readonly chain: RoundsChain;
  /** The tab-rounds contract. */
  readonly contract: string;
  readonly readId: MeIdReader;
  /** Unix seconds. */
  readonly now: () => number;
  readonly wait: (ms: number) => Promise<void>;
}

/** What the contract itself says it can do. Two networks may run two versions of it, so nothing here follows the network's name. */
export interface RoundsConfig {
  /** Tree versions the contract seals; a contract that names none seals version 1 only. */
  readonly treeVersions: readonly TreeVersion[];
  /** The version a new tree is built in. */
  readonly treeVersion: TreeVersion;
  /** Most addresses that may fund one round, where funders are paid back in proportion; absent where `refund_to` takes everything returned. */
  readonly maxFunders?: number;
}

/** The largest page the contract answers. */
const PAGE = 100;

export async function readConfig(context: Pick<RoundsContext, "chain" | "contract">): Promise<Result<RoundsConfig>> {
  const config = await context.chain.smartQuery<Rounds.ConfigResponse>(context.contract, { config: {} });
  if (!config.ok) return config;
  const { max_funders: maxFunders } = config.value;
  return ok({
    treeVersions: supportedTreeVersions(config.value),
    treeVersion: preferredTreeVersion(config.value),
    ...(typeof maxFunders === "number" ? { maxFunders } : {}),
  });
}

export async function readRound(context: Pick<RoundsContext, "chain" | "contract">, roundId: number): Promise<Result<{ readonly round: RoundInfo; readonly contributions: readonly Rounds.Contribution[] }>> {
  const answer = await context.chain.smartQuery<Rounds.RoundResponse>(context.contract, { round: { round_id: roundId } });
  if (!answer.ok) {
    const refusal = answer.error.code === CHAIN_ERROR.contractError ? String(answer.error.details?.["contractMessage"] ?? "") : "";
    return /\bround \d+ does not exist$/.test(refusal.trim()) ? notFoundError("ROUND_NOT_FOUND", `there is no round ${roundId} on tab-rounds ${context.contract}`) : answer;
  }
  // A contract from before Merkle rounds answers no mode, and all its rounds keep their lines on chain.
  return ok({ round: { ...answer.value.round, mode: answer.value.round.mode ?? "lines" }, contributions: answer.value.contributions ?? [] });
}

async function pages<T>(read: (after: number | undefined) => Promise<Result<readonly T[]>>, keyOf: (item: T) => number, after?: number): Promise<Result<T[]>> {
  const all: T[] = [];
  let last = after;
  for (;;) {
    const page = await read(last);
    if (!page.ok) return page;
    all.push(...page.value);
    const tail = page.value.at(-1);
    if (tail === undefined || page.value.length < PAGE) return ok(all);
    last = keyOf(tail);
  }
}

/** Every round after `after`, oldest first. */
export const readRoundsAfter = (context: Pick<RoundsContext, "chain" | "contract">, after?: number): Promise<Result<RoundInfo[]>> =>
  pages(
    async (last) => {
      const page = await context.chain.smartQuery<Rounds.RoundsResponse>(context.contract, { rounds: { limit: PAGE, ...(last === undefined ? {} : { start_after: last }) } });
      return page.ok ? ok(page.value.rounds) : page;
    },
    (round) => round.id,
    after,
  );

export async function readApprovals(context: Pick<RoundsContext, "chain" | "contract">, roundId: number): Promise<Result<readonly Rounds.Approval[]>> {
  const answer = await context.chain.smartQuery<Rounds.ApprovalsResponse>(context.contract, { approvals: { round_id: roundId } });
  return answer.ok ? ok(answer.value.approvals) : answer;
}

/** A line the round has reached: paid, or skipped and why. A line not in the list is still waiting. */
export interface ReachedLine {
  readonly index: number;
  readonly state: "paid" | "skipped";
  readonly reason?: Rounds.SkipReason;
  /** Known here only for a round that keeps its lines on chain; a Merkle round's are in its tree. */
  readonly address?: string;
  readonly amount?: string;
}

const reached = (index: number, state: Rounds.LineState): ReachedLine[] =>
  state === "pending" ? [] : state === "paid" ? [{ index, state: "paid" }] : [{ index, state: "skipped", reason: state.skipped.reason }];

/** Which lines were paid or skipped, for a round in either mode. */
export async function readReached(context: Pick<RoundsContext, "chain" | "contract">, round: Pick<RoundInfo, "id" | "mode">): Promise<Result<ReachedLine[]>> {
  if (round.mode === "merkle") {
    const claims = await pages<Rounds.ClaimStatus>(
      async (last) => {
        const page = await context.chain.smartQuery<Rounds.ClaimsResponse>(context.contract, { claims: { round_id: round.id, limit: PAGE, ...(last === undefined ? {} : { start_after: last }) } });
        return page.ok ? ok(page.value.claims) : page;
      },
      (claim) => claim.index,
    );
    return claims.ok ? ok(claims.value.flatMap((claim) => reached(claim.index, claim.state))) : claims;
  }
  const lines = await pages<Rounds.Line>(
    async (last) => {
      const page = await context.chain.smartQuery<Rounds.LinesResponse>(context.contract, { lines: { round_id: round.id, limit: PAGE, ...(last === undefined ? {} : { start_after: last }) } });
      return page.ok ? ok(page.value.lines) : page;
    },
    (line) => line.index,
  );
  return lines.ok ? ok(lines.value.flatMap((line) => reached(line.index, line.state).map((at) => ({ ...at, address: line.address, amount: line.amount })))) : lines;
}
