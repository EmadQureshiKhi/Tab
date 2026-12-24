/**
 * The explainer's and the drafter's chain reads, over `@tabai/chain`:
 *
 * - {@link chainMeIdReader}: ME ID through `readMeId` (REST
 *   `/metaearth/did/did`, with the chain layer's read retries and the
 *   contracts' exact rules for found, not found and failure);
 * - {@link chainReader}: smart queries, each contract's cw2 version (raw
 *   key `contract_info`, which the explain sheets follow where a contract's
 *   rules differ between its live versions) and the latest block time
 *   through a lazily connected `MeChainClient` (RPC), so `/health` answers
 *   while the RPC is down and the first read after it returns connects again;
 * - {@link roundsTreeVersions}: the Merkle tree versions the rounds
 *   contract's `seal_tree` takes, so the drafter never drafts a tree the
 *   contract would refuse;
 * - {@link indexerPaymentHistory}: "first payment to this person" from the
 *   indexer read API when `INDEXER_API_URL` is set. Without it, or when the
 *   indexer cannot say, the fact is unknown, never "first payment".
 * - {@link indexerTreeReader}: the published tree of a Merkle-mode round from
 *   the same indexer, which the explainer rebuilds and checks against the
 *   round on chain before it shows a single payee.
 *
 * Every failure is a typed error, never a guessed answer.
 */

import { contractVersion, MeChainClient, readMeId, type MeChainConfig } from "@tabai/chain";
import { err, ok, type Result, type TabError } from "@tabai/shared";
import type { ChainReader, ContractVersionInfo, MeIdLookup, MeIdReader, PaymentHistoryReader, RoundTreeReader } from "@trytabai/explain";

/** Reads ME ID through the chain layer, in the explainer's shape. */
export function chainMeIdReader(config: MeChainConfig): MeIdReader {
  return {
    async read(address: string): Promise<Result<MeIdLookup>> {
      const read = await readMeId(config, address);
      if (!read.ok) return read;
      if (!read.value.found) return ok({ found: false });
      const id = read.value.id;
      return ok({
        found: true,
        record: {
          did: id.did,
          address: id.address,
          status: id.active ? "active" : "inactive",
          kyc_level: id.kycLevel as 0 | 1 | 2 | 3 | 4 | 5,
          region: id.regionId,
        },
      });
    },
  };
}

/** What the chain reader needs of a connected client. */
export type ChainClientLike = Pick<MeChainClient, "smartQuery" | "rawQuery"> & {
  readonly comet: { status(): Promise<{ readonly syncInfo: { readonly latestBlockTime: { getTime(): number } } }> };
};

export interface AiChainReader extends ChainReader {
  contractVersion(contract: string): Promise<Result<ContractVersionInfo | null>>;
  latestBlockTime(): Promise<Result<number>>;
}

/** Smart queries and the block time over a client connected on first use. */
export function chainReader(connect: () => Promise<Result<ChainClientLike>>): AiChainReader {
  let client: Promise<Result<ChainClientLike>> | undefined;
  const get = (): Promise<Result<ChainClientLike>> => {
    client ??= connect().then((result) => {
      if (!result.ok) client = undefined;
      return result;
    });
    return client;
  };
  return {
    async smart(contract, query) {
      const connected = await get();
      if (!connected.ok) return connected;
      return connected.value.smartQuery<unknown>(contract, query);
    },
    async contractVersion(contract) {
      const connected = await get();
      if (!connected.ok) return connected;
      return contractVersion(connected.value, contract);
    },
    async latestBlockTime() {
      const connected = await get();
      if (!connected.ok) return connected;
      try {
        const millis = (await connected.value.comet.status()).syncInfo.latestBlockTime.getTime();
        if (!Number.isFinite(millis)) return err(upstream("BLOCK_TIME_UNREADABLE", "the latest block has no readable time"));
        return ok(Math.floor(millis / 1000));
      } catch {
        return err(upstream("BLOCK_TIME_UNREADABLE", "the latest block could not be read"));
      }
    },
  };
}

/**
 * The tree versions the rounds contract at `address` seals: its config's
 * `tree_versions` (tab-rounds 0.4.0 on), or version 1 alone for a contract
 * whose config has no such field (tab-rounds 0.3.0). Any other answer is an error.
 */
export function roundsTreeVersions(chain: ChainReader, address: string): () => Promise<Result<readonly number[]>> {
  return async () => {
    const answer = await chain.smart(address, { config: {} });
    if (!answer.ok) return answer;
    const config = answer.value as { tree_versions?: unknown } | null;
    if (config === null || typeof config !== "object") return err(upstream("ROUNDS_CONFIG_UNREADABLE", "the rounds contract's config has an unexpected shape"));
    if (config.tree_versions === undefined) return ok([1]);
    if (!Array.isArray(config.tree_versions) || !config.tree_versions.every((version) => Number.isSafeInteger(version))) {
      return err(upstream("ROUNDS_CONFIG_UNREADABLE", "the rounds contract's tree versions have an unexpected shape"));
    }
    return ok(config.tree_versions as number[]);
  };
}

/** Connects a `MeChainClient` for `config`. */
export const connectChain = (config: MeChainConfig) => (): Promise<Result<ChainClientLike>> => MeChainClient.connect(config);

const upstream = (code: string, message: string): TabError => ({ category: "UPSTREAM", code, message, retryable: true });

export type Fetch = (input: string, init?: { signal?: AbortSignal; headers?: Record<string, string> }) => Promise<Response>;

/**
 * Whether `from` has paid `to` before, from the indexer read API:
 * `GET <INDEXER_API_URL>/payments?from=<address>&to=<address>&limit=1`, answering
 * `{ "payments": [...] }`. Any other answer (no such route, an outage, another
 * shape) is an error, which the explainer shows as unknown.
 */
export function indexerPaymentHistory(options: { readonly baseUrl: string; readonly fetch?: Fetch; readonly timeoutMs?: number }): PaymentHistoryReader {
  const base = options.baseUrl.replace(/\/+$/, "");
  const fetchImpl = options.fetch ?? (globalThis.fetch as Fetch);
  return {
    async paidBefore(from, to) {
      const url = `${base}/payments?${new URLSearchParams({ from, to, limit: "1" }).toString()}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 5_000);
      try {
        const response = await fetchImpl(url, { signal: controller.signal, headers: { accept: "application/json" } });
        if (response.status !== 200) return err(upstream("PAYMENT_HISTORY_UNAVAILABLE", `the indexer answered ${response.status} for payment history`));
        const body = (await response.json()) as { payments?: unknown };
        if (!Array.isArray(body.payments)) return err(upstream("PAYMENT_HISTORY_UNREADABLE", "the indexer's payment history has an unexpected shape"));
        return ok(body.payments.length > 0);
      } catch {
        return err(upstream("PAYMENT_HISTORY_UNAVAILABLE", "the indexer could not be reached for payment history"));
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/**
 * The published tree of a Merkle-mode round from the indexer read API:
 * `GET <INDEXER_API_URL>/rounds/<roundId>/tree`, answering the tree document
 * (200) or 404 when none is stored. The answer is returned unchecked: the
 * explainer rebuilds it and compares it with the round on chain. Any other
 * answer is an error, which the explainer shows as "could not check".
 */
export function indexerTreeReader(options: { readonly baseUrl: string; readonly fetch?: Fetch; readonly timeoutMs?: number }): RoundTreeReader {
  const base = options.baseUrl.replace(/\/+$/, "");
  const fetchImpl = options.fetch ?? (globalThis.fetch as Fetch);
  return {
    async tree(roundId) {
      if (!Number.isSafeInteger(roundId) || roundId < 0) return err(upstream("TREE_UNAVAILABLE", "the round id is not a whole number"));
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? 15_000);
      try {
        const response = await fetchImpl(`${base}/rounds/${roundId}/tree`, { signal: controller.signal, headers: { accept: "application/json" } });
        if (response.status === 404) return ok(null);
        if (response.status !== 200) return err(upstream("TREE_UNAVAILABLE", `the indexer answered ${response.status} for the tree of round ${roundId}`));
        return ok((await response.json()) as unknown);
      } catch {
        return err(upstream("TREE_UNAVAILABLE", `the indexer could not be reached for the tree of round ${roundId}`));
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
