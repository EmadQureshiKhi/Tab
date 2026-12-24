/**
 * ME Network's regions. An ME ID is in one of them, a round pays one of them,
 * and a region is known by its id: `me_earth` for test ME IDs, `ken` for Kenya
 * on mainnet. The two networks do not have the same ones.
 */

import { restGet, type MeChainConfig } from "@tabai/chain";

import { quoted } from "../text.js";

const PATH = "/metaearth/wstaking/all-region";

/** Where anybody can read the regions of a network. */
export const regionsUrl = (config: Pick<MeChainConfig, "restUrl">): string => `${config.restUrl}${PATH}`;

/** Every region id of the network, or `undefined` when they could not all be read. */
export async function readRegions(config: MeChainConfig): Promise<readonly string[] | undefined> {
  try {
    const { status, body } = await restGet(config, PATH);
    const { region, pagination } = (body ?? {}) as { region?: unknown; pagination?: { next_key?: unknown } | null };
    // A list with more to come says nothing about a region it does not name.
    if (status !== 200 || !Array.isArray(region) || region.length === 0 || (pagination?.next_key ?? null) !== null) return undefined;
    const ids = region.map((entry: { regionId?: unknown } | null) => entry?.regionId);
    return ids.every((id) => typeof id === "string" && id !== "") ? (ids as string[]).sort() : undefined;
  } catch {
    return undefined;
  }
}

/** Why nobody on a list can be paid in the region asked for. */
export interface RegionProblem {
  /** The network has no such region, or it has and nobody here is in it. */
  readonly code: "REGION_UNKNOWN" | "REGION_EMPTY";
  /** What a person reads. */
  readonly message: string;
}

/**
 * Looks at the region itself once it is plain that nobody is in it: a name that
 * is not a region skips everyone, and every line would only say so one by one.
 * `payees` and `approvers` are the regions their ME IDs are in.
 */
export async function regionProblem(config: MeChainConfig, region: string, payees: readonly string[], approvers?: readonly string[]): Promise<RegionProblem | undefined> {
  const seen = [...payees, ...(approvers ?? [])];
  if (seen.includes(region)) return undefined;
  const regions = await readRegions(config);
  const { name } = config.network;
  if (regions !== undefined && !regions.includes(region)) return { code: "REGION_UNKNOWN", message: `${name} has no region ${quoted(region)}; its regions are ${regions.join(", ")}` };
  const elsewhere = [...new Set(seen)].filter((id) => id !== "").sort();
  // With no ME ID among them, the region is not what is wrong.
  if (elsewhere.length === 0) return undefined;
  return { code: "REGION_EMPTY", message: `nobody on the list${approvers === undefined ? "" : ", and no approver,"} has an ME ID in region ${region}; theirs are in ${elsewhere.join(", ")}. ${name} lists its regions at ${regionsUrl(config)}` };
}
