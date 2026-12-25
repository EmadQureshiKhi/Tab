#!/usr/bin/env node
/**
 * `pnpm test:packed`: proves the published packages install and run on a
 * machine that has never seen this repository.
 *
 * Every `@trytabai/*` package is packed as npm would pack it and installed with
 * plain `npm install` into an empty project outside the repository, so nothing
 * can resolve through the workspace. Then every module a package exports (its
 * root and each subpath) is:
 *
 * - imported by Node, and its exports compared with the workspace build's;
 * - resolved by a strict TypeScript consumer;
 * - bundled for a browser when it is meant for one, failing on any Node
 *   built-in it would need: all of a package without a `bin`, and the button.
 *
 * What a package only needs for one of its modules (React, an optional peer) is
 * installed after everything else has loaded without it.
 *
 *   node scripts/pack/try-packed.mjs [--keep] [--out <dir>]
 *
 * The JavaScript starters run their own tests in that project too, and each is
 * started far enough to prove it loads the installed SDK.
 *
 * `--out` keeps the tarballs in a directory; `--keep` leaves the project.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { exportedModules, publishedPackages } from "./manifests.mjs";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..");
const argv = process.argv.slice(2);
const outAt = argv.indexOf("--out");
const out = outAt === -1 ? undefined : resolve(argv[outAt + 1]);

/** How to start each script of each JavaScript starter so that it asks for its settings and touches no network. */
const STARTER_STOPS = {
  "bill-an-api": [["server.mjs"], ["register.mjs", "--send"], ["first-call.mjs", "--send"]],
  "pay-a-community": [["pay.mjs", "--send"]],
  "pay-with-tab": [["server.mjs"], ["register.mjs", "--send"]],
};

/** Modules for a browser in a package whose others need Node. */
const FOR_BROWSERS = ["@trytabai/sdk/button", "@trytabai/sdk/react"];
/** Modules that need an optional peer. */
const NEEDS_PEER = { "@trytabai/sdk/react": ["react", "@types/react"] };

const run = (command, args, cwd) => {
  try {
    return execFileSync(command, args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  } catch (error) {
    throw new Error(`${command} ${args.join(" ")} failed:\n${error.stdout ?? ""}${error.stderr ?? ""}`);
  }
};
const say = (line) => console.log(`packed: ${line}`);

const packages = publishedPackages(join(REPO, "packages")).map((entry) => ({ ...entry, modules: exportedModules(entry.manifest) }));
const modules = packages.flatMap((entry) => entry.modules);
const project = mkdtempSync(join(tmpdir(), "tab-packed-"));
const failures = [];

try {
  // What the workspace build exports, read before packing clears it.
  const workspaceExports = new Map();
  for (const { directory, manifest, modules: exported } of packages) {
    run("pnpm", ["--filter", `${manifest.name}...`, "run", "build"], REPO);
    for (const { specifier, file } of exported) workspaceExports.set(specifier, Object.keys(await import(pathToFileURL(join(directory, file)).href)).sort());
  }

  const tarballs = new Map();
  mkdirSync(join(project, "tarballs"));
  for (const { directory, manifest } of packages) {
    // `prepack` prints to the same stream first, so the JSON starts at the first line that is only a bracket.
    const printed = run("npm", ["pack", "--json", "--pack-destination", join(project, "tarballs")], directory);
    const made = JSON.parse(printed.slice(printed.search(/^\[$/m)))[0];
    const shipped = made.files.map(({ path }) => path);
    for (const wanted of ["README.md", "LICENSE", "NOTICE", "package.json"]) {
      if (!shipped.includes(wanted)) failures.push(`${manifest.name} ships no ${wanted}`);
    }
    const stray = shipped.filter((path) => /\.tsbuildinfo$|(^|\/)testing\/|\.mnemonic$|\.env/.test(path));
    if (stray.length > 0) failures.push(`${manifest.name} ships ${stray.join(", ")}`);
    tarballs.set(manifest.name, join(project, "tarballs", made.filename));
    say(`${manifest.name}@${manifest.version}: ${made.files.length} files, ${made.size} bytes, ${made.shasum}`);
  }

  writeFileSync(
    join(project, "package.json"),
    JSON.stringify({ name: "a-stranger", private: true, type: "module", dependencies: Object.fromEntries([...tarballs].map(([name, path]) => [name, `file:${path}`])) }, null, 2),
  );
  run("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts"], project);
  say(`installed into ${project}`);

  // Node: every export is there, under the same names.
  const loads = ({ specifier }) => {
    const seen = JSON.parse(run("node", ["--input-type=module", "-e", `console.log(JSON.stringify(Object.keys(await import(${JSON.stringify(specifier)})).sort()))`], project));
    const lost = workspaceExports.get(specifier).filter((name) => !seen.includes(name));
    if (seen.length === 0 || lost.length > 0) failures.push(`${specifier}: the installed copy exports ${seen.length} names and lacks ${lost.join(", ") || "none"}`);
    else say(`${specifier}: Node imports ${seen.length} exports`);
  };
  modules.filter(({ specifier }) => NEEDS_PEER[specifier] === undefined).forEach(loads);
  for (const { directory, manifest, modules: exported } of packages) {
    const { devDependencies = {} } = JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));
    const peers = exported.flatMap(({ specifier }) => NEEDS_PEER[specifier] ?? []).map((name) => `${name}@${devDependencies[name]}`);
    if (peers.length === 0) continue;
    run("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts", ...peers], project);
    say(`${manifest.name}: installed ${peers.join(" and ")} beside it`);
  }
  modules.filter(({ specifier }) => NEEDS_PEER[specifier] !== undefined).forEach(loads);

  // Types: a strict consumer resolves every declaration without the workspace.
  writeFileSync(join(project, "use.ts"), modules.map(({ specifier }, i) => `import * as p${i} from ${JSON.stringify(specifier)};\nexport type P${i} = typeof p${i};`).join("\n"));
  writeFileSync(
    join(project, "tsconfig.json"),
    JSON.stringify({ compilerOptions: { target: "ES2023", lib: ["ES2023", "DOM"], module: "NodeNext", moduleResolution: "NodeNext", strict: true, noEmit: true, skipLibCheck: true, types: [] }, files: ["use.ts"] }),
  );
  run("node", [join(REPO, "node_modules", "typescript", "bin", "tsc"), "-p", project], project);
  say(`a strict TypeScript project resolves the types of all ${modules.length} modules`);

  // The browser: everything but the SDK's modules for a server, its CLI and its gateway.
  const esbuild = createRequire(createRequire(join(REPO, "package.json")).resolve("tsx"))("esbuild");
  for (const [i, { specifier }] of packages.flatMap(({ manifest, modules: exported }) => exported.filter(({ specifier }) => manifest.bin === undefined || FOR_BROWSERS.includes(specifier))).entries()) {
    const entry = join(project, `browser-${i}.mjs`);
    writeFileSync(entry, `import * as all from ${JSON.stringify(specifier)};\nglobalThis.exported = Object.keys(all).length;\n`);
    const built = await esbuild.build({ entryPoints: [entry], bundle: true, platform: "browser", format: "esm", write: false, minify: true, logLevel: "silent", metafile: true }).catch((error) => error);
    if (built.errors?.length > 0) {
      failures.push(`${specifier} does not bundle for a browser:\n${built.errors.slice(0, 5).map((e) => `  ${e.text} (${e.location?.file ?? "?"})`).join("\n")}`);
    } else {
      say(`${specifier}: bundles for a browser, ${Math.round(built.outputFiles[0].contents.length / 1024)} KiB minified with everything imported`);
    }
  }

  // The starters, as a stranger who copied them has them: beside the installed SDK.
  for (const starter of readdirSync(join(REPO, "starters"), { withFileTypes: true }).filter((entry) => entry.isDirectory() && existsSync(join(REPO, "starters", entry.name, "package.json")))) {
    const from = join(REPO, "starters", starter.name);
    const manifest = JSON.parse(readFileSync(join(from, "package.json"), "utf8"));
    for (const [name, range] of Object.entries(manifest.dependencies)) {
      const ours = packages.find((entry) => entry.manifest.name === name)?.manifest.version;
      if (range !== `^${ours}`) failures.push(`starters/${starter.name} asks for ${name} ${range}, and this repository's is ${ours ?? "not one of its packages"}`);
    }
    const copy = join(project, starter.name);
    cpSync(from, copy, { recursive: true, filter: (path) => ![".env", "node_modules"].includes(basename(path)) });
    run("node", ["--test"], copy);
    // Without its settings each stops with a sentence, after every import has loaded.
    if (STARTER_STOPS[starter.name] === undefined) failures.push(`starters/${starter.name} is not in STARTER_STOPS`);
    for (const [script, ...args] of STARTER_STOPS[starter.name] ?? []) {
      const { status, stderr } = spawnSync("node", [script, ...args], { cwd: copy, encoding: "utf8", env: { PATH: process.env.PATH } });
      if (status !== 1 || !/^Set [A-Z_]+/.test(stderr)) failures.push(`starters/${starter.name}: ${script} did not stop for its missing settings:\n${stderr}`);
    }
    say(`starters/${starter.name}: its tests pass and it loads the packed SDK`);
  }

  if (out !== undefined) {
    mkdirSync(out, { recursive: true });
    for (const path of tarballs.values()) cpSync(path, join(out, basename(path)));
    say(`tarballs kept in ${out}`);
  }
} finally {
  if (!argv.includes("--keep")) rmSync(project, { recursive: true, force: true });
  // Packing leaves dist/ cleared (each package's `postpack`), so put the workspace build back.
  run("pnpm", [...packages.flatMap(({ manifest }) => ["--filter", `${manifest.name}...`]), "run", "build"], REPO);
}

if (failures.length > 0) {
  console.error(failures.map((failure) => `packed: FAIL ${failure}`).join("\n"));
  process.exit(1);
}
say("every package installs, imports and resolves outside the repository");
