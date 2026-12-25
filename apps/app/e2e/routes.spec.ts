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

import { expect, test, type Page } from "@playwright/test";

import { installWorld } from "./world";

// Every page reads the chain's heartbeat; answer it from the fake chain so no test reaches the real testnet.
test.beforeEach(async ({ page }) => installWorld(page, { noWallet: true }));

/** Navigation waits on `domcontentloaded`; every assertion below auto-waits. */
const READY = { waitUntil: "domcontentloaded" } as const;

/** Every route, with the heading each one must render. */
const ROUTES = [
  { path: "/", heading: /Post-paid billing for AI agents/i },
  { path: "/connect", heading: /^Connect$/i },
  { path: "/approve", heading: /^Approve with a code$/i },
  { path: "/identity", heading: /^ME ID$/i },
  { path: "/services", heading: /^Services$/i },
  { path: "/services/new", heading: /Register a service/i },
  { path: "/rounds", heading: /^Payout rounds$/i },
  { path: "/rounds/new", heading: /^Create a round$/i },
  { path: "/receipts", heading: /^Receipts$/i },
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

/* ---------------------------------------------------------------- the theme outside ME Pass */

/**
 * Records every theme state `<html>` takes, from before the first paint.
 *
 * It watches the document rather than `<html>`: an init script can run before
 * the root element exists, and observing a missing root throws and records
 * nothing, which would let a "never light" check pass on an empty list.
 */
const RECORD_THEMES = `(() => {
  const seen = [];
  window.__themes = seen;
  const record = () => seen.push(document.documentElement ? document.documentElement.getAttribute("data-tab-theme") || "unset" : "unset");
  new MutationObserver(record).observe(document, { subtree: true, attributes: true, attributeFilter: ["class", "data-tab-theme"] });
})();`;

const themesSeen = (page: Page) => page.evaluate(() => (window as unknown as { __themes: string[] }).__themes);

test.describe("the theme outside ME Pass", () => {
  for (const [system, other, background] of [
    ["light", "dark", "rgb(255, 255, 255)"],
    ["dark", "light", "rgb(0, 0, 0)"],
  ] as const) {
    test(`a first visit on a ${system} system opens ${system}, from the first frame, and stores nothing`, async ({ page }) => {
      await page.emulateMedia({ colorScheme: system });
      await page.addInitScript(RECORD_THEMES);
      for (const path of ["/", "/services"]) {
        await page.goto(path, READY);
        await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
        await expect(page.locator("html")).toHaveAttribute("data-tab-theme", system);
        expect(await page.evaluate(() => document.documentElement.classList.contains("dark"))).toBe(system === "dark");
        // The recorder saw the boot script set the system's theme, and never the other one.
        expect(await themesSeen(page)).toContain(system);
        expect(await themesSeen(page)).not.toContain(other);
        expect(await page.evaluate(() => getComputedStyle(document.body).backgroundColor)).toBe(background);
      }
      expect(await page.evaluate(() => localStorage.getItem("tab-theme"))).toBeNull();
    });
  }

  test("an open page follows the system when it changes, until the reader presses the switch", async ({ page }) => {
    const html = page.locator("html");
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto("/services", READY);
    await expect(page.getByRole("button", { name: "Switch to the dark theme" }).first()).toBeVisible();
    await page.emulateMedia({ colorScheme: "dark" });
    await expect(html).toHaveAttribute("data-tab-theme", "dark");
    await page.emulateMedia({ colorScheme: "light" });
    await expect(html).toHaveAttribute("data-tab-theme", "light");
    await page.getByRole("button", { name: "Switch to the dark theme" }).first().click();
    await expect(html).toHaveAttribute("data-tab-theme", "dark");
    // The choice holds through two changes of the system, and through the next page.
    await page.emulateMedia({ colorScheme: "dark" });
    await page.emulateMedia({ colorScheme: "light" });
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await expect(html).toHaveAttribute("data-tab-theme", "dark");
    await page.goto("/", READY);
    await expect(html).toHaveAttribute("data-tab-theme", "dark");
  });

  test("a page whose script never runs is wholly light on a dark system, not half of each", async ({ browser }) => {
    const context = await browser.newContext({ colorScheme: "dark", javaScriptEnabled: false });
    const page = await context.newPage();
    await page.goto("/services");
    const [background, token] = await page.locator("body").evaluate((body) => [getComputedStyle(body).backgroundColor, getComputedStyle(body).colorScheme]);
    expect([background, token]).toEqual(["rgb(255, 255, 255)", "light"]);
    await context.close();
  });

  test("a saved light choice stays light, from the first frame", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.addInitScript(`try { localStorage.setItem("tab-theme", "light"); } catch (e) {}`);
    await page.addInitScript(RECORD_THEMES);
    await page.goto("/", READY);
    await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
    await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
    await expect(page.locator("html")).toHaveAttribute("data-tab-theme", "light");
    expect(await themesSeen(page)).toContain("light");
    expect(await themesSeen(page)).not.toContain("dark");
  });

  test("?theme=light gives light for the session, and the reader's own choice is stored", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.goto("/?theme=light", READY);
    await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
    await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
    expect(await page.evaluate(() => localStorage.getItem("tab-theme"))).toBeNull();
    await page.goto("/services", READY);
    await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
    // The masthead's switch stores a choice, which then outlives the session's query.
    // A press before the page has hydrated does nothing, so it is pressed until it takes;
    // one that took is never pressed again, since the check passes at once.
    await expect(async () => {
      await page.getByRole("button", { name: "Switch to the dark theme" }).first().click();
      await expect(page.locator("html")).toHaveClass(/\bdark\b/, { timeout: 1_000 });
    }).toPass({ timeout: 15_000 });
    expect(await page.evaluate(() => localStorage.getItem("tab-theme"))).toBe("dark");
    await page.goto("/services", READY);
    await expect(page.locator("html")).toHaveClass(/\bdark\b/);
  });

  test("?theme=light holds on a dark system even where storage is blocked and cannot keep it", async ({ page }) => {
    await page.emulateMedia({ colorScheme: "dark" });
    await page.addInitScript(`for (const name of ["localStorage", "sessionStorage"]) Object.defineProperty(window, name, { get() { throw new Error("blocked"); } });`);
    await page.addInitScript(RECORD_THEMES);
    await page.goto("/services?theme=light", READY);
    // The heartbeat is drawn only once the page is live, which is when the system's setting is read again.
    await expect(page.getByText(/block [0-9,]+/).first()).toBeVisible();
    await expect(page.locator("html")).toHaveAttribute("data-tab-theme", "light");
    expect(await themesSeen(page)).not.toContain("dark");
  });

  test("inside ME Pass the light default still holds, on a light phone as on a dark one", async ({ browser }) => {
    for (const colorScheme of ["light", "dark"] as const) {
      const context = await browser.newContext({ colorScheme });
      await context.addCookies([{ name: "tab-host", value: "mepass", url: "http://127.0.0.1" }]);
      const page = await context.newPage();
      await installWorld(page, { noWallet: true });
      await page.goto("/services", READY);
      await expect(page.locator("html")).toHaveAttribute("data-host", "mepass");
      await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
      await expect(page.locator("html")).toHaveAttribute("data-tab-theme", "light");
      await context.close();
    }
  });
});

/* ---------------------------------------------------------------- the landing page without motion or script */

/** What of the page's words, pictures and records is not fully there: hidden, faded, moved or blurred. */
const heldBack = (page: Page) =>
  page.locator("[data-reveal]").evaluateAll((elements) =>
    elements
      .filter((element) => {
        const { opacity, transform, filter } = getComputedStyle(element);
        return opacity !== "1" || transform !== "none" || filter !== "none";
      })
      .map((element) => (element.textContent ?? "").slice(0, 40)),
  );

test.describe("the landing page holds nothing back", () => {
  test.use({ viewport: { width: 1280, height: 900 } });

  test("with less motion asked for, every section is there at once and the walkthrough takes no scrolling of its own", async ({ page }) => {
    await page.emulateMedia({ reducedMotion: "reduce" });
    await page.goto("/", READY);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    // Far more than the hero: the reveals of the whole page, none of them scrolled to.
    expect(await page.locator("[data-reveal]").count()).toBeGreaterThan(20);
    expect(await heldBack(page)).toEqual([]);
    expect((await page.getByTestId("walkthrough").boundingBox())?.height).toBeLessThanOrEqual(900);
    // The steps are still there to press.
    await expect(async () => {
      await page.getByTestId("walkthrough").getByRole("tab", { name: /Settle/ }).click();
      await expect(page.getByTestId("walkthrough").getByRole("tabpanel")).toContainText("Step 4 of 5", { timeout: 1_000 });
    }).toPass({ timeout: 15_000 });
  });

  test("printed, every section is there although none was scrolled to", async ({ page }) => {
    await page.goto("/", READY);
    await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
    expect(await heldBack(page)).not.toEqual([]);
    await page.emulateMedia({ media: "print" });
    expect(await heldBack(page)).toEqual([]);
  });

  test("with no script, the hero and the walkthrough's first record are there, and no empty screen follows them", async ({ browser }) => {
    const context = await browser.newContext({ javaScriptEnabled: false, viewport: { width: 1280, height: 900 } });
    const page = await context.newPage();
    await page.goto("/");
    expect(await heldBack(page)).toEqual([]);
    await expect(page.getByRole("link", { name: "OPEN THE APP" })).toBeVisible();
    await expect(page.getByTestId("walkthrough").getByRole("tabpanel")).toContainText("0.005 MEC per call");
    expect((await page.getByTestId("walkthrough").boundingBox())?.height).toBeLessThanOrEqual(900);
    await context.close();
  });

  test("with motion, the walkthrough stays on screen while scrolling moves it through its five steps", async ({ page }) => {
    await page.goto("/", READY);
    const track = page.getByTestId("walkthrough");
    expect((await track.boundingBox())?.height).toBeCloseTo(900 * 2.2, 0);
    const top = await track.evaluate((element) => element.getBoundingClientRect().top + window.scrollY);
    const travel = 900 * 1.2;
    for (const [part, step] of [[0.02, 1], [0.5, 3], [0.98, 5]] as const) {
      await expect(async () => {
        await page.evaluate((y) => window.scrollTo({ top: y, behavior: "instant" }), top + travel * part);
        await expect(page.getByTestId("walkthrough").getByRole("tabpanel")).toContainText(`Step ${step} of 5`, { timeout: 1_000 });
      }).toPass({ timeout: 15_000 });
      await expect(page.getByTestId("walkthrough").getByRole("tabpanel")).toBeInViewport({ ratio: 0.9 });
    }
  });
});

test("the hero's heading, once it has arrived line by line, cuts no letter off", async ({ page }) => {
  await page.goto("/", READY);
  const lines = page.getByRole("heading", { level: 1 }).locator("div");
  await expect(lines.first()).toBeVisible();
  // The letters of a line reach below its box at this line height, so nothing may clip there.
  expect(await lines.evaluateAll((elements) => elements.map((element) => getComputedStyle(element).overflowY))).not.toContain("hidden");
});

/* ---------------------------------------------------------------- the footer */

test("the footer's links stay on one row together from a tablet up, and scroll no page sideways", async ({ page }) => {
  await page.goto("/services", READY);
  const links = page.locator("footer a:visible");
  for (const width of [768, 1024, 1180, 1280, 1440]) {
    await page.setViewportSize({ width, height: 900 });
    const tops = await links.evaluateAll((elements) => elements.map((element) => Math.round(element.getBoundingClientRect().top)));
    expect(tops, `at ${width} px`).toHaveLength(9);
    expect(new Set(tops).size, `at ${width} px`).toBe(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth), `at ${width} px`).toBeLessThanOrEqual(0);
  }
});

/* ---------------------------------------------------------------- the landing page's developer section */

test("the developer section switches between agents, services and websites, and copies the code it shows", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await page.goto("/", READY);
  const section = page.locator('[data-shot="build"]');
  await section.scrollIntoViewIfNeeded();
  await expect(section.getByRole("tab", { name: "Agents" })).toHaveAttribute("aria-selected", "true");
  await expect(section.getByText("npx -y @trytabai/sdk mcp")).toBeVisible();
  await expect(section.getByRole("link", { name: /Add an agent/i })).toHaveAttribute("href", "/agents");
  // A press before the page has hydrated does nothing, so it is pressed until it takes.
  await expect(async () => {
    await section.getByRole("button", { name: /Copy/ }).click({ timeout: 2_000 });
    await expect(section.getByRole("button", { name: /Copied/ })).toBeVisible({ timeout: 1_000 });
  }).toPass({ timeout: 15_000 });
  expect(await page.evaluate(() => navigator.clipboard.readText())).toContain("tab connect --client claude-code");
  await section.getByRole("tab", { name: "Services" }).click();
  await expect(section.getByRole("tab", { name: "Services" })).toHaveAttribute("aria-selected", "true");
  await expect(section.getByRole("link", { name: /Register a service/i })).toHaveAttribute("href", "/services/new");
  await expect(section.getByText("honoTabPostPaid(tabPostPaid({")).toBeVisible();
  await section.getByRole("tab", { name: "Websites" }).click();
  await expect(section.getByRole("link", { name: /Pay with Tab/i })).toHaveAttribute("href", /\/kit\/pay-with-tab$/);
  await section.getByRole("tab", { name: "Services" }).click();
  // Arrow keys move between the tabs.
  await section.getByRole("tab", { name: "Services" }).press("ArrowLeft");
  await expect(section.getByRole("tab", { name: "Agents" })).toHaveAttribute("aria-selected", "true");
});
