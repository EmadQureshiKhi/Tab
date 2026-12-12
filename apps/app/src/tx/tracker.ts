/**
 * Following one transaction after a signer returns its hash.
 *
 * - `pending`: sent, not yet seen in a block.
 * - `included`: in block H with code 0.
 * - `final`: a later block has been committed on top of H. ME Network's blocks
 *   are final once committed, so this is the point the result can no longer
 *   change and its events are readable everywhere.
 * - `failed`: in a block with a non-zero code (the fee is spent, nothing else
 *   changed), or refused before it reached a block.
 * - `not_found`: not seen within the timeout. The hash is kept and the
 *   transaction is never sent again blindly; a wallet that picks its own
 *   network may have sent it to the other one.
 *
 * While waiting it asks the hash search, which answers 200 with an empty list;
 * the direct path answers 404 until the transaction is indexed, and a browser
 * prints every 404 as a console error.
 */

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

/** A REST GET as the tracker needs it. */
export type TrackerGet = (path: string) => Promise<{ readonly status: number; readonly body: unknown }>;

export interface TrackOptions {
  readonly get: TrackerGet;
  readonly onUpdate: (status: TxStatus) => void;
  readonly intervalMs?: number;
  readonly timeoutMs?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly signal?: { readonly aborted: boolean };
}

const HASH = /^[0-9A-F]{64}$/;

/** The plain reason in a failed transaction's log. */
export function failureReason(log: string): string {
  const text = log.trim();
  const wasm = /execute wasm contract failed/.test(text) ? /^(?:failed to execute message; message index: \d+: )?([\s\S]*?): execute wasm contract failed/.exec(text) : null;
  if (wasm?.[1] !== undefined) return wasm[1].trim();
  if (/insufficient funds/i.test(text)) return "the account does not hold enough to cover this";
  if (/out of gas/i.test(text)) return "it ran out of gas";
  return text.slice(0, 300) || "the network gave no reason";
}

interface TxResponseBody {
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

/** Reads one REST tx answer into a status, or `undefined` while it is not there. */
export function statusFromTxAnswer(hash: string, status: number, body: unknown, checks: number): TxStatus | undefined {
  if (status !== 200 || body === null || typeof body !== "object") return undefined;
  const response = (body as TxResponseBody).tx_response;
  if (response === undefined) return undefined;
  const height = Number(response.height);
  const code = Number(response.code ?? 0);
  const granter = (body as TxResponseBody).tx?.auth_info?.fee?.granter ?? response.tx?.auth_info?.fee?.granter;
  return {
    hash,
    phase: code === 0 ? "included" : "failed",
    height,
    code,
    ...(code === 0 ? {} : { reason: failureReason(response.raw_log ?? "") }),
    ...(response.gas_used === undefined ? {} : { gasUsed: response.gas_used }),
    ...(response.timestamp === undefined ? {} : { timestamp: response.timestamp }),
    ...(granter === undefined || granter === "" ? {} : { feeGranter: granter }),
    events: response.events ?? [],
    checks,
  };
}

/** Follows `hash` until it is final, failed or not found; resolves with the last status. */
export async function trackTx(rawHash: string, options: TrackOptions): Promise<TxStatus> {
  const hash = rawHash.trim().replace(/^0x/i, "").toUpperCase();
  const interval = options.intervalMs ?? 2_500;
  const timeout = options.timeoutMs ?? 120_000;
  const now = options.now ?? Date.now;
  const sleep = options.sleep ?? ((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
  const started = now();
  let checks = 0;
  const emit = (status: TxStatus): TxStatus => {
    options.onUpdate(status);
    return status;
  };
  if (!HASH.test(hash)) return emit({ hash, phase: "failed", reason: "that is not a transaction hash", checks });
  emit({ hash, phase: "pending", checks });

  let included: TxStatus | undefined;
  while (included === undefined) {
    if (options.signal?.aborted === true) return { hash, phase: "pending", checks };
    checks += 1;
    try {
      const search = await options.get(`/cosmos/tx/v1beta1/txs?events=${encodeURIComponent(`tx.hash='${hash}'`)}`);
      const listed = search.body as { total?: unknown; tx_responses?: unknown[] } | null;
      const seen = search.status !== 200 || Number(listed?.total ?? 0) > 0 || (listed?.tx_responses?.length ?? 0) > 0;
      if (seen) {
        const direct = await options.get(`/cosmos/tx/v1beta1/txs/${hash}`);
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
  if (included.phase === "failed") return included;

  const height = included.height ?? 0;
  while (now() - started < timeout + 60_000) {
    if (options.signal?.aborted === true) return included;
    await sleep(interval);
    try {
      const latest = await options.get("/cosmos/base/tendermint/v1beta1/blocks/latest");
      const body = latest.body as { block?: { header?: { height?: string } }; sdk_block?: { header?: { height?: string } } } | null;
      const tip = Number(body?.sdk_block?.header?.height ?? body?.block?.header?.height);
      if (Number.isFinite(tip) && tip > height) return emit({ ...included, phase: "final" });
    } catch {
      // Keep the included state and look again.
    }
  }
  return included;
}

/** Attribute `key` of the first event of `type` matching `where`, if any. */
export function eventAttribute(events: readonly TxEvent[], type: string, key: string, where: (event: TxEvent) => boolean = () => true): string | undefined {
  for (const event of events) {
    if (event.type !== type || !where(event)) continue;
    const found = event.attributes.find((attribute) => attribute.key === key);
    if (found !== undefined) return found.value;
  }
  return undefined;
}

/** One recipient line of the sign sheet, as it moves after signing. */
export interface RecipientProgress {
  readonly address: string;
  /** `paid` and `skipped` come from a payout round's own events; `untouched` is a payee this call did not reach. */
  readonly state: "waiting" | TxPhase | "paid" | "skipped" | "untouched";
  readonly note: string | undefined;
}

const SKIP_WORDS: Readonly<Record<string, string>> = {
  no_id: "skipped: no ME ID at payout",
  inactive: "skipped: ME ID inactive at payout",
  region: "skipped: outside the round's region",
  kyc: "skipped: KYC level too low",
};

const attr = (event: TxEvent, key: string): string | undefined => event.attributes.find((a) => a.key === key)?.value;

/**
 * Each recipient follows the transaction. In a payout round's `pay` or
 * `pay_lines`, the round names each line it paid (`tab_line_paid`) or skipped
 * (`tab_line_skipped`), so those lines say so once the transaction is in a
 * block, and a payee the call did not reach says that instead of "final".
 */
export function recipientProgress(addresses: readonly string[], status: TxStatus | undefined): RecipientProgress[] {
  const paid = new Set<string>();
  const skipped = new Map<string, string>();
  let payout = false;
  for (const event of status?.events ?? []) {
    if (event.type === "wasm-tab_round_paid") payout = true;
    if (event.type === "wasm-tab_line_paid") {
      payout = true;
      const address = attr(event, "address");
      if (address !== undefined) paid.add(address);
    }
    if (event.type === "wasm-tab_line_skipped") {
      payout = true;
      const address = attr(event, "address");
      const reason = attr(event, "reason") ?? "";
      if (address !== undefined) skipped.set(address, SKIP_WORDS[reason] ?? `skipped: ${reason}`);
    }
  }
  return addresses.map((address) => {
    if (status === undefined) return { address, state: "waiting", note: undefined };
    const landed = status.phase === "included" || status.phase === "final";
    if (landed && paid.has(address)) return { address, state: "paid", note: undefined };
    const skip = skipped.get(address);
    if (landed && skip !== undefined) return { address, state: "skipped", note: skip };
    if (landed && payout) return { address, state: "untouched", note: "not reached in this call" };
    return { address, state: status.phase, note: undefined };
  });
}
