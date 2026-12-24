/**
 * Reading a person's ME ID: is there one behind this address, is it active, and
 * how far was the person verified.
 *
 * The chain answers for one address at a time, the main address the ME ID is
 * bound to. "No ME ID" is an answer (`null`); an outage or an answer that cannot
 * be read exactly is an error, because reading it as "no ME ID" would turn real
 * people away.
 */

import { CHAIN_ERROR, readMeId as readLookup, tierOf as tierOfId, type MeId, type MeIdTier } from "@tabai/chain/light";

import { fail, ok, type Result } from "./error.js";
import { resolveNetwork, type NetworkOptions } from "./network.js";

/** The ME ID bound to `address`, or `null` when there is none. */
export async function readMeId(address: string, options: NetworkOptions): Promise<Result<MeId | null>> {
  const config = resolveNetwork(options, ["restUrl"]);
  if (!config.ok) return config;
  const lookup = await readLookup(config.value, address);
  if (lookup.ok) return ok(lookup.value.found ? lookup.value.id : null);
  const { code, message } = lookup.error;
  if (code === CHAIN_ERROR.invalidInput) return fail("bad_input", `${JSON.stringify(address)} is not an ME address.`, "An ME address starts with me1.");
  if (code === CHAIN_ERROR.readFailed) return fail("node_unreachable", "ME Network did not answer the ME ID read.", "Check the connection and try again in a moment.", { raw: message });
  return fail("unknown_answer", "ME Network's answer about this ME ID could not be read.", "Try again in a moment. Do not treat this address as having no ME ID.", { raw: message });
}

/**
 * How far a person is verified: 0 for no one (no ME ID, an inactive one, or KYC
 * level 0), 1 for KYC level 1, 2 for KYC level 2 and above. The same rule the
 * `me-id` Rust crate applies in a contract.
 */
export const tierOf = (id: Pick<MeId, "active" | "kycLevel"> | null): MeIdTier => (id === null ? 0 : tierOfId(id));

export type { MeId, MeIdTier };
