/**
 * Agreement with the contracts' credit limit on random inputs.
 *
 * The simulator computes every limit with `creditLimit` from `@tabai/chain`,
 * the bigint port of the `tab-limit` crate. This module draws the same random
 * cases as `contracts/packages/tab-limit/tests/random.rs`, in the same order
 * from the same SplitMix64 stream, and answers them in TypeScript; the crate's
 * answers for the tracked seed live in `golden/random.json`, and `agree`
 * (see `main.ts`) runs cargo for any other seed.
 */

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { creditLimit, type BondEntry, type LimitParams, type SettlementRecord } from "@tabai/chain";

import { SplitMix64 } from "./rng.js";

const EVALUATED_AT = 1_800_000_000n;

export interface RandomCase {
  readonly history: SettlementRecord[];
  readonly bonds: BondEntry[];
  readonly params: LimitParams;
}

const denom = (rng: SplitMix64): string => (rng.chance(95n) ? "umec" : "uusdt");

function amount(rng: SplitMix64): bigint {
  switch (rng.below(4n)) {
    case 0n:
      return rng.below(10n);
    case 1n:
      return rng.below(1_000_000n);
    case 2n:
      return rng.below(10_000_000_000n);
    default:
      return rng.below(1_000_000_000_000_000_000n);
  }
}

/** One case, drawn in exactly the order of `case` in `random.rs`. */
export function drawCase(rng: SplitMix64): RandomCase {
  const rampDraw = rng.below(20n);
  const rampSecs = rampDraw <= 13n ? 2_592_000n : rampDraw <= 17n ? 1_800n : rampDraw === 18n ? 30n * (1n + rng.below(10_000n)) : 31n;
  const baselineDraw = rng.below(4n);
  const baseline =
    baselineDraw === 0n
      ? rng.below(1_000n)
      : baselineDraw === 1n
        ? 100_000n + rng.below(10_000_000n)
        : baselineDraw === 2n
          ? 10_000_000n + rng.below(1_000_000_000n)
          : rng.below(1_000_000_000_000_000n);
  const ceiling = baseline + amount(rng);
  const growthFactorBps = rng.chance(3n) ? 10_001n + rng.below(1_000n) : rng.below(10_001n);
  const minCounterpartyContribution = rng.chance(50n) ? baseline / 10n : rng.below(baseline + 1n);
  const services = 1n + rng.below(40n);
  const recordDraw = rng.below(100n);
  const records = recordDraw <= 1n ? 513n : recordDraw <= 6n ? 500n + rng.below(13n) : rng.below(80n);
  const window = rampSecs * 2n;
  const history: SettlementRecord[] = [];
  for (let i = 0n; i < records; i += 1n) {
    const serviceId = `s${rng.below(services)}`;
    const recordDenom = denom(rng);
    const recordAmount = amount(rng);
    const settledAt = rng.chance(3n) ? EVALUATED_AT + rng.below(1_000n) : EVALUATED_AT - rng.below(window);
    const firstDraw = rng.below(20n);
    const firstDeliveryAt = firstDraw === 0n ? 0n : firstDraw === 1n ? settledAt : settledAt - 1n - rng.below(100_000n);
    const curated = rng.chance(90n);
    const bonded = rng.chance(90n);
    const onTime = rng.chance(90n);
    history.push({ serviceId, denom: recordDenom, amount: recordAmount, settledAt, firstDeliveryAt, curated, bonded, onTime });
  }
  const bondCount = rng.below(services + 1n);
  const bonds: BondEntry[] = [];
  for (let i = 0n; i < bondCount; i += 1n) {
    const last = bonds[bonds.length - 1];
    // The chance is drawn only when there is a previous Bond, as in Rust's match guard.
    const serviceId = last !== undefined && rng.chance(2n) ? last.serviceId : `s${i}`;
    bonds.push({ serviceId, denom: denom(rng), amount: amount(rng) });
  }
  return {
    history,
    bonds,
    params: {
      denom: "umec",
      terms: { baseline, ceiling },
      growthFactorBps,
      rampSecs,
      evaluatedAt: EVALUATED_AT,
      minCounterpartyContribution,
    },
  };
}

/** The fingerprint `random.rs` writes for a case. */
export function fingerprint(c: RandomCase): string {
  const amounts = c.history.reduce((sum, r) => sum + r.amount, 0n) + c.bonds.reduce((sum, b) => sum + b.amount, 0n);
  const times = c.history.reduce((sum, r) => sum + r.settledAt + r.firstDeliveryAt, 0n);
  return `${c.history.length}/${c.bonds.length}/${amounts}/${times}/${c.params.terms.baseline}/${c.params.rampSecs}`;
}

/** The TypeScript answer in the file's form: the limit, or `error:<code>`. */
export function answer(c: RandomCase): string {
  const result = creditLimit(c.history, c.bonds, c.params);
  if (result.ok) return result.value.toString();
  const details = result.error.details as { reason?: string } | undefined;
  return `error:${details?.reason ?? "unknown"}`;
}

export interface RandomFile {
  readonly seed: string;
  readonly count: number;
  readonly cases: readonly (readonly [string, string])[];
}

export interface Disagreement {
  readonly index: number;
  readonly field: "fingerprint" | "answer";
  readonly rust: string;
  readonly typescript: string;
}

/** Every case of a Rust answer file on which TypeScript draws or answers differently. */
export function compare(file: RandomFile): Disagreement[] {
  const rng = new SplitMix64(BigInt(file.seed));
  const out: Disagreement[] = [];
  file.cases.forEach(([rustPrint, rustAnswer], index) => {
    const c = drawCase(rng);
    const print = fingerprint(c);
    if (print !== rustPrint) out.push({ index, field: "fingerprint", rust: rustPrint, typescript: print });
    const mine = answer(c);
    if (mine !== rustAnswer) out.push({ index, field: "answer", rust: rustAnswer, typescript: mine });
  });
  return out;
}

/** Runs the crate's random test for `seed` and returns its answer file. Needs cargo and Rust 1.81.0. */
export function rustAnswers(repoDir: string, seed: bigint, count: number): RandomFile {
  const dir = mkdtempSync(join(tmpdir(), "tab-sim-agree-"));
  const out = join(dir, "random.json");
  try {
    const run = spawnSync("cargo", ["+1.81.0", "test", "-q", "-p", "tab-limit", "--test", "random", "--", "random_cases_match_the_tracked_file"], {
      cwd: join(repoDir, "contracts"),
      env: { ...process.env, TAB_LIMIT_RANDOM_SEED: seed.toString(), TAB_LIMIT_RANDOM_CASES: String(count), TAB_LIMIT_RANDOM_OUT: out },
      encoding: "utf8",
    });
    if (run.status !== 0) throw new Error(`cargo test failed:\n${run.stdout}\n${run.stderr}`);
    return JSON.parse(readFileSync(out, "utf8")) as RandomFile;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
