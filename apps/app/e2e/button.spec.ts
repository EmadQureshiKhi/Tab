/**
 * The Pay with Tab button on a website's own page, beside Tab in another tab:
 * the button is the file the website's server serves, under a content policy
 * that allows nothing but the website's own scripts.
 */

import { expect, test, type BrowserContext, type Page } from "@playwright/test";
import { showConnectCode } from "@tabai/chain";
import { build } from "esbuild";

import { installShop, SHOP, SITE, type Shop } from "./connect-world";
import { DID, OWNER } from "./world";

const READY = { waitUntil: "domcontentloaded" } as const;
const html = (attributes = "", head = ""): string => `<!doctype html><html lang="en"><meta name="viewport" content="width=device-width">${head}<title>Shop</title><h1>The shop</h1><pay-with-tab ${attributes}></pay-with-tab><script type="module" src="/tab/button.js"></script></html>`;

/** Tab in one tab, with a wallet, and the website in another, with somebody signed in. */
async function both(page: Page, context: BrowserContext, baseURL: string, { attributes = "", customer = "anna", ...options }: Parameters<typeof installShop>[2] & { attributes?: string; customer?: string | null } = {}): Promise<{ shop: Shop; site: Page; errors: string[]; looks: string[]; said: () => Promise<string[]> }> {
  const shop = await installShop(page, baseURL, options);
  await page.addInitScript(`localStorage.setItem("tab-wallet", ${JSON.stringify(JSON.stringify({ kind: "mewallet", address: OWNER }))})`);
  shop.session.customer = customer;
  const site = await context.newPage();
  const errors: string[] = [];
  site.on("pageerror", (error) => errors.push(error.message));
  site.on("console", (message) => void (message.type() === "error" ? errors.push(message.text()) : undefined));
  const looks: string[] = [];
  site.on("request", (request) => void (new URL(request.url()).pathname === "/tab/status" ? looks.push(request.url()) : undefined));
  await site.addInitScript(`window.said = []; document.addEventListener("tab-change", (event) => window.said.push(event.detail.state));`);
  await shop.serve(site, html(attributes));
  await site.goto(`${options.siteUrl ?? SITE}/`, READY);
  return { shop, site, errors, looks, said: () => site.evaluate("window.said") };
}

async function approve(page: Page, url: string): Promise<void> {
  await page.goto(url, READY);
  await page.getByTestId("approve-submit").click();
  await page.getByTestId("sheet-sign").click();
  await expect(page.getByText(/^Final in block/)).toBeVisible();
}

test("pressed, shown as a code and a link, approved in Tab, and then the page knows by itself; ended in two presses", async ({ page, context, baseURL }) => {
  const { shop, site, errors, said } = await both(page, context, baseURL ?? "");
  await expect(site.getByText("Pay for what you use: 0.5 MEC at most, for 30 days")).toBeVisible();
  await expect(site.getByText("ME Network Testnet: no real money")).toBeVisible();
  await site.getByRole("button", { name: "Pay with Tab" }).click();
  const dialog = site.getByRole("dialog", { name: "Approve it in Tab" });
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("img", { name: /QR code/ })).toBeVisible();
  await expect(dialog.getByRole("status")).toHaveText("Waiting for you in Tab");
  const link = dialog.getByRole("link", { name: "Open Tab" });
  const [code] = [...shop.relayed.keys()];
  await expect(link).toHaveAttribute("href", `${baseURL}/approve/${showConnectCode(code ?? "")}?chain=mechain_400-1`);
  await expect(link).toHaveAttribute("rel", "noopener noreferrer");
  await expect(dialog.getByText(showConnectCode(code ?? ""))).toBeVisible();

  await approve(page, (await link.getAttribute("href")) ?? "");
  await expect(site.getByRole("dialog").getByRole("status")).toHaveText(`${SHOP} can charge your tab now.`);
  await site.getByRole("button", { name: "Go on" }).click();
  await expect(site.getByText("Paying with Tab")).toBeVisible();
  await expect(site.getByText(/^0 MEC used of 0\.5 MEC, until /)).toBeVisible();
  await expect(site.getByRole("link", { name: "Manage in Tab" })).toHaveAttribute("href", `${baseURL}/agents?chain=mechain_400-1`);
  expect(await said()).toEqual(expect.arrayContaining(["none", "active"]));

  expect((await shop.connect.charge("anna", { tool: "photo", id: "one" })).ok).toBe(true);
  await site.evaluate(`document.querySelector("pay-with-tab").refresh()`);
  await expect(site.getByText(/^0\.01 MEC used of 0\.5 MEC/)).toBeVisible();
  await expect(site.getByText(/^0\.01 MEC on your tab here, to settle by .+\. Settle in Tab$/)).toBeVisible();
  await expect(site.getByRole("link", { name: "Settle in Tab" })).toHaveAttribute("href", `${baseURL}/home?chain=mechain_400-1`);

  await site.getByRole("button", { name: "End", exact: true }).click();
  await site.getByRole("button", { name: "Keep it" }).click();
  await expect(site.getByText("Paying with Tab")).toBeVisible();
  await site.getByRole("button", { name: "End", exact: true }).click();
  await site.getByRole("button", { name: "End it" }).click();
  await expect(site.getByText("Not paying with Tab")).toBeVisible();
  await expect(site.getByText("This was ended here. Approve it again to go on.")).toBeVisible();
  expect((await said()).at(-1)).toBe("ended");
  await site.getByRole("button", { name: "Approve again" }).click();
  await expect(dialog).toBeVisible();
  expect(errors).toEqual([]);
});

test("a plan says its price, and once approved until when it is paid", async ({ page, context, baseURL }) => {
  const { shop, site, looks } = await both(page, context, baseURL ?? "", { attributes: 'plan="pro" label="Go Pro" theme="dark"' });
  await expect(site.getByText("0.05 MEC every month, 12 payments at most")).toBeVisible();
  expect(looks, "one look at the page's start, whatever the button was written with").toHaveLength(1);
  await site.getByRole("button", { name: "Go Pro" }).click();
  const link = site.getByRole("link", { name: "Open Tab" });
  await approve(page, (await link.getAttribute("href")) ?? "");
  await expect(site.getByRole("button", { name: "Go on" })).toBeVisible();
  await shop.connect.subscription("anna", "pro");
  await site.getByRole("button", { name: "Go on" }).click();
  await site.evaluate(`document.querySelector("pay-with-tab").refresh()`);
  await expect(site.getByText(/ every .*\. Paid until .*20\d\d$/)).toBeVisible();
  await site.getByRole("button", { name: "End", exact: true }).click();
  await expect(site.getByText(/No more payments are taken\. What you paid for lasts until/)).toBeVisible();
  await site.getByRole("button", { name: "End it" }).click();
  await expect(site.getByText(/^What you paid for lasts until .*20\d\d\.$/)).toBeVisible();
});

test("a plan whose payment was given back says that it is not paid for now, and what to do", async ({ page, context, baseURL }) => {
  const { shop, site } = await both(page, context, baseURL ?? "", { attributes: 'plan="pro"' });
  await site.getByRole("button", { name: "Pay with Tab" }).click();
  await approve(page, (await site.getByRole("dialog").getByRole("link", { name: "Open Tab" }).getAttribute("href")) ?? "");
  await site.getByRole("button", { name: "Go on" }).click();
  await shop.connect.subscription("anna", "pro");
  shop.chain.openDispute(DID, SHOP, "umec", 1);
  shop.chain.refund(DID, SHOP, "umec", 1);
  await site.evaluate(`document.querySelector("pay-with-tab").refresh()`);
  await expect(site.getByText("Not paid for now", { exact: true })).toBeVisible();
  await expect(site.getByText("Your last payment was given back to you", { exact: false })).toBeVisible();
  await expect(site.getByText("What you paid for lasts until", { exact: false })).toHaveCount(0);
  await expect(site.getByRole("button", { name: "End", exact: true })).toBeVisible();
  await site.getByRole("button", { name: "Approve again" }).click();
  await approve(page, (await site.getByRole("dialog").getByRole("link", { name: "Open Tab" }).getAttribute("href")) ?? "");
  await site.getByRole("button", { name: "Go on" }).click();
  await shop.connect.subscription("anna", "pro");
  await site.evaluate(`document.querySelector("pay-with-tab").refresh()`);
  await expect(site.getByText(/ every .*\. Paid until .*20\d\d$/)).toBeVisible();
});

test("approved again: an answer that still has the approval before it is not taken for the new one", async ({ page, context, baseURL }) => {
  const { shop, site } = await both(page, context, baseURL ?? "", { attributes: 'plan="pro"' });
  const link = site.getByRole("dialog").getByRole("link", { name: "Open Tab" });
  await site.getByRole("button", { name: "Pay with Tab" }).click();
  await approve(page, (await link.getAttribute("href")) ?? "");
  await site.getByRole("button", { name: "Go on" }).click();
  await shop.connect.subscription("anna", "pro");
  shop.chain.openDispute(DID, SHOP, "umec", 1);
  shop.chain.refund(DID, SHOP, "umec", 1);

  // What the website reads for one answer is read a moment apart: the request is approved, and the approval is still the old one.
  type Status = { connection: unknown; request: { status: string } | null };
  let old: unknown;
  let mixed = 0;
  shop.serving.change = (path, body) => {
    if (path !== "/tab/status") return body;
    const status = body as Status;
    if (status.request?.status !== "approved") old = status.connection;
    if (status.request?.status !== "approved" || mixed > 0) return body;
    mixed += 1;
    return { ...status, connection: old };
  };
  await site.evaluate(`document.querySelector("pay-with-tab").refresh()`);
  await site.getByRole("button", { name: "Approve again" }).click();
  await approve(page, (await link.getAttribute("href")) ?? "");
  await expect(site.getByRole("button", { name: "Go on" })).toBeVisible();
  expect(mixed).toBe(1);
});

test("turned down, and a code that ran out: each says so and offers a new one", async ({ page, context, baseURL }) => {
  const { shop, site } = await both(page, context, baseURL ?? "");
  await site.getByRole("button", { name: "Pay with Tab" }).click();
  await expect(site.getByRole("dialog")).toBeVisible();
  const [code] = [...shop.relayed.keys()];
  await page.goto(`/approve/${code}?chain=mechain_400-1`, READY);
  await page.getByTestId("approve-decline").click();
  await expect(site.getByRole("dialog", { name: "Turned down" })).toBeVisible();
  await site.getByRole("button", { name: "Get a new code" }).click();
  await expect(site.getByRole("dialog", { name: "Approve it in Tab" })).toBeVisible();
  const second = [...shop.relayed.keys()].at(-1) ?? "";
  expect(second).not.toBe(code);
  const held = shop.relayed.get(second);
  if (held === undefined) throw new Error("no such request");
  shop.relayed.set(second, { ...held, request: { ...held.request, expiresAt: 1 } });
  await expect(site.getByRole("dialog", { name: "The code ran out" })).toBeVisible();
  await site.getByRole("button", { name: "Close" }).click();
  await expect(site.getByRole("button", { name: "Pay with Tab" })).toBeEnabled();
});

test("closed while Tab is open elsewhere, it goes on waiting; Escape closes, and the code can be shown again", async ({ page, context, baseURL }) => {
  const { site } = await both(page, context, baseURL ?? "", { siteUrl: "http://localhost:3000" });
  await site.getByRole("button", { name: "Pay with Tab" }).click();
  const href = (await site.getByRole("link", { name: "Open Tab" }).getAttribute("href")) ?? "";
  await site.keyboard.press("Escape");
  await expect(site.getByRole("dialog")).toHaveCount(0);
  await expect(site.getByRole("status")).toHaveText("Waiting for you in Tab");
  await site.getByRole("button", { name: "Show the code" }).click();
  await expect(site.getByRole("dialog", { name: "Approve it in Tab" })).toBeVisible();
  await site.getByRole("button", { name: "Close" }).click();
  // On localhost the consent goes through the relay, which only this page's looks answer.
  await approve(page, href);
  await expect(site.getByText("Paying with Tab")).toBeVisible();
});

test("nobody signed in, a server that does not answer, and a customer who has to put something right", async ({ page, context, baseURL }) => {
  const { shop, site, said } = await both(page, context, baseURL ?? "", { customer: null });
  await expect(site.getByText("Sign in here first.")).toBeVisible();
  await expect(site.getByRole("button", { name: "Pay with Tab" })).toBeDisabled();
  expect(await said()).toEqual(["signed-out"]);

  shop.session.customer = "anna";
  await site.route("**/tab/status*", (route) => route.abort("connectionrefused"));
  await site.reload(READY);
  await expect(site.getByText("This page's server did not answer.", { exact: false })).toBeVisible();
  await site.unroute("**/tab/status*");
  await expect(site.getByText("Pay for what you use", { exact: false })).toBeVisible();

  await site.getByRole("button", { name: "Pay with Tab" }).click();
  await approve(page, (await site.getByRole("link", { name: "Open Tab" }).getAttribute("href")) ?? "");
  await site.getByRole("button", { name: "Go on" }).click();
  shop.chain.freeze("2612129581092");
  await site.evaluate(`document.querySelector("pay-with-tab").refresh()`);
  await expect(site.getByText("Tab cannot be charged")).toBeVisible();
  await expect(site.getByText("You froze your account in Tab. Unfreeze it there to go on.")).toBeVisible();
  await expect(site.getByRole("link", { name: "Open Tab" })).toBeVisible();
});

test("by keyboard alone: opened, closed, and the focus is never lost", async ({ page, context, baseURL }) => {
  const { site } = await both(page, context, baseURL ?? "");
  await expect(site.getByRole("button", { name: "Pay with Tab" })).toBeEnabled();
  await site.keyboard.press("Tab");
  await expect(site.getByRole("button", { name: "Pay with Tab" })).toBeFocused();
  await site.keyboard.press("Enter");
  await expect(site.getByRole("link", { name: "Open Tab" })).toBeFocused();
  await site.keyboard.press("Escape");
  await expect(site.getByRole("button", { name: "Show the code" })).toBeFocused();
  await site.keyboard.press("Enter");
  await site.keyboard.press("Tab");
  await expect(site.getByRole("button", { name: "Close" })).toBeFocused();
});

test("its plan and its label can be changed while it is on the page, and two of them stand apart", async ({ page, context, baseURL }) => {
  const { shop, site } = await both(page, context, baseURL ?? "", { attributes: 'id="one"' });
  await expect(site.getByText("Pay for what you use", { exact: false })).toBeVisible();
  await site.evaluate(() => {
    document.querySelector("#one")?.setAttribute("plan", "pro");
    document.querySelector("#one")?.setAttribute("label", "Go Pro");
    document.body.append(Object.assign(document.createElement("pay-with-tab"), { id: "two" }));
  });
  await expect(site.locator("#one").getByText("0.05 MEC every month", { exact: false })).toBeVisible();
  await expect(site.locator("#two").getByText("Pay for what you use", { exact: false })).toBeVisible();
  await site.getByRole("button", { name: "Go Pro" }).click();
  await approve(page, (await site.getByRole("link", { name: "Open Tab" }).getAttribute("href")) ?? "");
  await site.getByRole("button", { name: "Go on" }).click();
  await expect(site.locator("#one").getByText("Paying with Tab")).toBeVisible();
  await site.evaluate(`document.querySelector("#two").refresh()`);
  await expect(site.locator("#two").getByRole("button", { name: "Pay with Tab" })).toBeVisible();
  expect(shop.chain.agents.size).toBe(1);
  // A plan the server does not have is said, not guessed.
  await site.evaluate(`document.querySelector("#two").setAttribute("plan", "gold")`);
  await expect(site.locator("#two").getByRole("alert")).toContainText("gold");
});

test("it looks as the page does: light on a page that says nothing, whatever the computer prefers", async ({ page, context, baseURL }) => {
  const { shop, site } = await both(page, context, baseURL ?? "");
  const brightness = async (): Promise<number> => {
    const text = site.getByText("Pay for what you use", { exact: false });
    await expect(text).toBeVisible();
    const color = await text.evaluate((element) => getComputedStyle(element).color);
    return Math.max(...(color.match(/[0-9.]+/g) ?? []).slice(0, 3).map(Number));
  };
  await site.emulateMedia({ colorScheme: "dark" });
  expect(await brightness(), "dark words on a white page").toBeLessThan(128);
  await shop.serve(site, html("", `<meta name="color-scheme" content="light dark">`));
  await site.reload(READY);
  expect(await brightness(), "light words where the page turns dark").toBeGreaterThan(128);
  await site.emulateMedia({ colorScheme: "light" });
  expect(await brightness()).toBeLessThan(128);
  await shop.serve(site, html('theme="dark"'));
  await site.reload(READY);
  expect(await brightness()).toBeGreaterThan(128);
});

test("a website that cannot finish its side says so after two minutes, and goes on once it can", async ({ page, context, baseURL }) => {
  let down = false;
  const { shop, site } = await both(page, context, baseURL ?? "", {
    connect: {
      signingFor: (key, feeGranter) => {
        const signer = shop.chain.signer(key.address, feeGranter === undefined ? {} : { feeGranter });
        const execute = (...args: Parameters<typeof signer.executeContract>) => (down ? Promise.resolve({ ok: false as const, error: { category: "UNAVAILABLE" as const, code: "NODE_DOWN", message: "no node", retryable: true } }) : signer.executeContract(...args));
        return { ...signer, address: signer.address, executeContract: execute } as never;
      },
    },
  });
  await site.clock.install();
  await site.reload(READY);
  await site.getByRole("button", { name: "Pay with Tab" }).click();
  const href = (await site.getByRole("link", { name: "Open Tab" }).getAttribute("href")) ?? "";
  down = true;
  await page.goto(href, READY);
  await page.getByTestId("approve-submit").click();
  await page.getByTestId("sheet-sign").click();
  await expect(page.getByText(/^Final in block/)).toBeVisible();
  await site.clock.runFor(10_000);
  await expect(site.getByText(/Tab is finishing/).first()).toBeVisible();
  await site.clock.fastForward(125_000);
  await site.clock.runFor(5_000);
  await site.keyboard.press("Escape");
  await expect(site.getByText("Not finished yet")).toBeVisible();
  await expect(site.getByRole("link", { name: "Manage in Tab" })).toBeVisible();
  down = false;
  await site.getByRole("button", { name: "Try again" }).click();
  await site.clock.runFor(30_000);
  await expect(site.getByText("Paying with Tab")).toBeVisible();
});

test("in a React app: rendered, told what changes, and taken off the page", async ({ page, context, baseURL }) => {
  const shop = await installShop(page, baseURL ?? "");
  shop.session.customer = "anna";
  const source = `
    import { createElement as h, StrictMode, useState } from "react";
    import { createRoot } from "react-dom/client";
    import { PayWithTab } from "@trytabai/sdk/react";
    function Shop() {
      const [state, setState] = useState("?");
      const [plan, setPlan] = useState();
      const [open, setOpen] = useState(true);
      return h("main", null, h("output", null, state), h("button", { onClick: () => setPlan("pro") }, "Plan"), h("button", { onClick: () => setOpen(false) }, "Hide"), open ? h(PayWithTab, { plan, className: "buy", onChange: (at) => setState(at.state) }) : null);
    }
    createRoot(document.querySelector("#root")).render(h(StrictMode, null, h(Shop)));`;
  const bundle = await build({ stdin: { contents: source, resolveDir: import.meta.dirname, loader: "js" }, bundle: true, format: "esm", write: false, define: { "process.env.NODE_ENV": '"development"' } });
  const site = await context.newPage();
  const errors: string[] = [];
  site.on("pageerror", (error) => errors.push(error.message));
  site.on("console", (message) => void (message.type() === "error" ? errors.push(message.text()) : undefined));
  await shop.serve(site, `<!doctype html><title>Shop</title><div id="root"></div><script type="module" src="/app.js"></script>`);
  await site.route(`${SITE}/app.js`, (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: bundle.outputFiles[0]?.text ?? "" }));
  await site.goto(`${SITE}/`, READY);
  await expect(site.locator("output")).toHaveText("none");
  await expect(site.locator("pay-with-tab.buy")).toHaveCount(1);
  await site.getByRole("button", { name: "Plan", exact: true }).click();
  await expect(site.getByText("0.05 MEC every month", { exact: false })).toBeVisible();
  await site.getByRole("button", { name: "Pay with Tab" }).click();
  await expect(site.getByRole("dialog")).toBeVisible();
  await site.keyboard.press("Escape");
  await site.getByRole("button", { name: "Hide" }).click();
  await expect(site.locator("pay-with-tab")).toHaveCount(0);
  // Off the page, it asks for nothing more.
  const asked: string[] = [];
  site.on("request", (request) => asked.push(request.url()));
  await site.waitForTimeout(6_000);
  expect(asked).toEqual([]);
  expect(errors).toEqual([]);
});

for (const width of [320, 375, 1280]) {
  test(`at ${width} px the dialog fits in the middle${width < 600 ? ", and shows no QR code to the phone that would have to scan it" : ""}`, async ({ page, context, baseURL }) => {
    const { site } = await both(page, context, baseURL ?? "");
    await site.setViewportSize({ width, height: 700 });
    await site.getByRole("button", { name: "Pay with Tab" }).click();
    const dialog = site.getByRole("dialog");
    await expect(dialog).toBeVisible();
    await expect(dialog.getByRole("img", { name: /QR code/ })).toHaveCount(width < 600 ? 0 : 1);
    const box = (await dialog.boundingBox()) ?? { x: -1, y: -1, width: 0, height: 0 };
    expect(box.x >= 0 && box.y >= 0 && box.x + box.width <= width && box.y + box.height <= 700, JSON.stringify(box)).toBe(true);
    expect(Math.abs(box.x + box.width / 2 - width / 2)).toBeLessThanOrEqual(1);
    expect(Math.abs(box.y + box.height / 2 - 350)).toBeLessThanOrEqual(1);
    for (const target of [dialog.getByRole("link", { name: "Open Tab" }), dialog.getByRole("button", { name: "Close" })]) expect((await target.boundingBox())?.height).toBeGreaterThanOrEqual(44);
    expect(await site.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)).toBeLessThanOrEqual(0);
  });
}
