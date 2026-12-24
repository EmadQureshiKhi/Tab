/**
 * `POST /api/chain/mainnet/rpc`: one allowlisted JSON-RPC call to ME Network
 * mainnet per request (see `src/proxy/mainnet.ts`).
 */

export const dynamic = "force-dynamic";

export { mainnetProxy as POST } from "../../../../../src/proxy/mainnet";
