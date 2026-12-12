/**
 * `POST /api/ai/draft`: forwards a round's draft request to the AI service
 * with the server-held token, behind a per-client limit (see `src/proxy/ai.ts`).
 */

import { aiServiceUrl } from "../../../../src/config/contracts";
import { networkOptionFor } from "../../../../src/dashboard/network";
import { requestChainId } from "../../../_lib/context";
import { DRAFT_WINDOW_MS, DRAFTS_PER_WINDOW, forwardDraft } from "../../../../src/proxy/ai";
import { RateLimiter } from "../../../../src/proxy/mainnet";

export const dynamic = "force-dynamic";

/** Scheme, host and port only, as the AI service matches allowed origins exactly. */
function originOf(url: string | undefined): string | undefined {
  try {
    return url === undefined || url.trim() === "" ? undefined : new URL(url.trim()).origin;
  } catch {
    return undefined;
  }
}

const limiter = new RateLimiter(DRAFTS_PER_WINDOW, DRAFT_WINDOW_MS);

export async function POST(request: Request): Promise<Response> {
  // Read at request time (process.env.AI_API_TOKEN, process.env.NEXT_PUBLIC_APP_URL), never fixed into the build.
  const env: Readonly<Record<string, string | undefined>> = process.env;
  return forwardDraft(request, {
    // The service for the network the request is for (its cookie or ?network=).
    aiUrl: aiServiceUrl(networkOptionFor(requestChainId(request)).network),
    token: env["AI_API_TOKEN"],
    origin: originOf(env["NEXT_PUBLIC_APP_URL"]),
    limiter,
    now: Date.now,
    fetch: (url, init) => fetch(url, { ...init, cache: "no-store" }),
  });
}
