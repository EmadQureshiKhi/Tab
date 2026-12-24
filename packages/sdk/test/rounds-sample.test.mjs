/**
 * The payout round printed in the README and the docs, from the list to the
 * end: compiled against the package's own types, then run as it is printed.
 * Only the addresses and the place of the SDK are filled in, and the chain
 * behind it is the fake one.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { FakeRoundsChain, ROUNDS } from "./fake-rounds.mjs";

const at = (path) => fileURLToPath(new URL(path, import.meta.url));
const ts = createRequire(at("../../../package.json"))("typescript");
const SDK = new URL("../dist/index.js", import.meta.url).href;
const PAGES = { "README.md": at("../README.md"), "payouts.mdx": at("../../../apps/docs/content/docs/kit/payouts.mdx") };

function sampleOf(page) {
  const found = [...readFileSync(PAGES[page], "utf8").matchAll(/```(js|ts)\n(.*?)```/gs)].filter(([, , code]) => code.includes("createRoundsClient("));
  assert.equal(found.length, 1, `${page} prints one round`);
  return { language: found[0][1], code: found[0][2] };
}

/** The sample's own SDK: the real one, with the keys and the chain of this test. Named after the page, so that each test loads its own. */
const standFor = (page) => `
  // ${page}
  import { createRoundsClient as real } from ${JSON.stringify(SDK)};
  export * from ${JSON.stringify(SDK)};
  const { chain, keys, contract } = globalThis.sampleWorld;
  const ok = (value) => ({ ok: true, value });
  export const MeChainClient = { connect: async () => ok(chain) };
  export const loadKey = async ({ mnemonicFile }) => ok(mnemonicFile);
  export const keySigner = (file) => file;
  export function MeSigningClient(_chain, file) { return chain.signer(keys[file]); }
  export const createRoundsClient = (options) => real({ ...options, contract, now: () => chain.time, wait: async () => chain.mine() });`;

for (const page of Object.keys(PAGES)) {
  test(`${page}: the printed round goes from the list to the end`, async (t) => {
    const { language, code } = sampleOf(page);
    const folder = mkdtempSync(join(tmpdir(), "tab-round-sample-"));
    t.after(() => {
      rmSync(folder, { recursive: true, force: true });
      delete globalThis.sampleWorld;
    });

    const source = join(folder, `typed.${language}`);
    writeFileSync(join(folder, "package.json"), '{ "type": "module" }');
    writeFileSync(source, code.replace('"@trytabai/sdk"', JSON.stringify(at("../dist/index.js"))));
    const program = ts.createProgram([source], {
      allowJs: true, checkJs: true, lib: ["lib.es2023.d.ts", "lib.dom.d.ts"], module: ts.ModuleKind.NodeNext, moduleResolution: ts.ModuleResolutionKind.NodeNext,
      noEmit: true, noImplicitAny: language === "ts", skipLibCheck: true, strict: true, target: ts.ScriptTarget.ES2023, types: ["node"], typeRoots: [at("../node_modules/@types")],
    });
    assert.deepEqual(ts.getPreEmitDiagnostics(program).map((found) => ts.flattenDiagnosticMessageText(found.messageText, "\n")), []);

    const chain = new FakeRoundsChain();
    chain.time = Math.floor(Date.now() / 1000);
    const [creator, first, second] = [1, 2, 3].map((n) => chain.person(n, { balance: 1_000_000_000n }));
    const payee = chain.person(4, { balance: 0n });
    globalThis.sampleWorld = { chain, contract: ROUNDS, keys: { "creator.mnemonic": creator, "approver-1.mnemonic": first, "approver-2.mnemonic": second } };
    const people = [payee, first, second];
    const filled = code
      .replaceAll('"me1..."', () => JSON.stringify(people.shift()))
      .replace('"december.round.json"', JSON.stringify(join(folder, "december.round.json")))
      .replace('"@trytabai/sdk"', JSON.stringify(`data:text/javascript,${encodeURIComponent(standFor(page))}`));
    assert.equal(people.length, 0, "a payee and two approvers are printed");
    const file = join(folder, "sample.mjs");
    writeFileSync(file, ts.transpileModule(filled, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2023 } }).outputText);
    const said = [];
    t.mock.method(console, "log", (line) => said.push(line));
    await import(pathToFileURL(file).href);

    assert.deepEqual(said, ["round 1 paid 1"]);
    const [round] = chain.rounds;
    assert.deepEqual([round.status, round.region, round.paid], ["closed", "me_earth", "125000000"]);
  });
}
