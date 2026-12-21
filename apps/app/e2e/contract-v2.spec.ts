/**
 * Contract version 2 in a real browser, and version 1 beside it: every
 * control the new contracts take shows only where the contract reports the
 * version that takes it (its cw2 record), never by the network's name. The
 * testnet world answers as version 2 unless a test asks for version 1, and the
 * fake mainnet as version 1 unless a test asks for version 2.
 */

import { expect, test, type Page } from "@playwright/test";

import { chooseNetwork, fakeMainnet, FAKE_ADDRESS, installMePass, openInMePass } from "./mepass-bridge";
import { agentKey, APPROVER_B, BOOK, COLLECTOR, installWorld, LATE_DID, OLD_AGENT, ROUNDS, walletRequests } from "./world";

const READY = { waitUntil: "domcontentloaded" } as const;

async function connect(page: Page): Promise<void> {
  await page.goto("/connect", READY);
  await page.getByTestId("connect-mewallet").click();
  await expect(page.getByRole("heading", { name: "Connected" })).toBeVisible();
}

/** Signs whatever the sheet shows and waits for it to go final, then closes it. */
async function signSheet(page: Page, check?: (sheet: ReturnType<Page["getByRole"]>) => Promise<void>): Promise<void> {
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByTestId("sheet-sentence")).toBeVisible();
  if (check !== undefined) await check(sheet);
  await sheet.getByTestId("sheet-sign").click();
  await expect(sheet.getByText(/^Final in block/)).toBeVisible();
  await sheet.getByTestId("sheet-done").click();
  await expect(sheet).toBeHidden();
}

/** The last thing the fake wallet was asked to sign. */
async function lastRequest(page: Page) {
  return (await walletRequests(page)).at(-1);
}

/** Nothing on the page scrolls sideways. */
async function noSidewaysScroll(page: Page, label: string): Promise<void> {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow, `${label}: the page scrolls sideways`).toBeLessThanOrEqual(0);
}

/* ---------------------------------------------------------------- the cover pool */

test("cover pool on tab-book 0.6.0: the services page shows it in words and adds to it with fund_cover, exactly what was typed", async ({ page }) => {
  await installWorld(page);
  await connect(page);
  await page.goto("/services", READY);
  const pool = page.getByTestId("cover-pool");
  await expect(pool.locator("[data-denom=umec]")).toContainText("0.025");
  await expect(page.getByText(/^Half of every protocol fee Tab takes stays in this pool\./)).toBeVisible();
  await page.getByLabel("Add to the pool").fill("0.1");
  await page.getByTestId("cover-fund").click();
  await signSheet(page);
  const request = await lastRequest(page);
  expect(request?.contractAddress).toBe(BOOK);
  expect(request?.msg).toEqual({ fund_cover: {} });
  expect(request?.funds).toEqual([{ denom: "umec", amount: "10000000" }]);
});

test("cover pool on tab-book 0.5.0: no pool is shown and none is asked for", async ({ page }) => {
  const asked: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/smart/")) asked.push(Buffer.from(decodeURIComponent(request.url().split("/smart/")[1] ?? "").replace(/-/g, "+").replace(/_/g, "/"), "base64").toString("utf8"));
  });
  await installWorld(page, { versions: "v1" });
  await connect(page);
  await page.goto("/services", READY);
  await expect(page.getByText("tab.demo.a").first()).toBeVisible();
  await page.waitForTimeout(500);
  await expect(page.getByTestId("cover-pool")).toHaveCount(0);
  expect(asked.filter((query) => query.includes("cover_pool"))).toEqual([]);
});

for (const indexer of ["healthy", "unset"] as const) {
  test(`claim cover (${indexer === "healthy" ? "overdue tabs from the indexer" : "overdue tabs from the node's events"}): a curated service's owner claims what the pool pays on a late tab`, async ({ page }) => {
    await installWorld(page, { address: COLLECTOR, indexer });
    await connect(page);
    await page.goto("/services/tab.demo.a", READY);
    const late = page.getByTestId("cover-tab");
    await expect(late).toHaveAttribute("data-did", LATE_DID);
    // Deliveries 2 and 3 (0.009 and 0.006 MEC) are past both windows; the baseline and the pool are both larger.
    await expect(late).toContainText("0.015 MEC of it is past both windows.");
    await late.getByTestId("cover-claim").click();
    await signSheet(page);
    const request = await lastRequest(page);
    expect(request?.contractAddress).toBe(BOOK);
    expect(request?.msg).toEqual({ claim_cover: { did: LATE_DID, service_id: "tab.demo.a", denom: "umec" } });
    expect(request?.funds ?? []).toEqual([]);
  });
}

test("claim cover is not offered for a tab of the person who owns the service, and the panel says why", async ({ page }) => {
  await installWorld(page, { address: COLLECTOR, ownLateTab: true });
  await connect(page);
  await page.goto("/services/tab.demo.a", READY);
  const late = page.getByTestId("cover-tab");
  await expect(late).toHaveAttribute("data-did", LATE_DID);
  await expect(late).toContainText("This tab belongs to the person who owns this service, and a person's own service never draws cover for their tab.");
  await expect(late.getByTestId("cover-claim")).toHaveCount(0);
});

for (const [who, versions] of [
  ["someone who neither runs nor owns the service", "v2"],
  ["its owner on tab-book 0.5.0", "v1"],
] as const) {
  test(`claim cover is not offered to ${who}`, async ({ page }) => {
    await installWorld(page, versions === "v2" ? {} : { address: COLLECTOR, versions });
    await connect(page);
    await page.goto("/services/tab.demo.a", READY);
    await expect(page.getByRole("heading", { name: "Dispute inbox" })).toBeVisible();
    await page.waitForTimeout(500);
    await expect(page.getByRole("heading", { name: "Tabs left unpaid" })).toHaveCount(0);
  });
}

test("settle on tab-book 0.5.0, as mainnet runs it today: the wallet pays exactly what is due, and nothing about a cover pool is said", async ({ page }) => {
  await installWorld(page, { versions: "v1" });
  await connect(page);
  await page.goto("/settle?service=tab.demo.a&denom=umec", READY);
  await expect(page.getByText("Where the money goes")).toBeVisible();
  await expect(page.getByTestId("settle-to-cover")).toHaveCount(0);
  await page.getByTestId("settle-submit").click();
  await signSheet(page);
  const request = await lastRequest(page);
  expect(request?.contractAddress).toBe(BOOK);
  expect(request?.msg).toEqual({ settle: { did: "2612129581092", service_id: "tab.demo.a", denom: "umec", through_seq: 4 } });
  expect(request?.funds).toEqual([{ denom: "umec", amount: "600000" }]);
});

test("never by the network's name: a mainnet book reporting tab-book 0.6.0 shows its pool, one reporting 0.5.0 does not", async ({ page }) => {
  for (const versions of ["v2", "v1"] as const) {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await installWorld(page, { noWallet: true });
    await fakeMainnet(page, { versions });
    await chooseNetwork(page, "mainnet");
    await page.goto("/services", READY);
    await expect(page.getByText("No service is registered on ME Network Mainnet yet.")).toBeVisible();
    if (versions === "v2") await expect(page.getByTestId("cover-pool").locator("[data-denom=uusdt]")).toBeVisible();
    else {
      await page.waitForTimeout(500);
      await expect(page.getByTestId("cover-pool")).toHaveCount(0);
    }
  }
});

/* ---------------------------------------------------------------- agents */

test("add an agent on tab-book 0.6.0 that may use only the services listed: add_agent carries them", async ({ page }) => {
  await installWorld(page);
  const key = await agentKey();
  await connect(page);
  await page.goto("/agents/new", READY);
  await page.getByLabel("Paste what tab agent new printed").fill(`address  ${key.address}\npubkey   ${key.pubkey}\nconsent  ${key.consent}`);
  await expect(page.getByTestId("consent-valid")).toBeVisible();
  await page.getByLabel("Spending cap in MEC").fill("0.5");
  await page.getByTestId("agent-services-listed").check();
  await page.getByLabel("Service ids").fill("tab.demo.a, other.verify");
  await page.getByTestId("agent-submit").click();
  await signSheet(page, async (sheet) => {
    await expect(sheet.getByText("tab.demo.a and other.verify")).toBeVisible();
  });
  const msg = (await lastRequest(page))?.msg["add_agent"] as Record<string, unknown>;
  expect(msg["services"]).toEqual(["tab.demo.a", "other.verify"]);
});

test("add an agent on tab-book 0.5.0: no service list is offered, and none is sent", async ({ page }) => {
  await installWorld(page, { versions: "v1" });
  const key = await agentKey();
  await connect(page);
  await page.goto("/agents/new", READY);
  await page.getByLabel("Paste what tab agent new printed").fill(`address  ${key.address}\npubkey   ${key.pubkey}\nconsent  ${key.consent}`);
  await expect(page.getByTestId("consent-valid")).toBeVisible();
  await page.getByLabel("Spending cap in MEC").fill("0.5");
  await page.waitForTimeout(300);
  await expect(page.getByRole("heading", { name: "Services it may use" })).toHaveCount(0);
  await page.getByTestId("agent-submit").click();
  await signSheet(page);
  const msg = (await lastRequest(page))?.msg["add_agent"] as Record<string, unknown>;
  expect(msg).not.toHaveProperty("services");
});

test("edit an agent on tab-book 0.6.0: narrowing it to one service sends that list; the rest is unchanged", async ({ page }) => {
  await installWorld(page);
  const key = await agentKey();
  await connect(page);
  await page.goto(`/agents/${key.address}/edit`, READY);
  await expect(page.getByTestId("agent-services-any")).toBeChecked();
  await page.getByTestId("agent-services-listed").check();
  await page.getByLabel("Service ids").fill("tab.demo.a");
  await page.getByTestId("agent-submit").click();
  await signSheet(page);
  const msg = (await lastRequest(page))?.msg["update_agent"] as Record<string, unknown>;
  expect(msg["services"]).toEqual(["tab.demo.a"]);
});

test("a revoked agent on tab-book 0.6.0 shows when it was revoked and what it may use", async ({ page }) => {
  await installWorld(page);
  await connect(page);
  await page.goto(`/agents/${OLD_AGENT}`, READY);
  await expect(page.getByText(/^This agent was revoked at \d{4}-\d\d-\d\d \d\d:\d\d UTC\. Revocation is final/)).toBeVisible();
  await expect(page.getByText(/can still be billed for up to 5 minutes after it was made/)).toBeVisible();
  await expect(page.getByTestId("agent-services")).toHaveText("tab.demo.a");
});

test("a revoked agent on tab-book 0.5.0 keeps the old words, and may use any service", async ({ page }) => {
  await installWorld(page, { versions: "v1" });
  await connect(page);
  await page.goto(`/agents/${OLD_AGENT}`, READY);
  await expect(page.getByText("This agent was revoked. Revocation is final: its charges are refused from then on.")).toBeVisible();
  await expect(page.getByText("Any service")).toBeVisible();
});

test("a refunded charge on tab-book 0.6.0: the refund came off what the agent spent, so no cap raise is offered", async ({ page }) => {
  await installWorld(page, { refunded: true });
  const key = await agentKey();
  await connect(page);
  await page.goto(`/agents/${key.address}`, READY);
  await expect(page.getByTestId("refund-given-back")).toContainText("0.003 MEC was refunded after a dispute and taken off what it has spent");
  await expect(page.getByTestId("refund-note")).toHaveCount(0);
  await expect(page.getByTestId("restore-cap")).toHaveCount(0);
});

/* ---------------------------------------------------------------- disputes and freezes */

test("charges on tab-book 0.6.0: curation's silence splits the escrow, and a lost dispute's cooldown is said with its end", async ({ page }) => {
  await installWorld(page, { lostDispute: true });
  await connect(page);
  await page.goto("/charges", READY);
  await expect(page.getByText(/If curation does not rule in time, the escrow is split: half back to you, half to the service\./)).toBeVisible();
  const cooldown = page.getByTestId("dispute-cooldown");
  await expect(cooldown).toContainText("A lost dispute limits new ones");
  await expect(cooldown).toContainText("above 20% of your unsettled charges there");
});

test("charges on tab-book 0.5.0: curation's silence refunds, and there is no cooldown", async ({ page }) => {
  await installWorld(page, { versions: "v1", lostDispute: true });
  await connect(page);
  await page.goto("/charges", READY);
  await expect(page.getByText(/If curation does not rule in time, you are refunded\./)).toBeVisible();
  await expect(page.getByTestId("dispute-cooldown")).toHaveCount(0);
});

test("a freeze on tab-book 0.6.0 says from when calls are refused", async ({ page }) => {
  await installWorld(page, { frozen: true });
  await connect(page);
  await page.goto("/home", READY);
  await expect(page.getByText(/^No call your agents make from \d{4}-\d\d-\d\d \d\d:\d\d UTC on can be charged until you\s+unfreeze/)).toBeVisible();
  await expect(page.getByText(/can still be billed for up to 5 minutes after it\s+was made/)).toBeVisible();
});

test("a freeze on tab-book 0.5.0 keeps the old words", async ({ page }) => {
  await installWorld(page, { frozen: true, versions: "v1" });
  await connect(page);
  await page.goto("/home", READY);
  await expect(page.getByText("No agent of yours can be charged until you unfreeze.", { exact: false })).toBeVisible();
});

/* ---------------------------------------------------------------- the Bond's credit grace */

for (const versions of ["v2", "v1"] as const) {
  test(`a Bond withdrawal on tab-bond ${versions === "v2" ? "0.4.0 still counts toward credit until its grace ends" : "0.3.0 backs no credit from the request"}`, async ({ page }) => {
    await installWorld(page, { address: COLLECTOR, bondLeaving: true, versions });
    await connect(page);
    await page.goto("/services/tab.demo.a", READY);
    const leaving = page.getByTestId("bond-withdrawal");
    await expect(leaving).toContainText("1 MEC is leaving the Bond");
    if (versions === "v2") {
      await expect(leaving.getByTestId("bond-credit-grace")).toContainText("It still counts toward the credit of the people who use this service until");
      await expect(page.getByTestId("bond-request")).toContainText("for the first 6 minutes it still counts toward the credit it backs");
    } else {
      await expect(leaving).toContainText("It backs no credit now and still bears first loss until then.");
      await expect(page.getByTestId("bond-request")).toContainText("It leaves the free Bond at once, with the credit it backs");
    }
  });
}

/* ---------------------------------------------------------------- rounds */

test("a round on tab-rounds 0.4.0 lists who funded it, and adding to the pool sends fund with exactly what was typed", async ({ page }) => {
  await installWorld(page, { address: APPROVER_B });
  await connect(page);
  await page.goto("/rounds/2", READY);
  await expect(page.getByTestId("round-contribution")).toHaveCount(2);
  await expect(page.getByTestId("round-contributions")).toContainText("Added 0.8 MEC");
  await expect(page.getByTestId("round-fund")).toContainText("You would get back your share of whatever the round does not pay, at your own address.");
  await page.getByLabel("Amount in MEC").fill("0.25");
  await page.getByTestId("round-fund-review").click();
  await signSheet(page, async (sheet) => {
    await expect(sheet.getByText(/comes back to you when it closes or is cancelled, in proportion to what you added/)).toBeVisible();
  });
  const request = await lastRequest(page);
  expect(request?.contractAddress).toBe(ROUNDS);
  expect(request?.msg).toEqual({ fund: { round_id: 2 } });
  expect(request?.funds).toEqual([{ denom: "umec", amount: "25000000" }]);
});

test("a closed pro rata round says what each funder got back", async ({ page }) => {
  await installWorld(page);
  await connect(page);
  await page.goto("/rounds/7", READY);
  await expect(page.getByTestId("round-contribution")).toHaveCount(3);
  await expect(page.getByTestId("round-contributions")).toContainText("Got back 0.25 MEC");
  await expect(page.getByText("Returned to its funders")).toBeVisible();
  await expect(page.getByTestId("round-fund")).toHaveCount(0);
});

test("a round on tab-rounds 0.3.0 takes funds on the creator's terms, and says the refund address gets what is not paid", async ({ page }) => {
  await installWorld(page, { address: APPROVER_B, versions: "v1" });
  await connect(page);
  await page.goto("/rounds/2", READY);
  await expect(page.getByTestId("round-fund")).toContainText("whatever is not paid goes back to its refund address, not to whoever added it");
  await expect(page.getByTestId("round-contributions")).toHaveCount(0);
  await page.goto("/rounds/new", READY);
  await expect(page.getByText("goes back to the refund address at close.", { exact: false }).first()).toBeVisible();
});

/* ---------------------------------------------------------------- how the new screens look */

const VIEWS = [
  { path: "/services", as: undefined, ready: "cover-pool" },
  { path: "/services/tab.demo.a", as: COLLECTOR, ready: "cover-tab", world: { bondLeaving: true } },
  { path: "/rounds/2", as: APPROVER_B, ready: "round-fund" },
  { path: "/rounds/7", as: undefined, ready: "round-contributions" },
  { path: "/charges", as: undefined, ready: "dispute-cooldown", world: { lostDispute: true } },
  { path: "/home", as: undefined, ready: undefined, world: { frozen: true } },
] as const;

for (const size of [
  { name: "phone", viewport: { width: 375, height: 812 } },
  { name: "desktop", viewport: { width: 1280, height: 900 } },
]) {
  for (const theme of ["light", "dark"] as const) {
    test(`the version 2 screens at ${size.name} width, ${theme}: they render, fit and scroll no wider than the page`, async ({ browser }) => {
      test.slow();
      for (const view of VIEWS) {
        // A browser of its own for each: the fake wallet is installed once per page.
        const context = await browser.newContext({ viewport: size.viewport, colorScheme: theme });
        const page = await context.newPage();
        // Pinned both ways: with no saved choice the site opens dark, so light must be asked for.
        await page.addInitScript(`try { localStorage.setItem("tab-theme", "${theme}"); } catch (e) {}`);
        await installWorld(page, { ...(view.as === undefined ? {} : { address: view.as }), ...("world" in view ? view.world : {}) });
        await connect(page);
        await page.goto(view.path, READY);
        if (view.ready !== undefined) await expect(page.getByTestId(view.ready).first()).toBeVisible();
        else await expect(page.getByText("Your agents are frozen")).toBeVisible();
        await expect(page.locator("main").getByText(/^Could not read/)).toHaveCount(0);
        await noSidewaysScroll(page, `${view.path} ${size.name} ${theme}`);
        await context.close();
      }
    });
  }
}

test("inside ME Pass on Testnet at 375 px: the cover pool, a round's funders and the agent form fit, with full-size tap targets", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await installWorld(page, { noWallet: true });
  await fakeMainnet(page);
  await installMePass(page, "ok");
  await chooseNetwork(page, "testnet");
  for (const [path, ready] of [
    ["/services", "cover-pool"],
    ["/rounds/2", "round-contributions"],
    ["/agents/new", "agent-services-mode"],
  ] as const) {
    await openInMePass(page, path);
    await expect(page.getByTestId("wallet-chip")).toContainText(FAKE_ADDRESS.slice(0, 9));
    await expect(page.getByTestId(ready)).toBeVisible();
    await noSidewaysScroll(page, `${path} in ME Pass`);
    const small = await page.evaluate(() =>
      [...document.querySelectorAll("main button, main label:has(input[type=radio])")]
        .filter((el) => el.getBoundingClientRect().height > 0)
        .map((el) => ({ text: (el.textContent ?? "").trim().slice(0, 40), height: Math.round(el.getBoundingClientRect().height) }))
        .filter((el) => el.height < 40),
    );
    expect(small, `${path} in ME Pass: tap targets under 40 px`).toEqual([]);
  }
});
