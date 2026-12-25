/**
 * The README is code: every block is compiled against the build, and what can
 * run without a browser or a network runs here. The whole page and the React
 * hook run in a browser in `pnpm test:page`.
 */

import assert from "node:assert/strict";
import { copyFileSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import * as me from "../dist/index.js";
import { fakeHost } from "./support.mjs";
import { readmeBlocks, readmeText, writeReadmeFiles } from "./readme.mjs";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
const files = writeReadmeFiles();
after(() => rmSync(files, { recursive: true, force: true }));

test("every block but a shell command names its file, so none is left out below", () => {
  const blocks = readmeBlocks();
  assert.deepEqual(blocks.filter(({ language, file }) => language !== "sh" && file === ""), []);
  assert.deepEqual(blocks.map(({ file }) => file).filter(Boolean), ["index.html", "app.js", "server.js", "use-me-wallet.jsx", "whoami.js", "send.js", "in-me-pass.js", "app/api/me-chain/[...path]/route.ts", "node-proxy.js"]);
});

/** Untyped JavaScript cannot say these are safe; TypeScript would make the author say so. */
const ALLOWED = [
  ["app.js", /Object is possibly 'null'/],
  ["server.js", /'request\.url' is possibly 'undefined'/],
  ["whoami.js", /'string \| undefined' is not assignable to parameter of type 'PathLike/],
  ["send.js", /'string \| undefined' is not assignable to parameter of type 'PathLike/],
  ["use-me-wallet.jsx", /'(wallet|error)' does not exist in type/],
];

test("every block compiles against the package's own types", () => {
  const ts = createRequire(join(REPO, "package.json"))("typescript");
  const react = dirname(createRequire(join(REPO, "apps", "app", "package.json")).resolve("@types/react/package.json"));
  const sources = readmeBlocks().map(({ file }) => file).filter((file) => /\.[jt]sx?$/.test(file)).map((file) => join(files, file));
  const program = ts.createProgram(sources, {
    allowJs: true,
    checkJs: true,
    jsx: ts.JsxEmit.ReactJSX,
    lib: ["lib.es2023.d.ts", "lib.dom.d.ts", "lib.dom.iterable.d.ts"],
    module: ts.ModuleKind.NodeNext,
    moduleResolution: ts.ModuleResolutionKind.NodeNext,
    noEmit: true,
    noImplicitAny: false,
    paths: { react: [join(react, "index.d.ts")], "react/jsx-runtime": [join(react, "jsx-runtime.d.ts")] },
    skipLibCheck: true,
    strict: true,
    target: ts.ScriptTarget.ES2023,
    types: ["node"],
    typeRoots: [join(REPO, "packages", "me", "node_modules", "@types")],
  });
  const found = ts.getPreEmitDiagnostics(program).map((diagnostic) => {
    const file = diagnostic.file?.fileName.slice(files.length + 1) ?? "";
    return [file, ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")];
  });
  assert.deepEqual(found.filter(([file, message]) => !ALLOWED.some(([allowed, words]) => file === allowed && words.test(message))), []);
});

test("the Next.js route and the Node server refuse what is not theirs to forward, without asking the node", async () => {
  // Its code is plain JavaScript, and under this name every Node 22 loads it.
  copyFileSync(join(files, "app/api/me-chain/[...path]/route.ts"), join(files, "route.mjs"));
  const route = await import(pathToFileURL(join(files, "route.mjs")).href);
  assert.equal(route.GET, route.POST);
  const refused = await route.GET(new Request("https://shop.example/api/me-chain/rest/cosmos/gov/v1/proposals"), { params: Promise.resolve({ path: [] }) });
  assert.equal(refused.status, 403);

  const { server } = await import(pathToFileURL(join(files, "node-proxy.js")).href);
  await new Promise((ready) => server.listen(0, "127.0.0.1", ready));
  try {
    const answer = await fetch(`http://127.0.0.1:${server.address().port}/api/me-chain/rpc`, { method: "POST", body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "unsafe_flush_mempool", params: {} }) });
    assert.equal(answer.status, 403);
  } finally {
    await new Promise((closed) => server.close(closed));
  }
});

test("inside ME Pass the way out and a link go through ME Pass, and elsewhere through the browser", async () => {
  const { leave, openLink } = await import(pathToFileURL(join(files, "in-me-pass.js")).href);
  const went = [];
  globalThis.history = { back: () => went.push("back") };
  globalThis.location = { assign: (url) => went.push(url) };
  const fake = fakeHost();
  try {
    await leave();
    await openLink("https://example.org/");
    assert.deepEqual(went, ["back", "https://example.org/"]);
    globalThis.jsToApp = fake.host.jsToApp;
    fake.host.MeConnect = (message) => globalThis.MeConnect(message);
    const leaving = leave();
    fake.answer(0, { result: true });
    await leaving;
    const opening = openLink("https://example.org/");
    fake.answer(1, { result: false });
    await opening;
    assert.deepEqual(fake.sent.map((request) => request.method), ["closeMiniApp", "openLink"]);
    assert.deepEqual(went, ["back", "https://example.org/", "https://example.org/"]);
  } finally {
    for (const name of ["history", "location", "jsToApp", "MeConnect"]) delete globalThis[name];
  }
});

test("what the README says in its tables is what the package has", () => {
  const text = readmeText();
  const row = (label) => {
    const line = text.split("\n").find((candidate) => candidate.startsWith(`| ${label}`));
    assert.ok(line !== undefined, `a row for ${label}`);
    return line.split("|").slice(2, 6).map((cell) => cell.trim());
  };
  const wallets = [me.WALLETS.mepass, me.WALLETS.mewallet, me.WALLETS.keplr, me.WALLETS.key];
  const yes = (value) => (value ? "yes" : "no");
  assert.deepEqual(row("A memo"), wallets.map((wallet) => yes(wallet.memo)));
  assert.deepEqual(row("Someone else pays"), wallets.map((wallet) => yes(wallet.feeGranter)));
  assert.deepEqual(row("A ceiling for the fee"), wallets.map((wallet) => yes(wallet.feeGranter)));
  assert.deepEqual(row("Any other message"), wallets.map((wallet) => yes(wallet.anyMessage)));
  assert.deepEqual(row("Networks"), wallets.map((wallet) => wallet.networks.map((name) => name[0].toUpperCase() + name.slice(1)).join(" and ")));
  // Every call and constant the interface table names is exported.
  const table = text.slice(text.indexOf("## The interface"), text.indexOf("Coins are"));
  const named = [...table.matchAll(/^\| ((?:`[^`]+`(?:, )?)+)/gm)].flatMap(([, cell]) => [...cell.matchAll(/`([\w.]+)/g)].map(([, name]) => name)).filter((name) => !name.startsWith("wallet."));
  assert.ok(named.length >= 12);
  assert.deepEqual(named.filter((name) => !(name in me)), []);
  // Every error code is listed, and nothing else is.
  const listed = [...text.slice(text.indexOf("An error's `code` is one of"), text.indexOf("When a transaction was sent before")).matchAll(/`([a-z_]+)`/g)].map(([, code]) => code).filter((code) => code !== "code");
  const types = readFileSync(new URL("../src/error.ts", import.meta.url), "utf8");
  const union = types.slice(types.indexOf("export type MeErrorCode"), types.indexOf("export interface MeErrorDetails"));
  assert.deepEqual(listed.sort(), [...union.matchAll(/^\s+\| "([a-z_]+)"/gm)].map(([, code]) => code).sort());
});
