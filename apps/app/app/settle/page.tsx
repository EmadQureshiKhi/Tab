/**
 * `/settle?service=&denom=[&did=][&through=][&amount=][&chain=]` - settle one
 * tab. With `did`, anyone can settle that person's tab from a link, such as
 * the one an agent's MCP tool hands its person. Every parameter is checked in
 * `parseSettleLink`; the amount is never trusted.
 */

import { SettleScreen } from "../../components/app/screens/settle";
import { parseSettleLink } from "../../src/screens/settle-link";
import { firstParam, type SearchParams } from "../_lib/context";

export const metadata = { title: "Settle - Tab" };

export default async function SettlePage({ searchParams }: { searchParams: Promise<SearchParams> }) {
  const params = await searchParams;
  const link = parseSettleLink(Object.fromEntries(["did", "service", "denom", "through", "amount", "chain"].map((name) => [name, firstParam(params, name)])));
  return <SettleScreen link={link} />;
}
