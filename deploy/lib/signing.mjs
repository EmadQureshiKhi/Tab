// What the launch scripts sign or hash off chain, byte for byte as the
// contracts check it (contracts/INTERFACES.md): an agent's consent to
// `add_agent`, metering claims, and the Merkle tree of a payout round. The
// golden vectors in contracts/packages/tab-types/golden/claims.json and
// contracts/packages/tab-merkle/golden/merkle.json hold these to the Rust.

import { Bip39, EnglishMnemonic, Ripemd160, Secp256k1, Slip10, Slip10Curve, sha256, stringToPath } from "@cosmjs/crypto";
import { fromHex, toAscii, toBase64, toBech32, toHex, toUtf8 } from "@cosmjs/encoding";
import { readMnemonic } from "./chain.mjs";

const join = (lines) => toUtf8(lines.join("\n"));

/** SHA-256 of the four consent lines an agent key signs for `add_agent`. */
export function consentDigest({ chainId, book, ownerDid }) {
  return sha256(join(["tab-on-me/add-agent/v1", chainId, book, ownerDid]));
}

/** SHA-256 of the eleven lines of a metering claim. */
export function claimDigest(c) {
  return sha256(
    join([
      "tab-on-me/claim/v1",
      c.chainId,
      c.book,
      c.serviceId,
      c.agent,
      c.denom,
      c.tool,
      String(c.units),
      String(c.unitPrice),
      String(c.issuedAt),
      String(c.nonce),
    ]),
  );
}

/** A 64-byte compact low-S secp256k1 signature (RFC 6979) over a 32-byte digest. */
export async function signDigest(digest, privkey) {
  const signature = await Secp256k1.createSignature(digest, privkey);
  return signature.toFixedLength().slice(0, 64);
}

/** `bech32(prefix, RIPEMD-160(SHA-256(compressed public key)))`. */
export function addressOf(pubkey, prefix = "me") {
  return toBech32(prefix, new Ripemd160().update(sha256(pubkey)).digest());
}

/**
 * The raw secp256k1 key of a mnemonic file at m/44'/118'/0'/0/0, for signing
 * digests (agent consent and claims). Never printed.
 */
export async function rawKeyFromFile(file) {
  const seed = await Bip39.mnemonicToSeed(new EnglishMnemonic(readMnemonic(file)));
  const { privkey } = Slip10.derivePath(Slip10Curve.Secp256k1, seed, stringToPath("m/44'/118'/0'/0/0"));
  const pubkey = Secp256k1.compressPubkey((await Secp256k1.makeKeypair(privkey)).pubkey);
  return { privkey, pubkey, address: addressOf(pubkey) };
}

// ---------------------------------------------------------------- Merkle rounds

const MERKLE_LEAF_DOMAIN = "tab-on-me/merkle-leaf/v1";
const MERKLE_EMPTY_DOMAIN = "tab-on-me/merkle-empty/v1";

function bigEndian(value, bytes) {
  const out = new Uint8Array(bytes);
  let rest = BigInt(value);
  for (let i = bytes - 1; i >= 0; i -= 1) {
    out[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  if (rest !== 0n) throw new Error(`${value} does not fit ${bytes} bytes`);
  return out;
}

const concat = (...parts) => {
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
};

/** SHA-256 of a note's UTF-8 bytes, as hex: a line's `note_hash`. */
export const noteHashHex = (note) => toHex(sha256(toUtf8(note)));

/** The 153-byte leaf preimage. */
export function merkleLeafBytes(roundId, splitVersion, index, line) {
  return concat(
    Uint8Array.of(0x00),
    toAscii(MERKLE_LEAF_DOMAIN),
    bigEndian(roundId, 8),
    bigEndian(splitVersion, 4),
    bigEndian(index, 4),
    bigEndian(line.amount, 16),
    sha256(toUtf8(line.address)),
    sha256(toUtf8(line.did)),
    fromHex(line.note_hash),
  );
}

export const merkleNode = (left, right) => sha256(concat(Uint8Array.of(0x01), left, right));
export const merkleEmpty = () => sha256(concat(Uint8Array.of(0x02), toAscii(MERKLE_EMPTY_DOMAIN)));

/**
 * The tree over `lines` for one round and split version: every level (odd
 * levels padded on the right with that level's empty subtree), the root, and
 * each leaf's proof (sibling hashes from the leaf up).
 */
export function merkleTree(roundId, splitVersion, lines) {
  if (lines.length < 1 || lines.length > 65_536) throw new Error("a tree has 1 to 65,536 lines");
  const addresses = new Set(lines.map((l) => l.address));
  const dids = new Set(lines.map((l) => l.did));
  if (addresses.size !== lines.length || dids.size !== lines.length) throw new Error("a tree lists each address and each DID once");
  const levels = [lines.map((line, i) => sha256(merkleLeafBytes(roundId, splitVersion, i, line)))];
  let empty = merkleEmpty();
  while (levels.at(-1).length > 1) {
    const level = [...levels.at(-1)];
    if (level.length % 2 === 1) level.push(empty);
    levels[levels.length - 1] = level;
    const next = [];
    for (let i = 0; i < level.length; i += 2) next.push(merkleNode(level[i], level[i + 1]));
    levels.push(next);
    empty = merkleNode(empty, empty);
  }
  const root = levels.at(-1)[0];
  const proofs = lines.map((_, index) => {
    const proof = [];
    let at = index;
    for (let k = 0; k < levels.length - 1; k += 1) {
      proof.push(levels[k][at ^ 1]);
      at >>= 1;
    }
    return proof;
  });
  const total = lines.reduce((sum, l) => sum + BigInt(l.amount), 0n);
  return { root, proofs, total, leaves: levels[0].slice(0, lines.length) };
}

/** SHA-256 of the tree split lines approvers approve. */
export function treeSplitHash({ roundId, splitVersion, rootHex, lineCount, total }) {
  return sha256(join(["tab-on-me/merkle-split/v1", String(roundId), String(splitVersion), rootHex, String(lineCount), String(total)]));
}

export { toBase64, toHex };
