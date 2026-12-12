/**
 * `GET /api/services/<testnet|mainnet>`: what each service says about itself
 * (name, description, tools), read by this app's server from the service
 * directory this deployment names (`NEXT_PUBLIC_SERVICE_DIRECTORY_<NETWORK>`,
 * a gateway's `/services`). Unset or unreadable, the answer is an empty list:
 * the services screens then show only what the chain says.
 */

import { directoryUrl, parseDirectory } from "../../../../src/screens/service-directory";

export const dynamic = "force-dynamic";

export async function GET(_request: Request, { params }: { params: Promise<{ network: string }> }): Promise<Response> {
  const { network } = await params;
  if (network !== "testnet" && network !== "mainnet") return Response.json({ error: { code: "NO_SUCH_NETWORK", message: "testnet or mainnet" } }, { status: 404 });
  const url = directoryUrl(network);
  if (url === undefined) return Response.json({ configured: false, services: [] }, { headers: { "cache-control": "no-store" } });
  try {
    const response = await fetch(url, { headers: { accept: "application/json" }, signal: AbortSignal.timeout(8_000), cache: "no-store" });
    if (!response.ok) return Response.json({ configured: true, readable: false, services: [] }, { headers: { "cache-control": "no-store" } });
    const services = parseDirectory(await response.json());
    return Response.json({ configured: true, readable: true, services }, { headers: { "cache-control": "public, max-age=0, s-maxage=60" } });
  } catch {
    return Response.json({ configured: true, readable: false, services: [] }, { headers: { "cache-control": "no-store" } });
  }
}
