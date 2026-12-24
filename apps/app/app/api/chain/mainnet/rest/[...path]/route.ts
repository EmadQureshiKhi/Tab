/**
 * `GET /api/chain/mainnet/rest/<path>`: the allowlisted REST reads a browser
 * on HTTPS may make of ME Network mainnet (see `src/proxy/mainnet.ts`).
 */

export const dynamic = "force-dynamic";

export { mainnetProxy as GET } from "../../../../../../src/proxy/mainnet";
