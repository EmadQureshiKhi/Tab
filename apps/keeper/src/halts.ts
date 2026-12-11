/**
 * Halts: gaps between consecutive blocks longer than a threshold (ten minutes
 * by default), found from block times rather than this machine's clock, so a
 * keeper that was itself down during a halt still finds it.
 *
 * A range `[a, b]` whose block times differ by at most the threshold cannot
 * hold a longer gap, so a scan bisects only the ranges that could, and reads
 * a few hundred headers to cover a day of blocks. The first scan covers the
 * lookback (the longest settlement window); later scans cover the new blocks.
 *
 * The keeper skips a delinquency mark while `now < halt end + the delivery's
 * settlement window`: a person who could not settle while the chain was down
 * gets one full window after it resumes. Anyone else may still mark.
 */

import type { BlockStamp } from "@tabai/chain";
import type { Result } from "@tabai/shared";

export interface Halt {
  /** The last block before the gap. */
  readonly before: BlockStamp;
  /** The first block after it. */
  readonly after: BlockStamp;
  readonly gapSeconds: number;
}

export interface HaltOptions {
  readonly gapSeconds: number;
  readonly lookbackSeconds: number;
  /** A lower bound of the block time, so the first scan starts far enough back. Default 4 s (ME blocks take about 5). */
  readonly minBlockSeconds?: number;
}

export class HaltTracker {
  readonly #options: HaltOptions;
  readonly #times = new Map<number, number>();
  #halts: Halt[] = [];
  #scannedTo: number | null = null;
  /** Header reads made, for tests and the health output. */
  reads = 0;

  constructor(options: HaltOptions) {
    this.#options = options;
  }

  get halts(): readonly Halt[] {
    return this.#halts;
  }

  get scannedTo(): number | null {
    return this.#scannedTo;
  }

  /** Scans the blocks up to `head` not yet scanned. Fails without recording progress if a read fails. */
  async observe(head: BlockStamp, readTime: (height: number) => Promise<Result<number>>): Promise<Result<readonly Halt[]>> {
    this.#times.set(head.height, head.time);
    const time = async (height: number): Promise<number> => {
      const known = this.#times.get(height);
      if (known !== undefined) return known;
      this.reads += 1;
      const read = await readTime(height);
      if (!read.ok) throw new ScanFailed(read.error.message);
      this.#times.set(height, read.value);
      return read.value;
    };
    const span = Math.ceil(this.#options.lookbackSeconds / (this.#options.minBlockSeconds ?? 4));
    const from = this.#scannedTo ?? Math.max(1, head.height - span);
    if (head.height <= from) {
      this.#scannedTo = Math.max(this.#scannedTo ?? 0, head.height);
      return { ok: true, value: this.#halts };
    }
    const found: Halt[] = [];
    try {
      // Iterative bisection over ranges that could hide a long gap.
      const stack: [number, number][] = [[from, head.height]];
      while (stack.length > 0) {
        const [a, b] = stack.pop() as [number, number];
        if (b <= a) continue;
        const ta = await time(a);
        const tb = await time(b);
        if (tb - ta <= this.#options.gapSeconds) continue;
        if (b === a + 1) {
          found.push({ before: { height: a, time: ta }, after: { height: b, time: tb }, gapSeconds: tb - ta });
          continue;
        }
        const mid = Math.floor((a + b) / 2);
        stack.push([mid, b], [a, mid]);
      }
    } catch (error) {
      if (error instanceof ScanFailed) return { ok: false, error: { category: "UPSTREAM", code: "READ_FAILED", message: `block times could not be read: ${error.message}`, retryable: true } };
      throw error;
    }
    const horizon = head.time - this.#options.lookbackSeconds;
    this.#halts = [...this.#halts, ...found]
      .filter((halt) => halt.after.time >= horizon)
      .sort((left, right) => left.after.height - right.after.height);
    this.#scannedTo = head.height;
    // Keep only the times the next scan starts from.
    for (const height of [...this.#times.keys()]) if (height < head.height) this.#times.delete(height);
    return { ok: true, value: this.#halts };
  }

  /** Whether a mark of a delivery with this settlement window is skipped at `now`, and until when. */
  skipsMark(now: number, windowSeconds: number): { readonly skip: boolean; readonly until: number | null; readonly halt: Halt | null } {
    let latest: { until: number; halt: Halt } | null = null;
    for (const halt of this.#halts) {
      const until = halt.after.time + windowSeconds;
      if (now < until && (latest === null || until > latest.until)) latest = { until, halt };
    }
    return latest === null ? { skip: false, until: null, halt: null } : { skip: true, until: latest.until, halt: latest.halt };
  }
}

class ScanFailed extends Error {}
