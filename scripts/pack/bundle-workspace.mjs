/**
 * Inlines the private workspace packages into a published one.
 *
 *   node ../../scripts/pack/bundle-workspace.mjs      (from a package's directory, in its `prepack`)
 *
 * ## Why this exists
 *
 * `@tabai/shared` and `@tabai/chain` are `workspace:*`. That is correct inside
 * the repository and unpublishable outside it: npm has neither name, so an
 * install of `@trytabai/sdk` would fail at resolution with an error about a
 * package nobody can look up.
 *
 * The alternative was to publish them as more packages. That costs more names,
 * more releases every time a constant or a contract type moves, and version
 * skew a consumer can hit without doing anything wrong. Inlining means each
 * published package ships exactly the code it was built and tested against. The
 * inlined packages' own runtime dependencies are listed in the published
 * package's `dependencies`, so they install with it.
 *
 * ## What it does
 *
 * `tsc` has already emitted everything. What is inlined is read from the
 * package's own manifest: every `@tabai/*` development dependency on
 * `workspace:*`. Each one's build is copied into `dist/_<name>/`, and every
 * specifier naming it (`@tabai/chain`, `@tabai/chain/node`, ...) is rewritten to
 * a relative path, in the package's own output and inside the copied builds.
 * Declarations and source maps are copied and rewritten the same way, so a
 * consumer's editor resolves the types to real files.
 *
 * Only what the package reaches is shipped: once the specifiers are paths, every
 * copied file no import of the package's own output leads to is removed. So a
 * wallet kit does not carry the contracts' generated clients, or the chain
 * layer's Node key loader, or the `testing/` stand-ins only tests import.
 *
 * ## It fails loudly
 *
 * A missing build, a specifier this does not know how to rewrite, or an import of
 * a package the manifest's `dependencies` do not list exits non-zero. The failure
 * being prevented is a package that publishes fine and breaks on the consumer's
 * install, so silence here is the one thing that must not happen.
 */

import { cpSync, existsSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { reachedFrom, undeclaredImports } from "./external-imports.mjs";
import { inlinedPackages, installedBy } from "./manifests.mjs";

const PACKAGE = process.cwd();
const DIST = join(PACKAGE, "dist");
const PACKAGES = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "packages");

function fail(message) {
  console.error(`bundle-workspace: ${message}`);
  process.exit(1);
}

if (dirname(PACKAGE) !== PACKAGES) fail(`run this from a directory of packages/, not ${PACKAGE}`);
const manifest = JSON.parse(readFileSync(join(PACKAGE, "package.json"), "utf8"));
const inlined = inlinedPackages(manifest, PACKAGES);
if (inlined.length === 0) fail(`${manifest.name} has no workspace package to inline`);

function walk(directory) {
  const found = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) found.push(...walk(path));
    else found.push(path);
  }
  return found;
}

if (!existsSync(DIST)) fail("dist/ is missing. Run the build before bundling.");
const own = walk(DIST).filter((path) => /\.(js|d\.ts)$/.test(path));
const names = (specifier) => own.some((path) => readFileSync(path, "utf8").includes(`"${specifier}"`));

/** Every specifier to rewrite and the file it becomes. Longest first, so `@tabai/chain/node` is never read as `@tabai/chain`. */
const targets = inlined
  .flatMap(({ name, directory, entries }) =>
    entries.map(({ subpath, file }) => ({
      specifier: subpath === "" ? name : `${name}/${subpath}`,
      subpath,
      source: join(directory, "dist"),
      dest: join(DIST, `_${name.slice("@tabai/".length)}`),
      file,
    })),
  )
  .sort((a, b) => b.specifier.length - a.specifier.length);
for (const { source, file, specifier } of targets) {
  if (!existsSync(join(source, file))) fail(`${relative(PACKAGE, join(source, file))} is missing. Build ${specifier} first.`);
}

const unused = new Set(
  targets
    .filter(({ subpath, specifier }) => subpath !== "" && !names(specifier))
    .flatMap(({ source, file }) => ["js", "js.map", "d.ts", "d.ts.map"].map((ending) => join(source, file.replace(/js$/, ending)))),
);
const kept = targets.filter(({ source, file }) => !unused.has(join(source, file)));

for (const { source, dest } of new Map(targets.map((target) => [target.source, target])).values()) {
  cpSync(source, dest, {
    recursive: true,
    filter: (path) => relative(source, path).split(sep)[0] !== "testing" && !path.endsWith(".tsbuildinfo") && !unused.has(path),
  });
}

let rewritten = 0;
for (const path of walk(DIST)) {
  if (!/\.(js|d\.ts|map)$/.test(path)) continue;
  const text = readFileSync(path, "utf8");
  if (!kept.some(({ specifier }) => text.includes(specifier))) continue;

  let next = text;
  for (const { specifier, dest, file } of kept) {
    // Relative from this file's own directory, so it is correct at every depth,
    // and always prefixed so it is read as a path rather than as a package.
    const target = relative(dirname(path), join(dest, file)).replace(/\\/g, "/");
    const asImport = target.startsWith(".") ? target : `./${target}`;
    // Quoted in the code; inside a .map the specifier appears as plain text.
    next = next.replaceAll(specifier, asImport);
  }
  if (inlined.some(({ name }) => next.includes(`"${name}`) || next.includes(`'${name}`))) fail(`${relative(PACKAGE, path)} still names a workspace package`);
  writeFileSync(path, next);
  rewritten += 1;
}

// A build that rewrote nothing means the package stopped importing the
// workspace packages, or - much more likely - this ran twice over the same
// emitted output, because `tsc -b` is incremental and will not re-emit files a
// previous run already rewrote. That is why `prepack` passes `--force`.
if (rewritten === 0) {
  fail(
    "no emitted file imported a workspace package.\n" +
      "  Either the package stopped importing them, or dist/ was already rewritten by an\n" +
      "  earlier run and tsc had nothing to re-emit. Rebuild from scratch and retry:\n" +
      "    tsc -b --force && node ../../scripts/pack/bundle-workspace.mjs",
  );
}

// Ship only what the package's own output reaches.
const reached = reachedFrom(own);
let left = 0;
for (const { dest } of new Map(targets.map((target) => [target.dest, target])).values()) {
  for (const path of walk(dest)) {
    if (reached.has(path.replace(/\.map$/, ""))) continue;
    rmSync(path);
    left += 1;
  }
}

// Every package the shipped code imports must install with this one. The inlined
// builds bring their own imports along, and the workspace resolves them from
// beside the package that declares them, so only this check sees one go missing.
const shipped = [DIST, join(PACKAGE, "bin")].filter((directory) => existsSync(directory));
const undeclared = undeclaredImports(shipped, installedBy(manifest));
if (undeclared.length > 0) {
  fail(
    `these imports name a package ${manifest.name}'s dependencies do not list, so they would not install with it:\n` +
      undeclared.map(({ path, specifier }) => `  ${relative(PACKAGE, path)}: ${specifier}`).join("\n"),
  );
}

console.log(`bundle-workspace: inlined ${inlined.map(({ name }) => name).join(" and ")} into ${rewritten} emitted files, ${left} files it never reaches left out; every import is a declared dependency`);
