/**
 * Approving a website or an agent, in a real browser: the page Tab opens for a
 * request, beside a website that runs the kit itself and a chain that takes
 * what the fake wallet signs. Nothing is stubbed between the button and the
 * website's first charge.
 */

import { expect, test, type Page } from "@playwright/test";

import { APP_LABEL, showConnectCode } from "@tabai/chain";

import { installShop, PHOTO, SHOP, type Shop } from "./connect-world";
import { BOOK, DID, OWNER, walletRequests } from "./world";

const READY = { waitUntil: "domcontentloaded" } as const;

/** The wallet used last time, so a page finds it on its own. */
async function withWallet(page: Page, address = OWNER): Promise<void> {
  await page.addInitScript(`localStorage.setItem("tab-wallet", ${JSON.stringify(JSON.stringify({ kind: "mewallet", address }))})`);
}

async function sign(page: Page): Promise<void> {
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByTestId("sheet-sentence")).toBeVisible();
  await sheet.getByTestId("sheet-sign").click();
  await expect(sheet.getByText(/^Final in block/)).toBeVisible();
  await sheet.getByTestId("sheet-done").click();
  await expect(sheet).toBeHidden();
}

async function noSidewaysScroll(page: Page, label: string): Promise<void> {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  expect(overflow, `${label}: the page scrolls sideways`).toBeLessThanOrEqual(0);
}

const kinds = (shop: Shop): string[] => shop.asked.map((asked) => asked.type);

test("a website: who asks, what is allowed, one signature, and the website charges; then it is stopped in one press", async ({ page, baseURL }) => {
  const shop = await installShop(page, baseURL ?? "");
  await withWallet(page);
  const { url, code } = await shop.invite("anna", { account: "anna@example.com" });
  await page.goto(url, READY);
  await expect(page.getByRole("heading", { name: `Let ${SHOP} charge your tab?` })).toBeVisible();
  await expect(page.getByTestId("approve-site")).toContainText("shop.example");
  await expect(page.getByTestId("approve-site")).toContainText("Confirmed");
  await expect(page.getByText("anna@example.com")).toBeVisible();
  await expect(page.getByTestId("approve-code")).toHaveText(showConnectCode(code));
  await expect(page.getByRole("list", { name: "Prices" })).toContainText("photo");
  await expect(page.getByLabel(/The most it can ever charge you/)).toHaveValue("0.5");
  await expect(page.getByText("Within 5 minutes of each charge")).toBeVisible();
  await expect(page.getByTestId("approve-submit")).toBeVisible();
  // Looking told the website nothing about who looked.
  expect(kinds(shop)).toEqual(["prove"]);
  expect(JSON.stringify(shop.asked)).not.toContain(DID);

  await page.getByLabel(/The most it can ever charge you/).fill("0.2");
  await page.getByTestId("approve-submit").click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByTestId("sheet-sentence")).toHaveText(new RegExp(`^You let ${SHOP.replace(".", "\\.")} charge you up to 0\\.2 MEC in total until .* which can be used with no other service\\.$`));
  await sign(page);
  await expect(page.getByTestId("approve-done")).toContainText(`${SHOP} can charge your tab`);
  await expect(page.getByRole("heading", { name: "Approved" })).toBeFocused();
  expect(kinds(shop)).toEqual(["prove", "consent", "landed"]);
  const [request] = await walletRequests(page);
  expect(request?.contractAddress).toBe(BOOK);
  const added = request?.msg["add_agent"] as Record<string, unknown>;
  expect(added).toMatchObject({ caps: [{ denom: "umec", max_spend: "20000000" }], label: APP_LABEL, services: [SHOP] });
  await expect(page.getByTestId("approve-back")).toHaveAttribute("href", "https://shop.example/");

  const charged = await shop.connect.charge("anna", { tool: "photo", id: "photo-1" });
  expect(charged.ok).toBe(true);
  expect(shop.chain.tabs.get(`${DID} ${SHOP} umec`)?.deliveries).toHaveLength(1);

  await page.getByRole("link", { name: "See your apps and agents" }).click();
  await expect(page.getByRole("heading", { name: "Apps and agents" })).toBeVisible();
  const card = page.getByTestId("access-card");
  await expect(card).toContainText(SHOP);
  await expect(card).toContainText("Charges for what you use");
  await expect(card).toContainText("0.01");
  await expect(card).toContainText("Active");
  await card.getByTestId("access-stop").click();
  await expect(page.getByRole("dialog").getByRole("heading", { name: `Stop ${SHOP}` })).toBeVisible();
  await sign(page);
  await expect(page.getByText("Nothing can charge your tab now.")).toBeVisible();
  const refused = await shop.connect.charge("anna", { tool: "photo", id: "photo-2" });
  expect(refused.ok ? "charged" : refused.error.code).toBe("STOPPED");
});

test("a plan: its price, its payments and its end are shown and fixed, and its first payment is taken once", async ({ page, baseURL }) => {
  const shop = await installShop(page, baseURL ?? "");
  await withWallet(page);
  await page.goto((await shop.invite("anna", { plan: "pro" })).url, READY);
  await expect(page.getByRole("heading", { name: `Pay ${SHOP} 0.05 MEC every month?` })).toBeVisible();
  const plan = page.getByTestId("approve-plan");
  await expect(plan).toContainText("12, then it ends");
  await expect(plan).toContainText("Due as soon as you approve");
  await expect(page.getByText("The first payment goes on your tab once you approve", { exact: false })).toBeVisible();
  await expect(page.getByText(`${SHOP} takes a payment as each month begins.`, { exact: false })).toContainText("the most it could ever take, even at once, is 0.6 MEC");
  await expect(plan).toContainText("0.6");
  await expect(page.locator("input")).toHaveCount(0);
  await page.getByTestId("approve-submit").click();
  await sign(page);
  await expect(page.getByTestId("approve-done")).toContainText("can charge your tab");
  const first = await shop.connect.subscription("anna", "pro");
  expect(first.ok && first.value.active).toBe(true);
  const again = await shop.connect.subscription("anna", "pro");
  expect(again.ok && again.value.active).toBe(true);
  expect(shop.chain.tabs.get(`${DID} ${SHOP} umec`)?.deliveries).toHaveLength(1);

  await page.goto("/agents", READY);
  await expect(page.getByTestId("access-card")).toContainText("Plan pro: 0.05 MEC every month, 12 times");
  await page.getByTestId("access-card").getByRole("link", { name: SHOP }).click();
  await expect(page.getByRole("heading", { name: SHOP })).toBeVisible();
  await expect(page.getByRole("link", { name: "Edit" })).toHaveCount(0);
  await page.goto(`${page.url()}/edit`, READY);
  await expect(page.getByText("A plan cannot be changed")).toBeVisible();
  await page.goto("/charges", READY);
  await expect(page.getByText(/photo\.shop charged your plan pro once for 0\.05 MEC/)).toBeVisible();
});

test("a newcomer opens their tab and approves without leaving the page: two signatures", async ({ page, baseURL }) => {
  const shop = await installShop(page, baseURL ?? "", { registered: false, before: (chain) => chain.setLimit(DID, "umec", 0n) });
  await page.goto((await shop.invite("anna")).url, READY);
  // No wallet is connected yet: it is chosen here.
  await expect(page.getByRole("heading", { name: "Choose a wallet" })).toBeVisible();
  await page.getByTestId("connect-mewallet").click();
  await expect(page.getByRole("heading", { name: "First, open your tab" })).toBeVisible();
  await page.getByTestId("approve-register").click();
  await sign(page);
  await expect(page.getByText("Credit you start with")).toBeVisible();
  await page.getByTestId("approve-submit").click();
  await sign(page);
  await expect(page.getByTestId("approve-done")).toContainText("can charge your tab");
  expect((await walletRequests(page)).map((request) => Object.keys(request.msg)[0])).toEqual(["register_owner", "add_agent"]);
});

test("a website whose server cannot be reached is named as not confirmed, and is approved through the relay", async ({ page, baseURL }) => {
  const shop = await installShop(page, baseURL ?? "", { siteDown: true });
  await withWallet(page);
  const { url, ticket } = await shop.invite("anna");
  await page.goto(url, READY);
  await expect(page.getByTestId("approve-site")).toContainText("Not confirmed");
  await expect(page.getByText(/shop\.example did not answer when Tab asked/)).toBeVisible();
  await page.getByTestId("approve-submit").click();
  await expect(page.getByText(`Waiting for ${SHOP} to answer.`, { exact: false })).toBeVisible();
  // What the website's own page does every few seconds while it waits.
  await shop.connect.progress("anna", ticket);
  await sign(page);
  // It reaches the chain by itself on the website's next look.
  const seen = await shop.connect.connection("anna", { wait: true });
  expect(seen.ok && seen.value.state).toBe("active");
  await expect(page.getByTestId("approve-done")).toContainText("can charge your tab");
});

test("a website on this machine is approved through the relay", async ({ page, baseURL }) => {
  const shop = await installShop(page, baseURL ?? "", { siteUrl: "http://localhost:3000" });
  await withWallet(page);
  const { url, ticket } = await shop.invite("anna");
  await page.goto(url, READY);
  await expect(page.getByTestId("approve-site")).toContainText("localhost:3000");
  await expect(page.getByText("It did not say")).toBeVisible();
  await expect(page.getByText("what you approve pays for the account that asked", { exact: false })).toBeVisible();
  await expect(page.getByText("localhost:3000 runs on somebody's own computer", { exact: false })).toBeVisible();
  await page.getByTestId("approve-submit").click();
  await expect(page.getByText("Keep its page open.", { exact: false })).toBeVisible();
  await shop.connect.progress("anna", ticket);
  await sign(page);
  await shop.connect.connection("anna", { wait: true });
  await expect(page.getByTestId("approve-done")).toContainText("can charge your tab");
  await expect(page.getByTestId("approve-back")).toHaveText("Back to localhost:3000");
});

test("turning it down tells the website and signs nothing; the link is of no use after", async ({ page, baseURL }) => {
  const shop = await installShop(page, baseURL ?? "");
  await withWallet(page);
  const { url, code, ticket } = await shop.invite("anna");
  await page.goto(url, READY);
  // A relay that does not answer has turned nothing down.
  await page.route("**/v1/connect/requests/*/decline", (route) => route.abort("connectionrefused"), { times: 1 });
  await page.getByTestId("approve-decline").click();
  await expect(page.getByText("Tab could not reach everything it needs. Try again in a moment.")).toBeVisible();
  expect(shop.relayed.get(code)?.declined).toBe(false);
  await page.getByTestId("approve-decline").click();
  await expect(page.getByRole("heading", { name: "Turned down" })).toBeVisible();
  await expect(page.getByRole("heading", { name: "Turned down" })).toBeFocused();
  expect(shop.relayed.get(code)?.declined).toBe(true);
  const seen = await shop.connect.progress("anna", ticket);
  expect(seen.ok && seen.value.status).toBe("declined");
  expect(await walletRequests(page)).toEqual([]);
  await page.goto(url, READY);
  await expect(page.getByTestId("approve-refused")).toContainText("This request was turned down");
});

test("an agent asks with a code: its name, its caps and what it may use; it is on the list as an agent", async ({ page, baseURL }) => {
  const shop = await installShop(page, baseURL ?? "");
  await withWallet(page);
  const { code, address } = shop.agent("Research bot", { services: [SHOP] });
  await page.goto("/agents", READY);
  await page.getByTestId("enter-code-link").click();
  await page.getByRole("textbox", { name: "Code" }).fill("nope");
  await page.getByTestId("approve-open").click();
  await expect(page.getByText("A code has eight letters and digits", { exact: false })).toBeVisible();
  // As a person types it: small letters, a dash.
  await page.getByRole("textbox", { name: "Code" }).fill(showConnectCode(code).toLowerCase());
  await page.getByTestId("approve-open").click();
  await expect(page.getByRole("heading", { name: "Give an agent called “Research bot” a spending limit?" })).toBeVisible();
  await expect(page.getByTestId("approve-unnamed")).toContainText("Nobody checked this name");
  await expect(page.getByText("your terminal shows this code and this key", { exact: false })).toBeVisible();
  await expect(page.getByText(address).first()).toBeVisible();
  await page.getByTestId("approve-submit").click();
  await sign(page);
  await expect(page.getByTestId("approve-done")).toContainText("Research bot can use your tab");
  // It needs a little MEC of its own; this wallet cannot pay its fees for it.
  await expect(page.getByTestId("agent-fees")).toContainText("Send it some. With Keplr you can pay its fees");
  await expect(page.getByTestId("agent-fees")).toContainText(address);
  expect(shop.chain.agents.get(address)?.did).toBe(DID);
  await page.goto("/agents", READY);
  await expect(page.getByRole("heading", { name: "Agents", exact: true })).toBeVisible();
  await expect(page.getByTestId("access-card")).toContainText("Research bot");
  // One that has ended can still be stopped, which makes room for another.
  const held = shop.chain.agents.get(address);
  if (held === undefined) throw new Error("no such agent");
  shop.chain.agents.set(address, { ...held, expiry: 1 });
  await page.reload(READY);
  await page.getByText("Over: 1 that can no longer charge you").click();
  await expect(page.getByText("one that has ended counts until you stop it", { exact: false })).toBeVisible();
  await page.getByTestId("access-stop").click();
  await sign(page);
  await expect(page.getByTestId("access-card")).toContainText("Revoked");
  await expect(page.getByTestId("access-stop")).toHaveCount(0);
});

test("somebody quicker than the website's answer reads that it gave none before signing", async ({ page, baseURL }) => {
  const shop = await installShop(page, baseURL ?? "");
  await withWallet(page);
  let answer = (): void => undefined;
  const late = new Promise<void>((resolve) => (answer = resolve));
  await page.route("https://shop.example/tab/answer", async (route) => {
    await late;
    await route.abort("connectionrefused");
  });
  await page.goto((await shop.invite("anna")).url, READY);
  await expect(page.getByTestId("approve-site")).toContainText("Checking");
  await page.getByTestId("approve-submit").click();
  await expect(page.getByTestId("approve-submit")).toContainText(`Asking ${SHOP}`);
  await expect(page.getByRole("dialog")).toHaveCount(0);
  answer();
  await expect(page.getByText("shop.example did not confirm that this came from it.", { exact: false })).toBeVisible();
  await expect(page.getByTestId("approve-site")).toContainText("Not confirmed");
  expect(await walletRequests(page)).toEqual([]);
  // Pressed again, it goes on: the person has read it.
  await page.getByTestId("approve-submit").click();
  await expect(page.getByText(`Waiting for ${SHOP} to answer.`, { exact: false })).toBeVisible();
});

test("no other website can show Tab inside its own page", async ({ page, baseURL }) => {
  const shop = await installShop(page, baseURL ?? "");
  const { url } = await shop.invite("anna");
  for (const path of [url, "/home", "/"]) {
    const { headers } = await page.request.get(path).then((response) => ({ headers: response.headers() }));
    expect([headers["x-frame-options"], headers["content-security-policy"]]).toEqual(["DENY", "frame-ancestors 'none'"]);
  }
});

test("a page opened again after approving says so, and finishes what was left", async ({ page, baseURL }) => {
  const shop = await installShop(page, baseURL ?? "");
  await withWallet(page);
  const { url } = await shop.invite("anna");
  await page.goto(url, READY);
  await page.getByTestId("approve-submit").click();
  await sign(page);
  await expect(page.getByTestId("approve-done")).toBeVisible();
  await page.goto(url, READY);
  await expect(page.getByTestId("approve-done")).toContainText("can charge your tab");
  expect(await walletRequests(page)).toEqual([]);
});

test("a website that ends it itself is shown so, can still be stopped for good, and can be approved again", async ({ page, baseURL }) => {
  const shop = await installShop(page, baseURL ?? "");
  await withWallet(page);
  await page.goto((await shop.invite("anna")).url, READY);
  await page.getByTestId("approve-submit").click();
  await sign(page);
  await expect(page.getByTestId("approve-done")).toBeVisible();
  await page.goto("/home", READY);
  await expect(page.getByText("Charges for what you use")).toBeVisible();
  expect((await shop.connect.end("anna")).ok).toBe(true);
  await page.goto("/home", READY);
  await expect(page.getByText("Nothing can charge your tab now.", { exact: false })).toBeVisible();
  await page.goto("/agents", READY);
  const card = page.getByTestId("access-card");
  await expect(card).toContainText("Ended by the website");
  await expect(card).toContainText("Stop it too, and it no longer can.");
  await card.getByTestId("access-stop").click();
  await sign(page);
  await expect(page.getByText("Nothing can charge your tab now.")).toBeVisible();
  await page.getByText("Over: 1 that can no longer charge you").click();
  await expect(card).toContainText(SHOP);
  await expect(card.getByTestId("access-stop")).toHaveCount(0);
  await page.goto((await shop.invite("anna")).url, READY);
  await page.getByTestId("approve-submit").click();
  await sign(page);
  await expect(page.getByTestId("approve-done")).toContainText("can charge your tab");
  expect((await shop.connect.charge("anna", { tool: "photo", id: "again" })).ok).toBe(true);
});

test("who cannot approve is told why, and is offered the way out", async ({ page, baseURL }) => {
  const shop = await installShop(page, baseURL ?? "", { kycLevel: 1 });
  await withWallet(page);
  await page.goto((await shop.invite("anna")).url, READY);
  await expect(page.getByText("This needs Advanced Verification")).toBeVisible();
  await expect(page.getByTestId("approve-submit")).toHaveCount(0);
  // An agent of one's own can still prepay with level 1.
  await page.goto(`/approve/${shop.agent("Research bot").code}`, READY);
  await expect(page.getByTestId("approve-submit")).toBeVisible();
  shop.chain.freeze(DID);
  await page.reload(READY);
  await expect(page.getByText("Your apps and agents are frozen")).toBeVisible();
});

test("somebody without a tab and with level 1 is told so before opening one", async ({ page, baseURL }) => {
  const shop = await installShop(page, baseURL ?? "", { kycLevel: 1, registered: false });
  await withWallet(page);
  await page.goto((await shop.invite("anna")).url, READY);
  await expect(page.getByText("This needs Advanced Verification")).toBeVisible();
  await expect(page.getByTestId("approve-register")).toHaveCount(0);
});

test("when somebody else approves first, the second person is told, not asked to sign again", async ({ page, baseURL }) => {
  const shop = await installShop(page, baseURL ?? "");
  await withWallet(page);
  const { url, code } = await shop.invite("anna");
  await page.goto(url, READY);
  await page.getByTestId("approve-submit").click();
  await expect(page.getByTestId("sheet-sentence")).toBeVisible();
  const { key } = JSON.parse(shop.relayed.get(code)?.payload ?? "{}") as { key: string };
  shop.chain.registerOwner({ did: "2612000000099", main: `me1${"q".repeat(38)}` });
  shop.chain.addAgent({ did: "2612000000099", pubkey: Buffer.from(key, "base64"), caps: { umec: 1_000n } });
  await page.getByTestId("sheet-sign").click();
  await page.getByTestId("sheet-done").click();
  await expect(page.getByText("Somebody else approved this")).toBeVisible();
  await expect(page.getByTestId("approve-submit")).toHaveCount(0);
});

test("requests that must not be approved are refused before anybody is asked to sign", async ({ page, baseURL }) => {
  const shop = await installShop(page, baseURL ?? "");
  await withWallet(page);
  const refused = page.getByTestId("approve-refused");

  // Changed on its way.
  const changed = await shop.invite("anna");
  const held = shop.relayed.get(changed.code);
  if (held === undefined) throw new Error("no such request");
  shop.relayed.set(changed.code, { ...held, payload: held.payload.replace("50000000", "90000000") });
  await page.goto(changed.url, READY);
  await expect(refused).toContainText("This request is not valid");

  // Signed by a key that does not run the service.
  const other = await shop.invite("berta");
  shop.chain.setOperator(SHOP, OWNER);
  await page.goto(other.url, READY);
  await expect(refused).toContainText(`${SHOP} did not send this request`);
  shop.chain.setOperator(SHOP, held.request.signer);

  // A plan whose price is no longer the service's.
  const plan = await shop.invite("carla", { plan: "pro" });
  shop.chain.setPrice(SHOP, "pro", "umec", 9_000_000n);
  await page.goto(plan.url, READY);
  await expect(refused).toContainText("The price changed");

  await page.goto("/approve/00000000", READY);
  await expect(page.getByText("No request has this code")).toBeVisible();
  await page.goto("/approve/what", READY);
  await expect(page.getByText("This is not a code")).toBeVisible();
  expect(await walletRequests(page)).toEqual([]);
});

test("a link opens on the network it names the first time, and asks somebody who chose another", async ({ page, baseURL, context }) => {
  const shop = await installShop(page, baseURL ?? "");
  const { code } = await shop.invite("anna");
  await page.goto(`/approve/${code}?chain=me-chain`, READY);
  await expect(page.getByRole("radio", { name: "Mainnet" }).first()).toHaveAttribute("aria-checked", "true");
  await context.clearCookies();
  await context.addCookies([{ name: "tab-network", value: "mainnet", url: baseURL ?? "" }]);
  await page.goto(`/approve/${code}?chain=mechain_400-1`, READY);
  await expect(page.getByText("This link is for ME Network Testnet")).toBeVisible();
  await page.getByRole("button", { name: "Switch network" }).click();
  await expect(page.getByRole("heading", { name: `Let ${SHOP} charge your tab?` })).toBeVisible();
});

test("credit that does not cover it is said before approving", async ({ page, baseURL }) => {
  const shop = await installShop(page, baseURL ?? "", { before: (chain) => chain.setLimit(DID, "umec", PHOTO / 2n) });
  await withWallet(page);
  await page.goto((await shop.invite("anna")).url, READY);
  await expect(page.getByTestId("approve-caution")).toContainText("0.005 MEC of credit left");
  await expect(page.getByTestId("approve-submit")).toBeVisible();
});

for (const width of [320, 375, 768]) {
  test(`the approval page, the code page and the list fit ${width} px`, async ({ page, baseURL }) => {
    await page.setViewportSize({ width, height: 800 });
    const shop = await installShop(page, baseURL ?? "");
    await withWallet(page);
    const { url } = await shop.invite("anna", { account: "a-very-long-account-name-somebody-chose@mail.example.com" });
    await page.goto(url, READY);
    await expect(page.getByTestId("approve-submit")).toBeVisible();
    await noSidewaysScroll(page, "approve");
    for (const id of ["approve-submit", "approve-decline"]) {
      const box = await page.getByTestId(id).boundingBox();
      expect(box?.height, id).toBeGreaterThanOrEqual(40);
    }
    await page.getByTestId("approve-submit").click();
    await sign(page);
    await expect(page.getByTestId("approve-done")).toBeVisible();
    await noSidewaysScroll(page, "approved");
    await page.goto("/agents", READY);
    await expect(page.getByTestId("access-card")).toBeVisible();
    await noSidewaysScroll(page, "apps and agents");
    await page.goto("/approve", READY);
    await noSidewaysScroll(page, "code");
  });
}

test("the menu's links and the wallet beside them never run into each other", async ({ page, baseURL }) => {
  await installShop(page, baseURL ?? "");
  await withWallet(page);
  for (const width of [1024, 1060, 1100, 1180, 1280, 1440]) {
    await page.setViewportSize({ width, height: 800 });
    await page.goto("/agents", READY);
    await expect(page.getByRole("link", { name: /^Connected with/ })).toBeVisible();
    const [docs, network, theme] = await Promise.all([
      page.locator("[data-shell=masthead]").getByRole("link", { name: "DOCS" }).boundingBox(),
      page.locator("[data-shell=masthead]").getByRole("radiogroup", { name: "Network" }).boundingBox(),
      page.locator("[data-shell=theme-toggle]").boundingBox(),
    ]);
    expect((docs?.x ?? 0) + (docs?.width ?? 0), `at ${width} px`).toBeLessThanOrEqual(network?.x ?? 0);
    expect((theme?.x ?? 0) + (theme?.width ?? 0), `at ${width} px`).toBeLessThanOrEqual(width);
  }
});
