/**
 * Real Tab transactions signed through the web app's own code on testnet.
 *
 *   npx tsx scripts/live-app.ts <app url> <screenshot dir> [settle]
 *
 * The app must run without the fake world's environment, so it reads the
 * deployed contracts. Each person's wallet is the Keplr stand-in of
 * `e2e/live-wallet.ts` over their roster key (keys/testnet/, never printed):
 * everything else is the app's own Keplr path, sign sheet and tracker. Keys
 * come from `TAB_KEYS_DIR`, else the checkout's (or main checkout's) keys/.
 *
 * 1. The services' operator records two charges for owner-a's agent a1
 *    on tab.explain (the operator's job, done here with the same key, so there
 *    is something open to act on).
 * 2. owner-a disputes the first charge in the app.
 * 3. The explain sheets that need an open dispute are built against live
 *    state (the service must answer within the dispute's two minutes).
 * 4. The services key accepts the dispute in the app.
 * 5. The explain sheet of every other message a person signs in the app is
 *    built against live state, for owner-a and for the services key.
 * 6. owner-a settles the tab in the app.
 * Each valid sheet must be complete with no refusal. Where the contract would
 * refuse a message, the run notes whether the sheet says so; a sheet that
 * does not is a finding for `@trytabai/explain`, not a failure of this run.
 * Each signed step waits for the sheet's tracker to report "Final in block".
 * The hashes go to deploy/records/testnet-app.json; run
 * `node scripts/run-records.mjs` afterwards. Amounts are 0.01 MEC a charge.
 */

import { randomBytes } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { chromium, type Browser, type Page } from "@playwright/test";
import { keySigner, MeChainClient, MeSigningClient, signClaim, type TabBookContractTypes as Book, type TabRegistryContractTypes as Registry } from "@tabai/chain";
import type { ExplainHost } from "@trytabai/explain";
import { Secp256k1, sha256 } from "@cosmjs/crypto";

import { checkServiceForm } from "../components/app/screens/services";
import { checkRoundForm } from "../components/app/screens/rounds";
import { chainReaderFor, latestBlock, meIdReaderFor, paymentHistoryReaderFor, readConfig, smartQuery } from "../src/chain/reads";
import { DEPLOYMENTS } from "../src/config/deployments";
import { browserEndpoints } from "../src/config/endpoints";
import { addAgentConsentBytes, checkAgentForm, utcInputValue } from "../src/screens/agent-input";
import { keyAddress, toBase64 } from "@trytabai/explain";
import { loadOwnerHome, loadSettlePlan, settleAllPlan, type Query } from "../src/screens/owner";
import { checkPriceChange, priceRowsOf } from "../src/screens/service-changes";
import { buildSheet, type SignRequest } from "../src/sheet/model";
import { installLiveWallet, liveKey } from "../e2e/live-wallet";

const BASE = process.argv[2] ?? "http://127.0.0.1:44000";
const OUT = process.argv[3] ?? "live-app";
/** `settle` runs only the last step: owner-a settles tab.explain in the app. */
const MODE = process.argv[4] === "settle" ? "settle" : "full";
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const KEYS = join(keysDir(), "testnet");
const RECORD = join(REPO, "deploy", "records", "testnet-app.json");
const SERVICE = "tab.explain";
const DENOM = "umec";
const OWNER_A = "me1u5m687jhwtzn7aul2frcayh9nesxnunpxe6ame";
const SERVICES = "me1540ssy55laftu9xyd44dkptpflyy3rwngp4np0";
const AGENT_A1 = "me15mq92jfqa2d0gp578aed2wpjrdpnw006q4cl7n";

const endpoints = browserEndpoints("testnet", BASE);
const chainId = endpoints.network.chainId;
const config = readConfig(endpoints);
const contracts = DEPLOYMENTS.testnet;
const BOOK = need(contracts["tab-book"], "tab-book");
const REGISTRY = need(contracts["tab-registry"], "tab-registry");
const BOND = need(contracts["tab-bond"], "tab-bond");
const ROUNDS = need(contracts["tab-rounds"], "tab-rounds");
const query: Query = (contract, msg) => smartQuery(config, contract, msg);

/** The git-ignored key folder: `TAB_KEYS_DIR`, else `keys/` here, else in the main checkout of a linked worktree (as deploy/lib/networks.mjs). */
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

/* ---- the run record */

interface TxEntry {
  readonly hash: string;
  readonly height: number;
  readonly signer: string;
  readonly link: string;
  readonly at: string;
  readonly path: string;
}
const record: { network: string; chain_id: string; what: string; txs: Record<string, TxEntry>; sheets?: unknown; updated_at?: string } = (() => {
  try {
    return JSON.parse(readFileSync(RECORD, "utf8")) as never;
  } catch {
    return {
      network: "testnet",
      chain_id: chainId,
      what: "Tab transactions signed through the web app's own Keplr path, sign sheet and tracker (apps/app/scripts/live-app.ts)",
      txs: {},
    };
  }
})();
function save(label: string, entry: TxEntry): void {
  record.txs[label] = entry;
  record.updated_at = new Date().toISOString();
  writeFileSync(RECORD, `${JSON.stringify(record, null, 2)}\n`);
  console.log(`  recorded ${label}: ${entry.hash} at ${entry.height}`);
}
const link = (hash: string) => `${endpoints.network.explorerUrl ?? "https://www.explorer-testnet.me"}/en-US/transactions/${hash}`;

/* ---- 1. the operator records two charges */

async function recordCharges(): Promise<[number, number]> {
  const operatorKey = await liveKey(join(KEYS, "services.mnemonic"));
  const agent = await liveKey(join(KEYS, "e2e", "agent-a1.mnemonic"));
  check(operatorKey.address === SERVICES && agent.address === AGENT_A1, "the services and agent a1 keys are the roster's");
  const prices = await read<Registry.PricesResponse>(REGISTRY, { prices: { service_id: SERVICE } });
  const price = need(prices.prices.find((p) => p.denom === DENOM), "a umec price");
  const last = await read<{ nonce: number }>(BOOK, { nonce: { agent: AGENT_A1, service_id: SERVICE } });
  const issuedAt = await chainSeconds();
  let nonce = BigInt(Math.max(last.nonce + 1, Date.now()));
  const items = [];
  for (let i = 0; i < 2; i += 1, nonce += 1n) {
    const claim = { chainId, book: BOOK, serviceId: SERVICE, agent: AGENT_A1, denom: DENOM, tool: price.tool, units: 1n, unitPrice: BigInt(price.unit_price), issuedAt: BigInt(issuedAt), nonce };
    const signature = signClaim(claim, agent);
    if (!signature.ok) throw new Error(signature.error.message);
    items.push({ agent: AGENT_A1, service_id: SERVICE, denom: DENOM, tool: price.tool, units: 1, expected_unit_price: price.unit_price, issued_at: issuedAt, nonce: Number(nonce), delegate_pubkey: null, signature: toBase64(signature.value) });
  }
  const chain = await MeChainClient.connect(config);
  if (!chain.ok) throw new Error(chain.error.message);
  const operator = new MeSigningClient(chain.value, keySigner(operatorKey));
  const sent = await operator.executeContract(BOOK, { record_deliveries: { items } }, []);
  if (!sent.ok) throw new Error(`record_deliveries: ${sent.error.message}`);
  const seqs = sent.value.events
    .filter((event) => event.type === "wasm-tab_delivery_recorded")
    .map((event) => Number(event.attributes.find((a) => a.key === "seq")?.value))
    .sort((a, b) => a - b);
  check(seqs.length === 2, `two charges recorded (seq ${seqs.join(", ")})`);
  save(`operator records charges ${seqs[0]} and ${seqs[1]}`, { hash: sent.value.hash, height: sent.value.height, signer: SERVICES, link: link(sent.value.hash), at: new Date().toISOString(), path: "scripts/live-app.ts with the operator key, not the app" });
  return [seqs[0] as number, seqs[1] as number];
}

/* ---- the browser */

async function personPage(browser: Browser, role: "owner-a" | "services", width: number): Promise<Page> {
  const context = await browser.newContext({ viewport: { width, height: width === 375 ? 812 : 900 }, deviceScaleFactor: width === 375 ? 2 : 1 });
  const page = await context.newPage();
  page.on("pageerror", (error) => console.log(`  page error (${role}): ${error.message}`));
  const wallet = await installLiveWallet(page, join(KEYS, `${role}.mnemonic`), true);
  check(wallet.address === (role === "owner-a" ? OWNER_A : SERVICES), `${role}'s stand-in holds ${wallet.address}`);
  return page;
}

/** Checks the open sheet, signs it, waits for the tracker's final, and returns the hash and height. */
async function signOpenSheet(page: Page, name: string): Promise<{ hash: string; height: number }> {
  const sheet = page.getByRole("dialog");
  await sheet.getByTestId("sheet-sentence").waitFor({ timeout: 60_000 });
  await sheet.getByTestId("sheet-sign").waitFor({ timeout: 60_000 });
  check((await sheet.getByText("The contract will refuse this").count()) === 0, `${name}: the sheet shows no refusal`);
  check((await sheet.getByText("Some facts could not be read").count()) === 0, `${name}: the sheet is complete`);
  console.log(`  sheet: ${(await sheet.getByTestId("sheet-sentence").innerText()).replace(/\s+/g, " ")}`);
  await page.screenshot({ path: join(OUT, `${name}-sheet.png`) });
  const alertsBefore = await sheet.locator("[role=alert]").count();
  await sheet.getByTestId("sheet-sign").click();
  const final = sheet.getByText(/^Final in block \d+/);
  // Anything else the sheet may end on: failed on chain, not found, or the wallet or pipeline's error.
  const stopped = sheet.getByText(/^(Failed|Not seen on this network yet)$/).or(sheet.locator("[role=alert]").nth(alertsBefore));
  const outcome = await Promise.race([
    final.waitFor({ timeout: 180_000 }).then(() => "final" as const),
    stopped.first().waitFor({ timeout: 180_000 }).then(() => "stopped" as const),
  ]).catch(() => "timeout" as const);
  if (outcome !== "final") {
    await page.screenshot({ path: join(OUT, `${name}-stopped.png`), fullPage: true });
    throw new Error(`${name} did not go final (${outcome}): ${(await sheet.innerText()).replace(/\s+/g, " ").slice(-600)}`);
  }
  const height = Number((await final.innerText()).replace(/\D+/g, ""));
  const hash = (await sheet.locator('a[href*="/transactions/"]').first().innerText()).trim();
  check(/^[0-9A-F]{64}$/.test(hash), `${name}: final in block ${height}, hash ${hash}`);
  await page.screenshot({ path: join(OUT, `${name}-final.png`) });
  await sheet.getByTestId("sheet-done").click();
  return { hash, height };
}

/* ---- 3. every sheet against live state */

interface SheetCase {
  readonly label: string;
  readonly sender: string;
  readonly request: SignRequest;
  /** "valid": complete with no refusal; "refused": the sheet warns the contract will refuse it. */
  readonly expect: "valid" | "refused";
}

type SheetResult = { label: string; expect: string; status: string; complete: boolean; refused: string[]; sentence: string; finding?: string };

async function checkSheets(phase: "dispute" | "rest", disputedSeq: number, openSeq: number): Promise<SheetResult[]> {
  const now = await chainSeconds();
  const host: ExplainHost = {
    meId: meIdReaderFor(config),
    chain: chainReaderFor(config),
    payments: paymentHistoryReaderFor(config),
    deployment: { "tab-book": BOOK, "tab-registry": REGISTRY, "tab-bond": BOND, "tab-rounds": ROUNDS },
    now,
  };
  const assets = endpoints.network.assets;
  const owner = await read<Book.OwnerResponse>(BOOK, { owner_by_address: { address: OWNER_A } });
  const did = owner.owner.did;
  const exec = (kind: "tab-book" | "tab-registry" | "tab-bond" | "tab-rounds", contract: string, msg: object, title: string, funds: { denom: string; amount: string }[] = []): SignRequest => ({ type: "execute", kind, contract, msg, funds, title });

  const dispute = { did, service_id: SERVICE, denom: DENOM, seq: disputedSeq };
  if (phase === "dispute") {
    return runCases(host, [
      { label: "Accept a dispute", sender: SERVICES, expect: "valid", request: exec("tab-book", BOOK, { accept_dispute: dispute }, "Accept a dispute") },
      { label: "Contest a dispute", sender: SERVICES, expect: "valid", request: exec("tab-book", BOOK, { contest_dispute: { ...dispute, reason_hash: "22".repeat(32) } }, "Contest a dispute") },
      { label: "Escalate a dispute (still open, not contested)", sender: OWNER_A, expect: "refused", request: exec("tab-book", BOOK, { escalate_dispute: dispute }, "Escalate a dispute") },
      { label: "Accept a dispute (as owner-a, not the service)", sender: OWNER_A, expect: "refused", request: exec("tab-book", BOOK, { accept_dispute: dispute }, "Accept a dispute") },
    ]);
  }
  // The messages exactly as the screens build them.
  const plan = await loadSettlePlan(query, BOOK, did, SERVICE, DENOM, undefined);
  if (!plan.ok) throw new Error(plan.error.message);
  const home = await loadOwnerHome(query, BOOK, did, [DENOM]);
  if (!home.ok) throw new Error(home.error.message);
  const batch = need(settleAllPlan(did, home.value.due), "something due to settle");
  const delivery = need(plan.value.deliveries.find((d) => d.seq === openSeq), `delivery ${openSeq}`);
  const privkey = randomBytes(32);
  const pair = await Secp256k1.makeKeypair(privkey);
  const agentPub = Secp256k1.compressPubkey(pair.pubkey);
  const consent = await Secp256k1.createSignature(sha256(addAgentConsentBytes(chainId, BOOK, did)), pair.privkey);
  const agentForm = checkAgentForm(
    { address: keyAddress(agentPub), pubkey: toBase64(agentPub), label: "sheet check", caps: { [DENOM]: "0.05" }, expiry: utcInputValue(now + 86_400), signature: toBase64(new Uint8Array([...consent.r(32), ...consent.s(32)])) },
    assets,
    now,
    "add",
    "valid",
  );
  const service = await read<Registry.ServiceResponse>(REGISTRY, { service: { service_id: SERVICE } });
  const bookConfig = await read<Book.ConfigResponse>(BOOK, { config: {} });
  const registryConfig = await read<Registry.ConfigResponse>(REGISTRY, { config: {} });
  const prices = await read<Registry.PricesResponse>(REGISTRY, { prices: { service_id: SERVICE } });
  const rows = priceRowsOf(prices.prices, assets).map((row) => ({ ...row, price: row.price === "0.01" ? "0.02" : "0.01" }));
  const priceChange = checkPriceChange(SERVICE, prices.prices, rows, assets, service.service.collections.map((c) => c.denom));
  const serviceForm = checkServiceForm(
    // The register screen's own defaults, checked against the limits it reads.
    { serviceId: `tab.sheet.${Date.now().toString(36)}`, operator: SERVICES, collections: { [DENOM]: SERVICES }, prices: [{ tool: "explain.tx", denom: DENOM, price: "0.01" }], settlementMinutes: "5", disputeMinutes: "4" },
    assets,
    {
      settlement: bookConfig.min_settlement_window_secs,
      dispute: bookConfig.min_dispute_window_secs,
      maxSettlement: registryConfig.max_settlement_window_secs,
    },
  );
  const roundForm = checkRoundForm(
    {
      title: "Sheet check",
      purpose: "Checks the explain sheet; never signed",
      region: "me_earth",
      minKyc: "1",
      pool: "0.01",
      denom: DENOM,
      approvers: "me1vuh3fqnhj83nzyh4lse3qw0lapwtpc3dgtkn5z me1g4lvp8fmxfukkca45xmwswaqajga4rwgt3m3sl",
      quorum: "2",
      approveBy: utcInputValue(now + 86_400),
      payBy: utcInputValue(now + 2 * 86_400),
      refundTo: OWNER_A,
    },
    assets,
    now,
  );
  return runCases(host, [
    // owner-a
    { label: "Settle a tab", sender: OWNER_A, expect: "valid", request: exec("tab-book", BOOK, { settle: { did, service_id: SERVICE, denom: DENOM, through_seq: plan.value.due.through_seq } }, "Settle a tab", [{ denom: DENOM, amount: plan.value.due.due }]) },
    { label: "Settle everything due", sender: OWNER_A, expect: "valid", request: exec("tab-book", BOOK, { settle_batch: { items: batch.items } }, "Settle everything due", batch.funds) },
    { label: "Dispute a charge", sender: OWNER_A, expect: "valid", request: exec("tab-book", BOOK, { open_dispute: { did, service_id: SERVICE, denom: DENOM, seq: openSeq, reason_hash: "11".repeat(32) } }, "Dispute a charge", [{ denom: DENOM, amount: delivery.amount }]) },
    { label: "Add an agent", sender: OWNER_A, expect: "valid", request: exec("tab-book", BOOK, need(agentForm.msg, `the agent form: ${JSON.stringify(agentForm.errors)}`), "Add an agent") },
    { label: "Revoke this agent", sender: OWNER_A, expect: "valid", request: exec("tab-book", BOOK, { revoke_agent: { agent: AGENT_A1 } }, "Revoke this agent") },
    { label: "Freeze every agent", sender: OWNER_A, expect: "valid", request: exec("tab-book", BOOK, { freeze: {} }, "Freeze every agent") },
    { label: "Add to the Bond", sender: OWNER_A, expect: "valid", request: exec("tab-bond", BOND, { deposit: { service_id: SERVICE } }, "Add to the Bond", [{ denom: DENOM, amount: "1000000" }]) },
    { label: "Create a round", sender: OWNER_A, expect: "valid", request: exec("tab-rounds", ROUNDS, need(roundForm.msg, `the round form: ${JSON.stringify(roundForm.errors)}`), "Create a round", roundForm.funds ?? []) },
    { label: "Unfreeze your agents (not frozen)", sender: OWNER_A, expect: "refused", request: exec("tab-book", BOOK, { unfreeze: {} }, "Unfreeze your agents") },
    { label: "Register as an owner (already registered)", sender: OWNER_A, expect: "refused", request: exec("tab-book", BOOK, { register_owner: {} }, "Register as an owner") },
    { label: "Freeze as a guardian (not their guardian)", sender: OWNER_A, expect: "refused", request: exec("tab-book", BOOK, { freeze: { did: "2612130680195" } }, "Freeze as a guardian") },
    // the services key, owner and operator of Tab's services
    { label: "Queue new prices", sender: SERVICES, expect: "valid", request: exec("tab-registry", REGISTRY, need(priceChange.msg, `the price change: ${JSON.stringify(priceChange.errors)}`), "Queue new prices") },
    { label: "Register a service", sender: SERVICES, expect: "valid", request: exec("tab-registry", REGISTRY, need(serviceForm.msg, `the service form: ${JSON.stringify(serviceForm.errors)}`), "Register a service") },
    { label: "Add to the Bond (service owner)", sender: SERVICES, expect: "valid", request: exec("tab-bond", BOND, { deposit: { service_id: SERVICE } }, "Add to the Bond", [{ denom: DENOM, amount: "1000000" }]) },
    { label: "Cancel a queued change (none queued)", sender: SERVICES, expect: "refused", request: exec("tab-registry", REGISTRY, { cancel_change: { change_id: 999_999 } }, "Cancel a queued change") },
  ]);
}

async function runCases(host: ExplainHost, cases: readonly SheetCase[]): Promise<SheetResult[]> {
  const results: SheetResult[] = [];
  for (const item of cases) {
    const model = await buildSheet(item.request, item.sender, chainId, host);
    const refused = model.warnings.filter((w) => w.level === "refused").map((w) => w.message);
    const row: SheetResult = { label: item.label, expect: item.expect, status: model.status, complete: model.complete, refused, sentence: model.sentence };
    if (item.expect === "valid") {
      check(
        model.status === "explained" && model.complete && model.blocked === undefined && refused.length === 0 && model.send !== undefined,
        `sheet "${item.label}" is complete with no refusal${refused.length > 0 ? ` (refused: ${refused.join("; ")})` : ""}${model.complete ? "" : ` (incomplete: ${model.warnings.map((w) => w.message).join("; ")})`}`,
      );
      results.push(row);
    } else if (refused.length > 0) {
      console.log(`  ok: sheet "${item.label}" says the contract will refuse it: ${refused.join("; ")}`);
      results.push(row);
    } else {
      const finding = "the contract refuses this, but the sheet does not say so";
      console.log(`  FINDING: sheet "${item.label}": ${finding} (it reads: ${model.sentence})`);
      results.push({ ...row, finding });
    }
  }
  return results;
}

/** owner-a settles everything due on tab.explain in the app; returns how far the tab is settled. */
async function settleInApp(owner: Page): Promise<number> {
  const did = (await read<Book.OwnerResponse>(BOOK, { owner_by_address: { address: OWNER_A } })).owner.did;
  const before = await read<Book.TabResponse>(BOOK, { tab: { did, service_id: SERVICE, denom: DENOM } });
  await owner.goto(`${BASE}/settle?service=${SERVICE}&denom=${DENOM}`, { waitUntil: "domcontentloaded" });
  await owner.screenshot({ path: join(OUT, "owner-a-settle-page.png"), fullPage: true });
  await owner.getByTestId("settle-submit").click({ timeout: 60_000 });
  const settled = await signOpenSheet(owner, "owner-a-settle");
  const after = await read<Book.TabResponse>(BOOK, { tab: { did, service_id: SERVICE, denom: DENOM } });
  save(`owner-a settles ${SERVICE} through ${after.tab.settled_seq} in the app`, { ...settled, signer: OWNER_A, link: link(settled.hash), at: new Date().toISOString(), path: "app /settle, Keplr path, sign sheet, tracker final" });
  check(after.tab.settled_seq > before.tab.settled_seq, `${SERVICE} went from settled through ${before.tab.settled_seq} to ${after.tab.settled_seq}`);
  return after.tab.settled_seq;
}

/* ---- the run */

mkdirSync(OUT, { recursive: true });
if (MODE === "settle") {
  const browser = await chromium.launch({ ...(process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE"] === undefined ? {} : { executablePath: process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE"] }), args: ["--disable-gpu"] });
  try {
    await settleInApp(await personPage(browser, "owner-a", 375));
  } finally {
    await browser.close();
  }
  process.exit(0);
}
console.log(`1. the operator records two charges for owner-a's agent a1 on ${SERVICE}`);
const [disputedSeq, openSeq] = await recordCharges();
const browser = await chromium.launch({ ...(process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE"] === undefined ? {} : { executablePath: process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE"] }), args: ["--disable-gpu"] });
let ownerPage: Page | undefined;
try {
  console.log(`2. owner-a disputes delivery ${disputedSeq} in the app (375 px)`);
  const owner = await personPage(browser, "owner-a", 375);
  ownerPage = owner;
  await owner.goto(`${BASE}/charges`, { waitUntil: "domcontentloaded" });
  const row = owner.locator(`[data-testid=delivery-row][data-service="${SERVICE}"][data-seq="${disputedSeq}"]`);
  await row.getByTestId("dispute-open").click({ timeout: 60_000 });
  await row.getByLabel("What went wrong?").fill("The explanation came back empty");
  await row.getByTestId("dispute-submit").click();
  const opened = await signOpenSheet(owner, "owner-a-open-dispute");
  save(`owner-a disputes delivery ${disputedSeq} in the app`, { ...opened, signer: OWNER_A, link: link(opened.hash), at: new Date().toISOString(), path: "app /charges, Keplr path, sign sheet, tracker final" });
  const after = await read<Book.DisputeResponse>(BOOK, { dispute: { did: (await read<Book.OwnerResponse>(BOOK, { owner_by_address: { address: OWNER_A } })).owner.did, service_id: SERVICE, denom: DENOM, seq: disputedSeq } });
  check(after.dispute.status === "open", `the dispute on delivery ${disputedSeq} is open on chain`);

  console.log("3. the sheets that need an open dispute, against live state");
  const sheets = await checkSheets("dispute", disputedSeq, openSeq);

  console.log("4. the services key accepts the dispute in the app (desktop)");
  const services = await personPage(browser, "services", 1280);
  const inboxRow = services.locator(`[data-testid=inbox-row][data-seq="${disputedSeq}"]`);
  for (let attempt = 0; attempt < 6; attempt += 1) {
    await services.goto(`${BASE}/services/${SERVICE}`, { waitUntil: "domcontentloaded" });
    try {
      await inboxRow.getByText("Accept and refund").waitFor({ timeout: 15_000 });
      break;
    } catch {
      console.log("  the inbox does not list it yet; reading again");
    }
  }
  await services.screenshot({ path: join(OUT, "services-inbox.png"), fullPage: true });
  await inboxRow.getByText("Accept and refund").click();
  const accepted = await signOpenSheet(services, "services-accept-dispute");
  save(`services accepts the dispute on delivery ${disputedSeq} in the app`, { ...accepted, signer: SERVICES, link: link(accepted.hash), at: new Date().toISOString(), path: `app /services/${SERVICE}, Keplr path, sign sheet, tracker final` });

  console.log("5. every other sheet a person signs in the app, against live state");
  sheets.push(...(await checkSheets("rest", disputedSeq, openSeq)));
  record.sheets = { checked_at: new Date().toISOString(), cases: sheets };
  writeFileSync(RECORD, `${JSON.stringify(record, null, 2)}\n`);

  console.log("6. owner-a settles the tab in the app (375 px)");
  const settledThrough = await settleInApp(owner);
  check(settledThrough >= openSeq, `${SERVICE} is settled through ${settledThrough} (at least ${openSeq})`);
} catch (error) {
  // The charges this run made fall due in five minutes; never leave owner-a delinquent.
  console.log(`stopped: ${error instanceof Error ? error.message : String(error)}`);
  if (ownerPage !== undefined) {
    console.log("settling what this run charged, so owner-a is not left delinquent");
    await settleInApp(ownerPage).catch((settleError: unknown) => console.log(`  could not settle: ${settleError instanceof Error ? settleError.message : String(settleError)}; settle ${SERVICE} for owner-a now`));
  }
  throw error;
} finally {
  await browser.close();
}
console.log(`done; now run node scripts/run-records.mjs. Screenshots in ${OUT}`);
process.exit(0);
