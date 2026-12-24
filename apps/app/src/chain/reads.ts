/**
 * The app's chain reads.
 *
 * Reads never need a wallet: contract queries go to the REST smart-query route,
 * ME IDs through the chain layer's `readMeId` (which applies the same rules as
 * the contracts' `me-id` crate), balances, blocks and transaction lookups over
 * REST, and contract-event searches (`searchTxs`) to CometBFT's `tx_search`
 * over RPC, because REST refuses hyphenated event types. Every
 * read returns a `Result` and never throws, so a view can always say what
 * failed and offer a retry instead of a blank.
 *
 * The explain sheet's readers are built here too, so the sheet and the screens
 * read the chain the same way.
 */

import { chainConfig, queryContractExecutionGrants, readMeId, restGet, CHAIN_ERROR, type ContractExecutionGrant, type MeChainConfig } from "@tabai/chain";
import { toBase64, utf8Bytes, type ChainReader, type DelegationReader, type MeIdReader, type PaymentHistoryReader } from "@trytabai/explain";
import { err, ok, type Result, type TabError } from "@tabai/shared";

import type { BrowserEndpoints } from "../config/endpoints";
import { readContractVersion } from "./versions";

/** A fetch the reads go through; the global one unless a test injects another. */
export type AppFetch = (input: string, init?: { signal?: AbortSignal; method?: string; headers?: Record<string, string>; body?: string }) => Promise<{ readonly status: number; text(): Promise<string> }>;

/** The chain config the reads use for a set of endpoints. */
export function readConfig(endpoints: BrowserEndpoints, fetchImpl?: AppFetch): MeChainConfig {
  const config = chainConfig(endpoints.network, {
    restUrl: endpoints.restUrl,
    rpcUrl: endpoints.rpcUrl,
    ...(fetchImpl === undefined ? {} : { fetch: fetchImpl }),
  });
  if (!config.ok) throw new Error(`the app's own endpoints are invalid: ${config.error.message}`);
  return config.value;
}

const failure = (code: string, message: string, extra: Partial<TabError> = {}): Result<never> =>
  err({ category: "UPSTREAM", code, message, retryable: true, ...extra });

/**
 * One smart query over REST. A refusal by the contract comes back as
 * `CHAIN`/`CONTRACT_ERROR` with the contract's text in `details.contractMessage`,
 * exactly as the chain layer's RPC path reports it, so `isNotFound` works on
 * either.
 */
export async function smartQuery<T>(config: MeChainConfig, contract: string, query: unknown): Promise<Result<T>> {
  // URL-safe base64, which the REST gateway reads for bytes in a path.
  const encoded = toBase64(utf8Bytes(JSON.stringify(query))).replace(/\+/g, "-").replace(/\//g, "_");
  let answer;
  try {
    answer = await restGet(config, `/cosmwasm/wasm/v1/contract/${contract}/smart/${encoded}`);
  } catch (error) {
    return failure(CHAIN_ERROR.readFailed, `the chain did not answer: ${error instanceof Error ? error.message : String(error)}`);
  }
  const body = answer.body as { data?: unknown; message?: unknown } | null;
  if (answer.status === 200 && body !== null && typeof body === "object" && "data" in body) return ok(body.data as T);
  const message = typeof body?.message === "string" ? body.message : `HTTP ${answer.status}`;
  // REST words it "codespace wasm code 9: query wasm contract failed: <the contract's text>";
  // the RPC path puts the contract's text first. Both are read.
  const refusal = /^(?:codespace wasm code \d+: )?([\s\S]*?):? ?query wasm contract failed:? ?([\s\S]*)$/.exec(message);
  if (refusal !== null) {
    const contractMessage = ((refusal[2] ?? "").trim() || (refusal[1] ?? "").trim());
    return err({
      category: "CHAIN",
      code: CHAIN_ERROR.contractError,
      message: `the contract refused the query: ${contractMessage}`,
      retryable: false,
      details: { contract, contractMessage: contractMessage.slice(0, 400) },
    });
  }
  if (/no such contract|not found: contract/i.test(message)) {
    return err({ category: "NOT_FOUND", code: CHAIN_ERROR.contractNotFound, message: `there is no contract at ${contract}`, retryable: false });
  }
  return failure(CHAIN_ERROR.queryFailed, `the node could not run the query: ${message.slice(0, 300)}`);
}

/**
 * The contracts' own words for "no such record", from their error types
 * (`tab-book`, `tab-registry`, `tab-rounds`), plus cosmwasm-std's `not found`.
 * Anything else stays an error, so an outage is never read as "none".
 */
const NOT_FOUND_WORDS =
  /not found|is not a registered owner|no owner is registered for DID|^no service |^unknown service |^no tab for |^no dispute on delivery|^no queued change|^round \d+ does not exist| is not an agent$/;

/** The record a refused query names as missing, in the contract's words, or `undefined`. */
export function missingRecord(message: string): string | undefined {
  // Only the contract's own refusal counts: an outage that happens to say "not found" stays an error.
  const words = /the contract refused the query: (?:Generic error: )?(.*)$/.exec(message)?.[1];
  return words !== undefined && NOT_FOUND_WORDS.test(words) ? words : undefined;
}

/** Whether a query failure is the contract saying "no such record". */
export function isNotFoundError(error: TabError): boolean {
  const message = error.details?.["contractMessage"];
  if (error.code !== CHAIN_ERROR.contractError || typeof message !== "string") return false;
  return NOT_FOUND_WORDS.test(message.replace(/^Generic error: /, ""));
}

/** The explain sheet's ME ID reader, over the chain layer's `readMeId`. */
export function meIdReaderFor(config: MeChainConfig): MeIdReader {
  return {
    async read(address) {
      const lookup = await readMeId(config, address);
      if (!lookup.ok) return lookup;
      if (!lookup.value.found) return ok({ found: false });
      const id = lookup.value.id;
      const level = Math.min(5, Math.max(0, id.kycLevel)) as 0 | 1 | 2 | 3 | 4 | 5;
      return ok({
        found: true,
        record: { did: id.did, address: id.address, status: id.active ? "active" : "inactive", kyc_level: level, region: id.regionId },
      });
    },
  };
}

/** The explain sheet's contract reader. */
export function chainReaderFor(config: MeChainConfig): ChainReader {
  return { smart: (contract, query) => smartQuery<unknown>(config, contract, query), contractVersion: (contract) => readContractVersion(config, contract) };
}

/**
 * "First payment to this person": whether `from` ever signed a transaction that
 * moved money to `to`. The node's search does not combine two event conditions
 * reliably (checked live on testnet: each matches alone, the pair matches
 * nothing), so this asks for the latest transfers to `to` and looks for one
 * `from` signed. When there are more than it reads and none is `from`'s, the
 * answer is unknown, and the sheet shows nothing rather than a guess.
 */
export function paymentHistoryReaderFor(config: MeChainConfig): PaymentHistoryReader {
  const LIMIT = 50;
  return {
    async paidBefore(from, to) {
      try {
        const answer = await restGet(config, `/cosmos/tx/v1beta1/txs?events=${encodeURIComponent(`transfer.recipient='${to}'`)}&order_by=ORDER_BY_DESC&pagination.limit=${LIMIT}`, {
          timeoutMs: 8_000,
          retry: { attempts: 1 },
        });
        const body = answer.body as { total?: unknown; txs?: { body?: { messages?: Record<string, unknown>[] } }[] } | null;
        if (answer.status !== 200 || body === null || typeof body !== "object") {
          return failure(CHAIN_ERROR.readFailed, `payment history answered HTTP ${answer.status}`);
        }
        const txs = body.txs ?? [];
        const signedBy = txs.some((tx) => (tx.body?.messages ?? []).some((m) => m["sender"] === from || m["from_address"] === from));
        if (signedBy) return ok(true);
        if (Number(body.total ?? txs.length) > txs.length) return failure(CHAIN_ERROR.readFailed, "this address has more payments than one read covers");
        return ok(false);
      } catch (error) {
        return failure(CHAIN_ERROR.readFailed, `payment history could not be read: ${error instanceof Error ? error.message : String(error)}`);
      }
    },
  };
}

/** The latest block: its height and time. */
export interface LatestBlock {
  readonly height: number;
  readonly timeMs: number;
}

export async function latestBlock(config: MeChainConfig): Promise<Result<LatestBlock>> {
  try {
    const answer = await restGet(config, "/cosmos/base/tendermint/v1beta1/blocks/latest", { timeoutMs: 10_000, retry: { attempts: 2 } });
    const body = answer.body as { block?: { header?: { height?: string; time?: string } }; sdk_block?: { header?: { height?: string; time?: string } } } | null;
    const header = body?.sdk_block?.header ?? body?.block?.header;
    const height = Number(header?.height);
    const timeMs = Date.parse(header?.time ?? "");
    if (answer.status !== 200 || !Number.isSafeInteger(height) || Number.isNaN(timeMs)) {
      return failure(CHAIN_ERROR.malformedResponse, `the latest block answered HTTP ${answer.status} without a height and time`);
    }
    return ok({ height, timeMs });
  } catch (error) {
    return failure(CHAIN_ERROR.readFailed, `the latest block could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** A bank balance in base units. */
export async function balanceOf(config: MeChainConfig, address: string, denom: string): Promise<Result<bigint>> {
  try {
    const answer = await restGet(config, `/cosmos/bank/v1beta1/balances/${address}/by_denom?denom=${encodeURIComponent(denom)}`);
    const amount = (answer.body as { balance?: { amount?: string } } | null)?.balance?.amount;
    if (answer.status !== 200 || amount === undefined || !/^[0-9]+$/.test(amount)) {
      return failure(CHAIN_ERROR.malformedResponse, `the balance answered HTTP ${answer.status}`);
    }
    return ok(BigInt(amount));
  } catch (error) {
    return failure(CHAIN_ERROR.readFailed, `the balance could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** A fee allowance as the app shows it: what is left to spend (one coin, or none for an unlimited allowance) and when it ends. */
export interface FeeAllowanceInfo {
  readonly spendLimit: { readonly denom: string; readonly amount: string } | null;
  readonly expiration: string | null;
}

/** The fee allowance `granter` gave `grantee`, or `null`. */
export async function feeAllowance(config: MeChainConfig, granter: string, grantee: string): Promise<Result<FeeAllowanceInfo | null>> {
  try {
    // The list of the agent's allowances, which is empty when there is none; asking for the one by name answers that with an error.
    const answer = await restGet(config, `/cosmos/feegrant/v1beta1/allowances/${grantee}`);
    const body = answer.body as { allowances?: { granter?: string; allowance?: Record<string, unknown> }[] } | null;
    if (answer.status !== 200 || !Array.isArray(body?.allowances)) return failure(CHAIN_ERROR.readFailed, `the fee allowances answered HTTP ${answer.status}`);
    const given = body.allowances.find((entry) => entry.granter === granter);
    if (given === undefined) return ok(null);
    const outer = given.allowance ?? {};
    const inner = (outer["allowance"] as Record<string, unknown> | undefined) ?? outer;
    const limit = (inner["spend_limit"] as { denom: string; amount: string }[] | undefined)?.[0];
    return ok({ spendLimit: limit === undefined ? null : { denom: limit.denom, amount: limit.amount }, expiration: (inner["expiration"] as string | null | undefined) ?? null });
  } catch (error) {
    return failure(CHAIN_ERROR.readFailed, `the fee allowance could not be read: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/** Settlement grants (delegated settlement) given by `granter`, read through `@tabai/chain`. */
export function settlementGrantsOf(config: MeChainConfig, granter: string): Promise<Result<readonly ContractExecutionGrant[]>> {
  return queryContractExecutionGrants({ config }, { granter });
}

/** The explain sheet's grant reader: the authorization `granter` gives `grantee`, in explain's shape. */
export function delegationReaderFor(config: MeChainConfig): DelegationReader {
  return {
    async grant(granter, grantee) {
      const read = await queryContractExecutionGrants({ config }, { granter, grantee });
      if (!read.ok) return read;
      const found = read.value[0];
      if (found === undefined) return ok(null);
      return ok({
        expiration: found.expiration === null ? null : Math.floor(found.expiration.getTime() / 1000),
        grants: found.grants.map((entry) => ({
          contract: entry.contract,
          limit:
            entry.limit.kind === "max_funds"
              ? { kind: "max_funds", amounts: entry.limit.amounts.map((coin) => ({ denom: coin.denom, amount: coin.amount.toString(10) })) }
              : entry.limit.kind === "combined"
                ? { kind: "combined", amounts: entry.limit.amounts.map((coin) => ({ denom: coin.denom, amount: coin.amount.toString(10) })), calls_remaining: entry.limit.callsRemaining.toString(10) }
                : entry.limit.kind === "max_calls"
                  ? { kind: "max_calls", calls_remaining: entry.limit.remaining.toString(10) }
                  : { kind: "unknown" },
          filter: entry.filter.kind === "keys" ? { kind: "keys", keys: entry.filter.keys } : entry.filter.kind === "allow_all" ? { kind: "allow_all" } : { kind: "other" },
        })),
      });
    },
  };
}

/**
 * Transactions whose events match all of `events` (`key='value'` each), newest
 * first. This goes to CometBFT's `tx_search` over RPC, not the REST search:
 * REST refuses an event type with a hyphen (every contract event is
 * `wasm-<name>`), and RPC takes the full query language. On mainnet the RPC
 * is this app's allowlisted proxy, which forwards `tx_search`.
 */
export async function searchTxs(config: MeChainConfig, events: readonly string[], limit = 50): Promise<Result<readonly { hash: string; height: number; timestamp: string; events: readonly { type: string; attributes: readonly { key: string; value: string }[] }[] }[]>> {
  const fetchImpl = config.fetch ?? ((globalThis as { fetch?: AppFetch }).fetch as AppFetch | undefined);
  if (fetchImpl === undefined) return failure(CHAIN_ERROR.readFailed, "no fetch implementation is available");
  const body = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tx_search", params: { query: events.join(" AND "), page: "1", per_page: String(limit), order_by: "desc" } });
  try {
    const response = await fetchImpl(config.rpcUrl, { method: "POST", headers: { "content-type": "application/json" }, body, signal: AbortSignal.timeout(15_000) });
    const answer = JSON.parse(await response.text()) as {
      result?: { txs?: { hash: string; height: string; tx_result?: { code?: number; events?: { type: string; attributes?: { key: string; value: string }[] }[] } }[] };
      error?: { message?: string; data?: string };
    };
    if (answer.result?.txs === undefined) return failure(CHAIN_ERROR.readFailed, `the transaction search failed: ${answer.error?.data ?? answer.error?.message ?? `HTTP ${response.status}`}`);
    return ok(
      answer.result.txs
        .filter((tx) => (tx.tx_result?.code ?? 0) === 0)
        .map((tx) => ({
          hash: tx.hash.toUpperCase(),
          height: Number(tx.height),
          timestamp: "",
          events: (tx.tx_result?.events ?? []).map((event) => ({ type: event.type, attributes: (event.attributes ?? []).map((a) => ({ key: a.key, value: a.value })) })),
        })),
    );
  } catch (error) {
    return failure(CHAIN_ERROR.readFailed, `the transaction search could not run: ${error instanceof Error ? error.message : String(error)}`);
  }
}
