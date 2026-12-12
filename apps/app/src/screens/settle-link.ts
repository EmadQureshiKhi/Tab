/**
 * The settle link an agent hands its person:
 * `/settle?did=&service=&denom=&through=&amount=&chain=`.
 *
 * Every parameter is checked before anything is read. The link's `amount` is
 * only what the agent saw: the screen recomputes `due` from chain and pays
 * that, and says so when the two differ. A link for the other network is not
 * followed silently: the screen names the network it is for.
 */

import { isDenom, isMeChainId, isServiceId, type MeChainId } from "@tabai/shared";

export interface SettleLink {
  readonly did: string | undefined;
  readonly service: string | undefined;
  readonly denom: string | undefined;
  readonly through: number | undefined;
  /** What the link said was due, in base units; never paid as such. */
  readonly amount: string | undefined;
  readonly chain: MeChainId | undefined;
  /** Each parameter that was present but invalid, in words. */
  readonly problems: readonly string[];
}

type Params = Readonly<Record<string, string | undefined>>;

export function parseSettleLink(params: Params): SettleLink {
  const problems: string[] = [];
  const take = <T>(name: string, raw: string | undefined, valid: (value: string) => boolean, read: (value: string) => T, words: string): T | undefined => {
    if (raw === undefined || raw.trim() === "") return undefined;
    const value = raw.trim();
    if (!valid(value)) {
      problems.push(`${name}: ${words}`);
      return undefined;
    }
    return read(value);
  };
  const id = (value: string) => value;
  return {
    did: take("did", params["did"], (v) => /^[0-9]{1,30}$/.test(v), id, "an ME ID is a number"),
    service: take("service", params["service"], isServiceId, id, "not a service id"),
    denom: take("denom", params["denom"], (v) => isDenom(v), id, "not a currency"),
    through: take("through", params["through"], (v) => /^[0-9]{1,15}$/.test(v) && Number(v) > 0, Number, "not a delivery number"),
    amount: take("amount", params["amount"], (v) => /^(0|[1-9][0-9]{0,38})$/.test(v), id, "not a whole number of base units"),
    chain: take("chain", params["chain"], isMeChainId, (v) => v as MeChainId, "not an ME Network chain id"),
    problems,
  };
}
