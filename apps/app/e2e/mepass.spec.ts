/**
 * Tab inside the ME Pass app, in a real browser at phone width, against the
 * fake container in `mepass-bridge.ts` and the fake chain in `world.ts`:
 *
 * - the site's root opens `/connect`, ME Pass connects on its own (also when
 *   Flutter injects its channel late), and nothing but the address is kept;
 * - ME Pass's real signed answer (sent three times, methodId empty) is
 *   checked against the call asked for, sent once on Mainnet and tracked to
 *   final; one signed for another address is refused and never sent; a
 *   refusal, a host error and an unreadable answer each read plainly;
 * - the ME Pass check: the probe states, one test call with its exact request
 *   and raw answer, Tab's check and its one send, "Landed" with the hash, a
 *   timeout and a late answer, the log and its copy, and explorer links
 *   through `openLink`;
 * - layout at 320 to 430 px in light and dark with a simulated status bar and
 *   ME Pass capsule: the masthead in the capsule row, clear of the capsule,
 *   44 px targets, no sideways scroll, the tab bar clear of the content, light
 *   by default inside ME Pass, and the painted colours checked pixel by pixel.
 */

import { mkdirSync } from "node:fs";
import { join } from "node:path";

import { expect, test, type Page } from "@playwright/test";

import { capsuleScript, chooseNetwork, fakeMainnet, FAKE_ADDRESS, FAKE_HASH, FAKE_TOKEN, FIELD, installMePass, mepassRequests, openInMePass, type BridgeMode } from "./mepass-bridge";
import { installWorld } from "./world";
import { DEPLOYMENTS } from "../src/config/deployments";

const READY = { waitUntil: "domcontentloaded" } as const;
const PHONE = { width: 375, height: 812 };
/** Screenshots for a person to look at; never compared against a stored image. */
const SHOTS = process.env["MEPASS_SHOTS_DIR"];

/** The Mainnet probe from the deploy records: ME Pass signs on Mainnet, so its test call goes there. */
const MAINNET_PROBE = DEPLOYMENTS.mainnet.probe ?? "";

/** Testnet has none of the transactions ME Pass signs (it signs on Mainnet). */
async function testnetHasNoTx(page: Page): Promise<void> {
  await page.route(/explorer-testnet\.me\/cosmos\/tx\/v1beta1\/txs/, (route) =>
    route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ code: 5, message: "tx not found" }) }),
  );
}

/** Inside ME Pass at phone width; on Mainnet, ME Pass's default, unless the person chose Testnet. */
async function inMePass(page: Page, mode: BridgeMode = "ok", options: { readonly network?: "testnet"; readonly mainnetIds?: readonly string[] } = {}): Promise<string[]> {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => {
    // A refused read (an address with no ME ID, an account that never signed) is the answer, not a fault.
    if (message.type() === "error" && !message.text().startsWith("Failed to load resource")) errors.push(message.text());
  });
  await page.setViewportSize(PHONE);
  await installWorld(page, { noWallet: true });
  await fakeMainnet(page, options.mainnetIds === undefined ? {} : { meIds: options.mainnetIds });
  await installMePass(page, mode);
  if (options.network !== undefined) await chooseNetwork(page, options.network);
  return errors;
}

/* ---------------------------------------------------------------- the app inside ME Pass */

test("ME Pass opens the root: Tab goes to Connect and ME Pass connects on its own", async ({ page }) => {
  const errors = await inMePass(page);
  await page.goto("/", READY);
  await page.waitForURL("**/connect");
  await expect(page.getByRole("heading", { name: "Connected" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-host", "mepass");
  // ME Pass signs only on Mainnet and Tab is live there, so with no choice made Tab shows Mainnet.
  await expect(page.locator("footer").getByTestId("footer-network-marker")).toHaveText("Mainnet");
  await expect(page.getByTestId("wallet-chip")).toContainText(FAKE_ADDRESS.slice(0, 9));
  await expect(page.getByTestId("open-mepass-check")).toBeVisible();
  await expect(page.getByTestId("mepass-network-note")).toContainText("which Tab cannot choose: ME Network Mainnet");
  const sent = await mepassRequests(page);
  expect(sent.map((request) => request.method)).toEqual(["getUserInfo"]);
  // Nothing but the address is kept: no token, region or verification status in storage or on screen.
  const kept = await page.evaluate(() => JSON.stringify({ ...localStorage }) + document.body.innerText);
  for (const secret of [FAKE_TOKEN, "ADVANCED_AUTH", "INVITE42"]) expect(kept).not.toContain(secret);
  expect(errors).toEqual([]);
});

test("a Flutter channel injected after load is found, and ME Pass still connects", async ({ page }) => {
  await inMePass(page, "flutter");
  await openInMePass(page, "/connect");
  await expect(page.getByRole("heading", { name: "Connected" })).toBeVisible();
  await expect(page.locator("html")).toHaveAttribute("data-host", "mepass");
});

test("after Disconnect, ME Pass does not connect again on the next page", async ({ page }) => {
  await inMePass(page);
  await openInMePass(page, "/connect");
  await expect(page.getByRole("heading", { name: "Connected" })).toBeVisible();
  await page.getByRole("button", { name: "Disconnect" }).click();
  await openInMePass(page, "/connect");
  await expect(page.getByTestId("connect-mepass")).toBeVisible();
  await page.waitForTimeout(2_000);
  await expect(page.getByRole("heading", { name: "Connected" })).toHaveCount(0);
  await page.getByTestId("connect-mepass").click();
  await expect(page.getByRole("heading", { name: "Connected" })).toBeVisible();
});

for (const network of ["mainnet", "testnet"] as const) {
  const where = network === "mainnet" ? "on Mainnet, ME Pass's default" : "with Testnet chosen";
  test(`the sign sheet signs through ME Pass on the Mainnet probe ${where}: the exact call, and the hash tracked to final on Mainnet`, async ({ page }) => {
    expect(MAINNET_PROBE).toMatch(/^me1/);
    await inMePass(page, "ok", network === "testnet" ? { network } : {});
    await testnetHasNoTx(page);
    await openInMePass(page, "/connect");
    await expect(page.getByRole("heading", { name: "Connected" })).toBeVisible();
    // On Testnet the page says why the test still goes to Mainnet; on Mainnet the probe is the page's own and needs no word.
    const why = page.getByText("so this test goes to the probe on ME Network Mainnet");
    if (network === "testnet") await expect(why).toBeVisible();
    else await expect(why).toHaveCount(0);
    await page.getByTestId("probe-test").click();
    const sheet = page.getByRole("dialog");
    await expect(sheet.getByText(`The probe on ME Network Mainnet: ${MAINNET_PROBE}`)).toBeVisible();
    await expect(sheet.getByText("Network: ME Network Mainnet")).toBeVisible();
    await sheet.getByTestId("sheet-sign").click();
    await expect(sheet.getByText(/^Final in block/)).toBeVisible();
    await expect(sheet.getByText(FAKE_HASH)).toBeVisible();
    if (SHOTS !== undefined) {
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: join(SHOTS, `sheet-375-light-${network}.png`) });
    }
    const call = (await mepassRequests(page)).find((request) => request.method === "sendAuthSign");
    expect(call?.params).toMatchObject({ method: "sendAuthSign", type: "MsgExecuteContract", contract: MAINNET_PROBE, msg: { whoami: {} }, funds: [] });
    expect(call?.params).not.toHaveProperty("feePayer");
    await sheet.getByTestId("sheet-done").click();
    await expect(page.getByText("Signed and on chain:")).toBeVisible();
    await expect(page.locator("main").locator(`a[href="https://explorer.mec.me/en-US/transactions/${FAKE_HASH}"]`)).toBeVisible();
  });
}

// On Mainnet, ME Pass's default, and once with Testnet chosen: the test call still goes to Mainnet, where ME Pass signs.
for (const [mode, network] of [
  ["signed", "mainnet"],
  ["bytes", "mainnet"],
  ["signed", "testnet"],
] as const) {
  test(`ME Pass's real signed answer${mode === "bytes" ? " (as TxRaw bytes)" : ", sent three times"}${network === "testnet" ? ", with Testnet chosen" : ""}: Tab checks it, sends it once on Mainnet, and the sheet tracks it to final`, async ({ page }) => {
    expect(MAINNET_PROBE).toBe(FIELD.contract);
    await page.setViewportSize(PHONE);
    await installWorld(page, { noWallet: true });
    const mainnet = await fakeMainnet(page);
    await installMePass(page, mode);
    if (network === "testnet") await chooseNetwork(page, network);
    await testnetHasNoTx(page);
    await openInMePass(page, "/connect");
    await expect(page.getByTestId("wallet-chip")).toContainText(FIELD.sender.slice(0, 9));
    await page.getByTestId("probe-test").click();
    const sheet = page.getByRole("dialog");
    await sheet.getByTestId("sheet-sign").click();
    await expect(sheet.getByText(/^Final in block/)).toBeVisible();
    await expect(sheet.getByText(FIELD.hash)).toBeVisible();
    await expect(sheet.locator(`a[href="https://explorer.mec.me/en-US/transactions/${FIELD.hash}"]`)).toBeVisible();
    // Exactly one broadcast of exactly the bytes that landed on Mainnet, though ME Pass answered three times.
    await page.waitForTimeout(500);
    expect(mainnet.broadcasts).toEqual([FIELD.txRaw]);
    if (SHOTS !== undefined && mode === "signed" && network === "mainnet") {
      mkdirSync(SHOTS, { recursive: true });
      await page.screenshot({ path: join(SHOTS, "sheet-signed-landed-375.png") });
    }
  });
}

test("ME Pass signing something other than the call asked for: Tab refuses it plainly and sends nothing", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await installWorld(page, { noWallet: true });
  const mainnet = await fakeMainnet(page);
  await installMePass(page, "signed_other");
  await openInMePass(page, "/connect");
  await page.getByTestId("probe-test").click();
  const sheet = page.getByRole("dialog");
  await sheet.getByTestId("sheet-sign").click();
  await expect(sheet.getByText(/^ME Pass signed something other than the call Tab asked for, so Tab did not send it: the sender is me1gvtx/)).toBeVisible();
  await expect(sheet.getByText(/Nothing was sent and nothing changed on chain/)).toBeVisible();
  await page.waitForTimeout(500);
  expect(mainnet.broadcasts).toEqual([]);
});

for (const [mode, words] of [
  ["fail", "ME Pass did not sign: User rejected the request"],
  ["error", "ME Pass did not sign: App Bridge call failed. (code APP_BRIDGE_ERROR)"],
  ["weird", "ME Pass answered, but Tab could not read a signed transaction or a hash from it"],
] as const) {
  test(`the sign sheet words a ${mode} answer from ME Pass`, async ({ page }) => {
    await inMePass(page, mode);
    await openInMePass(page, "/connect");
    await page.getByTestId("probe-test").click();
    const sheet = page.getByRole("dialog");
    await sheet.getByTestId("sheet-sign").click();
    await expect(sheet.getByText(words)).toBeVisible();
    await expect(sheet.getByTestId("sheet-done")).toBeVisible();
    // The raw answer is there to copy, word for word.
    await sheet.getByText("What the wallet answered, word for word").click();
    await expect(sheet.getByTestId("sheet-error-raw")).toContainText('"methodId"');
  });
}

/* ---------------------------------------------------------------- the ME Pass check */

test("ME Pass check: finds the channel, shares only the address, and offers the Mainnet probe first", async ({ page }) => {
  const errors = await inMePass(page);
  await openInMePass(page, "/connect");
  await page.getByTestId("open-mepass-check").click();
  await page.waitForURL("**/mepass");
  await expect(page.getByTestId("mepass-env")).toContainText("window.jsToApp");
  await expect(page.getByTestId("mepass-target-mainnet")).toBeChecked();
  await expect(page.getByTestId("mepass-check")).toContainText(MAINNET_PROBE);
  await page.getByTestId("mepass-ask-user").click();
  await expect(page.getByTestId("mepass-address")).toHaveText(FAKE_ADDRESS);
  const user = page.getByTestId("mepass-user");
  await expect(user).toContainText("authStatus");
  await expect(user).toContainText("On Testnet");
  await expect(user).toContainText("Verified human, KYC level 2");
  await expect(user).toContainText("On Mainnet");
  await expect(user).toContainText("has no ME ID");
  await expect(user).not.toContainText("ADVANCED_AUTH");
  await expect(user).not.toContainText(FAKE_TOKEN);
  expect(errors).toEqual([]);
});

test("ME Pass check: one test call shows the exact request, the raw answer, and where it landed", async ({ page, context }) => {
  await context.grantPermissions(["clipboard-read", "clipboard-write"]);
  await inMePass(page);
  await testnetHasNoTx(page);
  await openInMePass(page, "/mepass");
  await page.getByTestId("mepass-ask-user").click();
  await expect(page.getByTestId("mepass-address")).toHaveText(FAKE_ADDRESS);
  await page.getByTestId("mepass-feepayer").check();
  await page.getByTestId("mepass-sign").click();
  await expect(page.getByTestId("mepass-request")).toContainText('"method":"sendAuthSign"');
  await expect(page.getByTestId("mepass-request")).toContainText(`"feePayer":"${FAKE_ADDRESS}"`);
  await expect(page.getByTestId("mepass-answer")).toContainText("ME Pass signed and answered");
  await expect(page.getByTestId("mepass-raw-answer")).toContainText(FAKE_HASH);
  const landed = page.getByTestId("mepass-lookup-mainnet");
  await expect(landed).toContainText("Landed, code 0");
  await expect(landed).toContainText("10617 umec");
  await expect(landed).toContainText("/ethermint.crypto.v1.ethsecp256k1.PubKey");
  await expect(landed).toContainText("wasm.found=false");
  await expect(page.getByTestId("mepass-lookup-testnet")).toContainText(/Searching|Not found/);
  const call = (await mepassRequests(page)).find((request) => request.method === "sendAuthSign");
  expect(call?.params).toMatchObject({ type: "MsgExecuteContract", contract: MAINNET_PROBE, msg: { whoami: {} }, funds: [], feePayer: FAKE_ADDRESS });

  const log = page.getByTestId("mepass-log");
  await expect(log).toHaveValue(/\[bridge\] sent sendAuthSign/);
  await expect(log).toHaveValue(/\[bridge\] answer sendAuthSign/);
  await expect(log).toHaveValue(/\[lookup\] Mainnet: (AB)+ landed at height \d+, code 0, .*fee.payer \(empty\), fee.granter \(empty\)/);
  const text = await log.inputValue();
  for (const secret of [FAKE_TOKEN, "ADVANCED_AUTH", "INVITE42", '"KEN"']) expect(text).not.toContain(secret);
  await page.getByTestId("mepass-copy").click();
  await expect(page.getByTestId("mepass-copy-status")).toHaveText("Copied.");
  const copied = await page.evaluate(() => navigator.clipboard.readText());
  expect(copied).toContain("# Tab ME Pass check");
  expect(copied).toContain("sendAuthSign");
  expect(copied).not.toContain(FAKE_TOKEN);

  // The log survives a reload: ME Pass reloads the page on every full navigation.
  await page.reload(READY);
  await expect(page.getByTestId("mepass-log")).toHaveValue(/\[bridge\] answer sendAuthSign/);
});

test("ME Pass check: explorer links open outside through openLink, not a popup", async ({ page }) => {
  await inMePass(page);
  await openInMePass(page, "/mepass");
  await page.getByTestId("mepass-sign").click();
  await expect(page.getByTestId("mepass-lookup-testnet")).toContainText("Landed, code 0");
  const popups: unknown[] = [];
  page.on("popup", (popup) => popups.push(popup));
  await page.getByTestId("mepass-lookup-testnet").getByRole("link").click();
  await expect.poll(async () => (await mepassRequests(page)).filter((request) => request.method === "openLink").length).toBe(1);
  const open = (await mepassRequests(page)).find((request) => request.method === "openLink");
  expect(open?.params).toMatchObject({ type: "external", url: `https://www.explorer-testnet.me/en-US/transactions/${FAKE_HASH}` });
  expect(popups).toHaveLength(0);
  expect(new URL(page.url()).pathname).toBe("/mepass");
});

test("ME Pass check: refusals and unreadable answers are shown with the raw answer", async ({ page }) => {
  await inMePass(page, "error");
  await openInMePass(page, "/mepass");
  await page.getByTestId("mepass-sign").click();
  await expect(page.getByTestId("mepass-answer")).toContainText("ME Pass did not sign: App Bridge call failed.");
  await expect(page.getByTestId("mepass-answer")).toContainText("Code APP_BRIDGE_ERROR.");
  await expect(page.getByTestId("mepass-raw-answer")).toContainText('"result":false');
  await expect(page.getByTestId("mepass-lookups")).toHaveCount(0);
});

test("ME Pass check: an answer with no methodId is still matched", async ({ page }) => {
  await inMePass(page, "nomethodid");
  await openInMePass(page, "/mepass");
  await page.getByTestId("mepass-sign").click();
  await expect(page.getByTestId("mepass-answer")).toContainText("ME Pass signed and answered");
  await expect(page.getByTestId("mepass-log")).toHaveValue(/no methodId in the answer; matched by method/);
});

test("ME Pass check: silence times out with clear words, and a late answer is still logged", async ({ page }) => {
  await inMePass(page, "late");
  await openInMePass(page, "/mepass?timeout=5");
  await page.getByTestId("mepass-sign").click();
  await expect(page.getByTestId("mepass-sign-error")).toContainText("ME Pass did not answer sendAuthSign within 5 seconds.", { timeout: 10_000 });
  await expect(page.getByTestId("mepass-sign-error")).toContainText("Tab sent nothing and will not send a signature that arrives after this");
  await expect(page.getByTestId("mepass-log")).toHaveValue(/no answer \(timeout\) sendAuthSign/);
  await expect(page.getByTestId("mepass-log")).toHaveValue(/LATE answer sendAuthSign/, { timeout: 10_000 });
});

test("ME Pass check: the real signed answer is checked, sent once on Mainnet, and shows Landed with the hash", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await installWorld(page, { noWallet: true });
  const mainnet = await fakeMainnet(page);
  await installMePass(page, "signed");
  await openInMePass(page, "/mepass");
  await page.getByTestId("mepass-sign").click();
  await expect(page.getByTestId("mepass-answer")).toContainText("ME Pass signed in");
  await expect(page.getByTestId("mepass-answer")).toContainText("a signed transaction (1 signature) that ME Pass did not send");
  const check = page.getByTestId("mepass-check-result");
  await expect(check).toContainText("exactly the call it asked for");
  await expect(check).toContainText(`{"whoami":{}} on ${FIELD.contract}`);
  await expect(check).toContainText("/ethermint.crypto.v1.ethsecp256k1.PubKey, sequence 2");
  await expect(check).toContainText("10273 umec, gas 500000, no fee granter");
  await expect(page.getByTestId("mepass-broadcast")).toContainText("Accepted by the node (code 0)");
  await expect(page.getByTestId("mepass-landed")).toContainText(FIELD.hash);
  await expect(page.getByText("Landed on Mainnet", { exact: true })).toBeVisible();
  // Only Mainnet is searched: Tab sent it there.
  await expect(page.getByTestId("mepass-lookup-testnet")).toHaveCount(0);
  const log = page.getByTestId("mepass-log");
  await expect(log).toHaveValue(/\[bridge\] repeated answer sendAuthSign - the same answer again \(sent as authSign\)/);
  await expect(log).toHaveValue(/\[bridge\] repeated answer sendAuthSign - the same answer again \(sent as sendAuthSignEncryption\)/);
  await expect(log).toHaveValue(new RegExp(`Tab sent ${FIELD.hash} once: Mainnet: accepted \\(code 0\\)`));
  expect(mainnet.broadcasts).toEqual([FIELD.txRaw]);
  if (SHOTS !== undefined) {
    mkdirSync(SHOTS, { recursive: true });
    await page.getByTestId("mepass-landed").scrollIntoViewIfNeeded();
    await page.screenshot({ path: join(SHOTS, "mepass-landed-375.png") });
  }
});

test("ME Pass check: a signed answer from another address is refused and not sent", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await installWorld(page, { noWallet: true });
  const mainnet = await fakeMainnet(page);
  await installMePass(page, "signed_other");
  await openInMePass(page, "/mepass");
  await page.getByTestId("mepass-sign").click();
  await expect(page.getByTestId("mepass-check-result")).toContainText(`the sender is ${FIELD.sender}, not ${FAKE_ADDRESS}`);
  await expect(page.getByTestId("mepass-broadcast")).toHaveCount(0);
  await expect(page.getByTestId("mepass-lookups")).toHaveCount(0);
  expect(mainnet.broadcasts).toEqual([]);
});

test("Exit asks ME Pass to close the mini program", async ({ page }) => {
  await inMePass(page);
  await openInMePass(page, "/connect");
  // Shown from the first paint; pressed once the app has started and found ME Pass (its class says so).
  await expect(page.getByTestId("mepass-exit")).toHaveClass(/\binline-flex\b/);
  await page.getByTestId("mepass-exit").click();
  await expect.poll(async () => (await mepassRequests(page)).filter((request) => request.method === "closeMiniApp").length).toBe(1);
  // The menu offers it too, with words.
  await page.getByRole("button", { name: "Open the menu" }).click();
  await expect(page.getByTestId("mepass-exit-row")).toHaveText("Exit Tab");
});

test("Exit falls back to going back when ME Pass refuses to close", async ({ page }) => {
  await inMePass(page, "noclose");
  await openInMePass(page, "/connect");
  await openInMePass(page, "/mepass");
  // Shown from the first paint; pressed once the app has started and found ME Pass (its class says so).
  await expect(page.getByTestId("mepass-exit")).toHaveClass(/\binline-flex\b/);
  await page.getByTestId("mepass-exit").click();
  await page.waitForURL("**/connect");
  await expect(page.getByTestId("mepass-log")).toHaveCount(0);
});

test("outside ME Pass there is no Exit button", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await installWorld(page, { noWallet: true });
  await page.goto("/connect", READY);
  await expect(page.getByRole("heading", { level: 1, name: "Connect" })).toBeVisible();
  await page.waitForTimeout(1_700);
  await expect(page.getByTestId("mepass-exit")).toBeHidden();
});

test("ME Pass check outside ME Pass: nothing can be sent and the page says why", async ({ page }) => {
  await page.setViewportSize(PHONE);
  await installWorld(page, { noWallet: true });
  await page.goto("/mepass", READY);
  await expect(page.getByText("Not inside ME Pass", { exact: true })).toBeVisible();
  await expect(page.getByTestId("mepass-sign")).toBeDisabled();
  await expect(page.getByText("Open this page inside ME Pass to send it.")).toBeVisible();
  // Outside ME Pass the root stays the overview.
  await page.goto("/", READY);
  await page.waitForTimeout(1_000);
  expect(new URL(page.url()).pathname).toBe("/");
});

/* ---------------------------------------------------------------- layout and pixels */

/** Reads painted pixels from a screenshot inside the page, so no image library is needed. */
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

const rgb = (css: string): number[] => (/rgba?\((\d+),\s*(\d+),\s*(\d+)/.exec(css) ?? []).slice(1, 4).map(Number);
const close = (a: readonly number[], b: readonly number[]) => a.length === 3 && b.length === 3 && a.every((value, i) => Math.abs(value - (b[i] ?? 0)) <= 6);
const luminance = ([r = 0, g = 0, b = 0]: readonly number[]) => 0.2126 * r + 0.7152 * g + 0.0722 * b;

async function checkLayout(page: Page, label: string): Promise<void> {
  const facts = await page.evaluate(() => {
    const root = document.scrollingElement ?? document.documentElement;
    const visible = (el: Element) => {
      const box = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return box.width > 0 && box.height > 0 && style.visibility !== "hidden" && style.display !== "none";
    };
    const small = [...document.querySelectorAll("main button, nav[aria-label='App'] a, main label:has(input[type=radio]), main label:has(input[type=checkbox])")]
      .filter(visible)
      .map((el) => ({ text: (el.textContent ?? "").trim().slice(0, 40), height: Math.round(el.getBoundingClientRect().height) }))
      .filter((el) => el.height < 40);
    return { scrollWidth: root.scrollWidth, width: window.innerWidth, small, background: getComputedStyle(document.body).backgroundColor };
  });
  expect(facts.scrollWidth, `${label}: the page scrolls sideways`).toBeLessThanOrEqual(facts.width);
  expect(facts.small, `${label}: tap targets under 40 px`).toEqual([]);
}

for (const theme of ["light", "dark"] as const) {
  test(`375 px ${theme}: Connect and the ME Pass check fit, keep the tab bar clear, and paint the ${theme} theme`, async ({ page }) => {
    // Inside ME Pass Tab opens light whatever the phone asks; dark is the person's own choice.
    await page.emulateMedia({ colorScheme: theme });
    const errors = await inMePass(page);
    if (theme === "dark") await page.addInitScript(`try { localStorage.setItem("tab-theme", "dark"); } catch (e) {}`);
    for (const path of ["/connect", "/mepass"]) {
      await openInMePass(page, path);
      if (path === "/connect") await expect(page.getByRole("heading", { name: "Connected" })).toBeVisible();
      else {
        await page.getByTestId("mepass-ask-user").click();
        await expect(page.getByTestId("mepass-address")).toBeVisible();
      }
      await expect(page.locator("html")).toHaveClass(theme === "dark" ? /\bdark\b/ : /^(?!.*\bdark\b).*$/);
      await checkLayout(page, `${path} ${theme}`);

      // The painted page matches the theme: the margin left of the content is the body's colour, light or dark.
      const body = rgb(await page.evaluate(() => getComputedStyle(document.body).backgroundColor));
      const [margin, navBar] = await pixels(page, [
        [3, 400],
        [5, PHONE.height - 3],
      ]);
      expect(close(margin ?? [], body), `${path} ${theme}: margin pixel ${String(margin)} vs body ${String(body)}`).toBe(true);
      if (theme === "light") expect(luminance(margin ?? [])).toBeGreaterThan(200);
      else expect(luminance(margin ?? [])).toBeLessThan(60);
      // The tab bar is painted in the theme too.
      if (theme === "light") expect(luminance(navBar ?? [])).toBeGreaterThan(200);
      else expect(luminance(navBar ?? [])).toBeLessThan(60);

      // Scrolled to the end, the last of the content sits above the tab bar.
      await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight));
      const clear = await page.evaluate(() => {
        const nav = document.querySelector("nav[aria-label='App']")?.getBoundingClientRect();
        const footer = document.querySelector("footer")?.getBoundingClientRect();
        return nav === undefined || footer === undefined ? false : footer.bottom <= nav.top + 1;
      });
      expect(clear, `${path} ${theme}: the tab bar covers the end of the page`).toBe(true);

      if (SHOTS !== undefined) {
        mkdirSync(SHOTS, { recursive: true });
        await page.evaluate(() => window.scrollTo(0, 0));
        await page.screenshot({ path: join(SHOTS, `${path.slice(1)}-375-${theme}.png`), fullPage: true });
        await page.screenshot({ path: join(SHOTS, `${path.slice(1)}-375-${theme}-top.png`) });
      }
    }
    expect(errors).toEqual([]);
  });
}

for (const width of [360, 430]) {
  test(`${width} px: Connect and the ME Pass check never scroll sideways`, async ({ page }) => {
    await inMePass(page);
    await page.setViewportSize({ width, height: 800 });
    for (const path of ["/connect", "/mepass"]) {
      await openInMePass(page, path);
      await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
      if (path === "/mepass") {
        await page.getByTestId("mepass-sign").click();
        await expect(page.getByTestId("mepass-lookup-testnet")).toContainText("Landed, code 0");
      }
      await checkLayout(page, `${path} at ${width}`);
    }
  });
}

test("the theme a host asks for (?theme=) wins over the phone's, and the person's own choice wins over both", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await inMePass(page);
  await page.goto("/?theme=light", READY);
  await page.waitForURL("**/connect?theme=light");
  await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
  // Later pages in the session follow the host's choice without the parameter.
  await openInMePass(page, "/mepass");
  await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
  await page.evaluate(() => localStorage.setItem("tab-theme", "dark"));
  await openInMePass(page, "/connect?theme=light");
  await expect(page.locator("html")).toHaveClass(/\bdark\b/);
});

/* ---------------------------------------------------------------- the masthead in ME Pass's capsule row */

/** Inside ME Pass on a phone `width` wide: the safe areas, the capsule and the status bar, and a stored theme for dark. */
async function inMePassPhone(page: Page, width: number, height: number, theme: "light" | "dark", top = 47): Promise<string[]> {
  const errors = await inMePass(page);
  await page.setViewportSize({ width, height });
  // The phone asks for the other theme, to show whose choice wins: light by default inside ME Pass, dark only when chosen.
  await page.emulateMedia({ colorScheme: theme === "light" ? "dark" : "light" });
  if (theme === "dark") await page.addInitScript(`try { localStorage.setItem("tab-theme", "dark"); } catch (e) {}`);
  await page.addInitScript(capsuleScript(top));
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top, bottom: 34, left: 0, right: 0 } });
  return errors;
}

interface Box {
  readonly name: string;
  readonly top: number;
  readonly bottom: number;
  readonly left: number;
  readonly right: number;
  readonly width: number;
  readonly height: number;
}

/** The masthead row, every visible control in it, the capsule, and whether anything in the row is cut off. */
async function mastheadFacts(page: Page) {
  return page.evaluate(() => {
    const box = (el: Element, name: string) => {
      const r = el.getBoundingClientRect();
      return { name, top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };
    };
    const visible = (el: Element) => {
      const r = el.getBoundingClientRect();
      const style = getComputedStyle(el);
      return r.width > 0 && r.height > 0 && style.display !== "none" && style.visibility !== "hidden";
    };
    const row = document.querySelector("[data-shell='masthead-row']");
    const masthead = document.querySelector("[data-shell='masthead']");
    const capsule = document.getElementById("fake-capsule");
    const controls = row === null ? [] : [...row.querySelectorAll("a, button")].filter(visible).map((el) => box(el, el.getAttribute("aria-label") ?? el.getAttribute("data-testid") ?? (el.textContent ?? "").trim().slice(0, 20)));
    const clipped = row === null ? [] : [...row.querySelectorAll("a, button, [data-chip]")].filter(visible).filter((el) => el.scrollWidth > el.clientWidth + 1).map((el) => (el.textContent ?? "").trim().slice(0, 30));
    const chipText = [...document.querySelectorAll("[data-testid='wallet-chip'] [data-chip]")].filter(visible).map((el) => (el.textContent ?? "").trim());
    return {
      row: row === null ? undefined : box(row, "row"),
      mastheadBottom: masthead?.getBoundingClientRect().bottom ?? -1,
      controls,
      clipped,
      chipText,
      wordmark: (() => {
        const el = document.querySelector("[data-shell='wordmark']");
        return el !== null && visible(el);
      })(),
      themeToggle: (() => {
        const el = document.querySelector("[data-shell='theme-toggle']");
        return el !== null && visible(el);
      })(),
      capsule: capsule === null ? undefined : box(capsule, "capsule"),
      scrollWidth: (document.scrollingElement ?? document.documentElement).scrollWidth,
      width: window.innerWidth,
    };
  });
}

const overlaps = (a: Box, b: Box) => a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom;

for (const [width, height] of [
  [320, 568],
  [360, 740],
  [390, 844],
  [430, 932],
] as const) {
  for (const theme of ["light", "dark"] as const) {
    test(`${width} px ${theme} inside ME Pass: the masthead shares the capsule row, clear of the capsule, with full-size targets`, async ({ page }) => {
      const top = 47;
      const errors = await inMePassPhone(page, width, height, theme, top);
      await openInMePass(page, "/home");
      await expect(page.getByTestId("wallet-chip")).toContainText(FAKE_ADDRESS.slice(0, 9));
      await expect(page.locator("html")).toHaveClass(theme === "dark" ? /\bdark\b/ : /^(?!.*\bdark\b).*$/);
      await page.waitForTimeout(400);
      const facts = await mastheadFacts(page);
      expect(facts.row, "no masthead row").toBeDefined();
      expect(facts.capsule, "no capsule drawn").toBeDefined();
      const row = facts.row as Box;
      const capsule = facts.capsule as Box;
      // The row starts right under the status bar, is one capsule row tall, and holds the capsule's centre line.
      expect(row.top).toBe(top);
      expect(row.height).toBe(44);
      expect(Math.abs((row.top + row.bottom) / 2 - (capsule.top + capsule.bottom) / 2)).toBeLessThanOrEqual(1);
      expect(facts.mastheadBottom).toBeLessThanOrEqual(top + 44 + 1);
      // Every control: a 44 px target (menu and Exit 44 tall, 36 wide: the halves of one pill), inside the viewport, clear of the capsule.
      expect(facts.controls.length).toBeGreaterThanOrEqual(4);
      for (const control of facts.controls) {
        expect(control.height, `${control.name} height`).toBeGreaterThanOrEqual(44);
        expect(control.width, `${control.name} width`).toBeGreaterThanOrEqual(/menu|exit/i.test(control.name) ? 36 : 44);
        expect(control.left, `${control.name} left`).toBeGreaterThanOrEqual(0);
        expect(overlaps(control, capsule), `${control.name} runs under the capsule`).toBe(false);
        expect(control.right, `${control.name} right`).toBeLessThanOrEqual(width - 91 + 1);
      }
      expect(facts.clipped, "text cut off in the masthead").toEqual([]);
      expect(facts.scrollWidth).toBeLessThanOrEqual(facts.width);
      // The theme choice lives in the menu; the wordmark goes below 400 px; the address pill shortens.
      expect(facts.themeToggle).toBe(false);
      expect(facts.wordmark).toBe(width >= 400);
      expect(facts.chipText).toEqual([width < 360 ? `…${FAKE_ADDRESS.slice(-4)}` : `${FAKE_ADDRESS.slice(0, 5)}…${FAKE_ADDRESS.slice(-4)}`]);

      // Painted: the status bar area and the space left of the capsule are the masthead's own colour, light by default.
      const [statusBar, besideCapsule, underCapsuleRow] = await pixels(page, [
        [Math.round(width / 2), 4],
        [Math.round(capsule.left - 4), Math.round((capsule.top + capsule.bottom) / 2)],
        [Math.round(capsule.left + capsule.width / 2), Math.round(capsule.bottom + 3)],
      ]);
      for (const [label, pixel] of [
        ["status bar", statusBar],
        ["beside the capsule", besideCapsule],
        ["under the capsule", underCapsuleRow],
      ] as const) {
        if (theme === "light") expect(luminance(pixel ?? []), `${label}: ${String(pixel)}`).toBeGreaterThan(200);
        else expect(luminance(pixel ?? []), `${label}: ${String(pixel)}`).toBeLessThan(60);
      }

      // The menu: its close button also sits in the capsule row, clear of the capsule, and it offers the theme.
      await page.getByRole("button", { name: "Open the menu" }).click();
      const menu = await page.evaluate(() => {
        const close = document.querySelector("[data-shell='menu'] button[aria-label='Close the menu']")?.getBoundingClientRect();
        return close === undefined ? undefined : { top: close.top, bottom: close.bottom, left: close.left, right: close.right, width: close.width, height: close.height, name: "close" };
      });
      expect(menu).toBeDefined();
      expect(overlaps(menu as Box, capsule)).toBe(false);
      expect((menu as Box).top).toBeGreaterThanOrEqual(top);
      await expect(page.getByTestId("menu-theme")).toHaveText(theme === "dark" ? "Light theme" : "Dark theme");
      if (SHOTS !== undefined) {
        mkdirSync(SHOTS, { recursive: true });
        await page.screenshot({ path: join(SHOTS, `menu-${width}-${theme}.png`) });
      }
      await page.getByRole("button", { name: "Close the menu" }).click();

      if (SHOTS !== undefined) {
        await page.screenshot({ path: join(SHOTS, `home-${width}-${theme}.png`) });
        await page.screenshot({ path: join(SHOTS, `masthead-${width}-${theme}.png`), clip: { x: 0, y: 0, width, height: 140 } });
      }
      expect(errors).toEqual([]);
    });
  }
}

test("inside ME Pass Tab opens light even when the phone asks for dark; the person's own choice in the menu wins and is kept", async ({ page }) => {
  await inMePassPhone(page, 390, 844, "light");
  await openInMePass(page, "/connect");
  await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
  expect(await page.evaluate(() => localStorage.getItem("tab-theme"))).toBeNull();
  await page.getByRole("button", { name: "Open the menu" }).click();
  await page.getByTestId("menu-theme").click();
  await expect(page.locator("html")).toHaveClass(/\bdark\b/);
  await openInMePass(page, "/home");
  await expect(page.locator("html")).toHaveClass(/\bdark\b/);
  expect(await page.evaluate(() => localStorage.getItem("tab-theme"))).toBe("dark");
});

test("a ME Pass channel injected after the first paint still switches Tab to light and keeps the capsule's corner clear", async ({ page }) => {
  await page.emulateMedia({ colorScheme: "dark" });
  await inMePass(page, "flutter");
  await openInMePass(page, "/connect");
  await expect(page.locator("html")).toHaveAttribute("data-host", "mepass");
  await expect(page.locator("html")).not.toHaveClass(/\bdark\b/);
  await expect(page.getByRole("button", { name: "Switch to the light theme" })).toHaveCount(0);
  // Nor does a phone that turns dark while Tab is open take the page with it.
  await page.emulateMedia({ colorScheme: "light" });
  await page.emulateMedia({ colorScheme: "dark" });
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(page.locator("html")).toHaveAttribute("data-tab-theme", "light");
  const paddingRight = await page.evaluate(() => getComputedStyle(document.querySelector("[data-shell='masthead']") as Element).paddingRight);
  expect(paddingRight).toBe("91px");
});

test("an Android phone inside ME Pass keeps a wider corner, since its capsule was not measured", async ({ browser }) => {
  const context = await browser.newContext({
    viewport: PHONE,
    userAgent: "Mozilla/5.0 (Linux; Android 14; Pixel 8) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36",
  });
  const page = await context.newPage();
  await inMePass(page);
  await openInMePass(page, "/connect");
  await expect(page.locator("html")).toHaveAttribute("data-host-os", "android");
  const facts = await page.evaluate(() => ({
    paddingRight: getComputedStyle(document.querySelector("[data-shell='masthead']") as Element).paddingRight,
    exitRight: document.querySelector("[data-testid='mepass-exit']")?.getBoundingClientRect().right ?? 9999,
  }));
  expect(facts.paddingRight).toBe("104px");
  expect(facts.exitRight).toBeLessThanOrEqual(PHONE.width - 104);
  await context.close();
});

test("a full-screen host with a notch: the masthead uses the status bar's inset only; the menu and sheets keep the capsule row clear", async ({ page, browser }) => {
  await inMePass(page);
  const cdp = await page.context().newCDPSession(page);
  // An iPhone in portrait, full screen: 59 px status bar, 34 px home indicator.
  await cdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 59, bottom: 34, left: 0, right: 0 } });
  await openInMePass(page, "/connect");
  await expect(page.getByRole("heading", { name: "Connected" })).toBeVisible();
  const boxes = await page.evaluate(() => {
    const masthead = document.querySelector("[data-shell='masthead']");
    const logo = masthead?.querySelector("img")?.getBoundingClientRect();
    const exit = document.querySelector("[data-testid='mepass-exit']")?.getBoundingClientRect();
    const tabs = document.querySelector("nav[aria-label='App']");
    return {
      paddingTop: masthead === null ? "" : getComputedStyle(masthead).paddingTop,
      paddingRight: masthead === null ? "" : getComputedStyle(masthead).paddingRight,
      logoTop: logo?.top ?? -1,
      exitTop: exit?.top ?? -1,
      exitRight: exit?.right ?? 9999,
      tabsPaddingBottom: tabs === null ? "" : getComputedStyle(tabs).paddingBottom,
    };
  });
  // The status bar (59) only: the masthead shares the row with ME Pass's capsule, keeping its 91 px corner clear.
  expect(boxes.paddingTop).toBe("59px");
  expect(boxes.paddingRight).toBe("91px");
  expect(boxes.logoTop).toBeGreaterThanOrEqual(59);
  expect(boxes.exitTop).toBeGreaterThanOrEqual(59);
  expect(boxes.exitRight).toBeLessThanOrEqual(PHONE.width - 91);
  expect(boxes.tabsPaddingBottom).toBe("34px");
  await checkLayout(page, "/connect with a notch");
  if (SHOTS !== undefined) {
    mkdirSync(SHOTS, { recursive: true });
    await page.screenshot({ path: join(SHOTS, "connect-375-notch.png") });
  }

  await page.getByTestId("probe-test").click();
  const scrim = await page.evaluate(() => {
    const element = document.querySelector("[data-slot='dialog-scrim']");
    const panel = document.querySelector("[data-slot='dialog-content']")?.getBoundingClientRect();
    return { paddingTop: element === null ? "" : getComputedStyle(element).paddingTop, panelTop: panel?.top ?? -1, panelBottom: panel?.bottom ?? 0 };
  });
  // A sheet covers the full width, so it keeps the whole capsule row clear: 59 + 44.
  expect(scrim.paddingTop).toBe("103px");
  expect(scrim.panelTop).toBeGreaterThanOrEqual(103);
  expect(scrim.panelBottom).toBeLessThanOrEqual(PHONE.height - 34);
  if (SHOTS !== undefined) await page.screenshot({ path: join(SHOTS, "sheet-375-notch.png") });
  await page.getByRole("button", { name: "Cancel" }).click();

  await page.getByRole("button", { name: "Open the menu" }).click();
  const menu = await page.evaluate(() => {
    const element = document.querySelector("[data-shell='menu']");
    const row = document.querySelector("[data-shell='menu-row']");
    return { paddingTop: element === null ? "" : getComputedStyle(element).paddingTop, rowPaddingRight: row === null ? "" : getComputedStyle(row).paddingRight };
  });
  expect(menu).toEqual({ paddingTop: "59px", rowPaddingRight: "91px" });

  // Outside ME Pass a notch needs only the status bar's room, and no corner is kept. A browser of its own: this one's session already knows ME Pass.
  const outside = await browser.newContext();
  const plain = await outside.newPage();
  await installWorld(plain, { noWallet: true });
  const plainCdp = await outside.newCDPSession(plain);
  await plainCdp.send("Emulation.setSafeAreaInsetsOverride", { insets: { top: 59, bottom: 34, left: 0, right: 0 } });
  await plain.setViewportSize(PHONE);
  await plain.goto("/connect", READY);
  const plainStyle = await plain.evaluate(() => {
    const style = getComputedStyle(document.querySelector("[data-shell='masthead']") as Element);
    return [style.paddingTop, style.paddingRight];
  });
  expect(plainStyle).toEqual(["59px", "0px"]);
  await outside.close();
});

test("a Testnet action with ME Pass is held with the reason, because ME Pass signs on Mainnet", async ({ page }) => {
  await inMePass(page, "ok", { network: "testnet" });
  await openInMePass(page, "/settle?service=tab.demo.a&denom=umec");
  await page.getByTestId("settle-submit").click();
  const sheet = page.getByRole("dialog");
  await expect(sheet.getByText("ME Pass signs on ME Network Mainnet, and this call is for Tab's contracts on Testnet")).toBeVisible();
  await expect(sheet.getByTestId("sheet-sign")).toBeDisabled();
  expect((await mepassRequests(page)).filter((request) => request.method === "sendAuthSign")).toHaveLength(0);
});

for (const network of ["mainnet", "testnet"] as const) {
  for (const width of [360, 375, 430]) {
    // Mainnet, ME Pass's default, as on launch day: the person holds an ME ID there and nothing is registered yet, so
    // the gates and the Register form show. Testnet chosen, where the fake chain has tabs, services and rounds.
    test(`${width} px inside ME Pass on ${network === "mainnet" ? "Mainnet" : "Testnet"}: every tab route reads its state and fits, with no sideways scroll and full-size tap targets`, async ({ page }) => {
      const errors = await inMePass(page, "ok", network === "testnet" ? { network } : { mainnetIds: [FAKE_ADDRESS] });
      await page.setViewportSize({ width, height: 800 });
      for (const path of ["/home", "/charges", "/agents", "/approve", "/services", "/rounds", "/identity"]) {
        await openInMePass(page, path);
        await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
        await expect(page.getByTestId("wallet-chip")).toContainText(FAKE_ADDRESS.slice(0, 9));
        await page.waitForTimeout(400);
        // Every read the page made was answered: a real state, never a read error.
        await expect(page.locator("main").getByText(/^Could not read/)).toHaveCount(0);
        await checkLayout(page, `${path} at ${width} on ${network}`);
      }
      expect(errors).toEqual([]);
    });
  }
}
