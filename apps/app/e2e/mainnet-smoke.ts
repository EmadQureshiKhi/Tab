/**
 * A read-only look at the app on mainnet through its own proxy: the status bar
 * shows a mainnet block and no console error appears. Sends nothing.
 *
 *   npx tsx e2e/mainnet-smoke.ts <app url> <screenshot path>
 */

import { chromium } from "@playwright/test";

const base = process.argv[2] ?? "http://127.0.0.1:44000";
const out = process.argv[3] ?? "mainnet.png";
const browser = await chromium.launch({ ...(process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE"] === undefined ? {} : { executablePath: process.env["PLAYWRIGHT_CHROMIUM_EXECUTABLE"] }) });
const context = await browser.newContext({ viewport: { width: 375, height: 812 } });
await context.addCookies([{ name: "tab-network", value: "mainnet", url: base }]);
const page = await context.newPage();
const errors: string[] = [];
const requests: string[] = [];
page.on("console", (m) => m.type() === "error" && errors.push(m.text()));
page.on("request", (r) => requests.push(r.url()));
await page.goto(`${base}/connect`);
await page.waitForTimeout(8000);
const bar = await page.locator("text=/ME Network Mainnet/").first().textContent();
await page.screenshot({ path: out });
console.log(JSON.stringify({ bar, errors, offOrigin: requests.filter((u) => !u.startsWith(base) && !u.startsWith("data:")) }, null, 2));
await browser.close();
