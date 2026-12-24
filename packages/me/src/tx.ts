/**
 * Following one transaction by its hash.
 *
 * - `pending`: sent, not yet seen in a block.
 * - `included`: in block H with code 0.
 * - `final`: a later block has been committed on top of H. ME Network's blocks
 *   are final once committed, so this is the point the result can no longer
 *   change and its events are readable everywhere.
 * - `failed`: in a block with a non-zero code (the fee is spent, nothing else
 *   changed).
 * - `not_found`: not seen within the timeout. The hash is kept and nothing is
 *   ever sent again; a wallet that picks its own network may have sent it to
 *   the other one.
 *
 * While waiting it asks the hash search, which answers 200 with an empty list:
 * the direct path answers 404 until the transaction is indexed, and a browser
 * prints every 404 as a console error.
 */

import { restGet, type MeChainConfig } from "@tabai/chain/light";

import { fail, ok, type Result } from "./error.js";
import { resolveNetwork, type NetworkOptions } from "./network.js";

export type TxPhase = "pending" | "included" | "final" | "failed" | "not_found";

export interface TxEventAttribute {
  readonly key: string;
  readonly value: string;
}

export interface TxEvent {
  readonly type: string;
  readonly attributes: readonly TxEventAttribute[];
}

export interface TxStatus {
  readonly hash: string;
  readonly phase: TxPhase;
  readonly height?: number;
  readonly code?: number;
  /** Why it failed, in the chain's words. */
  readonly reason?: string;
  readonly gasUsed?: string;
  readonly timestamp?: string;
  readonly feeGranter?: string;
  readonly events?: readonly TxEvent[];
  /** How many lookups have run. */
  readonly checks: number;
}

/** A transaction that landed in a block and did what it says. */
export interface TxInBlock {
  readonly hash: string;
  readonly height: number;
  readonly gasUsed: string;
  /** What the contract reported. `eventAttribute` reads one value. */
  readonly events: readonly TxEvent[];
}

export interface WaitOptions extends NetworkOptions {
  /** Between two looks. Default 2.5 s; ME blocks take about 5 s. */
  readonly intervalMs?: number | undefined;
  /** How long to look for the transaction. Default 120 s. */
  readonly timeoutMs?: number | undefined;
  /** Set `aborted` (an `AbortSignal` does) to stop looking. */
  readonly signal?: { readonly aborted: boolean } | undefined;
}

export interface FollowOptions extends WaitOptions {
  /** Called at every look with what is known so far. */
  readonly onUpdate?: ((status: TxStatus) => void) | undefined;
  /** Where to stop: `final` (default) or as soon as it is `included`. */
  readonly until?: "included" | "final" | undefined;
  /** The clock, for tests. */
  readonly now?: (() => number) | undefined;
  readonly sleep?: ((ms: number) => Promise<void>) | undefined;
}

const HASH = /^[0-9A-F]{64}$/;

/** A transaction hash as the chain writes it (64 upper-case hex digits), or `undefined`. */
export function cleanHash(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const hash = value.trim().replace(/^0x/i, "").toUpperCase();
  return HASH.test(hash) ? hash : undefined;
}

/** The plain reason in a failed transaction's log. */
export function failureReason(log: string): string {
  const text = log.trim();
  const wasm = /execute wasm contract failed/.test(text) ? /^(?:failed to execute message; message index: \d+: )?([\s\S]*?): execute wasm contract failed/.exec(text) : null;
  if (wasm?.[1] !== undefined) return wasm[1].trim();
  if (/insufficient funds/i.test(text)) return "the account does not hold enough to cover this";
  if (/out of gas/i.test(text)) return "it ran out of gas";
  return text.slice(0, 300) || "the network gave no reason";
}

interface TxAnswerBody {
  readonly tx_response?: {
    readonly height?: string;
    readonly code?: number;
    readonly raw_log?: string;
    readonly gas_used?: string;
    readonly timestamp?: string;
    readonly events?: readonly TxEvent[];
    readonly tx?: { readonly auth_info?: { readonly fee?: { readonly granter?: string } } };
  };
  readonly tx?: { readonly auth_info?: { readonly fee?: { readonly granter?: string } } };
}

/** Reads one REST answer about a transaction, or `undefined` while it is not there. */
export function statusFromTxAnswer(hash: string, status: number, body: unknown, checks: number): TxStatus | undefined {
  if (status !== 200 || body === null || typeof body !== "object") return undefined;
  const response = (body as TxAnswerBody).tx_response;
  if (response === undefined) return undefined;
  const code = Number(response.code ?? 0);
  const granter = (body as TxAnswerBody).tx?.auth_info?.fee?.granter ?? response.tx?.auth_info?.fee?.granter;
  return {
    hash,
    phase: code === 0 ? "included" : "failed",
    height: Number(response.height),
    code,
    ...(code === 0 ? {} : { reason: failureReason(response.raw_log ?? "") }),
    ...(response.gas_used === undefined ? {} : { gasUsed: response.gas_used }),
    ...(response.timestamp === undefined ? {} : { timestamp: response.timestamp }),
    ...(granter === undefined || granter === "" ? {} : { feeGranter: granter }),
    events: response.events ?? [],
    checks,
  };
}

/**
 * Follows `hash` for a progress display, until it is final (or included),
 * failed or not found, and answers the last status. A failed transaction is a
 * status here, not an error; {@link waitForTx} is the other way round.
 */
export async function followTx(hash: string, options: FollowOptions): Promise<Result<TxStatus>> {
  const clean = cleanHash(hash);
  if (clean === undefined) return fail("bad_input", "That is not a transaction hash.", "A hash is 64 hexadecimal digits.");
  const config = resolveNetwork(options, ["restUrl"]);
  if (!config.ok) return config;
  return ok(await follow(clean, config.value, options));
}

/** One look per call: the loop above it is the retry. */
const get = (config: MeChainConfig, path: string) => restGet(config, path, { timeoutMs: 10_000, retry: { attempts: 1 } });

async function follow(hash: string, config: MeChainConfig, options: Omit<FollowOptions, keyof NetworkOptions>): Promise<TxStatus> {
  const interval = options.intervalMs ?? 2_500;
  const timeout = options.timeoutMs ?? 120_000;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const started = now();
  let checks = 0;
  const emit = (status: TxStatus): TxStatus => {
    options.onUpdate?.(status);
    return status;
  };
  emit({ hash, phase: "pending", checks });

  let included: TxStatus | undefined;
  while (included === undefined) {
    if (options.signal?.aborted === true) return { hash, phase: "pending", checks };
    checks += 1;
    try {
      const search = await get(config, `/cosmos/tx/v1beta1/txs?events=${encodeURIComponent(`tx.hash='${hash}'`)}`);
      const listed = search.body as { total?: unknown; tx_responses?: unknown[] } | null;
      const seen = search.status !== 200 || Number(listed?.total ?? 0) > 0 || (listed?.tx_responses?.length ?? 0) > 0;
      if (seen) {
        const direct = await get(config, `/cosmos/tx/v1beta1/txs/${hash}`);
        included = statusFromTxAnswer(hash, direct.status, direct.body, checks);
      }
    } catch {
      // A failed lookup is not a failed transaction; look again.
    }
    if (included !== undefined) break;
    if (now() - started >= timeout) return emit({ hash, phase: "not_found", checks });
    emit({ hash, phase: "pending", checks });
    await sleep(interval);
  }
  emit(included);
  if (included.phase === "failed" || options.until === "included") return included;

  const height = included.height ?? 0;
  while (now() - started < timeout + 60_000) {
    if (options.signal?.aborted === true) return included;
    await sleep(interval);
    try {
      const latest = await get(config, "/cosmos/base/tendermint/v1beta1/blocks/latest");
      const body = latest.body as { block?: { header?: { height?: string } }; sdk_block?: { header?: { height?: string } } } | null;
      const tip = Number(body?.sdk_block?.header?.height ?? body?.block?.header?.height);
      if (Number.isFinite(tip) && tip > height) return emit({ ...included, phase: "final" });
    } catch {
      // Keep the included state and look again.
    }
  }
  return included;
}

/**
 * Waits until `hash` is in a block and answers what it did. A transaction that
 * failed there is `refused_by_chain` with the contract's own reason; one not
 * seen in time is `not_in_block`, which is not a failure: look its hash up
 * again, and do not send it again.
 */
export async function waitForTx(hash: string, options: Omit<FollowOptions, "until">): Promise<Result<TxInBlock>> {
  const followed = await followTx(hash, { ...options, until: "included" });
  if (!followed.ok) return followed;
  const tx = followed.value;
  if (tx.phase === "included") return ok({ hash: tx.hash, height: tx.height ?? 0, gasUsed: tx.gasUsed ?? "0", events: tx.events ?? [] });
  if (tx.phase === "failed") {
    return fail("refused_by_chain", `The network refused it: ${tx.reason ?? "no reason given"}`, "Nothing changed on chain except the fee. Read the reason, fix it, then try again.", { txHash: tx.hash });
  }
  return fail("not_in_block", "The transaction was sent but has not appeared in a block yet.", "Look it up by its hash before doing anything else. Do not send it again.", { txHash: tx.hash });
}

/** Options every wallet takes for the wait at the end of `execute`. */
export interface LandOptions extends NetworkOptions {
  /** How long `execute` looks for its transaction in a block. Default 120 s. */
  readonly landTimeoutMs?: number | undefined;
}

/**
 * The second half of every `execute`: the wait for the block. A wallet that
 * picks its own network may have sent the transaction to the other one, so for
 * those a transaction that never appears says so.
 */
export async function landTx(sent: Result<{ readonly hash: string }>, options: LandOptions, wallet?: string): Promise<Result<TxInBlock>> {
  if (!sent.ok) return sent;
  const { network, proxy, restUrl, rpcUrl, fetch, landTimeoutMs } = options;
  const landed = await waitForTx(sent.value.hash, { network, proxy, restUrl, rpcUrl, fetch, timeoutMs: landTimeoutMs });
  if (landed.ok || landed.error.code !== "not_in_block" || wallet === undefined) return landed;
  return fail("not_in_block", landed.error.message, `Look it up by its hash before doing anything else: ${wallet} chooses the network itself and may have sent it to the other network. Do not send it again.`, { txHash: sent.value.hash });
}

/** The value of attribute `key` in the first event of `type` (matching `where`), if any. A contract's own events are of type `wasm`. */
export function eventAttribute(events: readonly TxEvent[], type: string, key: string, where: (event: TxEvent) => boolean = () => true): string | undefined {
  for (const event of events) {
    if (event.type !== type || !where(event)) continue;
    const found = event.attributes.find((attribute) => attribute.key === key);
    if (found !== undefined) return found.value;
  }
  return undefined;
}
