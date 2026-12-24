/**
 * Screenshots of every screen against the fake chain, at phone and desktop
 * widths, light and dark, for a person to look at. Not a test.
 *
 *   npx tsx e2e/shots.ts <app url> <out dir> [name pattern, a regular expression] [widths, comma-separated] [live]
 *
 * With `live` the page reads the real testnet, and the server must run
 * without the fake world's environment. The wallet is a stand-in: by default
 * it holds `LIVE_ADDRESS` for reading and signs nothing; with
 * `LIVE_MNEMONIC_FILE` set it is the Keplr stand-in of `live-wallet.ts` over
 * that real key, so the screens show that person's own data (a shot that signs
 * would sign for real, so live passes skip the shots that sign). `LIVE_AGENT`
 * and `LIVE_RECEIPTS` name the agent and payee pages to show.
 *
 * The server must run with `WORLD_ENV` (see `world.ts`) so it names the fake
 * contracts.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { chromium, type Page } from "@playwright/test";

import { installLiveWallet } from "./live-wallet";
import { agentKey, APPROVER_B, COLLECTOR, DID, installWorld, NO_ID, OWNER, PAYEE_A, type WorldOptions } from "./world";

const BASE = process.argv[2] ?? "http://127.0.0.1:44000";
const OUT = process.argv[3] ?? "shots";
const filter = process.argv[4] === undefined || process.argv[4] === "" ? undefined : process.argv[4];
const WIDTHS = (process.argv[5] ?? "375,1024,1280").split(",").map(Number);
const LIVE = process.argv[6] === "live";
/** A testnet address with a level-2 ME ID (deploy/records/testnet-did-check.json), for reading as a person would. */
const LIVE_ADDRESS = "me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq";
const LIVE_KEY = LIVE ? process.env["LIVE_MNEMONIC_FILE"] : undefined;

interface Shot {
  readonly name: string;
  readonly path: string;
  readonly address?: string;
  readonly connected?: boolean;
  readonly halted?: boolean;
  readonly act?: (page: Page) => Promise<void>;
  /** The act signs: never run with a real key. */
  readonly signs?: boolean;
  /** More of the fake world: a Merkle round's published tree, or round 4 already sealed. */
  readonly world?: Pick<WorldOptions, "merkleTree" | "roundFourSealed">;
}

/** Drafts round 4's 5,000-line Merkle tree and waits for the review. */
const draftMerkle = async (page: Page) => {
  await page.getByLabel("Task records (CSV)").fill("address,role,task,hours\nme1...,volunteer,cleanup,4");
  await page.getByTestId("draft-request").click();
  await page.getByTestId("merkle-draft-review").waitFor();
};

/** Signs the open sheet and closes it once final. */
const signOpenSheet = async (page: Page) => {
  await page.getByTestId("sheet-sign").click();
  await page.getByText(/^Final in block/).waitFor();
  await page.getByTestId("sheet-done").click();
};

const SHOTS: readonly Shot[] = [
  { name: "landing", path: "/", connected: false },
  { name: "connect", path: "/connect", connected: false },
  { name: "connect-connected", path: "/connect" },
  { name: "identity-verified", path: "/identity" },
  { name: "identity-refused", path: "/identity", address: NO_ID },
  { name: "home", path: "/home" },
  { name: "home-paused", path: "/home", halted: true },
  { name: "agents", path: "/agents" },
  {
    name: "agent-new",
    path: "/agents/new",
    act: async (page) => {
      const key = await agentKey();
      await page.getByLabel("Paste what tab agent new printed").fill(JSON.stringify(key, null, 2));
      await page.getByLabel("Name").fill("research-bot");
      await page.getByLabel("Spending cap in MEC").fill("0.5");
    },
  },
  {
    name: "agent-sheet",
    path: "/agents/new",
    act: async (page) => {
      const key = await agentKey();
      await page.getByLabel("Paste what tab agent new printed").fill(JSON.stringify(key, null, 2));
      await page.getByLabel("Name").fill("research-bot");
      await page.getByLabel("Spending cap in MEC").fill("0.5");
      await page.getByTestId("agent-submit").click();
      await page.getByTestId("sheet-sign").waitFor();
    },
  },
  { name: "agent-detail", path: "AGENT" },
  { name: "charges", path: "/charges" },
  {
    name: "charges-dispute",
    path: "/charges",
    act: async (page) => {
      await page.getByTestId("dispute-open").first().click();
      await page.getByLabel("What went wrong?").fill("The call returned an error");
    },
  },
  { name: "settle", path: "/settle?service=tab.demo.a&denom=umec" },
  {
    name: "settle-sheet",
    path: "/settle?service=tab.demo.a&denom=umec",
    act: async (page) => {
      await page.getByTestId("settle-submit").click();
      await page.getByTestId("sheet-sign").waitFor();
    },
  },
  {
    name: "settle-final",
    path: "/settle?service=tab.demo.a&denom=umec",
    signs: true,
    act: async (page) => {
      await page.getByTestId("settle-submit").click();
      await page.getByTestId("sheet-sign").click();
      await page.getByText(/^Final in block/).waitFor();
    },
  },
  { name: "services", path: "/services" },
  { name: "service-owner", path: "/services/tab.demo.a", address: COLLECTOR },
  {
    name: "service-owner-queue-sheet",
    path: "/services/tab.demo.a",
    address: COLLECTOR,
    act: async (page) => {
      await page.locator("#change-price-0").fill("0.0015");
      await page.getByTestId("queue-change").click();
      await page.getByTestId("sheet-sign").waitFor();
      await page.getByTestId("ai-summary").waitFor();
    },
  },
  {
    name: "settle-all-sheet",
    path: "/home",
    act: async (page) => {
      await page.getByTestId("settle-all").click();
      await page.getByTestId("ai-summary").waitFor();
    },
  },
  { name: "service-new", path: "/services/new" },
  { name: "service-detail", path: "/services/tab.demo.a" },
  { name: "rounds", path: "/rounds" },
  { name: "round-new", path: "/rounds/new" },
  { name: "round-sealed", path: "/rounds/1" },
  {
    name: "round-draft",
    path: "/rounds/2",
    act: async (page) => {
      await page.getByLabel("Task records (CSV)").fill("address,task,hours\nme1...,cleanup,4");
      await page.getByTestId("draft-request").click();
      await page.getByTestId("draft-review").waitFor();
    },
  },
  { name: "round-approve-phone", path: "/rounds/1/approve" },
  { name: "round-paying", path: "/rounds/3" },
  {
    name: "round-retry-sheet",
    path: "/rounds/3",
    signs: true,
    act: async (page) => {
      await page.getByTestId("retry-line").click();
      await page.getByTestId("sheet-sign").click();
      await page.getByText(/^Final in block/).waitFor();
    },
  },
  {
    name: "round-merkle-new",
    path: "/rounds/new",
    act: async (page) => {
      await page.getByTestId("round-mode-merkle").check();
    },
  },
  { name: "round-merkle-draft", path: "/rounds/4", act: draftMerkle },
  {
    name: "round-merkle-draft-search",
    path: "/rounds/4",
    act: async (page) => {
      await draftMerkle(page);
      await page.getByTestId("merkle-draft-lines").getByLabel("Find a line").fill("#4321");
    },
  },
  {
    name: "round-merkle-seal-sheet",
    path: "/rounds/4",
    signs: true,
    act: async (page) => {
      await draftMerkle(page);
      await page.getByTestId("merkle-propose").click();
      await signOpenSheet(page);
      await page.getByText("Lines checked").waitFor();
    },
  },
  {
    name: "round-merkle-published",
    path: "/rounds/4",
    signs: true,
    act: async (page) => {
      await draftMerkle(page);
      await page.getByTestId("merkle-propose").click();
      await signOpenSheet(page);
      await page.getByText("Lines checked").waitFor();
      await signOpenSheet(page);
      await page.getByText("Published", { exact: true }).waitFor({ timeout: 20_000 });
    },
  },
  { name: "round-merkle-sealed-indexer", path: "/rounds/4", world: { roundFourSealed: true } },
  { name: "round-merkle-approve", path: "/rounds/5", address: APPROVER_B },
  {
    name: "round-merkle-approve-sheet",
    path: "/rounds/5",
    address: APPROVER_B,
    act: async (page) => {
      await page.getByTestId("approve-split").click();
      await page.getByText("Payees shown").waitFor();
    },
  },
  { name: "round-merkle-tampered", path: "/rounds/5", address: APPROVER_B, world: { merkleTree: "tampered" } },
  { name: "round-merkle-missing", path: "/rounds/5", address: APPROVER_B, world: { merkleTree: "missing" } },
  { name: "round-merkle-approve-phone", path: "/rounds/5/approve", address: APPROVER_B },
  { name: "round-merkle-approve-phone-tampered", path: "/rounds/5/approve", address: APPROVER_B, world: { merkleTree: "tampered" } },
  {
    name: "round-merkle-claim",
    path: "/rounds/6",
    address: PAYEE_A,
    act: async (page) => {
      await page.getByText(/^Proof hashes/).click();
    },
  },
  {
    name: "round-merkle-claimed",
    path: "/rounds/6",
    address: PAYEE_A,
    signs: true,
    act: async (page) => {
      await page.getByTestId("claim-submit").click();
      await signOpenSheet(page);
      await page.getByTestId("claim-panel").getByText("Paid", { exact: true }).waitFor();
    },
  },
  { name: "round-merkle-no-line", path: "/rounds/6", address: APPROVER_B },
  {
    name: "round-merkle-tree-shown",
    path: "/rounds/6",
    address: APPROVER_B,
    act: async (page) => {
      await page.getByTestId("tree-fetch").click();
      await page.getByTestId("tree-checked").waitFor();
    },
  },
  { name: "receipts", path: "RECEIPTS" },
  { name: "receipts-lookup", path: "/receipts" },
  { name: "vault", path: "/vault" },
  { name: "vault-disconnected", path: "/vault", connected: false },
  {
    name: "vault-deposit-sheet",
    path: "/vault",
    act: async (page) => {
      await page.getByLabel("Deposit (MEC)").fill("0.25");
      await page.getByTestId("vault-deposit").click();
      await page.getByTestId("sheet-sign").waitFor();
    },
  },
  {
    name: "service-financing",
    path: "/services/tab.demo.a",
    address: COLLECTOR,
    act: async (page) => {
      await page.getByLabel("The person's ME ID (DID)").fill(DID);
      await page.getByTestId("finance-read").click();
      await page.getByTestId("financing-offer").waitFor();
    },
  },
  {
    name: "service-financing-sheet",
    path: "/services/tab.demo.a",
    address: COLLECTOR,
    act: async (page) => {
      await page.getByLabel("The person's ME ID (DID)").fill(DID);
      await page.getByTestId("finance-read").click();
      await page.getByTestId("finance-advance").click();
      await page.getByTestId("sheet-sign").waitFor();
    },
  },
  { name: "records", path: "/records", connected: false },
];

const browser = await chromium.launch({ ...(process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE"] === undefined ? {} : { executablePath: process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE"] }), args: ["--disable-gpu"] });
mkdirSync(OUT, { recursive: true });
const key = await agentKey();
const problems: string[] = [];
for (const shot of SHOTS.filter((s) => (filter === undefined || new RegExp(filter).test(s.name)) && !(LIVE_KEY !== undefined && s.signs === true))) {
  for (const width of WIDTHS) {
    for (const theme of ["light", "dark"] as const) {
      const context = await browser.newContext({ viewport: { width, height: width === 375 ? 812 : 900 }, colorScheme: theme, deviceScaleFactor: width === 375 ? 2 : 1 });
      const address = LIVE ? (shot.address === NO_ID ? NO_ID : LIVE_ADDRESS) : (shot.address ?? OWNER);
      const realKey = LIVE_KEY !== undefined && shot.address !== NO_ID && shot.connected !== false;
      await context.addInitScript(
        ([value, wallet, connected]) => {
          localStorage.setItem("tab-theme", value);
          if (connected) localStorage.setItem("tab-wallet", JSON.stringify({ kind: "mewallet", address: wallet }));
        },
        [theme, address, shot.connected !== false && !realKey] as const,
      );
      const page = await context.newPage();
      page.on("pageerror", (error) => problems.push(`${shot.name} ${width} ${theme}: ${error.message}`));
      page.on("console", (message) => {
        if (message.type() === "error") problems.push(`${shot.name} ${width} ${theme}: ${message.text()}`);
      });
      const live = realKey ? await installLiveWallet(page, LIVE_KEY) : undefined;
      if (live === undefined) await installWorld(page, { address, ...(shot.halted === true ? { halted: true } : {}), ...(LIVE ? { live: true } : {}), ...shot.world });
      const agentPath = live === undefined ? key.address : (process.env["LIVE_AGENT"] ?? live.address);
      const receiptsPath = live === undefined ? PAYEE_A : (process.env["LIVE_RECEIPTS"] ?? live.address);
      const path = shot.path === "AGENT" ? `/agents/${agentPath}` : shot.path === "RECEIPTS" ? `/receipts/${receiptsPath}` : shot.path;
      await page.goto(`${BASE}${path}`, { waitUntil: "domcontentloaded" });
      await page.waitForTimeout(LIVE ? 5000 : 1500);
      if (shot.act !== undefined) {
        try {
          await shot.act(page);
        } catch (error) {
          problems.push(`${shot.name} ${width} ${theme}: act failed: ${error instanceof Error ? error.message.split("\n")[0] : String(error)}`);
        }
        await page.waitForTimeout(800);
      }
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
      if (overflow > 0) problems.push(`${shot.name} ${width} ${theme}: scrolls sideways by ${overflow}px`);
      // The page check cannot see inside the sign sheet, which scrolls on its own.
      const dialog = await page.evaluate(() => {
        const panel = document.querySelector("[role=dialog]");
        if (panel === null) return 0;
        const box = panel.getBoundingClientRect();
        return Math.max(panel.scrollWidth - panel.clientWidth, Math.ceil(box.right - window.innerWidth), Math.ceil(-box.left));
      });
      if (dialog > 0) problems.push(`${shot.name} ${width} ${theme}: the sign sheet overflows by ${dialog}px`);
      if (live !== undefined && live.signatures() > 0) problems.push(`${shot.name} ${width} ${theme}: signed ${live.signatures()} time(s) during a screenshot`);
      await page.screenshot({ path: join(OUT, `${shot.name}-${width}-${theme}.png`), fullPage: true });
      await context.close();
    }
  }
}
await browser.close();
console.log(problems.length === 0 ? "no problems" : problems.join("\n"));
