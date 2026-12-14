/**
 * Delegated settlement through the web app's own code on testnet: owner-a
 * grants the delegate a settlement grant on the identity page, the sign sheet
 * explains it against live state, the app's Keplr path signs it, the panel
 * lists it, and owner-a revokes it the same way.
 *
 *   npx tsx scripts/live-delegation.ts <app url> <screenshot dir>
 *
 * The app must run without the fake world's environment, so it reads the
 * deployed contracts. owner-a's wallet is the Keplr stand-in of
 * `e2e/live-wallet.ts` over the roster key (keys/testnet/owner-a.mnemonic,
 * never printed). The delegate is keys/testnet/delegate-1 (made by
 * `scripts/delegate-testnet.mjs`). Screenshots at 375 and 1280 px. The hashes
 * go to deploy/records/testnet-delegated-settlement.json under `app`; run
 * `node scripts/run-records.mjs` afterwards.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { chromium, type Page } from "@playwright/test";

import { installLiveWallet } from "../e2e/live-wallet";

const BASE = process.argv[2] ?? "http://127.0.0.1:44000";
const OUT = process.argv[3] ?? "live-delegation";
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const RECORD = join(REPO, "deploy", "records", "testnet-delegated-settlement.json");
const EXPLORER = "https://www.explorer-testnet.me/en-US/transactions";

function keysDir(): string {
  const named = process.env["TAB_KEYS_DIR"];
  if (named !== undefined && named !== "") return resolve(named);
  const here = join(REPO, "keys");
  if (existsSync(here)) return here;
  // A linked worktree: <main>/.git/worktrees/<name>, so the keys are in <main>/keys.
  const gitdir = /^gitdir:\s*(.+)$/m.exec(readFileSync(join(REPO, ".git"), "utf8"))?.[1]?.trim() ?? "";
  return join(dirname(resolve(REPO, gitdir, "..", "..")), "keys");
}

const record = JSON.parse(readFileSync(RECORD, "utf8")) as { roles: { delegate: { address: string } }; app?: { txs: Record<string, unknown> }; updated_at?: string };
// The delegate scripts/delegate-testnet.mjs made (keys/testnet/delegate-1).
const DELEGATE = record.roles.delegate.address;
record.app ??= { txs: {} };
const save = (label: string, hash: string, height: number) => {
  record.app!.txs[label] = { hash, height, signer: "owner-a through the app (Keplr path, stand-in wallet)", link: `${EXPLORER}/${hash}`, at: new Date().toISOString() };
  record.updated_at = new Date().toISOString();
  writeFileSync(RECORD, `${JSON.stringify(record, null, 2)}\n`);
  console.log(`  recorded ${label}: ${hash} at ${height}`);
};

mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch(process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE"] === undefined ? {} : { executablePath: process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE"] });
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await context.newPage();
const errors: string[] = [];
page.on("pageerror", (error) => errors.push(error.message));
await installLiveWallet(page, join(keysDir(), "testnet", "owner-a.mnemonic"), true);

const panel = () => page.locator("#delegated-settlement");
const shoot = async (name: string, target: Page = page) => {
  for (const width of [375, 1280]) {
    await target.setViewportSize({ width, height: 900 });
    await target.waitForTimeout(300);
    await target.screenshot({ path: join(OUT, `${name}-${width}.png`), fullPage: true });
  }
  await target.setViewportSize({ width: 1280, height: 900 });
};

/** Signs what the sheet shows, waits for "Final in block", and answers the hash and height the tracker shows. */
async function sign(label: string): Promise<void> {
  const sheet = page.getByRole("dialog");
  await sheet.getByTestId("sheet-sentence").waitFor({ timeout: 60_000 });
  await shoot(`${label}-sheet`);
  await sheet.getByTestId("sheet-sign").click();
  await sheet.getByText(/^Final in block \d+/).waitFor({ timeout: 120_000 });
  const text = await sheet.innerText();
  const hash = /\b([0-9A-F]{64})\b/.exec(text)?.[1];
  const height = Number(/Final in block ([0-9,]+)/.exec(text)?.[1]?.replace(/,/g, "") ?? "0");
  if (hash === undefined) throw new Error(`${label}: no hash on the sheet`);
  save(label, hash, height);
  await sheet.getByTestId("sheet-done").click();
  await sheet.waitFor({ state: "hidden" });
}

console.log("1. owner-a opens the identity page; the panel reads the grants in force");
await page.goto(`${BASE}/identity`, { waitUntil: "domcontentloaded" });
await panel().waitFor({ timeout: 60_000 });
await panel().getByText(/No address may settle for you|Delegate/).first().waitFor({ timeout: 60_000 });
await shoot("panel-before");

console.log("2. owner-a grants the delegate 0.01 MEC for 1 day");
await page.getByLabel("Delegate address").fill(DELEGATE);
await page.getByLabel("Budget (MEC)").fill("0.01");
await page.getByLabel("Expires in (days)").fill("1");
await panel().getByTestId("delegation-grant").click();
await sign("owner-a grants the delegate in the app");
await panel().getByTestId("delegation-grants").waitFor({ timeout: 60_000 });
await shoot("panel-granted");

console.log("3. owner-a revokes it");
await panel().getByTestId("delegation-revoke").first().click();
await sign("owner-a revokes the delegate in the app");
await panel().getByText("No address may settle for you").waitFor({ timeout: 60_000 });
await shoot("panel-after");

await browser.close();
if (errors.length > 0) {
  console.error(`page errors: ${errors.join(" | ")}`);
  process.exit(1);
}
console.log("live delegation: done");
