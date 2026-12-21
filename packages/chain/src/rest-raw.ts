/**
 * Raw contract-store reads over REST, in the shape of `MeChainClient.rawQuery`,
 * for a host that reads the chain over REST only (the web app): with it,
 * `contractVersion(restRawReader(config), address)` reads a contract's cw2
 * record, which the explain sheets follow where a contract's rules differ
 * between its live versions.
 *
 * The node answers `GET /cosmwasm/wasm/v1/contract/<address>/raw/<key>` with
 * `{ "data": <base64> }`, and `{ "data": null }` for a key the contract does
 * not store (checked live on testnet). Any other answer is an error, never
 * "nothing stored".
 */

import { fromBase64, toBase64 } from "@cosmjs/encoding";
import { isMeAddress, ok, type Result } from "@tabai/shared";

import type { MeChainClient } from "./client.js";
import { CHAIN_ERROR, chainFail, invalidInput, readFailed } from "./errors.js";
import type { MeChainConfig } from "./networks.js";
import { restGet } from "./rest.js";

/** `rawQuery` over the REST endpoint of `config`. */
export function restRawReader(config: MeChainConfig): Pick<MeChainClient, "rawQuery"> {
  return {
    async rawQuery(contractAddress: string, key: Uint8Array): Promise<Result<Uint8Array | null>> {
      if (!isMeAddress(contractAddress)) return invalidInput(`${contractAddress} is not a me1 contract address`);
      const path = `/cosmwasm/wasm/v1/contract/${contractAddress}/raw/${encodeURIComponent(toBase64(key))}`;
      let answer;
      try {
        answer = await restGet(config, path);
      } catch (error) {
        return readFailed(`a raw read of ${contractAddress}`, error);
      }
      const body = answer.body as { data?: unknown } | null;
      if (answer.status === 200 && body !== null && typeof body === "object" && "data" in body) {
        if (body.data === null || body.data === "") return ok(null);
        if (typeof body.data === "string") {
          try {
            return ok(fromBase64(body.data));
          } catch {
            // Reported below.
          }
        }
      }
      return chainFail("UPSTREAM", CHAIN_ERROR.readFailed, `a raw read of ${contractAddress} answered HTTP ${answer.status} in an unexpected shape`, { retryable: answer.status >= 500 });
    },
  };
}
