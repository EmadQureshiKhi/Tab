/**
 * A field test inside ME Pass (iPhone 12 Pro, ME Pass 4.6.9,
 * 390 x 844, status bar 47 px, home indicator 34 px, phone in dark mode),
 * replayed against the fake container and the fake chain:
 *
 * - light from the first paint: the app's scripts are blocked, so only the
 *   boot script runs, for each way ME Pass is found (its channel, the query it
 *   opens Tab with, the session cookie on a later page, its user agent); and
 *   with scripts on and a channel that arrives late, the page is never dark;
 * - the masthead in the capsule row: logo, wallet pill, then menu and Exit
 *   together at the edge of Tab's part of the row, at 320 to 430 px, light and
 *   dark, connected, connecting and disconnected;
 * - Connect, the ME ID, the wallet test and the ME Pass check in the menu,
 *   which scrolls on a short phone with the network switch kept in view;
 * - the network in the footer, in words, with a 44 px switch;
 * - ME Pass on Testnet (the person's choice; ME Pass opens on Mainnet): the
 *   ME ID read on Mainnet, no Register, the way to Mainnet, and Mainnet live;
 * - toasts: real events (a signed call sent and done on a slow network, a
 *   Testnet call ME Pass cannot sign, a declined signature, ME Network's node
 *   down and back, the indexer falling back), the glowing line, holding,
 *   stacking, reduced motion, at 375 and 1280 px in light and dark.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { expect, test, type Page } from "@playwright/test";

import { capsuleScript, CAPSULE, chooseNetwork, fakeMainnet, FAKE_ADDRESS, FIELD, installMePass, mepassRequests, openInMePass, type BridgeMode } from "./mepass-bridge";
import { installWorld } from "./world";

const READY = { waitUntil: "domcontentloaded" } as const;
const SHOTS = process.env["MEPASS_SHOTS_DIR"];
const TOP = 47;
const BOTTOM = 34;

function shotPath(name: string): string | undefined {
  if (SHOTS === undefined) return undefined;
  mkdirSync(SHOTS, { recursive: true });
  return join(SHOTS, name);
}

/** Reads painted pixels from a screenshot inside the page. */
async function pixels(page: Page, points: readonly (readonly [number, number])[]): Promise<number[][]> {
  const shot = await page.screenshot({ type: "png" });
  return page.evaluate(
    async ({ data, points: at }) => {
      const image = new Image();
      image.src = `data:image/png;base64,${data}`;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width;
      canvas.height = image.height;
      const context = canvas.getContext("2d");
      if (context === null) return [];
      context.drawImage(image, 0, 0);
      const scale = image.width / window.innerWidth;
      return at.map(([x, y]) => [...context.getImageData(Math.round(x * scale), Math.round(y * scale), 1, 1).data].slice(0, 3));
    },
    { data: shot.toString("base64"), points },
  );
}

const luminance = ([r = 0, g = 0, b = 0]: readonly number[]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

/** Inside ME Pass on an iPhone: dark mode, safe areas, the capsule and the status bar; on Mainnet, ME Pass's default, unless Testnet is chosen. */
async function onThePhone(
  page: Page,
  options: { width?: number; height?: number; mode?: BridgeMode; theme?: "light" | "dark"; mainnetIds?: readonly string[]; lookupDelayMs?: number; network?: "testnet" } = {},
): Promise<string[]> {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    if (message.type() === "error" && !message.text().startsWith("Failed to load resource")) errors.push(message.text());
  });
  await page.setViewportSize({ width: options.width ?? 390, height: options.height ?? 844 });
  await page.emulateMedia({ colorScheme: "dark" });
  await installWorld(page, { noWallet: true });
  await fakeMainnet(page, { ...(options.mainnetIds === undefined ? {} : { meIds: options.mainnetIds }), ...(options.lookupDelayMs === undefined ? {} : { lookupDelayMs: options.lookupDelayMs }) });
  await installMePass(page, options.mode ?? "ok");
  if (options.network !== undefined) await chooseNetwork(page, options.network);
  if (options.theme === "dark") await page.addInitScript(`try { localStorage.setItem("tab-theme", "dark"); } catch (e) {}`);
  await page.addInitScript(capsuleScript(TOP));
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: TOP, bottom: BOTTOM, left: 0, right: 0 } });
  return errors;
}

/* ---------------------------------------------------------------- light from the first paint */

/** Blocks every script the app ships, so what shows is the first paint: the HTML, the stylesheet and the inline boot script. */
async function firstPaintOnly(page: Page): Promise<void> {
  await page.route("**/_next/static/**/*.js", (route) => route.abort());
}

async function paintedTheme(page: Page): Promise<{ host: string | null; found: string | null; theme: string | null; dark: boolean; margin: number }> {
  const marks = await page.evaluate(() => ({
    host: document.documentElement.getAttribute("data-host"),
    found: document.documentElement.getAttribute("data-host-found"),
    theme: document.documentElement.getAttribute("data-tab-theme"),
    dark: document.documentElement.classList.contains("dark"),
  }));
  const [margin] = await pixels(page, [[4, 420]]);
  return { ...marks, margin: luminance(margin ?? []) };
}

test("first paint, phone in dark mode: the query ME Pass opens Tab with paints light, and the next page (no query) is light from the session cookie", async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.emulateMedia({ colorScheme: "dark" });
  await installWorld(page, { noWallet: true });
  await firstPaintOnly(page);
  await page.goto("/connect?isPreApp=true&env=REVIEWING&version=1.0.0", READY);
  const first = await paintedTheme(page);
  expect(first).toMatchObject({ host: "mepass", found: "query", theme: "light", dark: false });
  expect(first.margin).toBeGreaterThan(200);
  await page.goto("/home", READY);
  const next = await paintedTheme(page);
  expect(next).toMatchObject({ host: "mepass", found: "session", theme: "light", dark: false });
  expect(next.margin).toBeGreaterThan(200);
  const path = shotPath("first-paint-390-query.png");
  if (path !== undefined) await page.screenshot({ path });
});

test("first paint: a channel present at boot, or a user agent naming ME Pass (marked by the server), paints light; a plain dark phone paints dark", async ({ browser }) => {
  for (const [label, userAgent, channel, expected] of [
    ["channel", undefined, true, { host: "mepass", found: "channel", theme: "light" }],
    ["user agent", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 MEPass/4.6.9", false, { host: "mepass", found: "session", theme: "light" }],
    ["plain phone", "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1", false, { host: null, found: null, theme: "dark" }],
  ] as const) {
    const context = await browser.newContext({ viewport: { width: 390, height: 844 }, colorScheme: "dark", ...(userAgent === undefined ? {} : { userAgent }) });
    const page = await context.newPage();
    await installWorld(page, { noWallet: true });
    if (channel) await installMePass(page, "ok");
    await firstPaintOnly(page);
    await page.goto("/connect", READY);
    const painted = await paintedTheme(page);
    expect(painted, label).toMatchObject(expected);
    // The session is marked wherever ME Pass was found: by the page for a channel, and for a user agent naming
    // ME Pass by the server on the first request, so that page already renders on ME Pass's network ("session").
    const marked = (await context.cookies()).some((cookie) => cookie.name === "tab-host" && cookie.value === "mepass");
    expect(marked, label).toBe(expected.host === "mepass");
    if (expected.theme === "light") expect(painted.margin, label).toBeGreaterThan(200);
    else expect(painted.margin, label).toBeLessThan(60);
    await context.close();
  }
});

test("scripts on, the channel arriving late (Flutter): the page is never dark at any moment, on the first page or the next", async ({ page }) => {
  await onThePhone(page, { mode: "flutter" });
  // Every theme state the page ever has, from before the first paint. The document is watched rather
  // than <html>, which may not exist yet when an init script runs (observing it would throw and
  // record nothing, and "never dark" would pass on an empty list).
  await page.addInitScript(`(() => {
    const seen = [];
    window.__themes = seen;
    const record = () => { const root = document.documentElement; if (root) seen.push(root.classList.contains("dark") ? "dark" : root.getAttribute("data-tab-theme") || "unset"); };
    new MutationObserver(record).observe(document, { subtree: true, attributes: true, attributeFilter: ["class", "data-tab-theme"] });
  })();`);
  await page.goto("/?isPreApp=true&env=REVIEWING&version=1.0.0", READY);
  await page.waitForURL("**/connect?**");
  await expect(page.getByRole("heading", { name: "Connected" })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { __themes: string[] }).__themes)).toContain("light");
  expect(await page.evaluate(() => (window as unknown as { __themes: string[] }).__themes)).not.toContain("dark");
  // The next page knows ME Pass from the session cookie and renders on Mainnet, ME Pass's default, from the start.
  await openInMePass(page, "/identity");
  await expect(page.getByTestId("identity-card")).toBeVisible();
  await page.waitForTimeout(1_000);
  expect(await page.evaluate(() => (window as unknown as { __themes: string[] }).__themes)).not.toContain("dark");
  await expect(page.locator("html")).toHaveAttribute("data-host-found", "session");
});

/* ---------------------------------------------------------------- the masthead */

interface Box {
  readonly name: string;
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

async function rowControls(page: Page): Promise<{ controls: Box[]; logoImage: Box; capsule: Box; scrollWidth: number }> {
  return page.evaluate(() => {
    const box = (el: Element, name: string) => {
      const r = el.getBoundingClientRect();
      return { name, left: r.left, right: r.right, top: r.top, bottom: r.bottom, width: r.width, height: r.height };
    };
    const visible = (el: Element) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0 && getComputedStyle(el).display !== "none";
    };
    const row = document.querySelector("[data-shell='masthead-row']") as Element;
    const controls = [...row.querySelectorAll("a, button")].filter(visible).map((el) => box(el, el.getAttribute("data-testid") ?? el.getAttribute("aria-label") ?? ""));
    return {
      controls,
      logoImage: box(row.querySelector("img") as Element, "logo image"),
      capsule: box(document.getElementById("fake-capsule") as Element, "capsule"),
      scrollWidth: (document.scrollingElement ?? document.documentElement).scrollWidth,
    };
  });
}

for (const [width, height] of [
  [320, 568],
  [360, 740],
  [390, 844],
  [430, 932],
] as const) {
  for (const theme of ["light", "dark"] as const) {
    for (const state of ["connected", "connecting", "disconnected"] as const) {
      test(`masthead ${width} px ${theme} ${state}: logo, pill, then menu and Exit together at the capsule's corner`, async ({ page }) => {
        const errors = await onThePhone(page, { width, height, theme, mode: state === "connecting" ? "silent" : "ok" });
        if (state === "disconnected") await page.addInitScript(`try { localStorage.setItem("tab-wallet", JSON.stringify({ kind: "off" })); } catch (e) {}`);
        await openInMePass(page, "/home");
        await expect(page.getByTestId("wallet-chip")).toHaveAttribute("data-state", state);
        await expect(page.getByTestId("mepass-exit")).toBeVisible();
        await page.waitForTimeout(300);
        const { controls, logoImage, capsule, scrollWidth } = await rowControls(page);
        expect(controls.map((control) => control.name)).toEqual(["Tab home", "wallet-chip", "Open the menu", "mepass-exit"]);
        const [logo, chip, menu, exit] = controls as [Box, Box, Box, Box];
        for (const control of controls) {
          expect(control.height, control.name).toBeGreaterThanOrEqual(44);
          // Menu and Exit are the two halves of one pill, 36 px wide each like the capsule's halves.
          expect(control.width, control.name).toBeGreaterThanOrEqual(control.name === "Open the menu" || control.name === "mepass-exit" ? 36 : 44);
          expect(Math.abs((control.top + control.bottom) / 2 - (capsule.top + capsule.bottom) / 2), `${control.name} centre`).toBeLessThanOrEqual(1);
        }
        // Logo at the left edge, its mark centred in its target; the pill right beside it; menu and Exit side by side, ending at the capsule's corner.
        expect(logo.left).toBe(8);
        // Below 400 px the wordmark goes and the mark sits centred in its 44 px target.
        if (width < 400) expect(Math.abs((logoImage.left + logoImage.right) / 2 - (logo.left + logo.right) / 2)).toBeLessThanOrEqual(1);
        expect(chip.left - logo.right).toBe(4);
        expect(exit.left - menu.right).toBe(0);
        expect(Math.abs(exit.right - (width - 91))).toBeLessThanOrEqual(1);
        expect(menu.left).toBeGreaterThan(chip.right);
        expect(Math.abs(capsule.left - exit.right - 8)).toBeLessThanOrEqual(1);
        expect(scrollWidth).toBeLessThanOrEqual(width);
        // Nothing in the pill is cut off.
        const clipped = await page.evaluate(() => {
          const pill = document.querySelector("[data-shell='chip-pill']") as HTMLElement;
          return pill.scrollWidth > pill.clientWidth + 1;
        });
        expect(clipped).toBe(false);
        if (state === "disconnected") await expect(page.getByTestId("wallet-chip")).toHaveText("CONNECT");
        await expect(page.getByTestId("wallet-chip")).toHaveAttribute("href", "/connect");
        const path = shotPath(`masthead-${width}-${theme}-${state}.png`);
        if (path !== undefined) await page.screenshot({ path, clip: { x: 0, y: 0, width, height: 150 } });
        expect(errors).toEqual([]);
      });
    }
  }
}

/* ---------------------------------------------------------------- the menu */

test("menu at 320 x 568: Wallet, ME ID, Test this wallet and ME Pass check first; it scrolls and keeps a 44 px network switch in view", async ({ page }) => {
  await onThePhone(page, { width: 320, height: 568 });
  await openInMePass(page, "/home");
  await expect(page.getByTestId("wallet-chip")).toHaveAttribute("data-state", "connected");
  await page.getByRole("button", { name: "Open the menu" }).click();
  const menu = page.getByRole("dialog", { name: "Menu" });
  await expect(menu.getByTestId("menu-connect")).toContainText("Wallet");
  await expect(menu.getByTestId("menu-connect")).toContainText(FAKE_ADDRESS.slice(0, 9));
  await expect(menu.getByRole("link", { name: "Your ME ID" })).toBeVisible();
  await expect(menu.getByTestId("menu-test-wallet")).toBeVisible();
  await expect(menu.getByTestId("menu-mepass-check")).toBeVisible();
  const facts = await page.evaluate(() => {
    const list = document.querySelector("[data-shell='menu-list']") as HTMLElement;
    const network = document.querySelector("[data-shell='menu-network']")?.getBoundingClientRect();
    const halves = [...document.querySelectorAll("[data-shell='menu-network'] [role='radio']")].map((el) => el.getBoundingClientRect().height);
    return { scrolls: list.scrollHeight > list.clientHeight, networkBottom: network?.bottom ?? 9999, halves };
  });
  expect(facts.scrolls).toBe(true);
  expect(facts.networkBottom).toBeLessThanOrEqual(568 - BOTTOM + 1);
  expect(facts.halves.every((h) => h >= 44)).toBe(true);
  const path = shotPath("menu-320-light.png");
  if (path !== undefined) await page.screenshot({ path });
  await menu.getByTestId("menu-test-wallet").click();
  await page.waitForURL("**/connect#test-wallet");
  await expect(page.locator("#test-wallet")).toBeInViewport();
  await page.getByRole("button", { name: "Open the menu" }).click();
  await page.getByTestId("menu-mepass-check").click();
  await page.waitForURL("**/mepass");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
});

test("disconnected: the masthead Connect and the menu's Connect a wallet both open Connect", async ({ page }) => {
  await onThePhone(page);
  await page.addInitScript(`try { localStorage.setItem("tab-wallet", JSON.stringify({ kind: "off" })); } catch (e) {}`);
  await openInMePass(page, "/home");
  // The app has started and found ME Pass (Exit's class says so) before the menu is pressed.
  await expect(page.getByTestId("mepass-exit")).toHaveClass(/\binline-flex\b/);
  await expect(page.getByTestId("wallet-chip")).toHaveAttribute("data-state", "disconnected");
  await page.getByRole("button", { name: "Open the menu" }).click();
  await expect(page.getByTestId("menu-connect")).toHaveText("Connect a wallet");
  await page.getByRole("button", { name: "Close the menu" }).click();
  await page.getByTestId("wallet-chip").click();
  await page.waitForURL("**/connect");
  await expect(page.getByTestId("connect-mepass")).toBeVisible();
});

/* ---------------------------------------------------------------- the footer */

for (const theme of ["light", "dark"] as const) {
  test(`footer ${theme}: the network in words and a 44 px switch that changes it`, async ({ page }) => {
    await onThePhone(page, { width: 375, height: 812, theme });
    await openInMePass(page, "/connect");
    await expect(page.getByTestId("wallet-chip")).toHaveAttribute("data-state", "connected");
    const footer = page.locator("footer");
    // ME Pass's default: Mainnet, where it signs and Tab is live.
    await expect(footer.getByTestId("footer-network-marker")).toHaveText("Mainnet");
    await expect(footer).not.toContainText("money");
    const halves = await footer.getByRole("radio").evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().height)));
    expect(halves).toEqual([44, 44]);
    const links = await footer.locator("a:visible").evaluateAll((els) => els.map((el) => Math.round(el.getBoundingClientRect().height)));
    expect(Math.min(...links)).toBeGreaterThanOrEqual(44);
    await footer.scrollIntoViewIfNeeded();
    const path = shotPath(`footer-375-${theme}.png`);
    if (path !== undefined) await footer.screenshot({ path });
    await footer.getByRole("radio", { name: "Testnet" }).click();
    await expect(footer.getByTestId("footer-network-marker")).toHaveText("Testnet");
    await expect(footer).not.toContainText("money");
  });
}

/* ---------------------------------------------------------------- ME Pass on Testnet */

test("ME Pass on Testnet with a real ME ID on Mainnet: identity shows the Mainnet read, no red refusal, no Register; Home offers no Register; Mainnet offers Register", async ({ page }) => {
  // The person chose Testnet; ME Pass itself opens on Mainnet.
  const errors = await onThePhone(page, { mode: "signed", mainnetIds: [FIELD.sender], network: "testnet" });
  await openInMePass(page, "/identity");
  await expect(page.getByTestId("mepass-mainnet-note")).toBeVisible();
  const card = page.getByTestId("identity-card");
  await expect(card).toContainText("ME ID, read on Mainnet");
  await expect(card).toContainText("Verified human, KYC level 2, region Kenya");
  await expect(card).toContainText("2612129581100");
  await expect(page.getByText("This address has no ME ID")).toHaveCount(0);
  await expect(page.getByTestId("register-owner")).toHaveCount(0);
  await expect(page.getByTestId("mepass-network-banner")).toHaveCount(0);
  const identityShot = shotPath("identity-390-mepass-testnet.png");
  if (identityShot !== undefined) await page.screenshot({ path: identityShot, fullPage: true });

  await openInMePass(page, "/home");
  await expect(page.getByText("No owner record here on Testnet")).toBeVisible();
  await expect(page.getByTestId("mepass-network-banner")).toContainText("ME Pass signs on Mainnet, and Tab is live there. Here on Testnet ME Pass cannot sign.");
  await expect(page.getByRole("link", { name: "Register" })).toHaveCount(0);
  const homeShot = shotPath("home-390-mepass-testnet.png");
  if (homeShot !== undefined) await page.screenshot({ path: homeShot });

  // The way to Mainnet: the banner switches, and on Mainnet, where Tab is live and ME Pass signs, the owner is offered Register.
  await page.getByTestId("mepass-switch-mainnet").click();
  await expect(page.locator("footer").getByTestId("footer-network-marker")).toHaveText("Mainnet");
  await expect(page.getByText("This address is not registered as an owner yet")).toBeVisible();
  await expect(page.getByRole("link", { name: "Register" })).toBeVisible();
  await expect(page.getByText("Tab's mainnet launch is coming")).toHaveCount(0);
  await expect(page.getByTestId("mepass-network-banner")).toHaveCount(0);
  const mainnetShot = shotPath("home-390-mepass-mainnet.png");
  if (mainnetShot !== undefined) await page.screenshot({ path: mainnetShot });
  // The switch is the person's new choice: the next page stays on Mainnet.
  await page.goto("/identity", READY);
  await expect(page.locator("footer").getByTestId("footer-network-marker")).toHaveText("Mainnet");
  await expect(page.getByTestId("identity-card")).toContainText("KYC level 2");
  await expect(page.getByTestId("register-owner")).toBeVisible();
  expect(errors).toEqual([]);
});

/* ---------------------------------------------------------------- toasts */

async function toastFacts(page: Page) {
  return page.evaluate(() =>
    [...document.querySelectorAll("[data-testid='toast']")].map((el) => {
      const r = el.getBoundingClientRect();
      const line = el.querySelector("[data-testid='toast-line']") as HTMLElement;
      return { tone: el.getAttribute("data-tone"), role: el.getAttribute("role"), text: (el.textContent ?? "").trim(), top: r.top, bottom: r.bottom, left: r.left, right: r.right, animation: getComputedStyle(line).animationName };
    }),
  );
}

test("a signed call on a slow network: 'sent' then 'done' with the explorer link, each toast clear of the capsule row and the tab bar", async ({ page }) => {
  await onThePhone(page, { lookupDelayMs: 2_500 });
  await openInMePass(page, "/connect");
  await page.getByTestId("probe-test").click();
  await page.getByRole("dialog").getByTestId("sheet-sign").click();
  const sent = page.getByTestId("toast").filter({ hasText: "Test this wallet: sent" });
  await expect(sent).toBeVisible();
  const [first] = await toastFacts(page);
  expect(first?.top ?? 0).toBeGreaterThanOrEqual(TOP + 44);
  expect(first?.bottom ?? 9999).toBeLessThanOrEqual(844 - BOTTOM - 56);
  // Above the open sheet the toast is live: not inert, not hidden from a screen reader, and closing it leaves the sheet alone.
  const live = await sent.evaluate((el) => el.closest("[inert], [aria-hidden='true']") === null);
  expect(live).toBe(true);
  const sentShot = shotPath("toast-390-sent.png");
  if (sentShot !== undefined) {
    await page.waitForTimeout(300);
    await page.screenshot({ path: sentShot });
  }
  await sent.getByRole("button", { name: "Close this message" }).click();
  await expect(sent).toHaveCount(0);
  const sheet = page.locator("[data-slot='dialog-content']");
  await expect(sheet).toBeVisible();
  await expect(sheet.getByText(/^Final in block/)).toBeVisible({ timeout: 20_000 });
  const done = page.getByTestId("toast").filter({ hasText: "Test this wallet: done" });
  await expect(done).toBeVisible({ timeout: 20_000 });
  await expect(done.getByRole("link", { name: "View on the explorer" })).toHaveAttribute("href", /^https:\/\/explorer\.mec\.me\/en-US\/transactions\/[0-9A-F]{64}$/);
  // One toast per transaction: "done" replaced "sent".
  await expect(sent).toHaveCount(0);
});

test("a Testnet call through ME Pass: a warning toast says ME Pass signs only on Mainnet, with the way there", async ({ page }) => {
  await onThePhone(page, { network: "testnet" });
  await openInMePass(page, "/settle?service=tab.demo.a&denom=umec");
  await page.getByTestId("settle-submit").click();
  const toast = page.getByTestId("toast").filter({ hasText: "ME Pass signs only on Mainnet" });
  await expect(toast).toBeVisible();
  await expect(toast).toHaveAttribute("role", "alert");
  await expect(toast.getByRole("button", { name: "Switch to Mainnet" })).toBeVisible();
  expect((await mepassRequests(page)).filter((request) => request.method === "sendAuthSign")).toHaveLength(0);
});

test("a declined signature: a warning toast in plain words", async ({ page }) => {
  await onThePhone(page, { mode: "fail" });
  await openInMePass(page, "/connect");
  await page.getByTestId("probe-test").click();
  await page.getByRole("dialog").getByTestId("sheet-sign").click();
  await expect(page.getByTestId("toast").filter({ hasText: "Test this wallet: you declined in the wallet" })).toBeVisible();
});

test("ME Network's node down: an error toast with Retry; Retry once it is back says so", async ({ page }) => {
  await onThePhone(page);
  // A session already on Mainnet, ME Pass's default: the node goes down between pages.
  await openInMePass(page, "/connect");
  await expect(page.getByTestId("wallet-chip")).toHaveAttribute("data-state", "connected");
  let down = true;
  await page.route(/\/cosmos\/base\/tendermint\/v1beta1\/blocks\/latest/, (route) => (down ? route.abort("connectionrefused") : route.fallback()));
  await openInMePass(page, "/home");
  const toast = page.getByTestId("toast").filter({ hasText: "ME Network's node is not answering" });
  await expect(toast).toBeVisible();
  await expect(toast).toHaveAttribute("role", "alert");
  await expect(toast).toContainText("ME Network Mainnet did not answer Tab just now");
  await expect(toast).toContainText("Please try again");
  const shot = shotPath("toast-390-node-down.png");
  if (shot !== undefined) await page.screenshot({ path: shot });
  down = false;
  await toast.getByRole("button", { name: "Retry" }).click();
  await expect(page.getByTestId("toast").filter({ hasText: "ME Network is answering again" })).toBeVisible();
});

test("the indexer not answering: an info toast says lists come from the node instead", async ({ page }) => {
  // Testnet, chosen: Tab's indexer serves Testnet only (Mainnet has none, so its lists always come from the node).
  await onThePhone(page, { network: "testnet" });
  // The indexer is configured but does not answer.
  await page.route("**/api/indexer/testnet/**", (route) => route.abort("connectionrefused"));
  await openInMePass(page, "/rounds");
  await expect(page.getByTestId("toast").filter({ hasText: "Reading from the node instead" })).toBeVisible();
});

/** Raises toasts the way the app does. */
async function raise(page: Page, inputs: readonly Record<string, unknown>[]): Promise<void> {
  await page.evaluate((list) => {
    for (const detail of list) window.dispatchEvent(new CustomEvent("tab-toast", { detail }));
  }, inputs);
}

const SAMPLES = [
  { tone: "success", title: "Settle a tab: done", body: "ME Network confirmed it in block 16,600,001.", action: { label: "View on the explorer", href: "https://explorer.mec.me", external: true } },
  { tone: "info", title: "Reading from the node instead", body: "Tab's indexer is not answering, so lists come straight from ME Network's node." },
  { tone: "warning", title: "ME Pass signs only on Mainnet", body: "\"Settle a tab\" is a Testnet call, so ME Pass cannot sign it." },
  { tone: "error", title: "ME Network's node is not answering", body: "ME Network Testnet did not answer Tab just now. Please try again.", action: { label: "Retry" } },
];

for (const [width, height] of [
  [375, 812],
  [1280, 800],
] as const) {
  for (const theme of ["light", "dark"] as const) {
    test(`toasts ${width} px ${theme}: at most three, each with a glowing line, placed clear of the host and the tab bar`, async ({ page }) => {
      await onThePhone(page, { width, height, theme });
      await openInMePass(page, "/home");
      await expect(page.getByTestId("wallet-chip")).toHaveAttribute("data-state", "connected");
      await raise(page, SAMPLES);
      await expect(page.getByTestId("toast")).toHaveCount(3);
      const facts = await toastFacts(page);
      expect(facts.map((toast) => toast.tone)).toEqual(["info", "warning", "error"]);
      expect(facts.map((toast) => toast.role)).toEqual(["status", "alert", "alert"]);
      for (const toast of facts) {
        expect(toast.animation).toBe("tab-toast-line");
        expect(toast.left).toBeGreaterThanOrEqual(0);
        expect(toast.right).toBeLessThanOrEqual(width);
        if (width < 1024) {
          expect(toast.top).toBeGreaterThanOrEqual(TOP + 44);
          expect(toast.bottom).toBeLessThanOrEqual(height - BOTTOM - 56);
        } else {
          expect(toast.bottom).toBeLessThanOrEqual(height - 16 + 1);
        }
      }
      await page.waitForTimeout(1_500);
      const path = shotPath(`toasts-${width}-${theme}.png`);
      if (path !== undefined) await page.screenshot({ path });
    });
  }
}

test("a toast's line runs edge to edge and closes it; holding it stops the line; reduced motion closes it on a timer with no sweep", async ({ page }) => {
  await onThePhone(page);
  await openInMePass(page, "/home");
  await expect(page.getByTestId("wallet-chip")).toHaveAttribute("data-state", "connected");
  await raise(page, [{ tone: "success", title: "Copied", body: "The address is on your clipboard." }]);
  const toast = page.getByTestId("toast");
  await expect(toast).toHaveCount(1);
  // Held under a finger or a pointer for longer than its life, it stays.
  await toast.hover();
  await page.waitForTimeout(5_000);
  await expect(toast).toHaveCount(1);
  const held = await page.getByTestId("toast-line").evaluate((el) => getComputedStyle(el).animationPlayState);
  expect(held).toBe("paused");
  await page.mouse.move(5, 300);
  await expect(toast).toHaveCount(0, { timeout: 6_000 });

  await page.emulateMedia({ reducedMotion: "reduce" });
  await raise(page, [{ tone: "info", title: "Reduced motion" }]);
  await expect(page.getByTestId("toast")).toHaveCount(1);
  expect(await page.getByTestId("toast-line").evaluate((el) => getComputedStyle(el).animationName)).toBe("none");
  await expect(page.getByTestId("toast")).toHaveCount(0, { timeout: 6_000 });
});

test("copying an address raises a Copied toast", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  // Round 6 is on the fake Testnet, so the person has chosen Testnet.
  await onThePhone(page, { width: 1280, height: 800, network: "testnet" });
  await openInMePass(page, "/rounds/6");
  const copy = page.getByRole("button", { name: "Copy split hash" }).first();
  await expect(copy).toBeVisible();
  await copy.click();
  await expect(page.getByTestId("toast").filter({ hasText: "Copied" })).toBeVisible();
});
