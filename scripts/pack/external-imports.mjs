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
import { dirname, join, resolve } from "node:path";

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

/**
 * Every module a JavaScript or declaration file imports, re-exports, loads with
 * `import()` or names in an `import("...")` type. The whole file is parsed: the
 * compiler's own quick scan misses `export * as name from`.
 */
export function importsOf(text) {
  const found = [];
  const visit = (node) => {
    const named = ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ? node.moduleSpecifier : ts.isImportTypeNode(node) ? node.argument.literal : ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword ? node.arguments[0] : undefined;
    if (named !== undefined && ts.isStringLiteralLike(named)) found.push(named.text);
    ts.forEachChild(node, visit);
  };
  visit(ts.createSourceFile("module.ts", text, ts.ScriptTarget.Latest, false));
  return found;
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
 * Every module file reached from `entries` by following relative imports, the
 * entries included. A `.js` file is followed into the files it loads, a
 * `.d.ts` file into the declarations beside them.
 */
export function reachedFrom(entries) {
  const reached = new Set();
  const waiting = [...entries];
  for (let path = waiting.pop(); path !== undefined; path = waiting.pop()) {
    if (reached.has(path)) continue;
    reached.add(path);
    const declarations = path.endsWith(".d.ts");
    for (const specifier of importsOf(readFileSync(path, "utf8"))) {
      if (!specifier.startsWith(".")) continue;
      const file = resolve(dirname(path), specifier);
      waiting.push(declarations ? file.replace(/\.js$/, ".d.ts") : file);
    }
  }
  return reached;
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
