/**
 * Reads for services that follow the chain block by block: the indexer and the
 * keeper.
 *
 * - {@link latestBlock} and {@link blockTimes}: heights and their block times,
 *   which `tx_search` and the websocket do not carry.
 * - {@link searchContractTxs}: every transaction that executed one contract in a
 *   bounded height range, each with its index in its block, paged to the end.
 *   Searches are always bounded: a broad search times out on ME's nodes.
 * - {@link positionedTabEvents}: the Tab events of one transaction with their
 *   index in the transaction's full event list, so a websocket copy and a
 *   `tx_search` copy of the same transaction name the same positions.
 * - {@link smartQueryAtHeight} and {@link queryClientAtHeight}: a smart query
 *   against the state committed at one height, for the generated clients.
 *
 * A smart query at a past height reads that height's state. Cosmos SDK 0.47
 * builds the query context from the latest block's header, so treat
 * `env.block.time` inside the contract as the head's time, not the queried
 * height's. A caller that depends on the contract's clock bounds it between
 * the height's block time and the head read afterwards.
 */

import { toHex } from "@cosmjs/encoding";
import type { CometClient } from "@cosmjs/tendermint-rpc";
import { causeOf, isMeAddress, ok, type Result } from "@tabai/shared";

import { CHAIN_ERROR, ChainError, chainFail, invalidInput, readFailed } from "./errors.js";
import type { ICosmWasmClient } from "./contract-client.js";
import type { RawEvent } from "./client.js";
import { readTabEvents, type EventProblem, type TabEvent } from "./events.js";
import { HEIGHT_UNAVAILABLE, smartQueryAtHeight } from "./raw-state.js";
import { withReadRetry, type RetryOptions } from "./retry.js";

export { HEIGHT_UNAVAILABLE, rawReaderAtHeight, smartQueryAtHeight } from "./raw-state.js";

/** A block: its height and its time in whole seconds. */
export interface BlockStamp {
  readonly height: number;
  /** Unix seconds of the block header, rounded down. */
  readonly time: number;
}

/** A transaction with where it sits in its block. */
export interface PositionedTx {
  /** 64 upper-case hex digits. */
  readonly hash: string;
  readonly height: number;
  /** The transaction's index in its block. */
  readonly index: number;
  /** 0 on success. */
  readonly code: number;
  /** Every event of the transaction, in the order the node reports them. */
  readonly events: readonly RawEvent[];
}

/** A Tab event with its index in its transaction's full event list. */
export interface PositionedTabEvent {
  readonly eventIndex: number;
  readonly event: TabEvent;
}

/** Most transactions one `tx_search` page returns. */
export const TX_SEARCH_PAGE = 100;
/** Most heights one bounded search may span. */
export const MAX_SEARCH_SPAN = 10_000;
/** Block metas one `blockchain` call returns. */
const BLOCKCHAIN_PAGE = 20;

const seconds = (date: { getTime(): number }): number => Math.floor(date.getTime() / 1000);

const upperHex = (bytes: Uint8Array): string => toHex(bytes).toUpperCase();

/** The latest committed block. */
export async function latestBlock(comet: CometClient, retry: RetryOptions = {}): Promise<Result<BlockStamp>> {
  try {
    const status = await withReadRetry(() => comet.status(), retry);
    return ok({ height: status.syncInfo.latestBlockHeight, time: seconds(status.syncInfo.latestBlockTime) });
  } catch (error) {
    return readFailed("the latest block", error);
  }
}

/** Block times of every height in `[minHeight, maxHeight]`, in pages of 20. */
export async function blockTimes(
  comet: CometClient,
  minHeight: number,
  maxHeight: number,
  retry: RetryOptions = {},
): Promise<Result<ReadonlyMap<number, number>>> {
  if (!Number.isSafeInteger(minHeight) || !Number.isSafeInteger(maxHeight) || minHeight < 1 || maxHeight < minHeight) {
    return invalidInput(`a block range needs 1 <= min <= max, got ${minHeight}..${maxHeight}`);
  }
  const times = new Map<number, number>();
  let top = maxHeight;
  try {
    while (top >= minHeight) {
      const bottom = Math.max(minHeight, top - BLOCKCHAIN_PAGE + 1);
      const page = await withReadRetry(() => comet.blockchain(bottom, top), retry);
      for (const meta of page.blockMetas) {
        if (meta.header.height >= bottom && meta.header.height <= top) times.set(meta.header.height, seconds(meta.header.time));
      }
      for (let height = bottom; height <= top; height += 1) {
        if (!times.has(height)) {
          return chainFail("UPSTREAM", HEIGHT_UNAVAILABLE, `the node did not return block ${height}`, { retryable: true, details: { height } });
        }
      }
      top = bottom - 1;
    }
  } catch (error) {
    return readFailed(`block times ${minHeight}..${maxHeight}`, error);
  }
  return ok(times);
}

/**
 * Every transaction in `[fromHeight, toHeight]` that executed `contract`
 * (directly or as a sub-message), oldest first, paged until the node's total is
 * reached. Failed transactions are included with their code; callers skip them.
 */
export async function searchContractTxs(
  comet: CometClient,
  contract: string,
  fromHeight: number,
  toHeight: number,
  retry: RetryOptions = {},
): Promise<Result<readonly PositionedTx[]>> {
  if (!isMeAddress(contract)) return invalidInput(`${contract} is not a me1 contract address`);
  if (!Number.isSafeInteger(fromHeight) || !Number.isSafeInteger(toHeight) || fromHeight < 1 || toHeight < fromHeight) {
    return invalidInput(`a search needs 1 <= from <= to, got ${fromHeight}..${toHeight}`);
  }
  if (toHeight - fromHeight + 1 > MAX_SEARCH_SPAN) {
    return invalidInput(`a search may span at most ${MAX_SEARCH_SPAN} heights, got ${toHeight - fromHeight + 1}`);
  }
  const query = `execute._contract_address='${contract}' AND tx.height>=${fromHeight} AND tx.height<=${toHeight}`;
  const found: PositionedTx[] = [];
  const seen = new Set<string>();
  try {
    for (let page = 1; ; page += 1) {
      const answer = await withReadRetry(() => comet.txSearch({ query, page, per_page: TX_SEARCH_PAGE, order_by: "asc" }), retry);
      for (const tx of answer.txs) {
        const hash = upperHex(tx.hash);
        if (seen.has(hash)) continue;
        seen.add(hash);
        found.push({ hash, height: tx.height, index: tx.index, code: tx.result.code, events: tx.result.events });
      }
      if (found.length >= answer.totalCount || answer.txs.length === 0) {
        if (found.length < answer.totalCount) {
          return chainFail("UPSTREAM", CHAIN_ERROR.malformedResponse, `the node reported ${answer.totalCount} transactions for ${query} but returned ${found.length}`, {
            retryable: true,
          });
        }
        break;
      }
    }
  } catch (error) {
    return readFailed(`transactions of ${contract} in ${fromHeight}..${toHeight}`, error);
  }
  found.sort((left, right) => left.height - right.height || left.index - right.index);
  return ok(found);
}

/**
 * The Tab events of one transaction emitted by a trusted contract, each with
 * its index in the transaction's full event list.
 */
export function positionedTabEvents(
  events: readonly RawEvent[],
  trusted: Iterable<string>,
): { readonly events: readonly PositionedTabEvent[]; readonly problems: readonly (EventProblem & { readonly eventIndex: number })[] } {
  const contracts = [...trusted];
  const out: PositionedTabEvent[] = [];
  const problems: (EventProblem & { eventIndex: number })[] = [];
  events.forEach((raw, eventIndex) => {
    const read = readTabEvents([raw], contracts);
    for (const event of read.events) out.push({ eventIndex, event });
    for (const problem of read.problems) problems.push({ ...problem, eventIndex });
  });
  return { events: out, problems };
}

/** An `ICosmWasmClient` that runs every query at `height`, for the generated query clients. */
export function queryClientAtHeight(comet: CometClient, height: number | undefined, retry: RetryOptions = {}): ICosmWasmClient {
  return {
    async queryContractSmart(contractAddress: string, query: unknown): Promise<any> {
      const answer = await smartQueryAtHeight<unknown>(comet, contractAddress, query, height, retry);
      if (!answer.ok) throw new ChainError(answer.error);
      return answer.value;
    },
  };
}

/** The `TabError` inside a value thrown by a generated client, or a read failure. */
export function errorOfThrown(error: unknown): Result<never> {
  if (error instanceof ChainError) return { ok: false, error: error.tabError };
  return readFailed("a contract query", error);
}
