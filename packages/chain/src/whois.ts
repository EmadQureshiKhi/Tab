/**
 * The ME ID lookup through a contract: the probe's `whois`, which runs the
 * contracts' own `me-id` crate, so it shows what a contract sees.
 */

import { isMeAddress, ok, type Result } from "@tabai/shared";

import type { MeChainClient } from "./client.js";
import { CHAIN_ERROR, chainFail, invalidInput } from "./errors.js";
import type { QueryMsg as TabProbeQueryMsg, WhoisResponse } from "./generated/TabProbeContract.types.js";
import type { MeIdLookup, MeIdTier } from "./me-id.js";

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
  if (tier !== 0 && tier !== 1 && tier !== 2) return chainFail("UPSTREAM", CHAIN_ERROR.meIdReadFailed, `the ME ID answer could not be read exactly: whois answered tier ${String(tier)}`);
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
