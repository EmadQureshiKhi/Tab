#!/usr/bin/env node
/**
 * `pnpm test:page`: the README's whole page, as a stranger would build it.
 *
 * The package is packed as npm would pack it and installed into an empty
 * project outside the repository. The README's own files are written there and
 * its own commands run, and a real browser opens the page its server hands out.
 * A file it does not have is asked for first, and must not end it.
 * Then each wallet connects, reads an ME ID and signs a `whoami` that lands:
 *
 * - ME Pass, answering as version 4.6.9 did on an iPhone (the signed
 *   transaction, three times over), through the README's proxy;
 * - the Meta Earth Wallet extension, which gets its six fields and no more;
 * - Keplr in both address styles, over a real key that signs in this process.
 *
 * Wallets and nodes are stand-ins: nothing reaches a network, and the README's
 * server cannot either, because its process has no other way out than the
 * stand-in node.
 *
 *   pnpm test:page [--tarball <file>]
 *
 * The page and the stand-in Mainnet node take ports that are free.
 * `PLAYWRIGHT_CHROMIUM_EXECUTABLE` names a browser to use instead of
 * Playwright's own.
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { MeKey } from "@tabai/chain";

import { FIELD, installMePass } from "../../../apps/app/e2e/mepass-bridge.ts";
import { readmeBlocks, writeReadmeFiles } from "../test/readme.mjs";
import { fakeNode } from "./fake-node.mjs";

const PACKAGE = join(dirname(fileURLToPath(import.meta.url)), "..");
const REPO = join(PACKAGE, "..", "..");
const APP = createRequire(join(REPO, "apps", "app", "package.json"));
const esbuildPackage = createRequire(createRequire(join(REPO, "package.json")).resolve("tsx"));
/** A port nobody has now. A fixed one may be the near end of somebody's connection. */
const freePort = () =>
  new Promise((done, failed) => {
    const server = createServer().once("error", failed).listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => done(port));
    });
  });
const [PAGE_PORT, NODE_PORT] = [await freePort(), await freePort()];
const PAGE = `http://127.0.0.1:${PAGE_PORT}`;
const PROBE = { mainnet: FIELD.contract, testnet: "me1yg603fzc5cfhw5qhudzfzqddlux6qx2eckmvfjr80fkzn8t2cjcssjep5z" };
/** The test vector every wallet publishes: it holds nothing. */
const MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const EXTENSION_ADDRESS = "me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq";

const say = (line) => console.log(`page: ${line}`);
const run = (command, args, options = {}) => execFileSync(command, args, { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], ...options });

/* ------------------------------------------------------------------ the stranger's project */

const temporary = mkdtempSync(join(tmpdir(), "me-page-"));
const closing = [];

function makeProject() {
  const given = process.argv.indexOf("--tarball");
  let tarball = given === -1 ? undefined : resolve(process.argv[given + 1]);
  if (tarball === undefined) {
    const printed = run("npm", ["pack", "--json", "--pack-destination", temporary], { cwd: PACKAGE });
    tarball = join(temporary, JSON.parse(printed.slice(printed.search(/^\[$/m)))[0].filename);
    // Packing clears dist/, so the workspace build goes back.
    run("pnpm", ["--filter", "@trytabai/me...", "run", "build"], { cwd: REPO });
  }
  const project = writeReadmeFiles(temporary);
  writeFileSync(join(project, "package.json"), JSON.stringify({ name: "a-stranger", private: true, type: "module" }));
  run("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", tarball], { cwd: project });
  // The repository's own esbuild, where `npx esbuild` looks first.
  mkdirSync(join(project, "node_modules", ".bin"), { recursive: true });
  symlinkSync(join(dirname(esbuildPackage.resolve("esbuild/package.json")), "bin", "esbuild"), join(project, "node_modules", ".bin", "esbuild"));
  const commands = readmeBlocks().filter(({ language }) => language === "sh").flatMap(({ code }) => code.trim().split("\n")).filter((line) => !line.startsWith("npm install"));
  assert.deepEqual(commands.map((line) => line.split(" ")[0]), ["mkdir", "npx", "node"], "the README builds, bundles and serves");
  for (const line of commands.slice(0, 2)) run("sh", ["-c", line], { cwd: project });
  return { project, serve: commands[2] };
}

/** The README's React hook on a page of its own, beside the first. */
async function addReactPage(project) {
  writeFileSync(
    join(project, "react-page.jsx"),
    `import { createRoot } from "react-dom/client";
import { useMeWallet } from "./use-me-wallet.jsx";
function Page() {
  const { wallet, error, busy, connect } = useMeWallet("testnet");
  return <><button disabled={busy} onClick={() => connect("mewallet")}>Connect</button><p id="said">{wallet?.address ?? error?.message ?? "nobody"}</p></>;
}
createRoot(document.body.appendChild(document.createElement("div"))).render(<Page />);`,
  );
  writeFileSync(join(project, "public", "react.html"), '<!doctype html><title>React</title><body><script type="module" src="/react-page.js"></script>');
  await esbuildPackage("esbuild").build({ entryPoints: [join(project, "react-page.jsx")], bundle: true, splitting: true, format: "esm", platform: "browser", jsx: "automatic", outdir: join(project, "public"), nodePaths: [join(REPO, "apps", "app", "node_modules")], define: { "process.env.NODE_ENV": '"production"' }, logLevel: "error" });
}

/** The README's server, whose every request to a node goes to the stand-in. */
async function serve(project, command) {
  const [program, ...args] = command.split(" ");
  assert.equal(program, "node");
  const only = `const real = globalThis.fetch; globalThis.fetch = (url, init) => { const { pathname, search } = new URL(url); return real("http://127.0.0.1:${NODE_PORT}" + pathname + search, init); };`;
  const server = spawn(process.execPath, ["--import", `data:text/javascript,${encodeURIComponent(only)}`, ...args], { cwd: project, env: { ...process.env, PORT: String(PAGE_PORT) }, stdio: "inherit" });
  closing.push(() => server.kill());
  for (let tries = 0; ; tries += 1) {
    if (await fetch(PAGE).then((response) => response.ok, () => false)) return;
    assert.ok(tries < 50 && server.exitCode === null, "the README's server answers");
    await new Promise((done) => setTimeout(done, 100));
  }
}

/** The stand-in Mainnet node, over HTTP because the README's server calls it from its own process. */
async function listen(node) {
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    const [status, answer] = node.answer(request.method, request.url, body);
    response.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(answer));
  });
  await new Promise((ready) => server.listen(NODE_PORT, "127.0.0.1", ready));
  closing.push(() => server.close());
}

/* ------------------------------------------------------------------ the browser and its wallets */

/** A page that can reach the README's server and the stand-in Testnet node, and nothing else. */
async function openPage(browser, testnet, before = async () => undefined) {
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = [];
  const scripts = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("console", (message) => (message.type() === "error" ? errors.push(message.text()) : undefined));
  page.on("response", async (response) => {
    if (response.url().endsWith(".js")) scripts.push([new URL(response.url()).pathname, Number((await response.body()).length)]);
  });
  await page.route("**/*", (route) => (route.request().url().startsWith(PAGE) ? route.continue() : route.abort("blockedbyclient")));
  await page.route(/^https:\/\/beta-hub-(1317|26657)\.explorer-testnet\.me\//, (route) => {
    const request = route.request();
    const [status, answer] = testnet.answer(request.method(), request.url(), request.postData());
    return route.fulfill({ status, contentType: "application/json", headers: { "access-control-allow-origin": "*" }, body: JSON.stringify(answer) });
  });
  await before(page);
  return { page, errors, scripts, said: page.locator("#said"), close: () => context.close() };
}

/** The extension: answers as version 3.5.10 does, and hands its transaction to the node itself. */
const installExtension = (testnet) => async (page) => {
  const requests = [];
  await page.exposeBinding("extensionAsked", (_source, request) => {
    const { contractAddress, initiatingAddress, msg } = JSON.parse(request);
    requests.push(JSON.parse(request));
    const hash = "E7".repeat(32);
    testnet.sent.push({ hash, sender: initiatingAddress, contract: contractAddress, msg: JSON.parse(msg) });
    return hash;
  });
  await page.addInitScript(`window.meWallet = {
    connect: async () => ({ status: "success", addressList: [${JSON.stringify(EXTENSION_ADDRESS)}] }),
    requestTransaction: async (request) => ({ txHash: await window.extensionAsked(request) }),
  };`);
  return requests;
};

/** Keplr 0.13.53: keeps one key per chain, signs in this process, and lists every key as "secp256k1". */
const installKeplr = (key) => async (page) => {
  const offline = key.offlineSigner();
  await page.exposeBinding("keplrSigns", async (_source, doc) => {
    const signed = await offline.signDirect(key.address, { bodyBytes: Buffer.from(doc.body, "base64"), authInfoBytes: Buffer.from(doc.auth, "base64"), chainId: doc.chainId, accountNumber: BigInt(doc.account) });
    return signed.signature;
  });
  await page.addInitScript(`(() => {
    const bytes = (text) => Uint8Array.from(atob(text), (c) => c.charCodeAt(0));
    const text = (from) => btoa(String.fromCharCode(...from));
    const address = ${JSON.stringify(key.address)};
    const pubkey = bytes(${JSON.stringify(Buffer.from(key.pubkey).toString("base64"))});
    window.suggested = [];
    window.keplr = {
      experimentalSuggestChain: async (info) => void window.suggested.push(info),
      enable: async () => {},
      getKey: async () => ({ name: "stand-in", algo: ${JSON.stringify(key.kind)}, bech32Address: address, pubKey: pubkey }),
      getOfflineSigner: () => ({
        getAccounts: async () => [{ address, algo: "secp256k1", pubkey }],
        signDirect: async (_address, doc) => ({ signed: doc, signature: await window.keplrSigns({ body: text(doc.bodyBytes), auth: text(doc.authInfoBytes), chainId: doc.chainId, account: String(doc.accountNumber) }) }),
      }),
    };
  })();`);
};

/* ------------------------------------------------------------------ the run */

const { chromium, expect } = APP("@playwright/test");
const landed = (address, tier) => `Block 100 says ${address} is tier ${tier}.`;

async function main() {
  const { project, serve: command } = makeProject();
  await addReactPage(project);
  say(`the README's page is built in ${project}`);
  const mainnet = fakeNode("me-chain", { [FIELD.sender]: 2 });
  await listen(mainnet);
  await serve(project, command);
  // A name that is not there is a 404 and no more: the server is still up for everything below.
  assert.equal((await fetch(`${PAGE}/missing.js`)).status, 404);
  assert.equal((await fetch(PAGE)).status, 200);

  const keys = {};
  for (const [style, kind] of [["evm", "ethsecp256k1"], ["standard", "secp256k1"]]) keys[style] = (await MeKey.fromMnemonic(MNEMONIC, { kind })).value;
  const testnet = fakeNode("mechain_400-1", { [EXTENSION_ADDRESS]: 1, [keys.evm.address]: 3 });

  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE;
  const browser = await chromium.launch({ args: ["--disable-gpu"], ...(executablePath === undefined ? {} : { executablePath }) });
  closing.push(() => browser.close());

  // No wallet: every button is there, held, with the reason.
  {
    const { page, errors, scripts, close } = await openPage(browser, testnet);
    await page.goto(PAGE);
    await expect(page.getByRole("button")).toHaveText(["ME Pass", "Meta Earth Wallet extension", "Keplr"]);
    for (const button of await page.getByRole("button").all()) await expect(button).toBeDisabled();
    await expect(page.getByRole("button", { name: "ME Pass" })).toHaveAttribute("title", "Open Who am I inside the ME Pass app to sign with it.");
    const first = scripts.reduce((total, [, size]) => total + size, 0);
    assert.ok(first < 70_000, `the page downloads ${first} bytes of script before a wallet is chosen`);
    assert.deepEqual(errors, []);
    say(`no wallet: three buttons, each held with its reason; ${first} bytes of script`);
    await close();
  }

  // ME Pass: the bridge, the check, one broadcast through the README's proxy.
  {
    const { page, errors, said, close } = await openPage(browser, testnet, (opened) => installMePass(opened, "signed"));
    await page.goto(PAGE);
    await page.getByRole("button", { name: "ME Pass" }).click();
    await expect(said).toHaveText(landed(FIELD.sender, 2));
    assert.deepEqual(mainnet.sent.map(({ hash, contract, keyType }) => [hash, contract, keyType]), [[FIELD.hash, PROBE.mainnet, "/ethermint.crypto.v1.ethsecp256k1.PubKey"]]);
    assert.ok(mainnet.asked.includes("/metaearth/did/did"));
    assert.deepEqual(errors, []);
    say(`ME Pass: checked, sent once through the proxy (${FIELD.hash.slice(0, 8)}), landed`);
    await close();
  }

  // ME Pass signing for someone else: refused, and nothing is sent.
  {
    const { page, said, close } = await openPage(browser, testnet, (opened) => installMePass(opened, "signed_other"));
    await page.goto(PAGE);
    await page.getByRole("button", { name: "ME Pass" }).click();
    await expect(said).toContainText("ME Pass signed something other than the call Who am I asked for, so Who am I did not send it");
    assert.equal(mainnet.sent.length, 1);
    say("ME Pass, signing for another address: refused, nothing sent");
    await close();
  }

  // The extension: six fields at most, and it sends by itself.
  {
    let requests;
    const { page, errors, scripts, said, close } = await openPage(browser, testnet, async (opened) => (requests = await installExtension(testnet)(opened)));
    await page.goto(PAGE);
    await page.getByRole("button", { name: "Meta Earth Wallet extension" }).click();
    await expect(said).toHaveText(landed(EXTENSION_ADDRESS, 1));
    assert.deepEqual(requests, [{ transactionType: "ContractExecution", initiatingAddress: EXTENSION_ADDRESS, contractAddress: PROBE.testnet, msg: '{"whoami":{}}' }]);
    assert.ok(scripts.reduce((total, [, size]) => total + size, 0) < 80_000, "the extension needs no signing library");
    assert.deepEqual(errors, []);
    say("the extension: asked with four fields, landed");
    await close();
  }

  // Keplr, set up with the EVM style the kit asks for, and again already holding the standard one.
  for (const [style, tier, keyType] of [["evm", 2, "/ethermint.crypto.v1.ethsecp256k1.PubKey"], ["standard", 0, "/cosmos.crypto.secp256k1.PubKey"]]) {
    const { page, errors, scripts, said, close } = await openPage(browser, testnet, installKeplr(keys[style]));
    await page.goto(PAGE);
    await page.getByRole("button", { name: "Keplr" }).click();
    await expect(said).toHaveText(landed(keys[style].address, tier));
    const sent = testnet.sent.at(-1);
    assert.deepEqual([sent.sender, sent.contract, sent.msg, sent.keyType], [keys[style].address, PROBE.testnet, { whoami: {} }, keyType]);
    const [setup] = await page.evaluate("window.suggested");
    assert.deepEqual([setup.chainId, setup.bip44.coinType, setup.features], ["mechain_400-1", 118, ["cosmwasm", "eth-address-gen", "eth-key-sign"]]);
    assert.ok(scripts.reduce((total, [, size]) => total + size, 0) > 1_000_000, "Keplr's signing library came with the click");
    // The chain says "no ME ID" with HTTP 500, which a browser's console reports whatever the page makes of it.
    assert.deepEqual(errors, tier === 0 ? ["Failed to load resource: the server responded with a status of 500 (Internal Server Error)"] : []);
    say(`Keplr, ${style} address style: signed as ${keyType}, landed`);
    await close();
  }

  // The React hook.
  {
    const { page, errors, said, close } = await openPage(browser, testnet, installExtension(testnet));
    await page.goto(`${PAGE}/react.html`);
    await expect(said).toHaveText("nobody");
    await page.getByRole("button", { name: "Connect" }).click();
    await expect(said).toHaveText(EXTENSION_ADDRESS);
    assert.deepEqual(errors, []);
    say("the React hook connects");
    await close();
  }
}

try {
  await main();
  say("the README's page works with every wallet, from the packed package");
} finally {
  for (const close of closing.reverse()) await close();
  rmSync(temporary, { recursive: true, force: true });
}
