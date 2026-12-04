/**
 * The tab-registry reads an Agent needs before it signs a claim: the unit price
 * of one tool in one denom, which the claim binds and the book compares
 * exactly against the registry at record time.
 */

import { isMeAddress, ok, type Result } from "@tabai/shared";

import type { MeChainClient } from "./client.js";
import { invalidInput } from "./errors.js";
import type { PriceResponse, QueryMsg } from "./generated/TabRegistryContract.types.js";

/** The registry's unit price for a tool in a denom, in base units, or `null` when it lists none. */
export async function registryPrice(
  chain: Pick<MeChainClient, "smartQuery">,
  registry: string,
  serviceId: string,
  tool: string,
  denom: string,
): Promise<Result<bigint | null>> {
  if (!isMeAddress(registry)) return invalidInput(`${registry} is not a me1 contract address`);
  const query: QueryMsg = { price: { service_id: serviceId, tool, denom } };
  const answer = await chain.smartQuery<PriceResponse>(registry, query);
  if (!answer.ok) return answer;
  const price = answer.value.unit_price;
  if (price === undefined || price === null) return ok(null);
  if (!/^[0-9]+$/.test(price)) return invalidInput(`the registry answered a unit price that is not a whole number: ${price}`);
  return ok(BigInt(price));
}
