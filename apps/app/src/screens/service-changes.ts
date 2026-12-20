/**
 * A service owner's changes, as the exact `queue_change` messages.
 *
 * Every change waits out the registry's timelock in public before anyone may
 * apply it. Price updates are grouped into one `set_prices` carrying every new,
 * changed and removed price (a removal is `unit_price: null`), so the people
 * who pay see one change, not several.
 */

import type { TabRegistryContractTypes as Registry } from "@tabai/chain";
import { isMeAddress, isToolName, parseDisplayAmount, type MeAsset } from "@tabai/shared";

import { durationWords } from "./service-rules";

export interface PriceRow {
  readonly tool: string;
  readonly denom: string;
  /** Display amount as typed; empty removes the price. */
  readonly price: string;
}

const key = (tool: string, denom: string) => `${tool}\u0000${denom}`;

/** The rows the price editor starts from: the current list. */
export function priceRowsOf(prices: readonly Registry.Price[], assets: readonly MeAsset[]): PriceRow[] {
  return prices.map((price) => ({ tool: price.tool, denom: price.denom, price: displayOf(price.unit_price, decimalsOf(price.denom, assets)) }));
}

const decimalsOf = (denom: string, assets: readonly MeAsset[]): number => assets.find((asset) => asset.denom === denom)?.decimals ?? 0;

function displayOf(base: string, decimals: number): string {
  const value = BigInt(base);
  if (decimals === 0) return value.toString();
  const scale = 10n ** BigInt(decimals);
  const fraction = (value % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${value / scale}${fraction === "" ? "" : `.${fraction}`}`;
}

export interface ChangeCheck {
  readonly errors: Record<string, string>;
  readonly msg: { queue_change: { target: Registry.ChangeTarget; change: Registry.Change } } | undefined;
}

const queue = (serviceId: string, change: Registry.Change): ChangeCheck["msg"] => ({ queue_change: { target: { service: { service_id: serviceId } }, change } });

/** One `set_prices` with every difference between the current list and the rows. */
export function checkPriceChange(serviceId: string, current: readonly Registry.Price[], rows: readonly PriceRow[], assets: readonly MeAsset[], accepted: readonly string[]): ChangeCheck {
  const errors: Record<string, string> = {};
  const wanted = new Map<string, { tool: string; denom: string; unit_price: string | null }>();
  rows.forEach((row, index) => {
    const tool = row.tool.trim();
    const asset = assets.find((a) => a.denom === row.denom);
    if (!isToolName(tool)) errors[`row:${index}`] = "A tool name is 1 to 64 lower-case letters, digits, dots, underscores or dashes.";
    else if (asset === undefined || !accepted.includes(row.denom)) errors[`row:${index}`] = "Price only in a currency this service has a collection address for.";
    else if (wanted.has(key(tool, row.denom))) errors[`row:${index}`] = "This tool is priced twice in this currency.";
    else if (row.price.trim() === "") wanted.set(key(tool, row.denom), { tool, denom: row.denom, unit_price: null });
    else {
      const base = parseDisplayAmount(row.price, asset.decimals);
      if (base === undefined || base === 0n) errors[`row:${index}`] = `Type a price above zero in ${asset.symbol}, or leave it empty to remove the tool.`;
      else wanted.set(key(tool, row.denom), { tool, denom: row.denom, unit_price: base.toString() });
    }
  });
  if (Object.keys(errors).length > 0) return { errors, msg: undefined };
  const updates: Registry.PriceUpdate[] = [];
  const now = new Map(current.map((price) => [key(price.tool, price.denom), price.unit_price]));
  for (const [k, want] of wanted) {
    if (want.unit_price === null) {
      if (now.has(k)) updates.push(want);
    } else if (now.get(k) !== want.unit_price) updates.push(want);
  }
  // A current price the rows no longer hold is removed.
  for (const price of current) {
    if (!wanted.has(key(price.tool, price.denom))) updates.push({ tool: price.tool, denom: price.denom, unit_price: null });
  }
  if (updates.length === 0) return { errors: { prices: "Nothing changed." }, msg: undefined };
  updates.sort((a, b) => (a.tool === b.tool ? a.denom.localeCompare(b.denom) : a.tool.localeCompare(b.tool)));
  return { errors, msg: queue(serviceId, { set_prices: { prices: updates } }) };
}

export function checkCollectionsChange(serviceId: string, current: readonly Registry.CollectionInfo[], wanted: Readonly<Record<string, string>>, assets: readonly MeAsset[]): ChangeCheck {
  const errors: Record<string, string> = {};
  const collections: Registry.Collection[] = [];
  for (const asset of assets) {
    const address = (wanted[asset.denom] ?? "").trim();
    if (address === "") continue;
    if (!isMeAddress(address)) errors[`collection:${asset.denom}`] = "Not a valid me1 address.";
    else collections.push({ denom: asset.denom, address });
  }
  if (collections.length === 0 && Object.keys(errors).length === 0) errors["collections"] = "Keep a collection address in at least one currency.";
  if (Object.keys(errors).length > 0) return { errors, msg: undefined };
  const same = collections.length === current.length && collections.every((c) => current.some((x) => x.denom === c.denom && x.address === c.address));
  if (same) return { errors: { collections: "Nothing changed." }, msg: undefined };
  return { errors, msg: queue(serviceId, { set_collections: { collections } }) };
}

export function checkWindowsChange(serviceId: string, service: Pick<Registry.ServiceInfo, "settlement_window_secs" | "dispute_window_secs">, settlementMinutes: string, disputeMinutes: string, floors: { settlement?: number | undefined; dispute?: number | undefined }, maxSettlement: number | undefined): ChangeCheck {
  const errors: Record<string, string> = {};
  const settlement = Number(settlementMinutes) * 60;
  const dispute = Number(disputeMinutes) * 60;
  if (!Number.isSafeInteger(settlement) || settlement <= 0) errors["settlement"] = "Whole minutes above zero.";
  else if (floors.settlement !== undefined && settlement < floors.settlement) errors["settlement"] = `At least ${durationWords(floors.settlement)}.`;
  else if (maxSettlement !== undefined && settlement > maxSettlement) errors["settlement"] = `At most ${durationWords(maxSettlement)}.`;
  if (!Number.isSafeInteger(dispute) || dispute <= 0) errors["dispute"] = "Whole minutes above zero.";
  else if (floors.dispute !== undefined && dispute < floors.dispute) errors["dispute"] = `At least ${durationWords(floors.dispute)}.`;
  else if (errors["settlement"] === undefined && dispute > settlement) errors["dispute"] = "The dispute window cannot be longer than the settlement window.";
  if (Object.keys(errors).length > 0) return { errors, msg: undefined };
  if (settlement === service.settlement_window_secs && dispute === service.dispute_window_secs) return { errors: { windows: "Nothing changed." }, msg: undefined };
  return { errors, msg: queue(serviceId, { set_windows: { settlement_window_secs: settlement, dispute_window_secs: dispute } }) };
}

export function checkOperatorChange(serviceId: string, current: string, operator: string): ChangeCheck {
  const value = operator.trim();
  if (!isMeAddress(value)) return { errors: { operator: "Not a valid me1 address." }, msg: undefined };
  if (value === current) return { errors: { operator: "That is already the operator." }, msg: undefined };
  return { errors: {}, msg: queue(serviceId, { set_operator: { operator: value } }) };
}
