/**
 * `GET /api/indexer/<testnet|mainnet>/<path>`: the allowlisted indexer reads,
 * and `POST /api/indexer/<testnet|mainnet>/rounds/<id>/tree`: publishing a
 * Merkle round's tree (see `src/proxy/indexer.ts`), to the indexer this
 * deployment names.
 */

import { indexerUrl } from "../../../../../src/config/contracts";
import { handleIndexer, handleIndexerPost, TREE_POSTS_PER_MINUTE } from "../../../../../src/proxy/indexer";
import { RateLimiter } from "../../../../../src/proxy/mainnet";

export const dynamic = "force-dynamic";

const limiter = new RateLimiter(240, 60_000);
const posts = new RateLimiter(TREE_POSTS_PER_MINUTE, 60_000);

type Params = { params: Promise<{ network: string; path: string[] }> };

const noSuchNetwork = (): Response => Response.json({ error: { code: "NO_SUCH_NETWORK", message: "testnet or mainnet" } }, { status: 404 });

export async function GET(request: Request, { params }: Params): Promise<Response> {
  const { network, path } = await params;
  if (network !== "testnet" && network !== "mainnet") return noSuchNetwork();
  return handleIndexer(request, path, {
    upstream: indexerUrl(network),
    fetch: (url, init) => fetch(url, { ...init, cache: "no-store" }),
    limiter,
    now: Date.now,
  });
}

export async function POST(request: Request, { params }: Params): Promise<Response> {
  const { network, path } = await params;
  if (network !== "testnet" && network !== "mainnet") return noSuchNetwork();
  return handleIndexerPost(request, path, {
    upstream: indexerUrl(network),
    fetch: (url, init) => fetch(url, { ...init, cache: "no-store" }),
    limiter: posts,
    now: Date.now,
  });
}
