/**
 * Inlines `@tabai/shared` and `@tabai/chain` into the published SDK.
 *
 * ## Why this exists
 *
 * Both are `workspace:*`. That is correct inside the repository and
 * unpublishable outside it: npm has neither name, so an install of `@trytabai/sdk`
 * would fail at resolution with an error about a package nobody can look up.
 *
 * The alternative was to publish them as more packages. Publishing three
 * packages to say one thing costs more names, more releases every time a
 * constant or a contract type moves, and version skew a consumer can hit without
 * doing anything wrong: `@trytabai/sdk@1.2` against `@tabai/chain@1.1` is a
 * combination nobody tested. Inlining means the SDK ships exactly the code it was
 * built and tested against. The inlined packages' own runtime dependencies (cosmjs
 * at exactly 0.38.1 and `cosmjs-types` for the chain layer, `@noble/hashes` for
 * shared) are listed in the SDK's `dependencies`, so they install with it.
 *
 * ## What it does
 *
 * `tsc` has already emitted all three packages. This copies the shared build into
 * `dist/_shared/` and the chain build into `dist/_chain/`, and rewrites every
 * specifier naming them (`@tabai/shared`, `@tabai/chain`, `@tabai/chain/node`) to
 * a relative path, in the SDK's own output and inside the copied chain build
 * (which names `@tabai/shared` itself). Declarations and source maps are copied
 * and rewritten the same way, so a consumer's editor resolves the types to real
 * files rather than to a package that is not there.
 *
 * The chain build's `testing/` directory (a stand-in for the contracts that only
 * tests import) is left out: nothing in the SDK reaches it.
 *
 * ## It fails loudly
 *
 * A missing build, a specifier this does not know how to rewrite, or an import of
 * a package the SDK's own `dependencies` do not list (for example a dependency
 * only `@tabai/shared` declares) exits non-zero. The failure mode being prevented
 * is a package that publishes fine and breaks on the consumer's install, so
 * silence here is the one thing that must not happen.
 */

import { cpSync, existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

import { undeclaredImports } from "./external-imports.mjs";

const PACKAGE = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DIST = join(PACKAGE, "dist");

/** What is inlined, and where. Longest specifier first, so `@tabai/chain/node` is never read as `@tabai/chain`. */
const INLINED = [
  { specifier: "@tabai/chain/node", source: resolve(PACKAGE, "..", "chain", "dist"), dest: join(DIST, "_chain"), entry: "node.js" },
  { specifier: "@tabai/chain", source: resolve(PACKAGE, "..", "chain", "dist"), dest: join(DIST, "_chain"), entry: "index.js" },
  { specifier: "@tabai/shared", source: resolve(PACKAGE, "..", "shared", "dist"), dest: join(DIST, "_shared"), entry: "index.js" },
];

function fail(message) {
  console.error(`bundle-workspace: ${message}`);
  process.exit(1);
}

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
for (const { source, entry, specifier } of INLINED) {
  if (!existsSync(join(source, entry))) fail(`${relative(PACKAGE, join(source, entry))} is missing. Build ${specifier} first.`);
}
/** Leaves out the chain build's test stand-in and any incremental-build state. */
const shipped = (source) => (path) => {
  const inside = relative(source, path);
  return inside.split(sep)[0] !== "testing" && !inside.endsWith(".tsbuildinfo");
};
for (const { source, dest } of INLINED) cpSync(source, dest, { recursive: true, filter: shipped(source) });

let rewritten = 0;
for (const path of walk(DIST)) {
  if (!/\.(js|d\.ts|map)$/.test(path)) continue;
  if (path.startsWith(join(DIST, "_shared"))) continue;
  const text = readFileSync(path, "utf8");
  if (!INLINED.some(({ specifier }) => text.includes(specifier))) continue;

  let next = text;
  for (const { specifier, dest, entry } of INLINED) {
    // Relative from this file's own directory, so it is correct at every depth,
    // and always prefixed so it is read as a path rather than as a package.
    const target = relative(dirname(path), join(dest, entry)).replace(/\\/g, "/");
    const asImport = target.startsWith(".") ? target : `./${target}`;
    next = next
      .replaceAll(`"${specifier}"`, `"${asImport}"`)
      .replaceAll(`'${specifier}'`, `'${asImport}'`)
      // Inside a .map the specifier appears in the sources list as plain text.
      .replaceAll(specifier, asImport);
  }
  if (INLINED.some(({ specifier }) => next.includes(specifier))) fail(`${relative(PACKAGE, path)} still names a workspace package`);
  writeFileSync(path, next);
  rewritten += 1;
}

// A build that rewrote nothing means the SDK stopped importing the workspace
// packages, or - much more likely - this ran twice over the same emitted output,
// because `tsc -b` is incremental and will not re-emit files a previous run
// already rewrote. That is why `prepack` passes `--force`: the rewrite has to see
// fresh output or it cannot tell "already inlined" from "never imported".
if (rewritten === 0) {
  fail(
    "no emitted file imported a workspace package.\n" +
      "  Either the SDK stopped importing them, or dist/ was already rewritten by an\n" +
      "  earlier run and tsc had nothing to re-emit. Rebuild from scratch and retry:\n" +
      "    tsc -b --force && node scripts/bundle-workspace.mjs",
  );
}

// Every package the shipped code imports must install with the SDK. The inlined
// builds bring their own imports along, and the workspace resolves them from
// beside the package that declares them, so only this check sees one go missing.
const manifest = JSON.parse(readFileSync(join(PACKAGE, "package.json"), "utf8"));
const declared = new Set(
  ["dependencies", "peerDependencies", "optionalDependencies"].flatMap((field) => Object.keys(manifest[field] ?? {})),
);
const undeclared = undeclaredImports([DIST, join(PACKAGE, "bin")], declared);
if (undeclared.length > 0) {
  fail(
    "these imports name a package the SDK's dependencies do not list, so they would not install with it:\n" +
      undeclared.map(({ path, specifier }) => `  ${relative(PACKAGE, path)}: ${specifier}`).join("\n"),
  );
}

console.log(`bundle-workspace: inlined @tabai/chain and @tabai/shared into ${rewritten} emitted files; every import is a declared dependency`);
