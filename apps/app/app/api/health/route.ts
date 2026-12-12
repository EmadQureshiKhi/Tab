/**
 * `GET /api/health` - the app is up, and which network a request resolves to.
 *
 * It reads nothing upstream: this build has no chain reader or indexer client,
 * so the only honest answer is that the app itself is serving. `?network=testnet`
 * or `?network=mainnet` names a network, else the visitor's cookie, else the
 * deployment's default.
 */

import { requestContext } from "../../_lib/context";

export const dynamic = "force-dynamic";

export function GET(request: Request): Response {
  const context = requestContext(request);
  return Response.json(
    { status: "ok", chainId: context.chainId, network: context.network.network },
    { headers: { "cache-control": "no-store" } },
  );
}
