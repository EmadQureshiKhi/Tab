/**
 * A Bond taken back end to end through the web app's own code on testnet: the
 * service's owner requests the whole Bond of a paused service on its page,
 * the page shows the amount leaving with the notice's countdown, and once the
 * notice has run (840 s on testnet, 11.5 days on mainnet) the owner withdraws
 * it there and the page shows the exit.
 *
 *   npx tsx scripts/live-bond-exit.ts <app url> <screenshot dir> [service id]
 *
 * The app must run without the fake world's environment, so it reads the
 * deployed contracts. The owner's wallet is the Keplr stand-in of
 * `e2e/live-wallet.ts` over the roster's services key
 * (keys/testnet/services.mnemonic, never printed): everything else is the
 * app's own Keplr path, sign sheet and tracker. The service defaults to
 * tab.demo.b, a paused first-generation demo service whose Bond no vault
 * requirement holds. Before anything is signed the run checks that the
 * service is paused, owned by the services key, holds a free Bond with
 * nothing pending, and that the vault requires none of it. A rerun picks up
 * where the chain is: it requests only when nothing is pending and withdraws
 * only what is. The hashes, the Bond before and after, the services key's
 * balance and owner-a's credit limit around each step go to
 * deploy/records/testnet-bond-exit.json; run `node scripts/run-records.mjs`
 * afterwards. Screenshots at 375 and 1280 px.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { chromium, type Page } from "@playwright/test";
import type { TabBondContractTypes as Bond, TabBookContractTypes as Book, TabRegistryContractTypes as Registry } from "@tabai/chain";

import { latestBlock, readConfig, smartQuery } from "../src/chain/reads";
import { DEPLOYMENTS } from "../src/config/deployments";
import { browserEndpoints } from "../src/config/endpoints";
import { installLiveWallet } from "../e2e/live-wallet";

const BASE = process.argv[2] ?? "http://127.0.0.1:44000";
const OUT = process.argv[3] ?? "live-bond-exit";
const SERVICE = process.argv[4] ?? "tab.demo.b";
const DENOM = "umec";
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const RECORD = join(REPO, "deploy", "records", "testnet-bond-exit.json");
const SERVICES = "me1540ssy55laftu9xyd44dkptpflyy3rwngp4np0";
const OWNER_A = "me1u5m687jhwtzn7aul2frcayh9nesxnunpxe6ame";

const endpoints = browserEndpoints("testnet", BASE);
const config = readConfig(endpoints);
const contracts = DEPLOYMENTS.testnet;
const BOND = need(contracts["tab-bond"], "tab-bond");
const BOOK = need(contracts["tab-book"], "tab-book");
const REGISTRY = need(contracts["tab-registry"], "tab-registry");
const VAULT = contracts["tab-vault"];
const EXPLORER = `${endpoints.network.explorerUrl ?? "https://www.explorer-testnet.me"}/en-US/transactions`;

/** The git-ignored key folder: `TAB_KEYS_DIR`, else `keys/` here, else in the main checkout of a linked worktree. */
function keysDir(): string {
  const named = process.env["TAB_KEYS_DIR"];
  if (named !== undefined && named !== "") return resolve(named);
  const here = join(REPO, "keys");
  if (existsSync(here)) return here;
  const common = execFileSync("git", ["rev-parse", "--git-common-dir"], { cwd: REPO, encoding: "utf8" }).trim();
  return join(resolve(REPO, common), "..", "keys");
}
function need<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`${what} is not deployed on testnet`);
  return value;
}
function check(condition: boolean, what: string): void {
  if (!condition) throw new Error(`expected: ${what}`);
  console.log(`  ok: ${what}`);
}
async function read<T>(contract: string, msg: unknown): Promise<T> {
  const answer = await smartQuery<T>(config, contract, msg);
  if (!answer.ok) throw new Error(`${JSON.stringify(msg)}: ${answer.error.message}`);
  return answer.value;
}
async function chainSeconds(): Promise<number> {
  const head = await latestBlock(config);
  if (!head.ok) throw new Error(head.error.message);
  return Math.floor(head.value.timeMs / 1000);
}
async function position(): Promise<Bond.BondPosition> {
  const ledger = await read<Bond.LedgerResponse>(BOND, { ledger: { service_id: SERVICE } });
  return need(
    ledger.positions.find((p) => p.denom === DENOM),
    `a ${DENOM} Bond on ${SERVICE}`,
  );
}
async function balance(address: string): Promise<string> {
  const answer = await fetch(`${endpoints.restUrl}/cosmos/bank/v1beta1/balances/${address}/by_denom?denom=${DENOM}`);
  const body = (await answer.json()) as { balance?: { amount?: string } };
  return body.balance?.amount ?? "0";
}
/** What the Bond backs: owner-a's live credit limit in MEC, read the way record_deliveries uses it. */
async function ownerALimit(): Promise<string> {
  const { owner } = await read<Book.OwnerResponse>(BOOK, { owner_by_address: { address: OWNER_A } });
  return (await read<Book.CreditLimitResponse>(BOOK, { credit_limit: { did: owner.did, denom: DENOM } })).effective;
}
async function snapshot(): Promise<Record<string, unknown>> {
  return { at: new Date().toISOString(), chain_time: await chainSeconds(), bond: await position(), services_balance_umec: await balance(SERVICES), owner_a_effective_limit_umec: await ownerALimit() };
}

/* ---- the record */

interface Entry {
  readonly hash: string;
  readonly height: number;
  readonly signer: string;
  readonly link: string;
  readonly at: string;
  readonly path: string;
  readonly [more: string]: unknown;
}
type ExitRecord = { network: string; chain_id: string; what: string; service_id: string; denom: string; checks?: Record<string, unknown>; states: Record<string, unknown>; txs: Record<string, Entry>; updated_at?: string };
const record: ExitRecord = existsSync(RECORD)
  ? (JSON.parse(readFileSync(RECORD, "utf8")) as ExitRecord)
  : {
      network: "testnet",
      chain_id: endpoints.network.chainId,
      what: `A Bond taken back end to end: the services key, owner of ${SERVICE}, requests its whole Bond and withdraws it after the 840-second notice, both through the web app's own Keplr path, sign sheet and tracker (apps/app/scripts/live-bond-exit.ts)`,
      service_id: SERVICE,
      denom: DENOM,
      states: {},
      txs: {},
    };
function save(): void {
  record.updated_at = new Date().toISOString();
  writeFileSync(RECORD, `${JSON.stringify(record, null, 2)}\n`);
}

/* ---- the browser */

mkdirSync(OUT, { recursive: true });
const browser = await chromium.launch({ ...(process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE"] === undefined ? {} : { executablePath: process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE"] }), args: ["--disable-gpu"] });
const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await context.newPage();
const errors: string[] = [];
page.on("pageerror", (error) => errors.push(error.message));
const wallet = await installLiveWallet(page, join(keysDir(), "testnet", "services.mnemonic"), true);
check(wallet.address === SERVICES, `the services key's stand-in holds ${wallet.address}`);

async function shoot(name: string): Promise<void> {
  for (const width of [375, 1280]) {
    await page.setViewportSize({ width, height: width === 375 ? 812 : 900 });
    await page.waitForTimeout(400);
    // From the top, so the fixed header and tab bar sit where they belong in a full-page shot.
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: join(OUT, `${name}-${width}.png`), fullPage: true });
  }
  await page.setViewportSize({ width: 1280, height: 900 });
}
async function openService(state: string): Promise<void> {
  for (let attempt = 0; attempt < 6; attempt += 1) {
    await page.goto(`${BASE}/services/${SERVICE}`, { waitUntil: "domcontentloaded" });
    try {
      await page.locator(`[data-testid=bond-position][data-denom="${DENOM}"][data-exit="${state}"]`).waitFor({ timeout: 30_000 });
      return;
    } catch {
      console.log(`  the page does not show the Bond as ${state} yet; reading again`);
    }
  }
  throw new Error(`the service page never showed the Bond as ${state}`);
}

/** Signs what the sheet shows, waits for "Final in block", and records the hash and height the tracker shows. */
async function sign(label: string, name: string, extra: Record<string, unknown> = {}): Promise<Entry> {
  const sheet = page.getByRole("dialog");
  await sheet.getByTestId("sheet-sentence").waitFor({ timeout: 60_000 });
  await sheet.getByTestId("sheet-sign").waitFor({ timeout: 60_000 });
  check((await sheet.getByText("The contract will refuse this").count()) === 0, `${name}: the sheet shows no refusal`);
  check((await sheet.getByText("Some facts could not be read").count()) === 0, `${name}: the sheet is complete`);
  const sentence = (await sheet.getByTestId("sheet-sentence").innerText()).replace(/\s+/g, " ");
  console.log(`  sheet: ${sentence}`);
  await page.screenshot({ path: join(OUT, `${name}-sheet.png`) });
  await sheet.getByTestId("sheet-sign").click();
  const final = sheet.getByText(/^Final in block \d+/);
  await final.waitFor({ timeout: 180_000 });
  const height = Number((await final.innerText()).replace(/\D+/g, ""));
  const hash = (await sheet.locator('a[href*="/transactions/"]').first().innerText()).trim();
  check(/^[0-9A-F]{64}$/.test(hash), `${name}: final in block ${height}, hash ${hash}`);
  await page.screenshot({ path: join(OUT, `${name}-final.png`) });
  await sheet.getByTestId("sheet-done").click();
  await sheet.waitFor({ state: "hidden" });
  const entry: Entry = { hash, height, signer: SERVICES, link: `${EXPLORER}/${hash}`, at: new Date().toISOString(), path: `app /services/${SERVICE}, Keplr path, sign sheet, tracker final`, sheet: sentence, ...extra };
  record.txs[label] = entry;
  save();
  console.log(`  recorded ${label}: ${hash} at ${height}`);
  return entry;
}

try {
  console.log(`1. what ${SERVICE}'s Bond carries before anything is signed`);
  const { service } = await read<Registry.ServiceResponse>(REGISTRY, { service: { service_id: SERVICE } });
  check(service.owner === SERVICES, `${SERVICE} is owned by the services key`);
  check(service.paused, `${SERVICE} is paused, so no new charge can rest on its Bond`);
  let now = await position();
  if (BigInt(now.pending) === 0n && BigInt(now.withdrawn) === 0n) {
    check(BigInt(now.free) > 0n, `${SERVICE} holds a free Bond of ${now.free} umec`);
    if (VAULT !== undefined) {
      const required = await read<{ required: string }>(VAULT, { required_bond: { service_id: SERVICE, denom: DENOM } });
      check(required.required === "0", "Tab Vault requires none of it (nothing financed, nothing owed back)");
    }
    const bondConfig = await read<Bond.ConfigResponse>(BOND, { config: {} });
    record.checks = { owner: service.owner, paused: service.paused, vault_required_umec: "0", notice_secs: bondConfig.notice_secs, retiring_vaults: bondConfig.retiring.length };
    record.states["before the request"] = await snapshot();
    save();

    console.log("2. the owner requests the whole Bond on the service page");
    await openService("held");
    await shoot("1-held");
    await page.getByTestId("bond-request-all").click();
    await page.getByTestId("bond-request-review").click();
    const requested = await sign(`services requests the whole Bond of ${SERVICE} in the app`, "2-request", { amount_umec: now.free });
    now = await position();
    check(BigInt(now.pending) > 0n && now.notice_ends !== null && now.notice_ends !== undefined, `the Bond is pending until ${now.notice_ends}`);
    record.txs[`services requests the whole Bond of ${SERVICE} in the app`] = { ...requested, notice_ends: now.notice_ends };
    record.states["after the request"] = await snapshot();
    save();
  }

  if (BigInt(now.pending) > 0n) {
    const endsAt = need(now.notice_ends ?? undefined, "notice_ends");
    console.log(`3. the page shows the withdrawal under notice until ${new Date(endsAt * 1000).toISOString()}`);
    await openService("notice");
    await page.getByTestId("bond-countdown").waitFor({ timeout: 30_000 });
    await shoot("3-notice");
    // Halfway through, once more, so the countdown is seen running.
    for (let t = await chainSeconds(); t < endsAt; t = await chainSeconds()) {
      const left = endsAt - t;
      if (left > 400 && left < 460) {
        await openService("notice");
        await shoot("4-notice-halfway");
      }
      console.log(`  ${left} s of notice left`);
      await page.waitForTimeout(Math.min(30_000, Math.max(5_000, left * 1000)));
    }

    console.log("4. the notice has run: the owner withdraws on the service page");
    await openService("withdrawable");
    await shoot("5-withdrawable");
    record.states["when the notice ended"] = await snapshot();
    save();
    await page.getByTestId("bond-withdraw").click();
    await sign(`services withdraws the Bond of ${SERVICE} in the app`, "6-withdraw", { amount_umec: now.pending });
    now = await position();
  }

  console.log("5. the page shows the exit");
  check(BigInt(now.pending) === 0n && BigInt(now.free) === 0n && BigInt(now.withdrawn) > 0n, `${SERVICE}'s Bond is taken back in full (${now.withdrawn} umec withdrawn)`);
  await openService("exited");
  await shoot("7-exited");
  record.states["after the withdrawal"] = await snapshot();
  save();
} finally {
  await browser.close();
}
if (errors.length > 0) {
  console.error(`page errors: ${errors.join(" | ")}`);
  process.exit(1);
}
console.log(`live Bond exit: done; now run node scripts/run-records.mjs. Screenshots in ${OUT}`);
process.exit(0);
