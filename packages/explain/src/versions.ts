/**
 * Which release of a Tab contract a sheet is explaining, read from chain.
 *
 * Mainnet and testnet can run different versions of the same contract for
 * weeks (a mainnet migration waits 35 days), so a sheet whose rules differ
 * between versions decides by the version the contract itself reports,
 * never by the network's name:
 *
 * 1. the contract's cw2 record (`contract_info`), through the host's
 *    optional `ChainReader.contractVersion`;
 * 2. only when the host cannot make that read at all, the contract's own
 *    `config` answer, which in each newer release carries a field the older
 *    one never answers (`cover_share_bps`, `min_timelock_secs`,
 *    `credit_grace_secs`, `tree_versions`);
 * 3. when neither can be read, the sheet says so, marks itself incomplete
 *    and states the rule of both releases where they differ.
 *
 * Only the explainers whose wording depends on the version ask, so every
 * other sheet reads nothing more.
 */

import type { Draft } from "./explanation.js";

/** The contracts whose rules changed between their two live releases. */
export type VersionedKind = "tab-book" | "tab-registry" | "tab-bond" | "tab-rounds";

type Parts = readonly [number, number, number];

/** The older and newer release of each contract, as the sheets tell them apart. */
export const RELEASES: Readonly<Record<VersionedKind, { readonly older: string; readonly newer: string }>> = {
  "tab-book": { older: "0.5.0", newer: "0.6.0" },
  "tab-registry": { older: "0.2.0", newer: "0.3.0" },
  "tab-bond": { older: "0.3.0", newer: "0.4.0" },
  "tab-rounds": { older: "0.3.0", newer: "0.4.0" },
};

/** `older`, `newer`, or `unknown` when the version could not be read. */
export type Generation = "older" | "newer" | "unknown";

/** `major.minor.patch` as numbers, or `undefined` for anything else. */
export function versionParts(version: string): Parts | undefined {
  const match = /^(\d+)\.(\d+)\.(\d+)$/.exec(version);
  return match === null ? undefined : [Number(match[1]), Number(match[2]), Number(match[3])];
}

const compare = (a: Parts, b: Parts): number => a[0] - b[0] || a[1] - b[1] || a[2] - b[2];

/** The config field each newer release always answers and the older never does. */
async function judgedFromConfig(d: Draft, kind: VersionedKind): Promise<Generation> {
  switch (kind) {
    case "tab-book": {
      const config = await d.read("tab-book's settings", d.queries.bookConfig());
      return config === undefined ? "unknown" : config.cover_share_bps === undefined ? "older" : "newer";
    }
    case "tab-registry": {
      const config = await d.read("the registry settings", d.queries.registryConfig());
      return config === undefined ? "unknown" : config.min_timelock_secs === undefined ? "older" : "newer";
    }
    case "tab-bond": {
      const config = await d.read("tab-bond's settings", d.queries.bondConfig());
      return config === undefined ? "unknown" : config.credit_grace_secs === undefined ? "older" : "newer";
    }
    case "tab-rounds": {
      const config = await d.read("tab-rounds' settings", d.queries.roundsConfig());
      return config === undefined ? "unknown" : config.tree_versions === undefined ? "older" : "newer";
    }
  }
}

/**
 * The release of `kind` at `address` (Tab's own address of that kind when
 * omitted). On `unknown` the sheet already says why and is marked incomplete.
 */
export async function generationOf(d: Draft, kind: VersionedKind, address?: string): Promise<Generation> {
  const { older, newer } = RELEASES[kind];
  const at = address ?? d.queries.address(kind);
  const unknown = (reason: string): Generation => {
    d.complete = false;
    d.warn(
      "caution",
      "VERSION_UNKNOWN",
      `Tab could not read which version of ${kind} runs${at === undefined ? "" : ` at ${at}`} (${reason}). Where ${kind} ${older} and ${newer} differ, this sheet says what each does. Check which one applies before signing.`,
    );
    return "unknown";
  };
  if (at === undefined) return unknown(`no ${kind} address is configured for this network`);
  if (!d.queries.readsVersions) {
    // Only Tab's own contract of that kind can be judged from its settings.
    if (at !== d.queries.address(kind)) return unknown("this device cannot read contract versions");
    const judged = await judgedFromConfig(d, kind);
    return judged === "unknown" ? unknown("its settings could not be read") : judged;
  }
  const read = await d.queries.contractVersion(at);
  if (!read.ok) return unknown(read.error.message.replace(/[.\s]+$/, ""));
  if (read.value === null) return unknown("it stores no contract version");
  if (read.value.contract !== kind) return unknown(`it reports itself as ${read.value.contract}`);
  const parts = versionParts(read.value.version);
  if (parts === undefined) return unknown(`it reports the version ${JSON.stringify(read.value.version)}`);
  const newerParts = versionParts(newer) as Parts;
  if (compare(parts, newerParts) < 0) return "older";
  if (parts[0] > newerParts[0] || parts[1] > newerParts[1]) {
    d.complete = false;
    d.warn(
      "caution",
      "VERSION_NEWER",
      `${kind} runs version ${read.value.version}, newer than the ${newer} this sheet knows, so its rules may have changed. Check them before signing.`,
    );
  }
  return "newer";
}
