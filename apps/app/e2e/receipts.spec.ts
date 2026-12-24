/**
 * `/receipts` in a real browser: the connected wallet's own receipts, the
 * field that looks up any address without a wallet, and the words for an
 * address that is wrong or that no round has named.
 */

import { expect, test, type Page } from "@playwright/test";

import { installWorld, OWNER, PAYEE_A, PAYEE_B } from "./world";

const READY = { waitUntil: "domcontentloaded" } as const;

async function noSidewaysScroll(page: Page): Promise<void> {
  expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
}

/** Types an address and sends it. A press before the page has hydrated still works: the form then goes to the server. */
async function lookUp(page: Page, address: string): Promise<void> {
  await page.getByRole("textbox", { name: /^Look up/ }).fill(address);
  await page.getByTestId("receipt-find").click();
}

for (const size of [
  { name: "phone", viewport: { width: 375, height: 812 } },
  { name: "desktop", viewport: { width: 1280, height: 900 } },
]) {
  test.describe(`receipts (${size.name})`, () => {
    test.use({ viewport: size.viewport });

    test("with no wallet: any address can be looked up, a wrong one is explained at the field, and one no round named says so", async ({ page }) => {
      await installWorld(page, { noWallet: true });
      await page.goto("/receipts", READY);
      await expect(page.getByRole("heading", { level: 1, name: "Receipts" })).toBeVisible();
      // Shown once it is known that no wallet connects on its own, which also means the page is live.
      await expect(page.getByTestId("receipts-connect").getByRole("link", { name: "Connect a wallet" })).toHaveAttribute("href", "/connect");
      const field = page.getByRole("textbox", { name: "Look up an address" });
      await expect(field).toHaveAttribute("aria-invalid", "false");
      if (size.name === "desktop") {
        // Beside each other, the field and its button are one line: the same top and the same height.
        const [input, button] = [await field.boundingBox(), await page.getByTestId("receipt-find").boundingBox()];
        expect([button?.y, button?.height]).toEqual([input?.y, input?.height]);
      }

      for (const [typed, words] of [
        ["", "Paste the address to look up."],
        ["cosmos1abc", "An ME address starts with me1."],
        ["0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B", "Use the one that starts with me1."],
        [PAYEE_A.slice(0, -1), "Copy it again, whole."],
      ] as const) {
        await lookUp(page, typed);
        await expect(page.locator("#receipt-address-error")).toContainText(words);
        await expect(field).toHaveAttribute("aria-invalid", "true");
        await expect(page).toHaveURL(/\/receipts$/);
      }
      // Put right, the fault goes at once; the spaces a copy brings along do not matter.
      await field.fill(` ${PAYEE_A.slice(0, 20)} ${PAYEE_A.slice(20)} `);
      await expect(page.locator("#receipt-address-error")).toHaveCount(0);
      await field.press("Enter");
      await expect(page).toHaveURL(new RegExp(`/receipts/${PAYEE_A}$`));
      await expect(page.getByTestId("receipt")).toHaveCount(3);
      await noSidewaysScroll(page);

      await lookUp(page, OWNER);
      await expect(page).toHaveURL(new RegExp(`/receipts/${OWNER}$`));
      await expect(page.getByText(/^No round has named this address on ME Network Testnet\./)).toBeVisible();
      await expect(page.getByTestId("receipt")).toHaveCount(0);
      await noSidewaysScroll(page);
    });

    test("a link with a wrong address says so, and the field holds it to be put right", async ({ page }) => {
      await installWorld(page, { noWallet: true });
      const wrong = `${PAYEE_B.slice(0, -1)}${PAYEE_B.endsWith("q") ? "p" : "q"}`;
      await page.goto(`/receipts/${wrong}`, READY);
      await expect(page.getByText("That is not an ME address")).toBeVisible();
      await expect(page.getByRole("textbox", { name: "Look up an address" })).toHaveValue(wrong);
      await expect(page.locator("#receipt-address-error")).toContainText("wrong character");
      await expect(page.getByTestId("receipts-connect")).toHaveCount(0);
      await noSidewaysScroll(page);
    });

    test("with a wallet: the page opens on its own receipts, from the rounds page, and another address is one field away", async ({ page }) => {
      await installWorld(page, { address: PAYEE_A });
      await page.goto("/connect", READY);
      await page.getByTestId("connect-mewallet").click();
      await expect(page.getByRole("heading", { name: "Connected" })).toBeVisible();
      await page.goto("/rounds", READY);
      await page.locator("#main-content").getByRole("link", { name: "Receipts" }).click();
      await expect(page.getByRole("heading", { level: 1, name: "Your receipts" })).toBeVisible();
      await expect(page).toHaveURL(/\/receipts$/);
      await expect(page.getByText(`Payout rounds that named your address, ${PAYEE_A}`)).toBeVisible();
      await expect(page.getByTestId("receipt")).toHaveCount(3);
      await noSidewaysScroll(page);

      await lookUp(page, PAYEE_B);
      await expect(page.getByRole("heading", { level: 1, name: "Receipts", exact: true })).toBeVisible();
      await expect(page).toHaveURL(new RegExp(`/receipts/${PAYEE_B}$`));
      await expect(page.getByTestId("receipt").first()).toBeVisible();
    });
  });
}

test("the field works before the page's script has run: the form goes to the server, which opens the address", async ({ browser }) => {
  const context = await browser.newContext({ javaScriptEnabled: false });
  const page = await context.newPage();
  await page.goto("/receipts");
  await lookUp(page, ` ${PAYEE_A}`);
  await expect(page).toHaveURL(new RegExp(`/receipts/${PAYEE_A}$`));
  await context.close();
});

test("the phone menu leads to the receipts", async ({ page }) => {
  await page.setViewportSize({ width: 375, height: 812 });
  await installWorld(page, { noWallet: true });
  await page.goto("/home", READY);
  await expect(async () => {
    await page.getByRole("button", { name: "Open the menu" }).click();
    await expect(page.getByTestId("menu-receipts")).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  await page.getByTestId("menu-receipts").click();
  await expect(page.getByRole("heading", { level: 1, name: "Receipts" })).toBeVisible();
});
