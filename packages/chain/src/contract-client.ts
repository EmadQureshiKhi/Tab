/**
 * The two client interfaces the generated contract clients in `generated/` are
 * written against.
 *
 * The generator emits its own helper module for these, built on another client
 * library; `scripts/codegen.mjs` drops that module and points the generated
 * imports here instead, so the clients run over this package's own transaction
 * pipeline (`MeSigningClient`) and over any cosmjs `CosmWasmClient` for reads.
 *
 * `execute` is expected to throw on failure, as cosmjs clients do; the
 * pipeline's own entry points return a `Result` instead.
 */

import type { Coin, StdFee } from "@cosmjs/amino";

export type { Coin, StdFee };

/** Reads: a smart query, answered as parsed JSON. */
export interface ICosmWasmClient {
  // The generated query clients declare their own response types over this `any`.
  queryContractSmart(contractAddress: string, query: unknown): Promise<any>;
}

/** Writes: one `MsgExecuteContract` per call. */
export interface ISigningCosmWasmClient extends ICosmWasmClient {
  execute(
    sender: string,
    contractAddress: string,
    msg: unknown,
    fee?: number | StdFee | "auto",
    memo?: string,
    funds?: readonly Coin[],
  ): Promise<any>;
}
