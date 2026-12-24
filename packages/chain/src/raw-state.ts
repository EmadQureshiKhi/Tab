/**
 * Reading what a contract stores under one key. Apart from `indexing.ts`,
 * so the client can use it without reaching the generated contract types.
 */

import type { CometClient } from "@cosmjs/tendermint-rpc";
import { BinaryWriter } from "cosmjs-types/binary";
import { QueryRawContractStateResponse } from "cosmjs-types/cosmwasm/wasm/v1/query";
import { isMeAddress, ok, type Result } from "@tabai/shared";

import { CHAIN_ERROR, chainFail, invalidInput, readFailed } from "./errors.js";
import { withReadRetry, type RetryOptions } from "./retry.js";

/**
 * A raw state read of `key` from `contract` at `height` (the latest when
 * omitted), shaped as `MeChainClient.rawQuery` so `contractVersion` can read a
 * contract's cw2 record as it stood at that height.
 */
export function rawReaderAtHeight(comet: CometClient, height: number | undefined, retry: RetryOptions = {}): { rawQuery(contract: string, key: Uint8Array): Promise<Result<Uint8Array | null>> } {
  return {
    async rawQuery(contract, key) {
      if (!isMeAddress(contract)) return invalidInput(`${contract} is not a me1 contract address`);
      let answer;
      try {
        answer = await withReadRetry(
          () =>
            comet.abciQuery({
              path: "/cosmwasm.wasm.v1.Query/RawContractState",
              data: new BinaryWriter().uint32(10).string(contract).uint32(18).bytes(key).finish(),
              ...(height === undefined ? {} : { height }),
            }),
          retry,
        );
      } catch (error) {
        return readFailed(`a raw read of ${contract}`, error);
      }
      if ((answer.code ?? 0) !== 0) {
        return chainFail("UPSTREAM", CHAIN_ERROR.queryFailed, `the node could not read ${contract}: ${(answer.log ?? "").slice(0, 300)}`);
      }
      const data = QueryRawContractStateResponse.decode(answer.value).data;
      return ok(data.length === 0 ? null : data);
    },
  };
}
