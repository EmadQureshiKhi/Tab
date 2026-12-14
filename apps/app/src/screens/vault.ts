/**
 * Tab Vault (phase two, testnet only): the reads behind the Vault screen and
 * a service's financing panel, typed by the generated clients.
 *
 * Only realised figures are read and shown: the share price the contract
 * reports (income counted when a settlement pays it, losses when they
 * happen) and its recorded history. Nothing here projects a yield.
 *
 * Each loader takes a `Query`, so the screens read the real chain and the
 * tests answer with fixtures; each returns one value or the first failure.
 */

import type { TabBondContractTypes as Bond, TabBookContractTypes as Book, TabVaultContractTypes as Vault } from "@tabai/chain";
import { ok, type Result } from "@tabai/shared";

import type { Query } from "./owner";

/** Most financed tabs and price points one screen reads. */
const PAGE = 100;

/** One service the vault has advanced to: what is out, and the Bond behind it. */
export interface ServiceCover {
  readonly exposure: Vault.ServiceExposureResponse;
  /** The service's free Bond in the vault's denom, or `null` when tab-bond could not be read. */
  readonly freeBond: string | null;
}

/** What a lender may still claim from one realised loss. */
export interface Recovery {
  readonly writeDown: Vault.WriteDownInfo;
  readonly claimable: bigint;
}

export interface VaultSnapshot {
  readonly config: Vault.ConfigResponse;
  readonly pool: Vault.PoolResponse;
  readonly token: Vault.TokenInfoResponse;
  readonly history: readonly Vault.PricePoint[];
  readonly positions: readonly Vault.PositionInfo[];
  readonly services: readonly ServiceCover[];
  readonly writeDowns: readonly Vault.WriteDownInfo[];
  /** The connected address as a lender, when one is connected. */
  readonly lender: Vault.LenderResponse | null;
  readonly recoveries: readonly Recovery[];
}

/** Every read the Vault screen shows, from chain. */
export async function loadVault(query: Query, contracts: { readonly vault: string; readonly bond: string | undefined }, me: string | undefined): Promise<Result<VaultSnapshot>> {
  const { vault, bond } = contracts;
  const [config, pool, token, history, positions, writeDowns] = await Promise.all([
    query<Vault.ConfigResponse>(vault, { config: {} }),
    query<Vault.PoolResponse>(vault, { pool: {} }),
    query<Vault.TokenInfoResponse>(vault, { token_info: {} }),
    query<Vault.PriceHistoryResponse>(vault, { price_history: { start_after: null, limit: PAGE } }),
    query<Vault.PositionsResponse>(vault, { positions: { start_after: null, limit: PAGE } }),
    query<Vault.WriteDownsResponse>(vault, { write_downs: { start_after: null, limit: PAGE } }),
  ]);
  if (!config.ok) return config;
  if (!pool.ok) return pool;
  if (!token.ok) return token;
  if (!history.ok) return history;
  if (!positions.ok) return positions;
  if (!writeDowns.ok) return writeDowns;
  const denom = config.value.denom;

  const serviceIds = [...new Set(positions.value.positions.map((p) => p.service_id))].sort();
  const services: ServiceCover[] = [];
  for (const serviceId of serviceIds) {
    const exposure = await query<Vault.ServiceExposureResponse>(vault, { service: { service_id: serviceId } });
    if (!exposure.ok) return exposure;
    const free = bond === undefined ? null : await query<Bond.FreeResponse>(bond, { free: { service_id: serviceId, denom } });
    services.push({ exposure: exposure.value, freeBond: free === null || !free.ok ? null : free.value.free });
  }

  let lender: Vault.LenderResponse | null = null;
  const recoveries: Recovery[] = [];
  if (me !== undefined) {
    const read = await query<Vault.LenderResponse>(vault, { lender: { address: me } });
    if (!read.ok) return read;
    lender = read.value;
    for (const writeDown of writeDowns.value.write_downs) {
      const recovery = await query<Vault.RecoveryResponse>(vault, { recovery: { write_down_id: writeDown.id, address: me } });
      if (!recovery.ok) return recovery;
      const claimable = BigInt(recovery.value.entitled) - BigInt(recovery.value.claimed);
      if (claimable > 0n) recoveries.push({ writeDown, claimable });
    }
  }
  return ok({
    config: config.value,
    pool: pool.value,
    token: token.value,
    history: history.value.points,
    positions: positions.value.positions,
    services,
    writeDowns: writeDowns.value.write_downs,
    lender,
    recoveries,
  });
}

/** A `Decimal` string as an exact fraction over 10^18, for plotting and display without floats in the money path. */
export function decimalAtoms(value: string): bigint {
  const match = /^(\d+)(?:\.(\d{0,18}))?$/.exec(value.trim());
  if (match === null) return 0n;
  return BigInt(match[1] ?? "0") * 10n ** 18n + BigInt((match[2] ?? "").padEnd(18, "0"));
}

/** A share price in words: base units per share to six places (`1.000123`). */
export function priceText(value: string): string {
  const atoms = decimalAtoms(value);
  const whole = atoms / 10n ** 18n;
  const micro = (atoms % 10n ** 18n) / 10n ** 12n;
  return `${whole}.${micro.toString().padStart(6, "0")}`;
}

/**
 * The realised change between the first and last recorded price, in basis
 * points, rounded toward zero: a statement about the past, never a rate.
 */
export function realisedChangeBps(history: readonly Vault.PricePoint[]): bigint | null {
  const first = history[0];
  const last = history.at(-1);
  if (first === undefined || last === undefined || first === last) return null;
  const a = decimalAtoms(first.share_price);
  if (a === 0n) return null;
  return ((decimalAtoms(last.share_price) - a) * 10_000n) / a;
}

/** How much of a service's free Bond its advances use, in basis points (`null` when the Bond is unread or empty). */
export function coverUsedBps(cover: ServiceCover): bigint | null {
  if (cover.freeBond === null) return null;
  const free = BigInt(cover.freeBond);
  if (free === 0n) return null;
  return ((BigInt(cover.exposure.advanced) + BigInt(cover.exposure.clawback)) * 10_000n) / free;
}

/** `30000000` as `30,000,000`: a share count grouped for reading; shares have no decimals. */
export function groupDigits(count: string | bigint): string {
  return String(count).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
}

/** Why a lender cannot request a redemption now, or `undefined` when they can. */
export function redeemBlocked(lender: Vault.LenderResponse | null, shares: bigint | undefined): string | undefined {
  if (lender === null) return "Connect a wallet to see your shares.";
  if (BigInt(lender.shares) === 0n) return "You hold no shares.";
  if (shares === undefined || shares <= 0n) return "Enter how many shares to redeem.";
  if (shares > BigInt(lender.shares)) return `You hold ${groupDigits(lender.shares)} shares.`;
  return undefined;
}

// ---------------------------------------------------------------- a service's financing panel

/** What a service can finance on one person's tab now. */
export interface FinancingView {
  readonly tab: Book.TabInfo;
  /** Deliveries above the settled and financed range, oldest first (at most 30). */
  readonly deliveries: readonly Book.Delivery[];
  /** The last delivery an advance may reach, or `null` when nothing is open to finance. */
  readonly throughSeq: number | null;
  /** Of the deliveries up to `throughSeq`, how many are open and not prepaid: the ones an advance buys. */
  readonly openCount: number;
  /** Face value up to `throughSeq` as tab-book's `due` reports it (due minus already financed). */
  readonly face: bigint;
  /** What the vault would pay now, and what it keeps back, by its parameters in force. */
  readonly paid: bigint;
  readonly holdback: bigint;
  readonly discount: bigint;
}

/** The vault's split of `face`: the same rounding as the contract (advance down, discount up). */
export function splitOf(face: bigint, params: Vault.VaultParams): { paid: bigint; holdback: bigint; discount: bigint } {
  const advance = (face * BigInt(params.advance_bps)) / 10_000n;
  const discount = (face * BigInt(params.discount_bps) + 9_999n) / 10_000n;
  return { paid: advance > discount ? advance - discount : 0n, holdback: face - advance, discount };
}

/** Reads one person's tab with a service and what an advance through its last open delivery would buy. */
export async function loadFinancing(
  query: Query,
  contracts: { readonly book: string },
  config: Vault.ConfigResponse,
  did: string,
  serviceId: string,
): Promise<Result<FinancingView>> {
  const denom = config.denom;
  const tab = await query<Book.TabResponse>(contracts.book, { tab: { did, service_id: serviceId, denom } });
  if (!tab.ok) return tab;
  const floor = Math.max(tab.value.tab.settled_seq, tab.value.tab.financed_seq);
  const deliveries = await query<Book.DeliveriesResponse>(contracts.book, { deliveries: { did, service_id: serviceId, denom, start_after: floor, limit: 30 } });
  if (!deliveries.ok) return deliveries;
  const open = deliveries.value.deliveries.filter((d) => d.state === "open" && !d.settled && BigInt(d.from_prepaid) < BigInt(d.amount));
  const last = open.at(-1);
  if (last === undefined) return ok({ tab: tab.value.tab, deliveries: deliveries.value.deliveries, throughSeq: null, openCount: 0, face: 0n, paid: 0n, holdback: 0n, discount: 0n });
  const due = await query<Book.DueResponse>(contracts.book, { due: { did, service_id: serviceId, denom, through_seq: last.seq } });
  if (!due.ok) return due;
  const face = BigInt(due.value.due) - BigInt(due.value.financed);
  const split = splitOf(face > 0n ? face : 0n, config.params);
  return ok({ tab: tab.value.tab, deliveries: deliveries.value.deliveries, throughSeq: last.seq, openCount: open.length, face, ...split });
}
