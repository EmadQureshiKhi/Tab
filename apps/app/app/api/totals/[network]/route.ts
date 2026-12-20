/**
 * `GET /api/totals/<testnet|mainnet>`: what Tab has done on a network so far,
 * added up on this server from the indexer's public lists (`src/totals.ts`).
 * Totals only: no address and no ME ID is in the answer.
 */

import { indexerUrl } from "../../../../src/config/contracts";
import { readTotals } from "../../../../src/totals";

export const dynamic = "force-dynamic";

export async function GET(_request: Request, { params }: { params: Promise<{ network: string }> }): Promise<Response> {
  const { network } = await params;
  if (network !== "testnet" && network !== "mainnet") return Response.json({ error: { code: "NO_SUCH_NETWORK", message: "testnet or mainnet" } }, { status: 404 });
  const base = indexerUrl(network);
  const totals = base === undefined ? undefined : await readTotals(base, (url) => fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8_000), cache: "no-store" }));
  return totals === undefined
    ? Response.json({ totals: null }, { headers: { "cache-control": "no-store" } })
    : Response.json({ totals }, { headers: { "cache-control": "public, max-age=0, s-maxage=60" } });
}
