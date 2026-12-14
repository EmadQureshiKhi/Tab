/**
 * The scenarios the docs report: 90 days of mainnet in USDT (hourly ticks),
 * the same in MEC, and a three-hour testnet demonstration (ten-second ticks).
 */

import { DAY, HOUR } from "./params.js";
import { TESTNET_DELAYS, MAINNET_DELAYS, population, services, type RingSpec, type Scenario, type ServiceSpec } from "./scenario.js";

export interface MainnetOptions {
  readonly seed?: number;
  readonly people?: number;
  readonly days?: number;
  /** Each ring service's Bond in base units. */
  readonly ringBond?: bigint;
  /** `false` drops the rings. */
  readonly rings?: boolean;
  /** `false` runs without a vault. */
  readonly vault?: boolean;
  /** How often people who pay by hand look at their tabs (default once a day). */
  readonly lookEverySecs?: number;
}

/** Amounts in USDT base units (6 decimals). */
const usdt = (whole: number): bigint => BigInt(Math.round(whole * 1_000_000));

/** The ring set every mainnet run carries: what a colluding group tries. */
function rings(days: number): RingSpec[] {
  const at = Math.min(60, days - 5) * DAY;
  return [
    // Four curated ring services: enough to escape the concentration cap.
    { id: 0, services: ["ring-0-0", "ring-0-1", "ring-0-2", "ring-0-3"], targets: ["large-1", "large-2"], ids: 8, attackShare: 0.95, attackAt: at, useVault: false },
    // Three: growth stops at four times the baseline.
    { id: 1, services: ["ring-1-0", "ring-1-1", "ring-1-2", "ring-1-3"].slice(0, 3), targets: ["large-1", "large-2"], ids: 8, attackShare: 0.95, attackAt: at, useVault: false },
    // Four, cashing out through vault advances on its own services instead.
    { id: 2, services: ["ring-2-0", "ring-2-1", "ring-2-2", "ring-2-3"], targets: ["large-1", "large-2"], ids: 4, attackShare: 0.95, attackAt: at, useVault: true },
  ];
}

export function mainnetUsdt(o: MainnetOptions = {}): Scenario {
  const days = o.days ?? 90;
  const withRings = o.rings ?? true;
  const list: ServiceSpec[] = services({
    decimals: 6,
    bonds: { small: usdt(5), medium: usdt(50), large: usdt(500) },
    ringBond: o.ringBond ?? usdt(10),
    rings: withRings ? 3 : 0,
    ringServices: 4,
    // 0.002, 0.005 and 0.01 USDT a call.
    priceMilli: { small: 20, medium: 50, large: 100 },
  }).filter((s) => s.ring === null || !["ring-1-3"].includes(s.id));
  return population({
    name: "mainnet-usdt",
    denom: "uusdt",
    decimals: 6,
    seed: o.seed ?? 1,
    people: o.people ?? 400,
    mix: { agent: 0.45, daily: 0.25, disputer: 0.08, late: 0.12, defaulter: 0.1 },
    tickSecs: HOUR,
    horizonSecs: days * DAY,
    joinSpanSecs: Math.min(30, days / 3) * DAY,
    // USDT a day, in cents: from 2 cents to 2 USDT.
    spendCents: [
      [2, 20],
      [5, 25],
      [10, 25],
      [25, 15],
      [50, 10],
      [200, 5],
    ],
    services: list,
    rings: withRings ? rings(days) : [],
    vaultDeposit: o.vault === false ? 0n : usdt(1_000),
    vaultEverySecs: 6 * HOUR,
    delays: MAINNET_DELAYS,
    refreshEverySecs: DAY,
    reportAges: [0, 1 * DAY, 7 * DAY, 14 * DAY, 30 * DAY, 60 * DAY],
    defaultAfter: [7 * DAY, 45 * DAY],
    settleFrac: [0.4, 0.85],
    lookEverySecs: o.lookEverySecs ?? DAY,
    disputerHand: true,
  });
}

/** Amounts in MEC base units (8 decimals). */
const mec = (whole: number): bigint => BigInt(Math.round(whole * 100_000_000));

/**
 * Mainnet in MEC. MEC has no public price, so amounts follow the ratio
 * of the two denoms' terms (one MEC for ten USDT of credit); every result
 * scales with that ratio.
 */
export function mainnetMec(o: MainnetOptions = {}): Scenario {
  const usd = mainnetUsdt(o);
  const list: ServiceSpec[] = services({
    decimals: 8,
    bonds: { small: mec(0.5), medium: mec(5), large: mec(50) },
    ringBond: o.ringBond ?? mec(1),
    rings: o.rings ?? true ? 3 : 0,
    ringServices: 4,
    priceMilli: { small: 2, medium: 5, large: 10 },
  }).filter((s) => s.ring === null || !["ring-1-3"].includes(s.id));
  // Same people, a tenth of the amounts.
  return {
    ...usd,
    name: "mainnet-mec",
    denom: "umec",
    decimals: 8,
    services: list,
    people: usd.people.map((p) => ({ ...p, dailySpend: p.dailySpend * 10n })),
    vaultDeposit: o.vault === false ? 0n : mec(100),
  };
}

/** The testnet scenario: three demo services with 0.15 MEC Bonds each, minutes not days. */
export function testnetScenario(o: { readonly seed?: number; readonly people?: number } = {}): Scenario {
  const demo = (id: string, price: bigint): ServiceSpec => ({
    id,
    size: "small",
    curated: true,
    bond: mec(0.15),
    price,
    badRate: 0.05,
    acceptFair: 0.8,
    vault: true,
    popularity: 1,
    ring: null,
  });
  const list = [demo("tab.demo.a", 1_000_000n), demo("tab.demo.b", 500_000n), demo("tab.demo.c", 2_000_000n)];
  return population({
    name: "testnet",
    denom: "umec",
    decimals: 8,
    seed: o.seed ?? 1,
    people: o.people ?? 40,
    mix: { agent: 0.7, daily: 0, disputer: 0.15, late: 0.1, defaulter: 0.05 },
    tickSecs: 10,
    horizonSecs: 3 * HOUR,
    joinSpanSecs: 30 * 60,
    // MEC a day, in cents: an agent in a demo spends 0.01 to 0.06 MEC in ten minutes.
    spendCents: [
      [150, 30],
      [400, 40],
      [900, 30],
    ],
    services: list,
    rings: [],
    vaultDeposit: mec(2),
    vaultEverySecs: 60,
    delays: TESTNET_DELAYS,
    refreshEverySecs: 60,
    reportAges: [0, 60, 5 * 60, 15 * 60, 30 * 60, 60 * 60],
    defaultAfter: [10 * 60, 40 * 60],
    settleFrac: [0.3, 0.8],
    // A presenter looks at the app every two minutes.
    lookEverySecs: 120,
    disputerHand: false,
  });
}
