/**
 * The package as npm sees it: the manifest a stranger installs, and the rule
 * that keeps the tarball installable.
 *
 * The SDK inlines `@tabai/chain` and `@tabai/shared` when it is packed
 * (`scripts/pack/bundle-workspace.mjs`), so every package those two import at run
 * time must be one the SDK itself installs. Inside the workspace a missing one
 * still resolves, because pnpm links it beside the package that declares it, so
 * only a test that reads the built imports against the SDK's own manifest sees
 * the gap. The bundle step runs the same check over the packed tree.
 */

import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { importsOf, isPackageSpecifier, packageOf, undeclaredImports } from "../../../scripts/pack/external-imports.mjs";

const PACKAGE = join(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGES = join(PACKAGE, "..");
const readManifest = (directory) => JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));

const manifest = readManifest(PACKAGE);
/** The workspace packages the bundle step inlines, by name and directory. */
const INLINED = [
  { name: "@tabai/chain", directory: join(PACKAGES, "chain") },
  { name: "@tabai/shared", directory: join(PACKAGES, "shared") },
];
const installed = (pkg) =>
  new Set(["dependencies", "peerDependencies", "optionalDependencies"].flatMap((field) => Object.keys(pkg[field] ?? {})));

test("the manifest publishes @trytabai/sdk publicly", () => {
  assert.equal(manifest.name, "@trytabai/sdk");
  assert.equal(manifest.private, undefined, "a private package cannot be published");
  assert.deepEqual(manifest.publishConfig, { access: "public" });
  assert.equal(manifest.license, "Apache-2.0");
  assert.equal(manifest.homepage, "https://docs.tabai.tech");
  assert.equal(manifest.type, "module");
  assert.equal(manifest.engines.node, readManifest(join(PACKAGES, "..")).engines.node);
});

test("the tab executable, the entry point and the files list name what the build makes", () => {
  assert.deepEqual(manifest.bin, { tab: "./bin/tab.mjs" });
  assert.match(readFileSync(join(PACKAGE, "bin", "tab.mjs"), "utf8"), /^#!\/usr\/bin\/env node\n/);
  const entry = manifest.exports["."];
  for (const path of [entry.types, entry.default, manifest.main, manifest.types]) {
    assert.ok(existsSync(join(PACKAGE, path)), `${path} is built`);
  }
  assert.equal(manifest.exports["./package.json"], "./package.json");
  for (const kept of ["dist", "bin", "README.md", "LICENSE", "NOTICE"]) assert.ok(manifest.files.includes(kept), `files keeps ${kept}`);
  for (const kept of ["README.md", "LICENSE", "NOTICE"]) assert.ok(existsSync(join(PACKAGE, kept)), `${kept} exists`);
  assert.ok(manifest.files.includes("!dist/**/.tsbuildinfo"), "incremental build state stays out of the tarball");
  assert.match(manifest.scripts.prepack, /bundle-workspace\.mjs/, "packing inlines the workspace packages");
  assert.match(manifest.scripts.prepack, /^rm -rf dist \.\.\/chain\/dist \.\.\/shared\/dist && /, "packing starts from clean builds of the inlined packages, so no file of a removed source ships");
  assert.equal(manifest.scripts.postpack, "rm -rf dist", "packing leaves no inlined build behind for the workspace to import");
});

test("the inlined packages stay private and are only development dependencies of the SDK", () => {
  for (const { name, directory } of INLINED) {
    assert.equal(readManifest(directory).name, name);
    assert.equal(readManifest(directory).private, true, `${name} is never published`);
    assert.equal(manifest.devDependencies[name], "workspace:*");
    assert.ok(!installed(manifest).has(name), `${name} would not install from npm`);
  }
});

test("every dependency the inlined packages declare installs with the SDK at the same version", () => {
  for (const { name, directory } of INLINED) {
    for (const [dependency, version] of Object.entries(readManifest(directory).dependencies ?? {})) {
      if (version.startsWith("workspace:")) continue;
      assert.equal(manifest.dependencies[dependency], version, `${name} needs ${dependency}@${version}`);
    }
  }
});

test("every package the shipped code imports is one the SDK installs", () => {
  // The SDK's own build names the inlined packages until the bundle step
  // rewrites them to paths, so they count as present here. The chain build's
  // test stand-in is not shipped.
  const present = new Set([...installed(manifest), ...INLINED.map(({ name }) => name)]);
  const testing = join(PACKAGES, "chain", "dist", "testing");
  const missing = undeclaredImports(
    [join(PACKAGE, "dist"), join(PACKAGE, "bin"), ...INLINED.map(({ directory }) => join(directory, "dist"))],
    present,
    (path) => path === testing || path.startsWith(testing + sep),
  );
  assert.deepEqual(missing, []);
});

test("the import reader sees imports, re-exports and import() the way the compiler does, and not comments", () => {
  const text = [
    "/* import gone from \"in-a-comment\"; */",
    "// export * from \"also-a-comment\";",
    'import { sha256 } from "@noble/hashes/sha2.js";',
    'export { thing } from "./local.js";',
    'export * from "cosmjs-types/cosmos/tx/v1beta1/tx";',
    'const later = await import("@modelcontextprotocol/sdk/server/stdio.js");',
    'import { readFile } from "node:fs/promises";',
    'import path from "path";',
    'const text = "import nothing from \\"in-a-string\\"";',
  ].join("\n");
  const found = importsOf(text);
  assert.deepEqual(found, [
    "@noble/hashes/sha2.js",
    "./local.js",
    "cosmjs-types/cosmos/tx/v1beta1/tx",
    "@modelcontextprotocol/sdk/server/stdio.js",
    "node:fs/promises",
    "path",
  ]);
  assert.deepEqual(found.filter(isPackageSpecifier).map(packageOf), ["@noble/hashes", "cosmjs-types", "@modelcontextprotocol/sdk"]);
});
