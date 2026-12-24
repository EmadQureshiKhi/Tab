/**
 * Finds the packages a built tree imports that its manifest does not declare.
 *
 * A published package inlines `@tabai/chain` and `@tabai/shared`, so their own
 * runtime dependencies become its own. A dependency that only one of them
 * declares still resolves inside the workspace, where pnpm links it beside the
 * package that names it, and then fails, or worse resolves to another major
 * version hoisted by something else, on a stranger's plain `npm install`. This
 * reads every import and re-export the way the compiler does (comments and
 * strings ignored), so the bundle step and the tests can both refuse such a tree.
 */

import { readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import { join } from "node:path";

import ts from "typescript";

const BUILTINS = new Set(builtinModules);

/** The package a bare specifier names: `@scope/name` or `name`, without any subpath. */
export function packageOf(specifier) {
  const parts = specifier.split("/");
  return specifier.startsWith("@") ? parts.slice(0, 2).join("/") : parts[0];
}

/** True for a specifier that names an installed package rather than a path or a Node built-in. */
export function isPackageSpecifier(specifier) {
  if (specifier.startsWith(".") || specifier.startsWith("/")) return false;
  if (specifier.startsWith("node:")) return false;
  return !BUILTINS.has(packageOf(specifier));
}

/** Every module a JavaScript or declaration file imports, re-exports or loads with `import()`. */
export function importsOf(text) {
  return ts.preProcessFile(text, true, true).importedFiles.map((file) => file.fileName);
}

/** Every `.js`, `.mjs` and `.d.ts` file under a directory, less any path `skip` refuses. */
export function moduleFiles(directory, skip = () => false) {
  const found = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (skip(path)) continue;
    if (statSync(path).isDirectory()) found.push(...moduleFiles(path, skip));
    else if (/\.(js|mjs|d\.ts)$/.test(path)) found.push(path);
  }
  return found;
}

/**
 * The imports under `directories` whose package is not in `declared`.
 *
 * @param {readonly string[]} directories built trees to read
 * @param {ReadonlySet<string>} declared package names the manifest installs
 * @param {(path: string) => boolean} [skip] paths (files or directories) to leave out
 * @returns {{ path: string, specifier: string }[]}
 */
export function undeclaredImports(directories, declared, skip = () => false) {
  const missing = [];
  for (const directory of directories) {
    for (const path of moduleFiles(directory, skip)) {
      for (const specifier of importsOf(readFileSync(path, "utf8"))) {
        if (isPackageSpecifier(specifier) && !declared.has(packageOf(specifier))) missing.push({ path, specifier });
      }
    }
  }
  return missing;
}
