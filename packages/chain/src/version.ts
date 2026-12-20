/**
 * A contract's cw2 version, read from chain, and what a tab-book can do at its
 * version. Mainnet and testnet can run different tab-book versions for weeks
 * (a mainnet migration waits 35 days), so clients decide by the version the
 * book reports, never by the network's name.
 */

import { fromUtf8, toUtf8 } from "@cosmjs/encoding";
import { ok, type Result } from "@tabai/shared";

import type { MeChainClient } from "./client.js";
import { CHAIN_ERROR, chainFail } from "./errors.js";

/** The cw2 record every Tab contract stores under `contract_info`. */
export interface ContractVersion {
  readonly contract: string;
  readonly version: string;
}

/** The contract's cw2 record, or `null` when it stores none. */
export async function contractVersion(chain: Pick<MeChainClient, "rawQuery">, address: string): Promise<Result<ContractVersion | null>> {
  const raw = await chain.rawQuery(address, toUtf8("contract_info"));
  if (!raw.ok) return raw;
  if (raw.value === null) return ok(null);
  try {
    const parsed = JSON.parse(fromUtf8(raw.value)) as { contract?: unknown; version?: unknown };
    if (typeof parsed.contract === "string" && typeof parsed.version === "string") {
      return ok({ contract: parsed.contract, version: parsed.version });
    }
  } catch {
    // Reported below.
  }
  return chainFail("CHAIN", CHAIN_ERROR.malformedResponse, `the cw2 record of ${address} could not be read`);
}

/** `major.minor.patch` as numbers, or `null` for anything else. */
export function versionParts(version: string): readonly [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  return match === null ? null : [Number(match[1]), Number(match[2]), Number(match[3])];
}

/** Whether `version` is at least `least`; an unreadable version is not. */
export function versionAtLeast(version: string, least: readonly [number, number, number]): boolean {
  const parts = versionParts(version);
  if (parts === null) return false;
  for (let i = 0; i < 3; i += 1) {
    if ((parts[i] as number) !== least[i]) return (parts[i] as number) > (least[i] as number);
  }
  return true;
}

/** What a tab-book does at its version. */
export interface BookCapabilities {
  readonly version: string;
  /** Items may carry `request_hash` (claims bound to their request, v2 digest). */
  readonly requestHashes: boolean;
  /** Credit growth counts service owners, never the person's own services. */
  readonly creditByOwner: boolean;
  /** `add_agent` and `update_agent` take `services`. */
  readonly agentServices: boolean;
  /** Claims issued before a revocation or freeze are still recorded while fresh. */
  readonly stopMoments: boolean;
  /** An unreadable ME ID refuses only that person's items (reject code 24). */
  readonly unreadableMeIdPerItem: boolean;
}

/** The capabilities of tab-book `version` (0.6.0 brought every one listed). */
export function bookCapabilities(version: string): BookCapabilities {
  const v060 = versionAtLeast(version, [0, 6, 0]);
  return {
    version,
    requestHashes: v060,
    creditByOwner: v060,
    agentServices: v060,
    stopMoments: v060,
    unreadableMeIdPerItem: v060,
  };
}

/** The capabilities of the tab-book at `address`, read from its cw2 record. */
export async function readBookCapabilities(chain: Pick<MeChainClient, "rawQuery">, address: string): Promise<Result<BookCapabilities>> {
  const found = await contractVersion(chain, address);
  if (!found.ok) return found;
  if (found.value === null || found.value.contract !== "tab-book") {
    return chainFail("CHAIN", CHAIN_ERROR.malformedResponse, `${address} reports no tab-book version`);
  }
  return ok(bookCapabilities(found.value.version));
}
