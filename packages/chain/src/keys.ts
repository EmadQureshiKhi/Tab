/**
 * ME Network keys: both address styles, from one derivation path.
 *
 * Every ME wallet derives its key at `m/44'/118'/0'/0/<index>`. Older wallets
 * use the standard style: the address is RIPEMD-160 of SHA-256 of the 33-byte
 * compressed key, and transactions carry `/cosmos.crypto.secp256k1.PubKey`
 * signed over SHA-256 of the sign bytes. Newer wallets use the EVM style
 * (`ethsecp256k1`): the same curve and the same key, but the address is the
 * last 20 bytes of Keccak-256 of the uncompressed key, and transactions carry
 * `/ethermint.crypto.v1.ethsecp256k1.PubKey` signed over Keccak-256 of the sign
 * bytes. Both are 64-byte compact, low-S signatures.
 *
 * Agents, the operator, the keeper and the ops wallet use standard keys; the
 * contracts derive agent addresses the standard way. The EVM style is here so
 * the app can sign for people whose ME Pass made such a wallet, and so tests can
 * act as one.
 *
 * A {@link MeKey} never reveals its private key or mnemonic: it is held in a
 * private field and every serialisation (`JSON.stringify`, `util.inspect`,
 * template strings) shows only the kind and the address.
 */

import { Bip39, EnglishMnemonic, keccak256, ripemd160, Secp256k1, sha256, Slip10, Slip10Curve, stringToPath } from "@cosmjs/crypto";
import { toBech32 } from "@cosmjs/encoding";
import { encodeEthSecp256k1Signature, encodeSecp256k1Signature } from "@cosmjs/amino";
import { DirectSecp256k1HdWallet, makeSignBytes, type AccountData, type OfflineDirectSigner } from "@cosmjs/proto-signing";
import { ME_BECH32_PREFIX, ok, type Result } from "@tabai/shared";

import { invalidInput } from "./errors.js";

/** The two key styles ME accounts use. */
export type MeKeyKind = "secp256k1" | "ethsecp256k1";

/** The public key type URL a transaction must carry for each kind. */
export const PUBKEY_TYPE_URL = {
  secp256k1: "/cosmos.crypto.secp256k1.PubKey",
  ethsecp256k1: "/ethermint.crypto.v1.ethsecp256k1.PubKey",
} as const satisfies Record<MeKeyKind, string>;

/** The HD path every ME wallet uses, for one account index. */
export const meHdPath = (index = 0): string => `m/44'/118'/0'/0/${index}`;

/** Length of a compressed secp256k1 public key. */
export const COMPRESSED_PUBKEY_LENGTH = 33;

const inspectSymbol = Symbol.for("nodejs.util.inspect.custom");

/** Checks a 33-byte compressed secp256k1 key. */
export function isCompressedPubkey(pubkey: Uint8Array): boolean {
  return pubkey.length === COMPRESSED_PUBKEY_LENGTH && (pubkey[0] === 0x02 || pubkey[0] === 0x03);
}

/** The 20 address bytes of a compressed key, by kind. */
export function rawAddressOf(kind: MeKeyKind, compressedPubkey: Uint8Array): Uint8Array {
  if (kind === "secp256k1") return ripemd160(sha256(compressedPubkey));
  const uncompressed = Secp256k1.uncompressPubkey(compressedPubkey);
  return keccak256(uncompressed.slice(1)).slice(-20);
}

/** The `me1...` address of a compressed key, by kind. */
export function addressOf(kind: MeKeyKind, compressedPubkey: Uint8Array, prefix: string = ME_BECH32_PREFIX): Result<string> {
  if (!isCompressedPubkey(compressedPubkey)) {
    return invalidInput(`a public key must be ${COMPRESSED_PUBKEY_LENGTH} bytes, compressed secp256k1 (0x02 or 0x03 first)`);
  }
  return ok(toBech32(prefix, rawAddressOf(kind, compressedPubkey)));
}

/** The kind an account reports, from its `algo` (`eth_secp256k1` and `ethsecp256k1` both mean the EVM style). */
export function keyKindOfAccount(account: Pick<AccountData, "algo">): MeKeyKind | undefined {
  const algo = String(account.algo);
  if (algo === "secp256k1") return "secp256k1";
  if (algo === "eth_secp256k1" || algo === "ethsecp256k1") return "ethsecp256k1";
  return undefined;
}

/** A fresh BIP-39 mnemonic (24 words by default), from cosmjs's wallet generator. Never log it. */
export async function generateMnemonic(words: 12 | 15 | 18 | 21 | 24 = 24): Promise<string> {
  return (await DirectSecp256k1HdWallet.generate(words)).mnemonic;
}

/** Normalises and checks a mnemonic's words and checksum. The text of the error never includes the words. */
export function checkMnemonic(mnemonic: string): Result<string> {
  const words = mnemonic.trim().split(/\s+/);
  if (![12, 15, 18, 21, 24].includes(words.length)) return invalidInput("a mnemonic must have 12, 15, 18, 21 or 24 words");
  try {
    return ok(new EnglishMnemonic(words.join(" ").toLowerCase()).toString());
  } catch {
    return invalidInput("the mnemonic is not a valid BIP-39 English mnemonic (unknown word or bad checksum)");
  }
}

/** One key, of one kind, with its address. Holds the private key out of reach of serialisation. */
export class MeKey {
  readonly kind: MeKeyKind;
  readonly address: string;
  /** The 33-byte compressed public key. */
  readonly pubkey: Uint8Array;
  readonly #privkey: Uint8Array;

  private constructor(kind: MeKeyKind, privkey: Uint8Array, prefix: string) {
    const { pubkey } = Secp256k1.makeKeypair(privkey);
    this.kind = kind;
    this.#privkey = Uint8Array.from(privkey);
    this.pubkey = Secp256k1.compressPubkey(pubkey);
    this.address = toBech32(prefix, rawAddressOf(kind, this.pubkey));
  }

  /** The key at `m/44'/118'/0'/0/<index>` of a mnemonic. */
  static async fromMnemonic(
    mnemonic: string,
    options: { readonly kind?: MeKeyKind; readonly index?: number; readonly prefix?: string } = {},
  ): Promise<Result<MeKey>> {
    const checked = checkMnemonic(mnemonic);
    if (!checked.ok) return checked;
    const index = options.index ?? 0;
    if (!Number.isSafeInteger(index) || index < 0 || index >= 2 ** 31) {
      return invalidInput("the account index must be a whole number below 2^31");
    }
    const seed = await Bip39.mnemonicToSeed(new EnglishMnemonic(checked.value));
    const { privkey } = Slip10.derivePath(Slip10Curve.Secp256k1, seed, stringToPath(meHdPath(index)));
    return ok(new MeKey(options.kind ?? "secp256k1", privkey, options.prefix ?? ME_BECH32_PREFIX));
  }

  /** A key from its 32 raw bytes. */
  static fromPrivateKey(
    privkey: Uint8Array,
    options: { readonly kind?: MeKeyKind; readonly prefix?: string } = {},
  ): Result<MeKey> {
    if (privkey.length !== 32) return invalidInput("a private key must be 32 bytes");
    try {
      return ok(new MeKey(options.kind ?? "secp256k1", privkey, options.prefix ?? ME_BECH32_PREFIX));
    } catch {
      return invalidInput("the private key is not a valid secp256k1 scalar");
    }
  }

  /**
   * Signs a 32-byte digest: 64 bytes, `r` then `s`, low-S, RFC 6979.
   * Hashing is the caller's: SHA-256 for claims, Keccak-256 for EVM-style transactions.
   */
  signDigest(digest: Uint8Array): Uint8Array {
    if (digest.length !== 32) throw new RangeError("a digest must be 32 bytes");
    const signature = Secp256k1.createSignature(digest, this.#privkey);
    return Uint8Array.from([...signature.r(32), ...signature.s(32)]);
  }

  /** The digest a transaction's sign bytes are signed over: SHA-256 (standard) or Keccak-256 (EVM style). */
  signBytesDigest(signBytes: Uint8Array): Uint8Array {
    return this.kind === "secp256k1" ? sha256(signBytes) : keccak256(signBytes);
  }

  /**
   * A cosmjs direct signer over this key, signing the way its kind requires.
   * It holds no copy of the private key: it signs through this object.
   */
  offlineSigner(): OfflineDirectSigner {
    const algo = this.kind === "secp256k1" ? ("secp256k1" as const) : ("eth_secp256k1" as const);
    return {
      getAccounts: async () => [{ algo, address: this.address, pubkey: this.pubkey }],
      signDirect: async (signerAddress, signDoc) => {
        if (signerAddress !== this.address) throw new Error(`this signer holds ${this.address}, not ${signerAddress}`);
        const signature = this.signDigest(this.signBytesDigest(makeSignBytes(signDoc)));
        return {
          signed: signDoc,
          signature:
            this.kind === "secp256k1"
              ? encodeSecp256k1Signature(this.pubkey, signature)
              : encodeEthSecp256k1Signature(this.pubkey, signature),
        };
      },
    };
  }

  toJSON(): { kind: MeKeyKind; address: string } {
    return { kind: this.kind, address: this.address };
  }

  toString(): string {
    return `MeKey(${this.kind}, ${this.address})`;
  }

  [inspectSymbol](): string {
    return this.toString();
  }
}
