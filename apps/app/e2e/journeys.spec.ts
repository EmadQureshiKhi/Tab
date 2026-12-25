/**
 * The owner, service and community journeys in a real browser, against the
 * fake chain and the fake wallet in `world.ts`: connect, a refused identity,
 * adding an agent through the sign sheet, a dispute, a settle that shows each
 * recipient's ME ID, a round's AI draft review, and the paused status bar.
 */

import { expect, test, type Page } from "@playwright/test";

import { agentKey, APPROVER_B, BOOK, COLLECTOR, DID, GOOD_SUMMARY, INDEXER_PAYOUT_HASH, installWorld, NO_ID, OWNER, PAYEE_A, ROUNDS, VAULT, walletRequests } from "./world";

const READY = { waitUntil: "domcontentloaded" } as const;

async function connect(page: Page): Promise<void> {
  await page.goto("/connect", READY);
  await page.getByTestId("connect-mewallet").click();
  await expect(page.getByRole("heading", { name: "Connected" })).toBeVisible();
}

/** Signs whatever the sheet shows and waits for it to go final; `last` waits for the sheet to close. */
async function signSheet(page: Page, last = true): Promise<void> {
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByTestId("sheet-sentence")).toBeVisible();
  await sheet.getByTestId("sheet-sign").click();
  await expect(sheet.getByText(/^Final in block/)).toBeVisible();
  await sheet.getByTestId("sheet-done").click();
  if (last) await expect(sheet).toBeHidden();
}

test("connect: the extension is found, connects, and the masthead shows the address", async ({ page }) => {
  await installWorld(page);
  await page.goto("/connect", READY);
  await expect(page.getByText("Found")).toBeVisible();
  await page.getByTestId("connect-mewallet").click();
  await expect(page.getByRole("heading", { name: "Connected" })).toBeVisible();
  await expect(page.getByTestId("wallet-chip")).toContainText(OWNER.slice(0, 9));
});

test("connect: a browser with no wallet is told what to do", async ({ page }) => {
  await installWorld(page, { noWallet: true });
  await page.goto("/connect", READY);
  await expect(page.getByText("No wallet found in this browser")).toBeVisible();
  await expect(page.getByText("install the Meta Earth Wallet extension or Keplr")).toBeVisible();
});

test("identity: an address with no ME ID is refused in the exact words, and cannot register", async ({ page }) => {
  await installWorld(page, { address: NO_ID });
  await connect(page);
  await page.goto("/identity", READY);
  await expect(page.getByTestId("identity-card")).toContainText("This address has no ME ID; use your main ME Pass address.");
  await expect(page.getByTestId("register-owner")).toHaveCount(0);
});

test("identity: a level-2 owner sees their verified card and their owner record", async ({ page }) => {
  await installWorld(page);
  await connect(page);
  await page.goto("/identity", READY);
  await expect(page.getByTestId("identity-card")).toContainText("Verified human, KYC level 2, region Kenya (ken).");
  await expect(page.getByText("Registered owner")).toBeVisible();
});

test("identity: delegated settlement lists the grant in force, and the extension is told it cannot sign a grant", async ({ page }) => {
  await installWorld(page);
  await connect(page);
  await page.goto("/identity", READY);
  const panel = page.locator("#delegated-settlement");
  await expect(panel).toContainText("Delegated settlement");
  await expect(panel.getByTestId("delegation-grants")).toContainText("0.025 MEC");
  await expect(panel.getByTestId("delegation-grants")).toContainText("2027-01-31 10:00 UTC");
  await expect(panel).toContainText("The Meta Earth Wallet extension signs contract calls only");
  await expect(panel.getByTestId("delegation-grant")).toBeDisabled();
  await expect(panel.getByTestId("delegation-revoke")).toBeDisabled();
});

test("add an agent: the key is checked, the sheet explains it, the wallet gets exactly add_agent", async ({ page }) => {
  await installWorld(page);
  const key = await agentKey();
  await connect(page);
  await page.goto("/agents/new", READY);
  await page.getByLabel("Paste what tab agent new printed").fill(`address  ${key.address}\npubkey   ${key.pubkey}\nconsent  ${key.consent}`);
  await expect(page.getByLabel("Agent address")).toHaveValue(key.address);
  await expect(page.getByTestId("consent-valid")).toContainText("this agent key agreed to work for ME ID 2612129581092");
  await page.getByLabel("Name").fill("research-bot");
  await page.getByLabel("Spending cap in MEC").fill("0.5");
  await expect(page.getByTestId("sponsor-toggle")).toHaveCount(0);
  await page.getByTestId("agent-submit").click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByTestId("sheet-sentence")).toContainText(/agent/i);
  await expect(sheet).toContainText("Message hash");
  await signSheet(page);
  const [request] = await walletRequests(page);
  expect(request?.contractAddress).toBe(BOOK);
  const msg = request?.msg["add_agent"] as Record<string, unknown>;
  expect(msg["agent"]).toBe(key.address);
  expect(msg["pubkey"]).toBe(key.pubkey);
  expect(msg["caps"]).toEqual([{ denom: "umec", max_spend: "50000000" }]);
  // The signature travels once the deployed interface takes it, and never before.
  expect(msg["signature"] === undefined || msg["signature"] === key.consent).toBe(true);
  await expect(page.getByText("Agent added.")).toBeVisible();
});

test("dispute: an open charge is flagged with its amount escrowed", async ({ page }) => {
  await installWorld(page);
  await connect(page);
  await page.goto("/charges", READY);
  await expect(page.getByTestId("delivery-row").first()).toContainText("research-bot called tab.demo.a verify 3 times at 0.001 MEC each");
  await expect(page.getByTestId("dispute-row")).toContainText("Waiting for the service");
  await page.getByTestId("dispute-open").first().click();
  await page.getByLabel("What went wrong?").fill("The call returned an error");
  await page.getByTestId("dispute-submit").click();
  await signSheet(page);
  const [request] = await walletRequests(page);
  expect(Object.keys(request?.msg ?? {})).toEqual(["open_dispute"]);
  expect((request?.msg["open_dispute"] as Record<string, unknown>)["seq"]).toBe(4);
  expect(request?.funds).toEqual([{ denom: "umec", amount: "300000" }]);
});

test("settle: the sheet names each recipient with their ME ID, and the wallet pays exactly what is due", async ({ page }) => {
  await installWorld(page);
  await connect(page);
  await page.goto("/settle?service=tab.demo.a&denom=umec", READY);
  await expect(page.getByText("You pay now")).toBeVisible();
  await page.getByTestId("settle-submit").click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByText(COLLECTOR)).toBeVisible();
  await expect(sheet.getByText("Verified human, KYC level 2, region Kenya (ken)").first()).toBeVisible();
  await signSheet(page);
  const [request] = await walletRequests(page);
  expect(request?.msg).toEqual({ settle: { denom: "umec", did: "2612129581092", service_id: "tab.demo.a", through_seq: 4 } });
  expect(request?.funds).toEqual([{ denom: "umec", amount: "600000" }]);
});

test("round: the AI draft is reviewed with its flagged line, then proposed, filled and sealed in order", async ({ page }) => {
  await installWorld(page);
  await connect(page);
  await page.goto("/rounds/2", READY);
  await page.getByLabel("Task records (CSV)").fill("address,task,hours\nme1...,cleanup,4");
  await page.getByTestId("draft-request").click();
  const review = page.getByTestId("draft-review");
  await expect(review).toBeVisible();
  await expect(review.getByTestId("flagged-line")).toContainText("Outside the round's region");
  await expect(review.getByTestId("draft-line")).toHaveCount(2);
  await review.getByTestId("draft-propose").click();
  for (let step = 0; step < 3; step += 1) await signSheet(page, step === 2);
  const requests = await walletRequests(page);
  expect(requests.map((r) => Object.keys(r.msg)[0])).toEqual(["propose_split", "append_lines", "seal_split"]);
  expect(requests.every((r) => r.contractAddress === ROUNDS)).toBe(true);
});

test("status bar: no new block for two minutes says ME Network paused", async ({ page }) => {
  await installWorld(page, { halted: true });
  await page.goto("/home", READY);
  // An old block time counts only once a second read shows no new block (about 15 s later).
  await expect(page.getByTestId("status-paused")).toContainText("ME Network paused.", { timeout: 30_000 });
});

test("home: every open tab says by when it is settled", async ({ page }) => {
  await installWorld(page);
  await connect(page);
  await page.goto("/home", READY);
  await expect(page.getByText(/^Settle by \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC$/)).toHaveCount(2);
});

test("settle link: the amount in the link is only compared, and a link for the other network is not followed", async ({ page }) => {
  await installWorld(page);
  await connect(page);
  await page.goto("/settle?did=2612129581092&service=tab.demo.a&denom=umec&through=4&amount=900000&chain=mechain_400-1", READY);
  await expect(page.getByText("The amount changed since the link was made")).toBeVisible();
  await expect(page.getByTestId("settle-submit")).toContainText("0.006 MEC");
  await page.goto("/settle?did=2612129581092&service=tab.demo.a&denom=umec&chain=me-chain", READY);
  await expect(page.getByText("This link is for ME Network Mainnet")).toBeVisible();
  await page.goto("/settle?did=x&service=tab.demo.a&denom=umec", READY);
  await expect(page.getByText("This settle link is not valid")).toBeVisible();
});

test("round payout: a skipped line is paid again by name, and the sheet marks that payee paid", async ({ page }) => {
  await installWorld(page);
  await connect(page);
  await page.goto("/rounds/3", READY);
  await expect(page.getByText("2 of 3 processed")).toBeVisible();
  await expect(page.getByTestId("round-close")).toBeDisabled();
  await page.getByTestId("retry-line").click();
  const sheet = page.getByRole("dialog");
  await sheet.getByTestId("sheet-sign").click();
  await expect(sheet.getByText(/^Final in block/)).toBeVisible();
  await expect(sheet.getByText("Paid", { exact: true })).toBeVisible();
  const [request] = await walletRequests(page);
  expect(request?.msg).toEqual({ pay_lines: { indices: [1], round_id: 3 } });
});

test("service: a paused service says what it refuses, a queued change shows its window, and an expired one can be pruned", async ({ page }) => {
  await installWorld(page);
  await connect(page);
  await page.goto("/services", READY);
  await expect(page.getByText("Paused", { exact: true })).toBeVisible();
  await page.goto("/services/other.verify", READY);
  await expect(page.getByText("agents cannot authorise it or prepay it", { exact: false })).toBeVisible();
  await page.goto("/services/tab.demo.a", READY);
  await expect(page.getByTestId("pending-change").first()).toContainText("Applies from");
  await page.getByRole("button", { name: "Prune" }).click();
  await expect(page.getByRole("dialog").getByTestId("sheet-sentence")).toBeVisible();
});

test("indexer: the dispute inbox, receipts and payment history come from it while it is healthy, and say so", async ({ page }) => {
  await installWorld(page);
  await connect(page);
  await expect(page.getByText("index 2 blocks behind")).toBeVisible();
  await page.goto("/services/tab.demo.a", READY);
  await expect(page.getByText("ME ID 2612129581092, delivery 3", { exact: false })).toBeVisible();
  await expect(page.getByTestId("read-source")).toHaveText("From the indexer, 2 blocks behind the chain.");
  await page.goto(`/receipts/${PAYEE_A}`, READY);
  await expect(page.getByText(INDEXER_PAYOUT_HASH)).toBeVisible();
  await expect(page.getByTestId("read-source")).toContainText("From the indexer");
  await page.goto("/settle?service=tab.demo.a&denom=umec", READY);
  await page.getByTestId("settle-submit").click();
  await expect(page.getByRole("dialog").getByTestId("history-source")).toContainText("Payment history: From the indexer");
});

test("indexer: far behind, the app reads the node instead and says the list may be incomplete", async ({ page }) => {
  await installWorld(page, { indexer: "behind" });
  await connect(page);
  await expect(page.getByText("index 50 blocks behind, not used")).toBeVisible();
  await page.goto("/services/tab.demo.a", READY);
  await expect(page.getByTestId("read-source")).toHaveText("Read from the node because the indexer is 50 blocks behind; this may be incomplete.");
  // Found through RPC tx_search: the node's REST search refuses contract event types.
  await expect(page.getByText("ME ID 2612129581092, delivery 3", { exact: false })).toBeVisible();
});

test("an address with a verified ME ID that has not registered sees the register step on every owner screen, not an error", async ({ page }) => {
  await installWorld(page, { address: APPROVER_B });
  await connect(page);
  for (const [path, title] of [["/home", "Home"], ["/charges", "Charges"], ["/agents", "Apps and agents"], ["/settle?service=tab.demo.a&denom=umec", "Settle a tab"]] as const) {
    await page.goto(path, READY);
    await expect(page.getByRole("heading", { name: title, exact: true })).toBeVisible();
    await expect(page.getByText("This address is not registered as an owner yet")).toBeVisible();
    await expect(page.getByText("Could not read")).toHaveCount(0);
  }
});

test("settle everything due: one settle_batch for every tab with exact funds, and the checked AI summary beside it", async ({ page }) => {
  await installWorld(page);
  await connect(page);
  await page.goto("/home", READY);
  await page.getByTestId("settle-all").click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByTestId("ai-summary")).toContainText(GOOD_SUMMARY);
  await expect(sheet.getByTestId("ai-summary")).toContainText("AI-written summary");
  await signSheet(page);
  const [request] = await walletRequests(page);
  expect(request?.msg).toEqual({
    settle_batch: {
      items: [
        { denom: "umec", did: "2612129581092", service_id: "tab.demo.a", through_seq: 4 },
        { denom: "umec", did: "2612129581092", service_id: "other.verify", through_seq: 1 },
      ],
    },
  });
  expect(request?.funds).toEqual([{ denom: "umec", amount: "700000" }]);
});

test("an AI summary that states a figure the explanation does not is never shown", async ({ page }) => {
  await installWorld(page, { aiSummary: "bad" });
  await connect(page);
  await page.goto("/settle?service=tab.demo.a&denom=umec", READY);
  await page.getByTestId("settle-submit").click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByTestId("sheet-sign")).toBeVisible();
  await page.waitForTimeout(1500);
  await expect(sheet.getByTestId("ai-summary")).toHaveCount(0);
});

test("a service owner queues new prices as one change, and cancels a change they proposed", async ({ page }) => {
  await installWorld(page, { address: COLLECTOR });
  await connect(page);
  await page.goto("/services/tab.demo.a", READY);
  await expect(page.getByText("Change this service")).toBeVisible();
  await page.locator("#change-price-0").fill("0.0015");
  await page.locator("#change-price-1").fill("");
  await page.getByTestId("queue-change").click();
  await signSheet(page);
  await page.getByTestId("cancel-change").first().click();
  await signSheet(page);
  const requests = await walletRequests(page);
  expect(requests[0]?.msg).toEqual({
    queue_change: {
      change: { set_prices: { prices: [{ denom: "umec", tool: "summarise", unit_price: null }, { denom: "umec", tool: "verify", unit_price: "150000" }] } },
      target: { service: { service_id: "tab.demo.a" } },
    },
  });
  expect(requests[1]?.msg).toEqual({ cancel_change: { change_id: 7 } });
});

test("vault (phase two): a lender sees only realised figures and deposits exactly what they typed, explained first", async ({ page }) => {
  await installWorld(page);
  await connect(page);
  await page.goto("/vault", READY);
  await expect(page.getByText("Phase two, testnet").first()).toBeVisible();
  await expect(page.getByTestId("price-history")).toBeVisible();
  await expect(page.getByTestId("vault-service")).toContainText("tab.demo.a");
  await expect(page.locator("body")).not.toContainText(/\b(APY|APR|projected|expected return)\b/i);
  await page.getByLabel("Deposit (MEC)").fill("0.25");
  await page.getByTestId("vault-deposit").click();
  await expect(page.getByRole("dialog").getByTestId("sheet-sentence")).toContainText(/lend 0\.25 MEC to Tab Vault/i);
  await signSheet(page);
  const [request] = await walletRequests(page);
  expect(request?.contractAddress).toBe(VAULT);
  expect(request?.msg).toEqual({ deposit: {} });
  expect(request?.funds).toEqual([{ denom: "umec", amount: "25000000" }]);
});

test("vault (phase two): a curated service's owner reads a person's tab and takes an advance through its last open delivery", async ({ page }) => {
  await installWorld(page, { address: COLLECTOR });
  await connect(page);
  await page.goto("/services/tab.demo.a", READY);
  await page.getByLabel("The person's ME ID (DID)").fill(DID);
  await page.getByTestId("finance-read").click();
  await expect(page.getByTestId("financing-offer")).toContainText("2 to 4, 2 open");
  await page.getByTestId("finance-advance").click();
  await expect(page.getByRole("dialog").getByTestId("sheet-sentence")).toContainText(/Tab Vault for cash now/);
  await signSheet(page);
  await page.getByTestId("finance-pay").click();
  await signSheet(page);
  const requests = await walletRequests(page);
  expect(requests[0]?.contractAddress).toBe(VAULT);
  expect(requests[0]?.msg).toEqual({ advance: { service_id: "tab.demo.a", did: DID, denom: "umec", through_seq: 4 } });
  expect(requests[1]?.msg).toEqual({ pay_service: { service_id: "tab.demo.a" } });
});

/* ---------------------------------------------------------------- looking without a wallet */

test("no wallet: Home, Charges, Apps and Identity show the live example, and a button opens a sheet nobody can sign", async ({ page }) => {
  await installWorld(page, { noWallet: true });
  await page.goto("/home", READY);
  const banner = page.getByTestId("example-banner");
  await expect(banner).toContainText("Live example: Tab's Testnet account");
  await expect(page.getByTestId("wallet-chip")).toHaveText("CONNECT");
  await expect(page.getByRole("heading", { name: "Open tabs" })).toBeVisible();
  await expect(page.getByText("Verified human, KYC level 2, region Kenya (ken).")).toBeVisible();
  await expect(page.getByRole("link", { name: "Add an agent" })).toHaveCount(0);
  await page.getByTestId("settle-all").click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByTestId("sheet-preview")).toBeVisible();
  await expect(sheet.getByTestId("sheet-sentence")).toBeVisible();
  await expect(sheet.getByTestId("sheet-sign")).toBeDisabled();
  await expect(sheet).toContainText("Connect a wallet to sign.");
  await sheet.getByRole("button", { name: "Cancel" }).click();
  await expect(sheet).toBeHidden();

  await page.getByRole("link", { name: "Settle", exact: true }).first().click();
  await expect(page.getByRole("heading", { name: "Where the money goes" })).toBeVisible();

  await page.goto("/charges", READY);
  await expect(banner).toBeVisible();
  await expect(page.getByTestId("delivery-row").first()).toBeVisible();

  await page.goto("/agents", READY);
  await expect(banner).toBeVisible();
  await page.getByRole("link", { name: /research-bot/ }).click();
  await expect(page.getByRole("heading", { name: "Spent against its caps" })).toBeVisible();
  await expect(banner).toBeVisible();

  // Every example page has one button that opens a bill the account paid, or a dispute of it, as it stood then.
  await page.goto("/charges", READY);
  await page.getByRole("button", { name: "Try a dispute" }).click();
  await expect(sheet.getByTestId("sheet-preview")).toContainText("already paid, shown as it stood before");
  await expect(sheet.getByTestId("sheet-sentence")).toContainText("dispute");
  await expect(sheet).toContainText("0.001 MEC");
  await expect(sheet.getByText("The contract will refuse this")).toHaveCount(0);
  await expect(sheet.getByTestId("sheet-sign")).toBeDisabled();
  await sheet.getByRole("button", { name: "Cancel" }).click();
  await page.goto("/agents", READY);
  await page.getByRole("button", { name: "Try paying a bill" }).click();
  await expect(sheet.getByTestId("sheet-sentence")).toContainText("You pay 0.001 MEC to settle delivery 1 of the tab");
  await expect(sheet.getByRole("region", { name: "Who receives money" })).toContainText("Collection address");
  await expect(sheet.getByText("The contract will refuse this")).toHaveCount(0);
  await sheet.getByRole("button", { name: "Cancel" }).click();

  await page.goto("/identity", READY);
  await expect(banner).toBeVisible();
  await expect(page.getByTestId("identity-card")).toContainText("Verified human, KYC level 2");
  await expect(page.getByTestId("register-owner")).toHaveCount(0);
});

test("no wallet on Mainnet: no one's account is shown, and one press opens the live example on Testnet", async ({ page }) => {
  await installWorld(page, { noWallet: true });
  await page.context().addCookies([{ name: "tab-network", value: "mainnet", url: page.url() === "about:blank" ? "http://127.0.0.1" : page.url() }]);
  for (const path of ["/home", "/charges", "/agents", "/identity"]) {
    await page.goto(path, READY);
    await expect(page.getByTestId("example-elsewhere")).toContainText("The owners on Mainnet are real people");
    await expect(page.getByTestId("example-banner")).toHaveCount(0);
    await expect(page.getByTestId("identity-card")).toHaveCount(0);
  }
  await page.goto("/home", READY);
  // The switch works once the page has hydrated. The gate's words are in the server's HTML, so
  // they do not show that it has, and a press before then does nothing: under load the first
  // press was lost. It is pressed until the banner shows, and never again once it does.
  await expect(page.getByTestId("example-elsewhere")).toContainText("The owners on Mainnet are real people");
  await expect(async () => {
    if (await page.getByTestId("example-banner").isVisible()) return;
    await page.getByTestId("example-switch").click({ timeout: 2_000 }).catch(() => undefined);
    await expect(page.getByTestId("example-banner")).toBeVisible({ timeout: 5_000 });
  }).toPass({ timeout: 30_000 });
});

test("connecting a wallet replaces the example with the person's own account", async ({ page }) => {
  await installWorld(page);
  await page.goto("/home", READY);
  await expect(page.getByTestId("example-banner")).toBeVisible();
  await connect(page);
  await page.goto("/home", READY);
  await expect(page.getByRole("heading", { name: "Open tabs" })).toBeVisible();
  await expect(page.getByTestId("example-banner")).toHaveCount(0);
  await expect(page.getByRole("link", { name: "Add an agent" })).toBeVisible();
});

test("a refunded charge on tab-book 0.5.0: the agent page says it still counts, and one signature raises the cap by exactly that", async ({ page }) => {
  await installWorld(page, { refunded: true, versions: "v1" });
  const key = await agentKey();
  await connect(page);
  await page.goto(`/agents/${key.address}`, READY);
  await expect(page.getByTestId("refund-note")).toContainText("0.003 MEC of this was refunded");
  await page.getByTestId("restore-cap").click();
  await signSheet(page);
  const [request] = (await walletRequests(page)).slice(-1);
  expect(request?.contractAddress).toBe(BOOK);
  expect(request?.msg).toEqual({ update_agent: { agent: key.address, caps: [{ denom: "umec", max_spend: "50300000" }] } });
});
