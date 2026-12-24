/**
 * The parts of a transaction that need no signing library: its raw bytes, its
 * hash, and the coins sent with a message.
 */

import { sha256 } from "@noble/hashes/sha2.js";
import { toHex } from "@cosmjs/encoding";
import { ok, type Result } from "@tabai/shared";
import { BinaryWriter } from "cosmjs-types/binary";

import { invalidInput } from "../errors.js";

/** A coin as messages carry it: a denom and a decimal amount of base units. */
export interface CoinInput {
  readonly denom: string;
  readonly amount: string | bigint;
}

/** Serialises `TxRaw { bytes body_bytes = 1; bytes auth_info_bytes = 2; repeated bytes signatures = 3; }`. */
export function txRawBytes(bodyBytes: Uint8Array, authInfoBytes: Uint8Array, signatures: readonly Uint8Array[]): Uint8Array {
  const writer = new BinaryWriter().uint32(10).bytes(bodyBytes).uint32(18).bytes(authInfoBytes);
  for (const signature of signatures) writer.uint32(26).bytes(signature);
  return writer.finish();
}

/** The transaction hash CometBFT uses: SHA-256 of the transaction bytes, upper-case hex. */
export const txHashOf = (txBytes: Uint8Array): string => toHex(sha256(txBytes)).toUpperCase();

/** Checks and sorts coins for a message: positive whole amounts, one entry per denom. */
export function normaliseFunds(funds: readonly CoinInput[] | undefined): Result<{ denom: string; amount: string }[]> {
  const out: { denom: string; amount: string }[] = [];
  for (const coin of funds ?? []) {
    const amount = typeof coin.amount === "bigint" ? coin.amount.toString(10) : coin.amount;
    if (!/^[1-9][0-9]*$/.test(amount)) return invalidInput(`a coin amount must be a positive whole number of base units, got ${amount}`);
    if (!/^[a-zA-Z][a-zA-Z0-9/:._-]{2,127}$/.test(coin.denom)) return invalidInput(`${coin.denom} is not a bank denom`);
    if (out.some((existing) => existing.denom === coin.denom)) return invalidInput(`funds name ${coin.denom} twice`);
    out.push({ denom: coin.denom, amount });
  }
  out.sort((a, b) => (a.denom < b.denom ? -1 : a.denom > b.denom ? 1 : 0));
  return ok(out);
}
