/**
 * What a page downloads. The README's page is bundled for a browser as the
 * README says, and what loads before a wallet is chosen, and with each wallet,
 * is weighed against the README's own table. The signing library may only ever
 * arrive with the wallets that build transactions in the page.
 */

import assert from "node:assert/strict";
import { rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

import { readmeText, writeReadmeFiles } from "./readme.mjs";

const ROOT = createRequire(join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..", "package.json"));
// The bundler tsx itself uses, so the repository pins one.
const esbuild = createRequire(ROOT.resolve("tsx"))("esbuild");
const ts = ROOT("typescript");
const files = writeReadmeFiles();
after(() => rmSync(files, { recursive: true, force: true }));

const bundle = (entry) =>
  esbuild.build({ entryPoints: [join(files, entry)], bundle: true, splitting: true, minify: true, format: "esm", platform: "browser", outdir: join(files, "out"), write: false, metafile: true });

/** The files a browser fetches with `start`, less those it already `has`. */
function fetched({ metafile, outputFiles }, start, has = new Set()) {
  const seen = new Set([start]);
  const queue = [start];
  while (queue.length > 0) {
    for (const { path, kind, external } of metafile.outputs[queue.pop()].imports) {
      if (kind !== "import-statement" || external === true || seen.has(path)) continue;
      seen.add(path);
      queue.push(path);
    }
  }
  const paths = [...seen].filter((path) => !has.has(path));
  const contents = paths.map((path) => outputFiles.find((file) => file.path.endsWith(path.slice(path.lastIndexOf("/")))).contents);
  const sum = (sizes) => sizes.reduce((total, size) => total + size, 0);
  return {
    paths,
    minified: sum(contents.map((bytes) => bytes.length)),
    compressed: sum(contents.map((bytes) => gzipSync(bytes).length)),
    packages: new Set(paths.flatMap((path) => Object.keys(metafile.outputs[path].inputs)).map((input) => /.*node_modules\/((?:@[^/]+\/)?[^/]+)/.exec(input)?.[1] ?? "")),
  };
}

test("a page downloads a wallet's code when the wallet is chosen, and the README's table says how much", async () => {
  const built = await bundle("app.js");
  const { outputs } = built.metafile;
  const chunk = (ending) => Object.keys(outputs).find((path) => outputs[path].entryPoint?.endsWith(ending));
  const first = fetched(built, chunk("/app.js"));
  const added = (ending) => fetched(built, chunk(ending), new Set(first.paths));
  const weights = {
    "The page above, before a wallet is chosen": first,
    "Choosing the extension adds": added("dist/extension.js"),
    "Choosing ME Pass adds": added("dist/mepass/wallet.js"),
    "Choosing Keplr adds": added("dist/keplr.js"),
  };
  const bytes = (cell) => Number.parseFloat(cell) * (cell.endsWith("MB") ? 1_000_000 : 1_000);
  for (const [label, { minified, compressed }] of Object.entries(weights)) {
    const line = readmeText().split("\n").find((candidate) => candidate.startsWith(`| ${label} |`));
    assert.ok(line !== undefined, `the README weighs: ${label}`);
    const [said, saidCompressed] = line.split("|").slice(2, 4).map((cell) => bytes(cell.trim()));
    // A tenth either way, or half a unit of the figure's own rounding.
    const near = (measured, figure) => Math.abs(measured - figure) <= Math.max(measured / 10, 600);
    assert.ok(near(minified, said) && near(compressed, saidCompressed), `${label}: the README says ${said} and ${saidCompressed}, the build is ${minified} and ${compressed}`);
  }
  const signing = ["@cosmjs/stargate", "@cosmjs/cosmwasm-stargate", "@cosmjs/tendermint-rpc", "@cosmjs/proto-signing", "@cosmjs/crypto", "@cosmjs/amino"];
  for (const label of ["The page above, before a wallet is chosen", "Choosing the extension adds", "Choosing ME Pass adds"]) {
    assert.deepEqual(signing.filter((name) => weights[label].packages.has(name)), [], label);
  }
  assert.ok(weights["Choosing Keplr adds"].packages.has("@cosmjs/stargate"));
});

test("no sentence in the bundle names Tab: the words are for any app", async () => {
  writeFileSync(join(files, "all.js"), 'import * as me from "@trytabai/me"; import * as mepass from "@trytabai/me/mepass"; globalThis.all = [me, mepass];');
  const { outputFiles } = await bundle("all.js");
  const said = [];
  for (const { text } of outputFiles) {
    const visit = (node) => {
      if ((ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddleOrTemplateTail(node)) && /\btab\b/i.test(node.text)) said.push(node.text);
      ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile("bundle.js", text, ts.ScriptTarget.ES2023));
  }
  assert.deepEqual(said, []);
});
