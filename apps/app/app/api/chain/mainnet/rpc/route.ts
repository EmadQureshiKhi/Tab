/**
 * `POST /api/chain/mainnet/rpc`: one allowlisted JSON-RPC call to ME Network
 * mainnet per request (see `src/proxy/mainnet.ts`).
 */

import { handleRpc } from "../../../../../src/proxy/mainnet";
import { productionProxyDeps } from "../../../../../src/proxy/deps";

export const dynamic = "force-dynamic";

export async function POST(request: Request): Promise<Response> {
  return handleRpc(request, productionProxyDeps());
}
