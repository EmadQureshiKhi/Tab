/**
 * ME ID as Tab reads it: the reader seam, the record, and the parser for the
 * REST answer of `/metaearth/did/did?address=`.
 *
 * A read has three outcomes and only three: a record for exactly the queried
 * main address, "no ME ID" (the chain's `did code 111`, or the queried address
 * is only a bound sub-account), or a failed read. A failed read is never
 * turned into "no ME ID": an outage must not refuse or skip anyone. An unknown
 * status or KYC level is a failed read, never a guess. `DidInfo.pubkey` is
 * deliberately not part of the record (on faucet-issued IDs it is the
 * issuer's key).
 */

import { err, ok, type Result } from "@tabai/shared";

/** KYC levels 0 (none) to 5. */
export type KycLevel = 0 | 1 | 2 | 3 | 4 | 5;

/** One ME ID, read live. */
export interface MeIdRecord {
  readonly did: string;
  /** The main address the record names. */
  readonly address: string;
  readonly status: "active" | "inactive";
  readonly kyc_level: KycLevel;
  /** A region id such as `ken` or `me_earth`; empty when the ID has none. */
  readonly region: string;
}

export type MeIdLookup = { readonly found: true; readonly record: MeIdRecord } | { readonly found: false };

/**
 * Reads the ME ID whose main address is `address`. Resolves to `found: false`
 * only when the chain says there is none; any other failure is an error.
 */
export interface MeIdReader {
  read(address: string): Promise<Result<MeIdLookup>>;
}

/** Tab's tier: 0 for no ID, an inactive ID or KYC level 0; 1 for level 1; 2 for levels 2 to 5. */
export function tierOf(lookup: MeIdLookup): 0 | 1 | 2 {
  if (!lookup.found || lookup.record.status !== "active" || lookup.record.kyc_level === 0) return 0;
  return lookup.record.kyc_level === 1 ? 1 : 2;
}

const STATUSES: Record<string, MeIdRecord["status"]> = {
  DID_STATUS_ACTIVE: "active",
  DID_STATUS_INACTIVE: "inactive",
};

const LEVELS: Record<string, KycLevel> = {
  KYC_LEVEL_NONE: 0,
  KYC_LEVEL_ONE: 1,
  KYC_LEVEL_TWO: 2,
  KYC_LEVEL_THREE: 3,
  KYC_LEVEL_FOUR: 4,
  KYC_LEVEL_FIVE: 5,
};

/** The exact REST text for "no ME ID" (`codespace did code 111`). */
const NOT_FOUND_MESSAGE = /^codespace did code 111\b/;

const unreadable = (message: string, details?: Record<string, string | number>): Result<never> =>
  err({
    category: "UPSTREAM",
    code: "ME_ID_UNREADABLE",
    message,
    retryable: true,
    ...(details === undefined ? {} : { details }),
  });

const field = (record: Record<string, unknown>, name: string): unknown => record[name];

/**
 * Interprets one REST answer of `/metaearth/did/did?address=<queried>`, given
 * its HTTP status and parsed JSON body.
 */
export function meIdFromRest(httpStatus: number, body: unknown, queried: string): Result<MeIdLookup> {
  const document = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
  if (httpStatus !== 200) {
    const message = field(document, "message");
    if (field(document, "code") === 2 && typeof message === "string" && NOT_FOUND_MESSAGE.test(message)) {
      return ok({ found: false });
    }
    return unreadable(`ME ID read answered HTTP ${httpStatus}`, {
      status: httpStatus,
      ...(typeof message === "string" ? { reason: message.slice(0, 200) } : {}),
    });
  }
  const info = field(document, "info");
  if (typeof info !== "object" || info === null) return unreadable("ME ID read answered without an `info` record");
  const record = info as Record<string, unknown>;
  const address = field(record, "address");
  const did = field(record, "did");
  if (address !== queried) {
    if (field(record, "sub_account") === queried) return ok({ found: false });
    return unreadable("ME ID read answered with a record for another address");
  }
  if (typeof did !== "string" || did.length === 0) return unreadable("ME ID record has no DID");
  const status = STATUSES[String(field(record, "status"))];
  if (status === undefined) return unreadable("ME ID record has an unknown status", { status: String(field(record, "status")) });
  const level = LEVELS[String(field(record, "kycLevel"))];
  if (level === undefined) return unreadable("ME ID record has an unknown KYC level", { level: String(field(record, "kycLevel")) });
  const region = field(record, "regionId");
  return ok({
    found: true,
    record: { did, address: queried, status, kyc_level: level, region: typeof region === "string" ? region : "" },
  });
}
