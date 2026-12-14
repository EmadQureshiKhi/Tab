# A second implementation of the Merkle payout-tree format, built from the
# description in contracts/INTERFACES.md with Python's hashlib and shaped
# differently from the Rust and TypeScript code: it pads the leaves to
# 2^depth with the padding hash instead of padding each odd level with that
# level's empty subtree, and encodes bech32 itself. Its vectors are checked by
# tests/independent.rs (tab-merkle) and packages/shared/test/merkle-independent.test.mjs.
# Integers are written as decimal strings so no JSON reader rounds them.
#
# Regenerate: python3 -I independent_vectors.py > independent_vectors.json
import hashlib, json

def H(b): return hashlib.sha256(b).digest()

def leaf_bytes(round_id, version, index, amount, address, did, note):
    out = b"\x00" + b"tab-on-me/merkle-leaf/v1"
    out += round_id.to_bytes(8, "big") + version.to_bytes(4, "big") + index.to_bytes(4, "big")
    out += amount.to_bytes(16, "big") + H(address.encode()) + H(did.encode()) + note
    assert len(out) == 153
    return out


CHARSET = "qpzry9x8gf2tvdw0s3jn54khce6mua7l"
def _poly(values):
    g = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3]
    chk = 1
    for v in values:
        b = chk >> 25
        chk = (chk & 0x1ffffff) << 5 ^ v
        for i in range(5):
            chk ^= g[i] if ((b >> i) & 1) else 0
    return chk
def _hrp(h): return [ord(x) >> 5 for x in h] + [0] + [ord(x) & 31 for x in h]
def _bits(data):
    acc = bits = 0; out = []
    for v in data:
        acc = (acc << 8) | v; bits += 8
        while bits >= 5:
            bits -= 5; out.append((acc >> bits) & 31)
    if bits: out.append((acc << (5 - bits)) & 31)
    return out
def bech32(hrp, data):
    d = _bits(data)
    pm = _poly(_hrp(hrp) + d + [0] * 6) ^ 1
    c = [(pm >> 5 * (5 - i)) & 31 for i in range(6)]
    return hrp + "1" + "".join(CHARSET[x] for x in d + c)

def node(l, r): return H(b"\x01" + l + r)
EMPTY = H(b"\x02" + b"tab-on-me/merkle-empty/v1")

def depth(n):
    d = 0
    while (1 << d) < n: d += 1
    return d

def root_padded(leaves):
    # Pad leaves to 2^depth with EMPTY, then hash pairwise (the "equals" form in the spec).
    d = depth(len(leaves))
    level = leaves + [EMPTY] * ((1 << d) - len(leaves))
    levels = [level]
    while len(level) > 1:
        level = [node(level[i], level[i + 1]) for i in range(0, len(level), 2)]
        levels.append(level)
    return level[0], levels

def proof(levels, index):
    out, pos = [], index
    for level in levels[:-1]:
        out.append(level[pos ^ 1]); pos //= 2
    return out

def split_hash(round_id, version, root, count, total):
    text = "\n".join(["tab-on-me/merkle-split/v1", str(round_id), str(version), root.hex(), str(count), str(total)])
    return H(text.encode())

ADDR20 = "me1g920yuxdmqtfxg4w8a0j9sgaazfryr2c4uqhkr"
ADDR32 = "me1329rllld5svzczp86yes3jkd7kzwd67yt2fceuzsl63wu6yws5lqqfv8me"
U64, U32, U128 = 2**64 - 1, 2**32 - 1, 2**128 - 1
DID128 = "€" * 42 + "ab"
assert len(DID128.encode()) == 128

leaves = [
    dict(name="max integers, multibyte DID", round_id=U64, split_version=U32, index=65535, amount=U128,
         address=ADDR20, did="日本-did-ü", note="ff" * 32),
    dict(name="smallest, 32-byte address, 128-byte DID", round_id=1, split_version=1, index=0, amount=1,
         address=ADDR32, did=DID128, note="00" * 32),
]
for l in leaves:
    b = leaf_bytes(l["round_id"], l["split_version"], l["index"], l["amount"], l["address"], l["did"], bytes.fromhex(l["note"]))
    l["bytes"] = b.hex(); l["hash"] = H(b).hex()
    for k in ("round_id", "split_version", "index", "amount"): l[k] = str(l[k])

trees = []
for count in [1, 2, 3, 5, 6, 7, 9, 17]:
    rid, ver = 42, 3
    lines = []
    for i in range(count):
        lines.append(dict(address=bech32("me", H(f"payee {i}".encode())[: (20 if i % 2 == 0 else 32)]), did=f"26121400{i:05d}",
                          amount=str(1000 + 7 * i), note=H(f"note {i}".encode()).hex()))
    hs = [H(leaf_bytes(rid, ver, i, int(x["amount"]), x["address"], x["did"], bytes.fromhex(x["note"]))) for i, x in enumerate(lines)]
    root, levels = root_padded(hs)
    total = sum(int(x["amount"]) for x in lines)
    trees.append(dict(count=str(count), round_id=str(rid), split_version=str(ver), lines=lines, root=root.hex(), total=str(total),
                      split_hash=split_hash(rid, ver, root, count, total).hex(),
                      last_proof=[p.hex() for p in proof(levels, count - 1)]))
print(json.dumps(dict(empty=EMPTY.hex(), leaves=leaves, trees=trees), indent=1, ensure_ascii=False))
