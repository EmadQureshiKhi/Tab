/**
 * `GET /api/chain/mainnet/rest/<path>`: the allowlisted REST reads a browser
 * on HTTPS may make of ME Network mainnet (see `src/proxy/mainnet.ts`).
 */

import { handleRest } from "../../../../../../src/proxy/mainnet";
import { productionProxyDeps } from "../../../../../../src/proxy/deps";

export const dynamic = "force-dynamic";

export async function GET(request: Request, { params }: { params: Promise<{ path: string[] }> }): Promise<Response> {
  const { path } = await params;
  return handleRest(request, path, productionProxyDeps());
}
