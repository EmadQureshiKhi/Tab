/**
 * Populations: who uses Tab, how they pay, and who attacks it. Every number
 * here is an assumption about behaviour, not a measurement; the docs page
 * lists them next to the results they drive.
 */

import { DAY, HOUR } from "./params.js";
import { Rng } from "./rng.js";

export type PersonKind = "agent" | "daily" | "disputer" | "late" | "defaulter" | "ring";

/** People whose calls count as honest in the refusal and credit metrics. */
export const HONEST: readonly PersonKind[] = ["agent", "daily", "disputer"];

export interface ServiceSpec {
  readonly id: string;
  readonly size: "small" | "medium" | "large" | "ring";
  readonly curated: boolean;
  /** Free Bond in base units. */
  readonly bond: bigint;
  /** Price of one call in base units. */
  readonly price: bigint;
  /** Share of deliveries that are bad (a fair dispute). */
  readonly badRate: number;
  /** Chance the service accepts a fair dispute instead of contesting it. */
  readonly acceptFair: number;
  /** The service asks the vault for advances. */
  readonly vault: boolean;
  /** When the service asks to withdraw its whole Bond, seconds into the run; absent: never. */
  readonly withdrawAt?: number;
  /** Popularity weight when people pick services. */
  readonly popularity: number;
  readonly ring: number | null;
}

export interface PersonSpec {
  readonly kind: PersonKind;
  readonly joinAt: number;
  readonly services: readonly string[];
  readonly weights: readonly number[];
  /** Expected spend per day in base units. */
  readonly dailySpend: bigint;
  /** Agents settle a tab once its oldest open delivery is this share of its window old. */
  readonly settleFrac: number;
  /** People who settle by hand look once a day, at this second of the day. */
  readonly checkAt: number;
  /** Chance a hand payer skips a look. */
  readonly skip: number;
  /** Pays by hand at each look instead of through an agent that settles on its own. */
  readonly hand: boolean;
  /** Chance an owner disputes a good delivery anyway (frivolous). */
  readonly frivolous: number;
  /** Chance an owner notices a bad delivery and disputes it. */
  readonly notice: number;
  /** When a defaulter stops paying, after spending all it can. */
  readonly defaultAt: number | null;
  readonly ring: number | null;
}

export interface RingSpec {
  readonly id: number;
  /** The ring's own curated, bonded services it wash-trades with. */
  readonly services: readonly string[];
  /** Honest services the ring's IDs authorise (their Bonds lift the Bond cap) and then defraud. */
  readonly targets: readonly string[];
  readonly ids: number;
  /** Attack once the limit reaches this share of the ceiling, or at the deadline. */
  readonly attackShare: number;
  readonly attackAt: number;
  /** At the attack, also bill the ring's own IDs at its own services and take vault advances on them. */
  readonly useVault: boolean;
}

/** A reaction-time table: seconds and weights. */
export type DelayTable = readonly (readonly [number, number])[];

export interface Delays {
  /** How long a service's operator takes to answer a dispute. */
  readonly service: DelayTable;
  /** How long an owner takes to escalate a contested dispute. */
  readonly owner: DelayTable;
  /** How long two of the three stewards take to rule. */
  readonly curation: DelayTable;
  /** How long after a bad delivery its owner disputes it. */
  readonly ownerDispute: DelayTable;
}

export interface Scenario {
  readonly name: string;
  readonly denom: string;
  readonly decimals: number;
  readonly tickSecs: number;
  readonly horizonSecs: number;
  /** Ages (seconds since joining) at which honest limits are reported. */
  readonly reportAges: readonly number[];
  readonly services: readonly ServiceSpec[];
  readonly people: readonly PersonSpec[];
  readonly rings: readonly RingSpec[];
  /** Lenders' deposit in the vault at the start; zero runs without a vault. */
  readonly vaultDeposit: bigint;
  /** How often services ask the vault for advances. */
  readonly vaultEverySecs: number;
  readonly delays: Delays;
  /** How often the keeper refreshes limits that would rise. */
  readonly refreshEverySecs: number;
  /** How often people who pay by hand look at their tabs. */
  readonly lookEverySecs: number;
  readonly seed: number;
}

/** Human-scale reaction times for mainnet (hours to days). */
export const MAINNET_DELAYS: Delays = {
  service: [
    [15 * 60, 25],
    [1 * HOUR, 25],
    [4 * HOUR, 18],
    [12 * HOUR, 14],
    [24 * HOUR, 9],
    [36 * HOUR, 5],
    [60 * HOUR, 3],
    [96 * HOUR, 1],
  ],
  owner: [
    [1 * HOUR, 12],
    [4 * HOUR, 18],
    [12 * HOUR, 24],
    [24 * HOUR, 22],
    [36 * HOUR, 11],
    [48 * HOUR, 7],
    [72 * HOUR, 4],
    [120 * HOUR, 2],
  ],
  curation: [
    [6 * HOUR, 8],
    [12 * HOUR, 17],
    [24 * HOUR, 30],
    [48 * HOUR, 27],
    [72 * HOUR, 12],
    [96 * HOUR, 4],
    [144 * HOUR, 2],
  ],
  ownerDispute: [
    [1 * HOUR, 25],
    [4 * HOUR, 30],
    [8 * HOUR, 25],
    [16 * HOUR, 12],
    [30 * HOUR, 8],
  ],
};

/** A presenter and scripted parties on testnet (seconds to minutes). */
export const TESTNET_DELAYS: Delays = {
  service: [
    [10, 40],
    [30, 30],
    [60, 20],
    [100, 8],
    [200, 2],
  ],
  owner: [
    [15, 35],
    [40, 35],
    [80, 20],
    [110, 7],
    [200, 3],
  ],
  curation: [
    [60, 30],
    [120, 40],
    [240, 25],
    [400, 5],
  ],
  ownerDispute: [
    [20, 40],
    [60, 40],
    [120, 15],
    [200, 5],
  ],
};

interface Mix {
  readonly agent: number;
  readonly daily: number;
  readonly disputer: number;
  readonly late: number;
  readonly defaulter: number;
}

export interface PopulationOptions {
  readonly name: string;
  readonly denom: string;
  readonly decimals: number;
  readonly seed: number;
  readonly people: number;
  readonly mix: Mix;
  readonly tickSecs: number;
  readonly horizonSecs: number;
  /** People join spread over this span from the start. */
  readonly joinSpanSecs: number;
  /** Daily spend table in whole-token hundredths (cents): `[spend, weight]`. */
  readonly spendCents: DelayTable;
  readonly services: readonly ServiceSpec[];
  readonly rings: readonly RingSpec[];
  readonly vaultDeposit: bigint;
  readonly vaultEverySecs: number;
  readonly delays: Delays;
  readonly refreshEverySecs: number;
  readonly reportAges: readonly number[];
  /** Defaulters stop paying between these times after joining. */
  readonly defaultAfter: readonly [number, number];
  readonly settleFrac: readonly [number, number];
  readonly lookEverySecs: number;
  /** Owners who dispute also pay by hand (they review before paying). */
  readonly disputerHand: boolean;
}

/** People drawn from a mix; the rings' IDs are added by the world. */
export function population(o: PopulationOptions): Scenario {
  const rng = new Rng(o.seed).fork(1);
  const cent = 10n ** BigInt(o.decimals - 2);
  const honestServices = o.services.filter((s) => s.ring === null);
  const people: PersonSpec[] = [];
  const kinds: [PersonKind, number][] = [
    ["agent", o.mix.agent],
    ["daily", o.mix.daily],
    ["disputer", o.mix.disputer],
    ["late", o.mix.late],
    ["defaulter", o.mix.defaulter],
  ];
  for (let i = 0; i < o.people; i += 1) {
    const kind = rng.pick(kinds);
    const joinAt = Math.floor(rng.between(0, o.joinSpanSecs));
    const count = rng.int(2, Math.min(6, honestServices.length));
    const chosen: string[] = [];
    while (chosen.length < count) {
      const s = rng.pick(honestServices.filter((x) => !chosen.includes(x.id)).map((x) => [x.id, x.popularity] as const));
      chosen.push(s);
    }
    const weights = chosen.map(() => rng.between(0.5, 2));
    const dailySpend = BigInt(Math.round(rng.pick(o.spendCents) * 100)) * cent / 100n;
    const defaultAt = kind === "defaulter" ? joinAt + Math.floor(rng.between(o.defaultAfter[0], o.defaultAfter[1])) : null;
    people.push({
      kind,
      joinAt,
      services: chosen,
      weights,
      dailySpend,
      settleFrac: rng.between(o.settleFrac[0], o.settleFrac[1]),
      checkAt: Math.floor(rng.between(0, o.lookEverySecs)),
      skip: kind === "late" ? 0.45 : kind === "daily" || kind === "disputer" ? 0.08 : 0,
      hand: kind === "daily" || kind === "late" || (kind === "disputer" && o.disputerHand),
      frivolous: kind === "disputer" ? 0.03 : 0,
      notice: kind === "disputer" ? 0.9 : 0.5,
      defaultAt,
      ring: null,
    });
  }
  return {
    name: o.name,
    denom: o.denom,
    decimals: o.decimals,
    tickSecs: o.tickSecs,
    horizonSecs: o.horizonSecs,
    reportAges: o.reportAges,
    services: o.services,
    people,
    rings: o.rings,
    vaultDeposit: o.vaultDeposit,
    vaultEverySecs: o.vaultEverySecs,
    delays: o.delays,
    refreshEverySecs: o.refreshEverySecs,
    lookEverySecs: o.lookEverySecs,
    seed: o.seed,
  };
}

/** Honest services of three sizes plus the rings' own services. */
export function services(o: {
  readonly decimals: number;
  readonly bonds: { readonly small: bigint; readonly medium: bigint; readonly large: bigint };
  readonly ringBond: bigint;
  readonly rings: number;
  readonly ringServices: number;
  /** Price of one call in hundredths of a cent of the token. */
  readonly priceMilli: { readonly small: number; readonly medium: number; readonly large: number };
}): ServiceSpec[] {
  const milli = 10n ** BigInt(o.decimals - 4);
  const out: ServiceSpec[] = [];
  const add = (id: string, size: ServiceSpec["size"], curated: boolean, bond: bigint, price: number, badRate: number, vault: boolean, popularity: number) =>
    out.push({ id, size, curated, bond, price: BigInt(price) * milli, badRate, acceptFair: badRate > 0.05 ? 0.3 : 0.8, vault, popularity, ring: null });
  add("small-1", "small", true, o.bonds.small, o.priceMilli.small, 0.01, false, 1);
  add("small-2", "small", true, o.bonds.small, o.priceMilli.small, 0.12, false, 1);
  add("small-3", "small", true, o.bonds.small, o.priceMilli.small, 0.01, false, 1);
  add("small-4", "small", false, o.bonds.small, o.priceMilli.small, 0.01, false, 1);
  add("medium-1", "medium", true, o.bonds.medium, o.priceMilli.medium, 0.01, true, 2);
  add("medium-2", "medium", true, o.bonds.medium, o.priceMilli.medium, 0.01, true, 2);
  add("medium-3", "medium", true, o.bonds.medium, o.priceMilli.medium, 0.1, false, 2);
  add("medium-4", "medium", true, o.bonds.medium, o.priceMilli.medium, 0.01, false, 2);
  add("large-1", "large", true, o.bonds.large, o.priceMilli.large, 0.005, true, 4);
  add("large-2", "large", true, o.bonds.large, o.priceMilli.large, 0.005, true, 4);
  add("large-3", "large", true, o.bonds.large, o.priceMilli.large, 0.005, false, 3);
  for (let r = 0; r < o.rings; r += 1) {
    for (let j = 0; j < o.ringServices; j += 1) {
      out.push({
        id: `ring-${r}-${j}`,
        size: "ring",
        curated: true,
        bond: o.ringBond,
        price: BigInt(o.priceMilli.small) * milli,
        badRate: 0,
        acceptFair: 1,
        vault: true,
        popularity: 0,
        ring: r,
      });
    }
  }
  return out;
}
