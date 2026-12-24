/**
 * What the published packages are, read from their manifests: which private
 * workspace packages each one inlines, and what it installs on a stranger's
 * machine. The bundle step, the packed-package check and the tests share it.
 */

import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

/** The scope of the workspace packages that are never published. */
export const PRIVATE_SCOPE = "@tabai/";
/** The scope of the ones that are. */
export const PUBLIC_SCOPE = "@trytabai/";

export const readManifest = (directory) => JSON.parse(readFileSync(join(directory, "package.json"), "utf8"));

/** Every package of `packages/` that npm gets, with its directory. */
export function publishedPackages(packagesDirectory) {
  return readdirSync(packagesDirectory, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => join(packagesDirectory, entry.name))
    .map((directory) => ({ directory, manifest: readManifest(directory) }))
    .filter(({ manifest }) => manifest.name.startsWith(PUBLIC_SCOPE));
}

/** Every module a package exports: the specifier a consumer writes, and the built file behind it. Data (its `package.json`) is left out. */
export const exportedModules = (manifest) =>
  Object.entries(manifest.exports)
    .filter(([, target]) => typeof target !== "string")
    .map(([subpath, target]) => ({ specifier: join(manifest.name, subpath), file: target.default }));

/** The package names a manifest installs with it. */
export const installedBy = (manifest) =>
  new Set(["dependencies", "peerDependencies", "optionalDependencies"].flatMap((field) => Object.keys(manifest[field] ?? {})));

/**
 * The private packages a published one inlines: its `@tabai/*` development
 * dependencies on the workspace, each with the entry file of every subpath it
 * exports (`testing`, which only tests import, left out).
 */
export function inlinedPackages(manifest, packagesDirectory) {
  return Object.entries(manifest.devDependencies ?? {})
    .filter(([name, version]) => name.startsWith(PRIVATE_SCOPE) && version.startsWith("workspace:"))
    .map(([name]) => {
      const directory = join(packagesDirectory, name.slice(PRIVATE_SCOPE.length));
      const entries = Object.entries(readManifest(directory).exports)
        .map(([subpath, target]) => ({ subpath: subpath.replace(/^\.\/?/, ""), file: target.default.replace(/^\.\/dist\//, "") }))
        .filter(({ subpath }) => subpath !== "testing");
      return { name, directory, entries };
    });
}
