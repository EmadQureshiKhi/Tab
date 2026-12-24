/**
 * Reading ME accounts, whatever key style they hold.
 *
 * An EVM-style ME account is a plain `/cosmos.auth.v1beta1.BaseAccount` whose
 * `pub_key` is `/ethermint.crypto.v1.ethsecp256k1.PubKey` (checked live on
 * testnet against an EVM-style account). cosmjs 0.38.1 does not know that
 * type URL and throws from `getAccount`, so every client in this
 * package reads accounts through {@link meAccountParser}.
 *
 * An account that has received funds but never signed has no public key yet,
 * so the key style of a signer always comes from the signer, never from the
 * account.
 */

import { encodeEd25519Pubkey, encodeEthSecp256k1Pubkey, encodeSecp256k1Pubkey, type Pubkey } from "@cosmjs/amino";
import { decodePubkey } from "@cosmjs/proto-signing";
import type { Account } from "@cosmjs/stargate";
import { BaseAccount, ModuleAccount } from "cosmjs-types/cosmos/auth/v1beta1/auth";
import {
  BaseVestingAccount,
  ContinuousVestingAccount,
  DelayedVestingAccount,
  PeriodicVestingAccount,
  PermanentLockedAccount,
} from "cosmjs-types/cosmos/vesting/v1beta1/vesting";
import { BinaryReader, BinaryWriter } from "cosmjs-types/binary";
import type { Any } from "cosmjs-types/google/protobuf/any";

import { isCompressedPubkey, PUBKEY_TYPE_URL, type MeKeyKind } from "./address.js";

/** The account type URL an EVM-style account would carry on an Ethermint chain; ME uses BaseAccount, but both are read. */
export const ETH_ACCOUNT_TYPE_URL = "/ethermint.types.v1.EthAccount";

/** `PubKey { bytes key = 1; }` under the type URL of `kind`, as a protobuf `Any`. */
export function pubkeyAny(kind: MeKeyKind, compressedPubkey: Uint8Array): Any {
  if (!isCompressedPubkey(compressedPubkey)) {
    throw new RangeError("a transaction public key must be 33 bytes, compressed secp256k1");
  }
  const value = new BinaryWriter().uint32(10).bytes(compressedPubkey).finish();
  return { typeUrl: PUBKEY_TYPE_URL[kind], value };
}

/** Reads field 1 (`bytes key`) of a `PubKey` message. */
function pubkeyBytes(value: Uint8Array): Uint8Array {
  const reader = new BinaryReader(value);
  let key: Uint8Array | undefined;
  while (reader.pos < reader.len) {
    const tag = reader.uint32();
    if (tag >>> 3 === 1 && (tag & 7) === 2) key = reader.bytes();
    else reader.skipType(tag & 7);
  }
  if (key === undefined) throw new Error("public key message has no key field");
  return key;
}

/** The amino form of an account's public key `Any`, including the EVM style. */
export function decodeAccountPubkey(any: Any | undefined): Pubkey | null {
  if (any === undefined || any.typeUrl === "") return null;
  switch (any.typeUrl) {
    case PUBKEY_TYPE_URL.secp256k1:
      return encodeSecp256k1Pubkey(pubkeyBytes(any.value));
    case PUBKEY_TYPE_URL.ethsecp256k1:
    case "/cosmos.evm.crypto.v1.ethsecp256k1.PubKey":
      return encodeEthSecp256k1Pubkey(pubkeyBytes(any.value));
    case "/cosmos.crypto.ed25519.PubKey":
      return encodeEd25519Pubkey(pubkeyBytes(any.value));
    default:
      return decodePubkey(any);
  }
}

function safeNumber(value: bigint, label: string): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new RangeError(`${label} ${value} is above 2^53 - 1`);
  return Number(value);
}

function fromBase(base: BaseAccount | undefined): Account {
  if (base === undefined) throw new Error("account carries no base account");
  return {
    address: base.address,
    pubkey: decodeAccountPubkey(base.pubKey),
    accountNumber: safeNumber(base.accountNumber, "account number"),
    sequence: safeNumber(base.sequence, "sequence"),
  };
}

/** `EthAccount { BaseAccount base_account = 1; string code_hash = 2; }`. */
function ethAccountBase(value: Uint8Array): BaseAccount {
  const reader = new BinaryReader(value);
  let base: BaseAccount | undefined;
  while (reader.pos < reader.len) {
    const tag = reader.uint32();
    if (tag >>> 3 === 1 && (tag & 7) === 2) base = BaseAccount.decode(reader.bytes());
    else reader.skipType(tag & 7);
  }
  if (base === undefined) throw new Error("EthAccount carries no base account");
  return base;
}

/**
 * The cosmjs `AccountParser` for ME: base, module, vesting and Ethermint
 * accounts, with standard, EVM-style and ed25519 public keys.
 */
export function meAccountParser(input: Any): Account {
  switch (input.typeUrl) {
    case "/cosmos.auth.v1beta1.BaseAccount":
      return fromBase(BaseAccount.decode(input.value));
    case "/cosmos.auth.v1beta1.ModuleAccount":
      return fromBase(ModuleAccount.decode(input.value).baseAccount);
    case ETH_ACCOUNT_TYPE_URL:
      return fromBase(ethAccountBase(input.value));
    case "/cosmos.vesting.v1beta1.BaseVestingAccount":
      return fromBase(BaseVestingAccount.decode(input.value).baseAccount);
    case "/cosmos.vesting.v1beta1.ContinuousVestingAccount":
      return fromBase(ContinuousVestingAccount.decode(input.value).baseVestingAccount?.baseAccount);
    case "/cosmos.vesting.v1beta1.DelayedVestingAccount":
      return fromBase(DelayedVestingAccount.decode(input.value).baseVestingAccount?.baseAccount);
    case "/cosmos.vesting.v1beta1.PeriodicVestingAccount":
      return fromBase(PeriodicVestingAccount.decode(input.value).baseVestingAccount?.baseAccount);
    case "/cosmos.vesting.v1beta1.PermanentLockedAccount":
      return fromBase(PermanentLockedAccount.decode(input.value).baseVestingAccount?.baseAccount);
    default:
      throw new Error(`account type ${input.typeUrl} is not one ME uses`);
  }
}

/** The key style an account's stored public key shows, or `undefined` before its first transaction. */
export function accountKeyKind(account: Pick<Account, "pubkey">): MeKeyKind | undefined {
  if (account.pubkey === null) return undefined;
  if (account.pubkey.type === "tendermint/PubKeySecp256k1") return "secp256k1";
  if (account.pubkey.type === "os/PubKeyEthSecp256k1") return "ethsecp256k1";
  return undefined;
}
