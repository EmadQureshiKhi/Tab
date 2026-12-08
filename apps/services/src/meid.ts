/**
 * What the ME ID check (`tab.demo.c`, `meid.lookup`) delivers: whether an
 * `me1` address is a verified human on ME Network, with KYC level and region,
 * read live from the chain's ME ID module (`/metaearth/did/did`) by the same
 * rules Tab's contracts apply. A failed read is an error, never "not
 * verified". Only what the chain's `Did` query returns is used, and the ME ID
 * number itself is not repeated: an agent learns whether someone is a
 * verified person, not who they are.
 */

import { readMeId, tierOf, type MeChainConfig } from "@tabai/chain";
import { isMeAddress, ok, err, type Result } from "@tabai/shared";

import { invalid, type NetworkReads } from "./reads.js";

/** At most this many addresses per call. */
export const MAX_LOOKUPS = 20;

export interface MeIdAnswer {
  readonly address: string;
  /** True for an active ME ID at KYC level 1 or more. */
  readonly verifiedHuman: boolean;
  readonly hasMeId: boolean;
  readonly active: boolean | null;
  readonly kycLevel: number | null;
  readonly region: string | null;
  /** Tab's tier: 0 refused, 1 verified (prepaid only), 2 credit. */
  readonly tabTier: 0 | 1 | 2;
  readonly summary: string;
  readonly network: string;
}

/** Reads the ME ID of `address` and words it. */
export async function lookupMeId(config: MeChainConfig, address: unknown): Promise<Result<MeIdAnswer>> {
  if (typeof address !== "string" || !isMeAddress(address.trim())) {
    return err({ category: "VALIDATION", code: "ADDRESS_INVALID", message: "send {\"address\": \"me1...\"}, a bech32 ME Network address", retryable: false });
  }
  const target = address.trim();
  const read = await readMeId(config, target);
  if (!read.ok) return err({ ...read.error, retryable: true });
  const network = config.network.chainId;
  if (!read.value.found) {
    return ok({
      address: target,
      verifiedHuman: false,
      hasMeId: false,
      active: null,
      kycLevel: null,
      region: null,
      tabTier: 0,
      summary: "No ME ID is bound to this address. A sub-account or a fresh wallet reads this way; the person's main ME Pass address holds the ID.",
      network,
    });
  }
  const id = read.value.id;
  const tier = tierOf(id);
  const level = `KYC level ${id.kycLevel}`;
  const region = id.regionId === "" ? "no region" : `region ${id.regionId}`;
  return ok({
    address: target,
    verifiedHuman: id.active && id.kycLevel >= 1,
    hasMeId: true,
    active: id.active,
    kycLevel: id.kycLevel,
    region: id.regionId === "" ? null : id.regionId,
    tabTier: tier,
    summary: id.active ? `Verified human, ${level}, ${region}.` : `This ME ID is not active (${level}, ${region}).`,
    network,
  });
}

/**
 * `meid.lookup`: `{"address": "me1..."}` answers one record (the original
 * shape); `{"addresses": [...]}` up to {@link MAX_LOOKUPS} at once. Either
 * takes `"network": "testnet"` or `"mainnet"`.
 */
export async function lookupTool(body: Record<string, unknown>, networks: NetworkReads): Promise<Result<unknown>> {
  const picked = networks.pick(body["network"]);
  if (!picked.ok) return picked;
  const config = picked.value.config;
  const many = body["addresses"];
  if (many === undefined) return lookupMeId(config, body["address"]);
  if (!Array.isArray(many) || many.length === 0 || many.length > MAX_LOOKUPS) {
    return err(invalid("ADDRESSES_INVALID", `send "addresses" as a list of 1 to ${MAX_LOOKUPS} me1 addresses`));
  }
  const unique = [...new Set(many.map((value) => (typeof value === "string" ? value.trim() : value)))];
  const results = await Promise.all(unique.map(async (address) => ({ address, answer: await lookupMeId(config, address) })));
  // A read that failed is an error, never "not verified": an answer with one unread address would count it against the total.
  const unread = results.filter(({ answer }) => !answer.ok && answer.error.category !== "VALIDATION");
  if (unread.length > 0) {
    return err({
      category: "UPSTREAM",
      code: "MEID_READ_FAILED",
      message: `${unread.length} of ${unique.length} ME ID reads failed on ${config.network.name}; nothing was answered, try again`,
      retryable: true,
      details: { unread: unread.map(({ address }) => String(address)).join(",") },
    });
  }
  const verified = results.filter(({ answer }) => answer.ok && answer.value.verifiedHuman).length;
  return ok({
    network: config.network.chainId,
    sentence: `${verified} of ${unique.length} address${unique.length === 1 ? " is a verified human" : "es are verified humans"}.`,
    results: results.map(({ address, answer }) => (answer.ok ? answer.value : { address: String(address), error: { code: answer.error.code, message: answer.error.message } })),
    verifiedHumans: verified,
  });
}
