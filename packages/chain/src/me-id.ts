/**
 * Reading a person's ME ID from REST, with the same rules the contracts' `me-id`
 * crate applies on chain.
 *
 * `GET /metaearth/did/did?address=<address>` answers:
 * - 200 with `{"info":{did, address, status, regionId, kycLevel, sub_account, pubkey}}`
 *   for a main address with an ME ID: **found**, when the record names exactly
 *   the queried address;
 * - a body whose message is `codespace did code 111: DID not found` (HTTP 500,
 *   gRPC code 2): **not found**, the chain's "no ME ID for this address"; a
 *   sub-account address answers this too;
 * - anything else, including a record for another address, an unknown or
 *   missing status or KYC level, an empty `did` or `address`, an invalid
 *   address (HTTP 400) or an outage: an **error**. Treating those as "no ID"
 *   would refuse real people silently.
 *
 * Status and KYC level are strict enums (me-hub v2.0.20
 * `proto/metaearth/did/did.proto`), read by name or by number, with names
 * trimmed. Tier: inactive or KYC level 0 is tier 0, level 1 is tier 1, levels
 * 2 to 5 are tier 2.
 *
 * `pubkey` is never read: on faucet-issued IDs it is the issuer's key.
 *
 * The same lookup through a contract is `whois` on the probe, which runs the
 * crate itself; {@link whois} reads that.
 */

import { isMeAddress, ok, type Result } from "@tabai/shared";

import { CHAIN_ERROR, chainFail, invalidInput } from "./errors.js";
import type { MeChainClient } from "./client.js";
import type { QueryMsg as TabProbeQueryMsg, WhoisResponse } from "./generated/TabProbeContract.types.js";
import type { MeChainConfig } from "./networks.js";
import { restGet } from "./rest.js";

/** What a contract acts on from one ME ID. */
export interface MeId {
  /** The ME ID number, for example `1000000000001`. */
  readonly did: string;
  /** The main address the ME ID is bound to; always the queried address. */
  readonly address: string;
  readonly active: boolean;
  /** 0 (`KYC_LEVEL_NONE`) to 5 (`KYC_LEVEL_FIVE`). */
  readonly kycLevel: number;
  /** Region id such as `ken` or `me_earth`; empty when the chain has none. */
  readonly regionId: string;
  /** The EVM-form address bound to this ME ID, or empty. */
  readonly subAccount: string;
}

/** The outcome of one lookup. */
export type MeIdLookup = { readonly found: true; readonly id: MeId } | { readonly found: false };

/** 0 refused, 1 verified (prepaid and payouts), 2 credit. */
export type MeIdTier = 0 | 1 | 2;

/** The text after which the chain's answer means "no ME ID". */
export const DID_NOT_FOUND_MESSAGE = /^codespace did code 111(?::|$)/;

const STATUS_BY_NAME: Readonly<Record<string, boolean>> = { DID_STATUS_INACTIVE: false, DID_STATUS_ACTIVE: true };
const STATUS_BY_NUMBER: readonly boolean[] = [false, true];
const LEVEL_BY_NAME: Readonly<Record<string, number>> = {
  KYC_LEVEL_NONE: 0,
  KYC_LEVEL_ONE: 1,
  KYC_LEVEL_TWO: 2,
  KYC_LEVEL_THREE: 3,
  KYC_LEVEL_FOUR: 4,
  KYC_LEVEL_FIVE: 5,
};

function readEnum<T>(value: unknown, byName: Readonly<Record<string, T>>, byNumber: (n: number) => T | undefined): T | undefined {
  if (typeof value === "string") return Object.hasOwn(byName, value.trim()) ? byName[value.trim()] : undefined;
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) return byNumber(value);
  return undefined;
}

/** Tier from status and KYC level. */
export function tierOf(id: Pick<MeId, "active" | "kycLevel">): MeIdTier {
  if (!id.active || id.kycLevel === 0) return 0;
  return id.kycLevel === 1 ? 1 : 2;
}

/** The tier of a lookup; not found is tier 0. */
export const lookupTier = (lookup: MeIdLookup): MeIdTier => (lookup.found ? tierOf(lookup.id) : 0);

const malformed = (reason: string): Result<never> =>
  chainFail("UPSTREAM", CHAIN_ERROR.meIdReadFailed, `the ME ID answer could not be read exactly: ${reason}`);

/** Classifies one REST answer for `address`, by the crate's rules. */
export function classifyMeIdAnswer(address: string, status: number, body: unknown): Result<MeIdLookup> {
  if (typeof body !== "object" || body === null) return malformed(`HTTP ${status} with no JSON body`);
  const record = body as { info?: unknown; message?: unknown; code?: unknown };
  if (typeof record.message === "string" && record.info === undefined) {
    if (DID_NOT_FOUND_MESSAGE.test(record.message.trim())) return ok({ found: false });
    return chainFail("UPSTREAM", CHAIN_ERROR.meIdReadFailed, `the ME ID read failed: ${record.message}`, {
      retryable: status >= 500,
      details: { status, ...(typeof record.code === "number" ? { code: record.code } : {}) },
    });
  }
  if (status !== 200) return malformed(`HTTP ${status}`);
  if (typeof record.info !== "object" || record.info === null) return malformed("no info record");
  const info = record.info as Record<string, unknown>;
  const active = readEnum(info["status"], STATUS_BY_NAME, (n) => STATUS_BY_NUMBER[n]);
  if (active === undefined) return malformed("unknown or missing status");
  const kycLevel = readEnum(info["kycLevel"] ?? info["kyc_level"], LEVEL_BY_NAME, (n) => (n <= 5 ? n : undefined));
  if (kycLevel === undefined) return malformed("unknown or missing kycLevel");
  const text = (key: string, alias?: string): string => {
    const value = info[key] ?? (alias === undefined ? undefined : info[alias]);
    return typeof value === "string" ? value : "";
  };
  const id: MeId = {
    did: text("did"),
    address: text("address"),
    active,
    kycLevel,
    regionId: text("regionId", "region_id"),
    subAccount: text("sub_account", "subAccount"),
  };
  if (id.did === "") return malformed("the record has an empty did");
  if (id.address === "") return malformed("the record has an empty address");
  if (id.address === address) return ok({ found: true, id });
  if (id.subAccount !== "" && id.subAccount === address) return ok({ found: false });
  return malformed(`the record is for ${JSON.stringify(id.address)}, not the queried address`);
}

/** Reads the ME ID of `address` over REST. */
export async function readMeId(config: MeChainConfig, address: string): Promise<Result<MeIdLookup>> {
  if (!isMeAddress(address)) return invalidInput(`${address} is not a me1 address`);
  let answer;
  try {
    answer = await restGet(config, `/metaearth/did/did?address=${encodeURIComponent(address)}`);
  } catch (error) {
    return chainFail("UPSTREAM", CHAIN_ERROR.readFailed, `reading the ME ID of ${address} failed: ${String(error)}`, { retryable: true });
  }
  return classifyMeIdAnswer(address, answer.status, answer.body);
}

/** The probe's `whois` answer, as the generated types give it. */
export interface WhoisAnswer {
  readonly address: string;
  readonly lookup: MeIdLookup;
  readonly tier: MeIdTier;
}

/**
 * The ME ID of `address` as a contract sees it, through the probe's `whois`
 * smart query (the `me-id` crate running on chain).
 */
export async function whois(chain: MeChainClient, probe: string, address: string): Promise<Result<WhoisAnswer>> {
  if (!isMeAddress(address)) return invalidInput(`${address} is not a me1 address`);
  const query: TabProbeQueryMsg = { whois: { address } };
  const answer = await chain.smartQuery<WhoisResponse>(probe, query);
  if (!answer.ok) return answer;
  const { lookup, tier } = answer.value;
  if (tier !== 0 && tier !== 1 && tier !== 2) return malformed(`whois answered tier ${String(tier)}`);
  if (lookup === "not_found") return ok({ address: answer.value.address, lookup: { found: false }, tier });
  const found = lookup.found;
  return ok({
    address: answer.value.address,
    lookup: {
      found: true,
      id: {
        did: found.did,
        address: found.address,
        active: found.active,
        kycLevel: found.kyc_level,
        regionId: found.region_id,
        subAccount: found.sub_account,
      },
    },
    tier,
  });
}
