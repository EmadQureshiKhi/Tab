/**
 * Reading a contract's state as it stood at one height: what it stores under a
 * key, and what it answers to a query. Apart from `indexing.ts`, so the client
 * can use it without reaching the generated contract types.
 */

import { fromUtf8, toUtf8 } from "@cosmjs/encoding";
import type { CometClient } from "@cosmjs/tendermint-rpc";
import { BinaryWriter } from "cosmjs-types/binary";
import { QueryRawContractStateResponse, QuerySmartContractStateResponse } from "cosmjs-types/cosmwasm/wasm/v1/query";
import { causeOf, isMeAddress, ok, type Result } from "@tabai/shared";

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

/** The code for a height the node no longer (or does not yet) hold state for. */
export const HEIGHT_UNAVAILABLE = "HEIGHT_UNAVAILABLE";

/** `QuerySmartContractStateRequest { string address = 1; bytes query_data = 2; }`. */
const smartRequest = (contract: string, query: unknown): Uint8Array =>
  new BinaryWriter().uint32(10).string(contract).uint32(18).bytes(toUtf8(JSON.stringify(query))).finish();

/**
 * A smart query against the state committed at `height` (the latest when
 * omitted). Never retried once the node has answered.
 */
export async function smartQueryAtHeight<T>(
  comet: CometClient,
  contract: string,
  query: unknown,
  height?: number,
  retry: RetryOptions = {},
): Promise<Result<T>> {
  if (!isMeAddress(contract)) return invalidInput(`${contract} is not a me1 contract address`);
  if (height !== undefined && (!Number.isSafeInteger(height) || height < 1)) return invalidInput(`height ${height} is not a block height`);
  let answer;
  try {
    answer = await withReadRetry(
      () =>
        comet.abciQuery({
          path: "/cosmwasm.wasm.v1.Query/SmartContractState",
          data: smartRequest(contract, query),
          ...(height === undefined ? {} : { height }),
        }),
      retry,
    );
  } catch (error) {
    return readFailed(`a query of ${contract}${height === undefined ? "" : ` at height ${height}`}`, error);
  }
  const code = answer.code ?? 0;
  if (code !== 0) {
    const log = answer.log ?? "";
    const details = { contract, code, ...(height === undefined ? {} : { height }) };
    const refusal = /^([\s\S]*?): query wasm contract failed/.exec(log);
    if (refusal !== null) {
      const contractMessage = (refusal[1] ?? "").trim();
      return chainFail("CHAIN", CHAIN_ERROR.contractError, `the contract refused the query: ${contractMessage}`, {
        details: { ...details, contractMessage: contractMessage.slice(0, 400) },
      });
    }
    if (/no such contract/.test(log)) return chainFail("NOT_FOUND", CHAIN_ERROR.contractNotFound, `there is no contract at ${contract}`, { details });
    if (/version does not exist|failed to load state at height|height .* (is not available|must be less than)|pruned/i.test(log)) {
      return chainFail("UPSTREAM", HEIGHT_UNAVAILABLE, `the node holds no state at height ${String(height)}: ${log.slice(0, 200)}`, { details });
    }
    return chainFail("UPSTREAM", CHAIN_ERROR.queryFailed, `the node could not run a query of ${contract}: ${log.slice(0, 300)}`, { details });
  }
  try {
    const data = QuerySmartContractStateResponse.decode(answer.value).data;
    return ok(JSON.parse(fromUtf8(data)) as T);
  } catch (error) {
    return chainFail("UPSTREAM", CHAIN_ERROR.malformedResponse, `the query answer of ${contract} is not JSON: ${causeOf(error).message}`);
  }
}
