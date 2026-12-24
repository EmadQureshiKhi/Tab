/**
 * The package as npm sees it: public, permissively licensed, and installable,
 * because every package its built code imports is one its manifest installs.
 * `pnpm test:packed` proves the same from outside the repository.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { undeclaredImports } from "../../../scripts/pack/external-imports.mjs";
import { inlinedPackages, installedBy, readManifest } from "../../../scripts/pack/manifests.mjs";

const PACKAGE = join(dirname(fileURLToPath(import.meta.url)), "..");
const PACKAGES = join(PACKAGE, "..");
const manifest = readManifest(PACKAGE);
const inlined = inlinedPackages(manifest, PACKAGES);

test("the manifest publishes publicly under Apache-2.0 with its licence files", () => {
  assert.equal(manifest.private, undefined);
  assert.deepEqual(manifest.publishConfig, { access: "public" });
  assert.equal(manifest.license, "Apache-2.0");
  for (const kept of ["README.md", "LICENSE", "NOTICE"]) {
    assert.ok(manifest.files.includes(kept), `files keeps ${kept}`);
    assert.ok(existsSync(join(PACKAGE, kept)), `${kept} exists`);
  }
  assert.match(manifest.scripts.prepack, /bundle-workspace\.mjs$/);
  assert.equal(manifest.scripts.postpack, "rm -rf dist");
});

test("every dependency an inlined package declares installs at the same version", () => {
  assert.ok(inlined.length > 0);
  for (const { name, directory } of inlined) {
    assert.equal(readManifest(directory).private, true, `${name} is never published`);
    for (const [dependency, version] of Object.entries(readManifest(directory).dependencies ?? {})) {
      if (version.startsWith("workspace:")) continue;
      assert.equal(manifest.dependencies[dependency], version, `${name} needs ${dependency}@${version}`);
    }
  }
});

test("every package the shipped code imports is one this package installs", () => {
  const present = new Set([...installedBy(manifest), ...inlined.map(({ name }) => name)]);
  const testing = (path) => path.split(sep).includes("testing");
  assert.deepEqual(undeclaredImports([join(PACKAGE, "dist"), ...inlined.map(({ directory }) => join(directory, "dist"))], present, testing), []);
});
