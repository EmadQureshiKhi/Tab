/**
 * A QR code of a short address (ISO/IEC 18004): bytes, error correction level M,
 * versions 1 to 10, which is up to 213 bytes. Enough for a link to Tab, and small
 * enough that the button stays one file with nothing to install.
 */

/** Codewords of each version, 1 to 10: in all, of error correction in each block, and how many blocks. */
const VERSIONS: readonly (readonly [total: number, perBlock: number, blocks: number])[] = [
  [26, 10, 1],
  [44, 16, 1],
  [70, 26, 1],
  [100, 18, 2],
  [134, 24, 2],
  [172, 16, 4],
  [196, 18, 4],
  [242, 22, 4],
  [292, 22, 5],
  [346, 26, 5],
];
/** Centres of the alignment patterns, the first of which is always 6. */
const ALIGNMENT: readonly (readonly number[])[] = [[], [18], [22], [26], [30], [34], [22, 38], [24, 42], [26, 46], [28, 50]];

/** Products in GF(256) over x^8 + x^4 + x^3 + x^2 + 1. */
function times(a: number, b: number): number {
  let product = 0;
  for (let bit = 7; bit >= 0; bit -= 1) product = (product << 1) ^ ((product >> 7) * 0x11d) ^ (((b >> bit) & 1) * a);
  return product;
}

/** The error correction codewords of one block. */
function correction(data: readonly number[], count: number): number[] {
  const divisor = new Array<number>(count).fill(0);
  divisor[count - 1] = 1;
  let root = 1;
  for (let i = 0; i < count; i += 1) {
    for (let j = 0; j < count; j += 1) divisor[j] = times(divisor[j] ?? 0, root) ^ (divisor[j + 1] ?? 0);
    root = times(root, 2);
  }
  const rest = new Array<number>(count).fill(0);
  for (const byte of data) {
    const factor = byte ^ (rest.shift() ?? 0);
    rest.push(0);
    divisor.forEach((coefficient, i) => (rest[i] = (rest[i] ?? 0) ^ times(coefficient, factor)));
  }
  return rest;
}

/** The data and its error correction, block by block and then interleaved. */
function codewords(bytes: Uint8Array, version: number): number[] {
  const [total, perBlock, blocks] = VERSIONS[version - 1] ?? [0, 0, 1];
  const capacity = total - perBlock * blocks;
  const bits: number[] = [];
  const put = (value: number, length: number): void => {
    for (let i = length - 1; i >= 0; i -= 1) bits.push((value >> i) & 1);
  };
  put(4, 4);
  put(bytes.length, version < 10 ? 8 : 16);
  for (const byte of bytes) put(byte, 8);
  put(0, Math.min(4, capacity * 8 - bits.length));
  put(0, (8 - (bits.length % 8)) % 8);
  for (let pad = 0xec; bits.length < capacity * 8; pad ^= 0xec ^ 0x11) put(pad, 8);
  const data = Array.from({ length: capacity }, (_, i) => Number.parseInt(bits.slice(i * 8, i * 8 + 8).join(""), 2));

  // The last blocks take one codeword more when they do not divide evenly.
  const short = Math.floor(capacity / blocks);
  const shorter = blocks - (capacity % blocks);
  const parts: number[][] = [];
  for (let i = 0, from = 0; i < blocks; i += 1) {
    const length = short + (i < shorter ? 0 : 1);
    parts.push(data.slice(from, from + length));
    from += length;
  }
  const checks = parts.map((part) => correction(part, perBlock));
  const woven = (columns: number, rows: readonly (readonly number[])[]): number[] => Array.from({ length: columns }, (_, i) => rows.flatMap((row) => row[i] ?? [])).flat();
  return [...woven(short + 1, parts), ...woven(perBlock, checks)];
}

const MASKS: readonly ((x: number, y: number) => boolean)[] = [
  (x, y) => (x + y) % 2 === 0,
  (_, y) => y % 2 === 0,
  (x) => x % 3 === 0,
  (x, y) => (x + y) % 3 === 0,
  (x, y) => (Math.floor(x / 3) + Math.floor(y / 2)) % 2 === 0,
  (x, y) => ((x * y) % 2) + ((x * y) % 3) === 0,
  (x, y) => (((x * y) % 2) + ((x * y) % 3)) % 2 === 0,
  (x, y) => (((x + y) % 2) + ((x * y) % 3)) % 2 === 0,
];

/** How hard a code is to read, by the standard's four rules. */
function penalty(dark: readonly (readonly boolean[])[]): number {
  const size = dark.length;
  let score = 0;
  let count = 0;
  for (const across of [true, false]) {
    for (let a = 0; a < size; a += 1) {
      const line = Array.from({ length: size }, (_, b) => (across ? dark[a]?.[b] : dark[b]?.[a]) === true);
      for (let b = 0, run = 1; b < size; b += 1) {
        run = b > 0 && line[b] === line[b - 1] ? run + 1 : 1;
        if (run === 5) score += 3;
        else if (run > 5) score += 1;
      }
      const text = line.map((on) => (on ? "1" : "0")).join("");
      for (const finder of ["10111010000", "00001011101"]) for (let at = text.indexOf(finder); at !== -1; at = text.indexOf(finder, at + 1)) score += 40;
      if (across) count += line.filter(Boolean).length;
    }
  }
  for (let y = 1; y < size; y += 1) {
    for (let x = 1; x < size; x += 1) {
      const colour = dark[y]?.[x];
      if (colour === dark[y - 1]?.[x] && colour === dark[y]?.[x - 1] && colour === dark[y - 1]?.[x - 1]) score += 3;
    }
  }
  return score + Math.floor(Math.abs((count * 20) / (size * size) - 10)) * 10;
}

/** The code of a text, row by row and `true` for dark, without the light border it needs; undefined for one that is too long. */
export function qrCode(text: string): readonly (readonly boolean[])[] | undefined {
  const bytes = new TextEncoder().encode(text);
  const version = VERSIONS.findIndex(([total, perBlock, blocks], i) => bytes.length <= total - perBlock * blocks - (i + 1 < 10 ? 2 : 3)) + 1;
  if (version === 0) return undefined;

  const size = 17 + version * 4;
  const dark = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  /** Where a pattern is, so that no data goes there. */
  const taken = Array.from({ length: size }, () => new Array<boolean>(size).fill(false));
  const set = (x: number, y: number, on: boolean): void => {
    const [row, used] = [dark[y], taken[y]];
    if (row === undefined || used === undefined || x < 0 || x >= size) return;
    row[x] = on;
    used[x] = true;
  };

  for (let i = 0; i < size; i += 1) {
    set(6, i, i % 2 === 0);
    set(i, 6, i % 2 === 0);
  }
  for (const [cx, cy] of [[3, 3], [size - 4, 3], [3, size - 4]] as const) {
    for (let y = -4; y <= 4; y += 1) {
      for (let x = -4; x <= 4; x += 1) {
        const ring = Math.max(Math.abs(x), Math.abs(y));
        set(cx + x, cy + y, ring !== 2 && ring !== 4);
      }
    }
  }
  const centres = [6, ...(ALIGNMENT[version - 1] ?? [])];
  const last = centres.length - 1;
  if (last > 0) {
    centres.forEach((cy, i) => {
      centres.forEach((cx, j) => {
        // The three corners are the finders'.
        if ((i === 0 && j === 0) || (i === 0 && j === last) || (i === last && j === 0)) return;
        for (let y = -2; y <= 2; y += 1) for (let x = -2; x <= 2; x += 1) set(cx + x, cy + y, Math.max(Math.abs(x), Math.abs(y)) !== 1);
      });
    });
  }
  const format = (mask: number): void => {
    // Level M is 0 in the two bits before the mask.
    let rest = mask;
    for (let i = 0; i < 10; i += 1) rest = (rest << 1) ^ ((rest >> 9) * 0x537);
    const bits = ((mask << 10) | rest) ^ 0x5412;
    const on = (i: number): boolean => ((bits >> i) & 1) === 1;
    for (let i = 0; i < 15; i += 1) {
      const beside = i < 6 ? i : i < 8 ? i + 1 : undefined;
      if (beside !== undefined) set(8, beside, on(i));
      else if (i === 8) set(7, 8, on(i));
      else set(14 - i, 8, on(i));
      if (i < 8) set(size - 1 - i, 8, on(i));
      else set(8, size - 15 + i, on(i));
    }
    set(8, size - 8, true);
  };
  format(0);
  if (version >= 7) {
    let rest = version;
    for (let i = 0; i < 12; i += 1) rest = (rest << 1) ^ ((rest >> 11) * 0x1f25);
    const bits = (version << 12) | rest;
    for (let i = 0; i < 18; i += 1) {
      const [a, b] = [size - 11 + (i % 3), Math.floor(i / 3)];
      set(a, b, ((bits >> i) & 1) === 1);
      set(b, a, ((bits >> i) & 1) === 1);
    }
  }

  // Two columns at a time from the right, up and then down, passing over the timing column.
  const bits = codewords(bytes, version).flatMap((word) => Array.from({ length: 8 }, (_, i) => ((word >> (7 - i)) & 1) === 1));
  let next = 0;
  for (let right = size - 1, up = true; right >= 1; right -= 2, up = !up) {
    if (right === 6) right = 5;
    for (let i = 0; i < size; i += 1) {
      const y = up ? size - 1 - i : i;
      for (const x of [right, right - 1]) {
        const row = dark[y];
        if (row === undefined || taken[y]?.[x] === true) continue;
        row[x] = bits[next] ?? false;
        next += 1;
      }
    }
  }

  const flip = (mask: number): void => {
    dark.forEach((row, y) => row.forEach((on, x) => (taken[y]?.[x] === true ? undefined : (row[x] = on !== (MASKS[mask]?.(x, y) ?? false)))));
  };
  let best = 0;
  let least = Number.POSITIVE_INFINITY;
  for (let mask = 0; mask < MASKS.length; mask += 1) {
    flip(mask);
    format(mask);
    const score = penalty(dark);
    if (score < least) [best, least] = [mask, score];
    flip(mask);
  }
  flip(best);
  format(best);
  return dark;
}
