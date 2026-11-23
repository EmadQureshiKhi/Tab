/**
 * Every route renders its own heading in a real browser, with no uncaught
 * error in the console.
 *
 * The unit suite renders views to static markup in a plain Node process. What
 * it cannot show is the browser: a page can render on the server and still
 * throw once hydrated. So this suite loads each route in a real browser and
 * asserts it renders its heading and that no uncaught error reached the
 * console.
 *
 * ## Running it
 *
 * `playwright.config.ts` builds nothing and starts the built app for the run.
 * On a supported host:
 *   pnpm --filter @tabai/app run build
 *   pnpm --filter @tabai/app exec playwright install chromium
 *   pnpm --filter @tabai/app exec playwright test
 */

import { expect, test } from "@playwright/test";

import { installWorld } from "./world";

// Every page reads the chain's heartbeat; answer it from the fake chain so no test reaches the real testnet.
test.beforeEach(async ({ page }) => installWorld(page, { noWallet: true }));

/** Navigation waits on `domcontentloaded`; every assertion below auto-waits. */
const READY = { waitUntil: "domcontentloaded" } as const;

/** Every route, with the heading each one must render. */
const ROUTES = [
  { path: "/", heading: /Post-paid billing for AI agents/i },
  { path: "/connect", heading: /^Connect$/i },
  { path: "/identity", heading: /^Your ME ID$/i },
  { path: "/services", heading: /^Services$/i },
  { path: "/services/new", heading: /Register a service/i },
  { path: "/rounds", heading: /^Payout rounds$/i },
  { path: "/rounds/new", heading: /^Create a round$/i },
  { path: "/records", heading: /^Run records$/i },
  { path: "/vault", heading: /^Tab Vault$/i },
] as const;

for (const route of ROUTES) {
  test(`${route.path} renders its heading with no uncaught error`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("console", (message) => {
      if (message.type() === "error") errors.push(message.text());
    });

    await page.goto(route.path, READY);
    await expect(page.getByRole("heading", { level: 1, name: route.heading }).first()).toBeVisible();
    expect(errors).toEqual([]);
  });
}

test.describe("the masthead at 1280 px", () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test("its bottom border spans the viewport, and the scroll progress line runs along its top edge, never over the border", async ({ page }) => {
    await page.goto("/", READY);
    await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
    // Scroll as a reader does (the wheel, through the smooth scroller) to one step above the bottom.
    await page.mouse.move(640, 450);
    for (let i = 0; i < 40; i += 1) await page.mouse.wheel(0, 600);
    await page.mouse.wheel(0, -120);
    const geometry = async () =>
      page.evaluate(() => {
        const nav = document.querySelector('[data-shell="masthead"]') as HTMLElement;
        const line = document.querySelector('[data-shell="scroll-progress"]') as HTMLElement;
        const box = nav.getBoundingClientRect();
        const bar = line.getBoundingClientRect();
        return { viewport: document.documentElement.clientWidth, left: box.left, right: box.right, border: getComputedStyle(nav).borderBottomWidth, navTop: box.top, barTop: bar.top, barBottom: bar.bottom, navBottom: box.bottom, opacity: getComputedStyle(line).opacity, scrolled: window.scrollY };
      });
    await expect.poll(async () => (await geometry()).scrolled).toBeGreaterThan(1000);
    await expect.poll(async () => (await geometry()).opacity).toBe("1");
    const g = await geometry();
    expect([g.left, g.right, g.border]).toEqual([0, g.viewport, "1px"]);
    expect(g.barTop).toBe(g.navTop);
    expect(g.barBottom).toBeLessThan(g.navBottom - 20);
  });

  test("a page too short to scroll shows no progress line", async ({ page }) => {
    await page.goto("/agents/not-an-address", READY);
    await expect(page.getByText(/is not an ME Network account address/i)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollHeight - window.innerHeight)).toBeLessThan(2);
    await expect(page.locator('[data-shell="scroll-progress"]')).toHaveCSS("opacity", "0");
  });
});

test("an agent route refuses an address that is not an ME Network address", async ({ page }) => {
  await page.goto("/agents/not-an-address", READY);
  await expect(page.getByText(/is not an ME Network account address/i)).toBeVisible();
});

test("the mainnet proxy refuses a path outside its allowlist", async ({ request }) => {
  const response = await request.get("/api/chain/mainnet/rest/cosmos/staking/v1beta1/validators");
  expect(response.status()).toBe(403);
  const rpc = await request.post("/api/chain/mainnet/rpc", { data: { jsonrpc: "2.0", id: 1, method: "net_info" } });
  expect(rpc.status()).toBe(403);
});
