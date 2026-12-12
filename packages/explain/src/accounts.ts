/**
 * Addresses Tab must never pay, and addresses derived from keys.
 *
 * ME Network's bank refuses to pay its 23 module accounts (me-hub v2.0.20
 * `MaccPerms`, `gov` included); a send or `multi_send` output to one fails the
 * whole transaction. A module account's address is the first 20 bytes of
 * SHA-256 of its name. This mirrors `tab_types::accounts`.
 */

import { fromBech32, ME_BECH32_PREFIX, toBech32 } from "@tabai/shared";

import { hash160, sha256Bytes, toHex } from "./bytes.js";

/** The module accounts of me-hub v2.0.20, all blocked by the bank. */
export const BLOCKED_MODULE_ACCOUNTS = [
  "bonded_stake_tokens_pool",
  "bonded_tokens_pool",
  "bridge_fee_pool",
  "bsc",
  "distribution",
  "evm",
  "evm_vfc_deployer",
  "fee_collector",
  "fixed_deposit_principal_pool",
  "gov",
  "megroup",
  "mint",
  "nft",
  "not_bonded_stake_tokens_pool",
  "not_bonded_tokens_pool",
  "rollapp",
  "sequencer",
  "slashing",
  "stake_tokens_pool",
  "transfer",
  "treasury_pool",
  "tron",
  "wasm",
] as const;

export type ModuleAccountName = (typeof BLOCKED_MODULE_ACCOUNTS)[number];

/** The `me1` address of a module account. */
export const moduleAccountAddress = (name: string): string =>
  toBech32(ME_BECH32_PREFIX, sha256Bytes(name).slice(0, 20));

const BLOCKED_BY_BYTES = new Map<string, ModuleAccountName>(
  BLOCKED_MODULE_ACCOUNTS.map((name) => [toHex(sha256Bytes(name).slice(0, 20)), name]),
);

/**
 * The module account `address` belongs to, or `undefined`. Compares account
 * bytes, so the case of the address does not matter; an address that does not
 * decode is not a module account here (validate it separately).
 */
export function blockedModuleAccount(address: string): ModuleAccountName | undefined {
  const parts = fromBech32(address);
  return parts === undefined ? undefined : BLOCKED_BY_BYTES.get(toHex(parts.bytes));
}

/** The `me1` address of a 33-byte compressed secp256k1 key: bech32 of RIPEMD-160(SHA-256(key)). */
export const keyAddress = (publicKey: Uint8Array): string => toBech32(ME_BECH32_PREFIX, hash160(publicKey));
