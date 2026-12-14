/**
 * Seeded randomness. Every draw comes from one SplitMix64 stream, so a run is
 * the same on any machine for the same seed; nothing reads the clock.
 */

const MASK = (1n << 64n) - 1n;

/** SplitMix64 over bigint, with wrapping u64 arithmetic (the same stream as the Rust tests). */
export class SplitMix64 {
  private state: bigint;

  constructor(seed: bigint) {
    this.state = seed & MASK;
  }

  next(): bigint {
    this.state = (this.state + 0x9e3779b97f4a7c15n) & MASK;
    let z = this.state;
    z = ((z ^ (z >> 30n)) * 0xbf58476d1ce4e5b9n) & MASK;
    z = ((z ^ (z >> 27n)) * 0x94d049bb133111ebn) & MASK;
    return z ^ (z >> 31n);
  }

  /** `next() % n`; `n` must be above zero. */
  below(n: bigint): bigint {
    return this.next() % n;
  }

  /** True with probability `percent` / 100. */
  chance(percent: bigint): boolean {
    return this.below(100n) < percent;
  }
}

/**
 * Behaviour draws for the simulation: sfc32, a fast 32-bit generator, seeded
 * from SplitMix64. Deterministic for a seed on any machine.
 */
export class Rng {
  private a: number;
  private b: number;
  private c: number;
  private d: number;

  constructor(seed: number | bigint) {
    const mix = new SplitMix64(BigInt(seed));
    const word = () => Number(mix.next() & 0xffffffffn);
    this.a = word();
    this.b = word();
    this.c = word();
    this.d = word();
    for (let i = 0; i < 12; i += 1) this.next32();
  }

  private next32(): number {
    const t = (((this.a + this.b) | 0) + this.d) | 0;
    this.d = (this.d + 1) | 0;
    this.a = this.b ^ (this.b >>> 9);
    this.b = (this.c + (this.c << 3)) | 0;
    this.c = (this.c << 21) | (this.c >>> 11);
    this.c = (this.c + t) | 0;
    return t >>> 0;
  }

  /** Uniform in [0, 1). */
  uniform(): number {
    return this.next32() / 4_294_967_296;
  }

  /** True with probability `p`. */
  chance(p: number): boolean {
    return this.uniform() < p;
  }

  /** Uniform integer in [lo, hi]. */
  int(lo: number, hi: number): number {
    return lo + Math.floor(this.uniform() * (hi - lo + 1));
  }

  /** Uniform in [lo, hi). */
  between(lo: number, hi: number): number {
    return lo + this.uniform() * (hi - lo);
  }

  /** A value from a weighted table of `[value, weight]` pairs. */
  pick<T>(table: readonly (readonly [T, number])[]): T {
    const total = table.reduce((sum, [, weight]) => sum + weight, 0);
    let target = this.uniform() * total;
    for (const [value, weight] of table) {
      if (target < weight) return value;
      target -= weight;
    }
    return (table[table.length - 1] as readonly [T, number])[0];
  }

  /** A whole number of events with mean `mean`: the integer part plus one more with the fractional chance. */
  count(mean: number): number {
    const whole = Math.floor(mean);
    return whole + (this.chance(mean - whole) ? 1 : 0);
  }

  /** A child stream, so adding draws in one part of the model never shifts another. */
  fork(label: number): Rng {
    return new Rng((BigInt(this.next32()) << 32n) | BigInt((this.next32() ^ Math.imul(label, 0x9e3779b1)) >>> 0));
  }
}
