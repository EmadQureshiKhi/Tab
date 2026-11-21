/**
 * Playwright, configured for the one thing this suite exists to prove: every
 * route renders in a real browser with no uncaught error.
 *
 * ## Where the browser comes from
 *
 * On a host Playwright supports, `playwright install chromium` provides the
 * browser and nothing else is needed. `PLAYWRIGHT_CHROMIUM_EXECUTABLE` names a
 * browser binary supplied from elsewhere; left unset, Playwright looks where it
 * normally would.
 *
 * ## The port
 *
 * 44001, beside the app's own 44000, so a running dev server and a test run
 * never contend for one port. `E2E_PORT` overrides it.
 *
 * ## The fake chain and the fake wallet
 *
 * `e2e/world.ts` answers the page's testnet requests from fixtures and injects
 * a stand-in for the Meta Earth Wallet extension before each page loads, so the
 * app runs its real detection, sign sheet and tracker with nothing test-only in
 * its bundle.
 *
 * ## Why the server is started here
 *
 * `webServer` builds and serves the app for the run and tears it down afterwards, so
 * the suite has no external precondition to forget. It reuses an already-running
 * server outside CI, because a rebuild per run makes the suite something nobody runs
 * locally.
 */

import { defineConfig, devices } from "@playwright/test";

import { WORLD_ENV } from "./e2e/world";

const PORT = Number(process.env.E2E_PORT ?? 44001);
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;

export default defineConfig({
  testDir: "./e2e",
  // One worker: the routes share one server, and the suite is small enough that
  // parallelism buys nothing.
  workers: 1,
  fullyParallel: false,
  forbidOnly: Boolean(process.env.CI),
  retries: process.env.CI ? 1 : 0,
  reporter: process.env.CI ? [["list"], ["github"]] : [["list"]],
  timeout: 60_000,
  expect: { timeout: 15_000 },
  use: {
    baseURL: `http://127.0.0.1:${PORT}`,
    trace: "retain-on-failure",
    // No GPU: the suite asserts structure and console output, never pixels, and a
    // headless run on a CI runner has no GPU to offer.
    launchOptions: {
      args: ["--disable-gpu"],
      ...(executablePath === undefined ? {} : { executablePath }),
    },
  },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  webServer: {
    command: `npx next start -p ${PORT}`,
    url: `http://127.0.0.1:${PORT}`,
    reuseExistingServer: !process.env.CI,
    timeout: 120_000,
    // The fake world's contract addresses, read by the server at request time.
    // The app's bundle carries none of them; a production server sets its own.
    env: { ...WORLD_ENV },
  },
});
