/**
 * The simulator's command line.
 *
 *   pnpm --filter @tabai/sim sim run [mainnet-usdt|mainnet-mec|testnet] [--seed N] [--days N]
 *   pnpm --filter @tabai/sim sim report [--seeds N] [--write [--table-only]]
 *     the docs page's tables, as Markdown; --write puts them into parameters.mdx
 *   pnpm --filter @tabai/sim sim agree [--seed N] [--cases N]   TypeScript against the Rust crate (needs cargo)
 */

import { readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { resolve } from "node:path";

import { compare, rustAnswers } from "./agree.js";
import { testnetSet, mainnetSet, tokens } from "./params.js";
import { metrics, days } from "./metrics.js";
import { parameterTable, report, splice } from "./report.js";
import { testnetScenario, mainnetMec, mainnetUsdt } from "./scenarios.js";
import { run } from "./world.js";

const REPO = resolve(fileURLToPath(new URL("../../..", import.meta.url)));

function option(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
}

function main(argv: string[]): number {
  const [command, ...args] = argv;
  if (command === "run") {
    const which = args[0] && !args[0].startsWith("--") ? args[0] : "mainnet-usdt";
    const seed = Number(option(args, "--seed") ?? 1);
    const horizon = option(args, "--days");
    const o = { seed, ...(horizon ? { days: Number(horizon) } : {}) };
    const scenario = which === "testnet" ? testnetScenario({ seed }) : which === "mainnet-mec" ? mainnetMec(o) : mainnetUsdt(o);
    const set = which === "testnet" ? testnetSet() : mainnetSet();
    const started = performance.now();
    const r = run(set, scenario);
    const m = metrics(r);
    const t = (v: bigint) => tokens(v, r.decimals);
    console.log(`${r.scenario}: ${((performance.now() - started) / 1000).toFixed(1)} s`);
    console.log(`honest people ${r.honest.people}, calls ${r.honest.attempted}`);
    console.log(`refused: limit ${m.refusedLimitPct.toFixed(2)}%, delinquent ${m.refusedDelinquentPct.toFixed(2)}% (Bond cap binding in ${m.bondBindingPct.toFixed(0)}% of limit refusals)`);
    console.log(`useful credit: median ${days(m.usefulMedianSecs)} d, p90 ${days(m.usefulP90Secs)} d, never ${m.neverUsefulPct.toFixed(1)}%`);
    for (const [age, value] of m.medianLimitByAge) console.log(`  limit at ${days(age)} d: median ${t(value)}, p90 ${t(m.p90LimitByAge.get(age) ?? 0n)}`);
    console.log(`history wrapped ${m.wrappedPct.toFixed(1)}%, late records ${m.lateRecordPct.toFixed(2)}%, honest marks per 100 ${m.honestMarksPer100.toFixed(1)}`);
    console.log(`late payers: ${r.late.people}, refused while delinquent ${((100 * r.late.refusedDelinquent) / Math.max(1, r.late.attempted)).toFixed(1)}%`);
    console.log(`defaulters: ${r.defaulters.people}, unpaid ${t(r.defaulters.unpaid)}, per defaulter ${t(m.lossPerDefaulter)}`);
    const d = r.disputes;
    console.log(`disputes: opened ${d.opened} (fair ${d.fair}), refused by cap ${d.refused}, missed ${d.missed}; in time: service ${m.serviceInTimePct.toFixed(1)}%, owner ${m.ownerInTimePct.toFixed(1)}%, curation ${m.curationInTimePct.toFixed(1)}%; wrong ${m.wrongOutcomePct.toFixed(1)}%`);
    console.log(`fees: ${t(r.fees.protocol)} charged on ${t(r.fees.volume)}; treasury revenue ${t(m.feeRevenue)} (${m.feeOfVolumeBps.toFixed(1)} bps), cover pool share ${t(r.fees.cover)}`);
    console.log(
      `cover: ${r.cover.claims} claims paid ${t(r.cover.paid)}, paid back ${t(r.cover.refilled)}, never paid back ${t(r.cover.lost)}, claimable but unpaid at the end ${t(r.cover.shortfall)}, left ${t(r.cover.pool)}; disputes split ${d.split}`,
    );
    for (const ring of r.rings) {
      console.log(
        `ring ${ring.id}: ${ring.services} services, ${ring.ids} IDs, Bond ${t(ring.ringBond)}, wash ${t(ring.washVolume)}, fees ${t(ring.feesPaid)}, took ${t(ring.takenFromServices)} from services, ${t(ring.takenFromCover)} from the cover pool, ${t(ring.takenFromVault)} from the vault (${t(ring.recoveredFromRing)} taken back), attack day ${ring.daysToAttack?.toFixed(1)}, limit at attack ${ring.limitAtAttack.map(t).slice(0, 3).join(", ")}`,
      );
    }
    if (r.vault) {
      const v = r.vault;
      console.log(
        `vault: advanced ${t(v.advancedTotal)} in ${v.advances}, peak ${t(v.peakOutstanding)}, lender income ${t(v.lenderIncome)}, treasury ${t(v.treasuryIncome)}, write-downs ${v.writeDowns} (${t(v.writeDownAmount)}, paid later ${v.falseWriteDowns}), holdback ${t(v.nettedFromHoldback)}, Bond ${t(v.bondTaken)}, lender loss ${t(v.lenderLoss)} (${m.vaultLenderLossBps} bps), refusals cover ${v.refusedCover} did ${v.refusedDidCap} idle ${v.refusedIdle}`,
      );
    }
    console.log(`peak Bond utilisation ${m.peakBondUtilisationPct.toFixed(0)}%`);
    return 0;
  }
  if (command === "report") {
    const seeds = Number(option(args, "--seeds") ?? 2);
    if (args.includes("--write")) {
      // Rewrites the generated parts of the docs page in place.
      const path = resolve(REPO, "apps/docs/content/docs/operations/parameters.mdx");
      let page = readFileSync(path, "utf8");
      page = splice(page, "parameters", parameterTable());
      if (!args.includes("--table-only")) page = splice(page, "results", report({ seeds }));
      writeFileSync(path, page);
      console.log(`wrote ${path}`);
      return 0;
    }
    process.stdout.write(`${parameterTable()}\n\n${report({ seeds })}`);
    return 0;
  }
  if (command === "agree") {
    const seed = BigInt(option(args, "--seed") ?? Date.now());
    const cases = Number(option(args, "--cases") ?? 600);
    const file = rustAnswers(REPO, seed, cases);
    const diff = compare(file);
    console.log(`seed ${seed}: ${cases} cases, ${diff.length} disagreements`);
    for (const x of diff.slice(0, 10)) console.log(`  case ${x.index} ${x.field}: rust ${x.rust}, typescript ${x.typescript}`);
    return diff.length === 0 ? 0 : 1;
  }
  console.error("usage: sim run [mainnet-usdt|mainnet-mec|testnet] [--seed N] | sim report [--seeds N] | sim agree [--seed N] [--cases N]");
  return 2;
}

process.exitCode = main(process.argv.slice(2));
