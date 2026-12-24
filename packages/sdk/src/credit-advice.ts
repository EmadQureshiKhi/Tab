/**
 * What to do about a call the person's credit does not reach. Settling is the
 * answer only when something is owed: a new customer owes nothing and has no
 * credit yet, because credit rests on the Bonds of the services their agents
 * have authorised.
 */

const RESTS_ON_BONDS = "credit is at most the Bonds of the services the person's agents have authorised, so it rises when an agent authorises a service that has posted one, or when this service posts one";

/**
 * One clause, to follow the figures. `open` is what the person owes, or what
 * they owe this service when that is all that is known; `limit` is their whole
 * credit limit, when it is known.
 */
export function creditAdvice({ open, limit, price }: { readonly open: bigint; readonly limit?: bigint; readonly price?: bigint }): string {
  if (limit === 0n) return `their credit limit is 0: ${RESTS_ON_BONDS}`;
  if (limit !== undefined && price !== undefined && price > limit) return `settling does not help, since the call costs more than their whole limit of ${limit}`;
  if (open > 0n || limit !== undefined) return "settle what is open, then call again";
  return `nothing is open on this tab, so settling it does not help: ${RESTS_ON_BONDS}`;
}
