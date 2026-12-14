/**
 * Contract addresses and instantiate heights from `deploy/records/`.
 *
 * Two record layouts are read, so the hosting does not depend on which one a
 * deploy step writes:
 *
 * - one file per contract, `<network>-<kind>.json` (`testnet-tab-book.json`,
 *   `testnet-probe.json`), whose address is the top-level `contract` or
 *   `txs.instantiate.contract` (the layout the app's generator reads);
 * - one file for the set, `<network>-contracts.json`, searched for each kind
 *   by name (`tab-book`, `tab_book`, `tabBook` or `book`) holding either an
 *   address or an object with `address`, `contract` or `contract_address`.
 *
 * Two different addresses for one kind is an error, never a guess.
 */

import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

/** The contracts the hosting wires, by kind. */
export const KINDS = ["tab-registry", "tab-bond", "tab-book", "tab-rounds", "tab-vault", "probe"];
/** The four the back end cannot run without. */
export const CORE_KINDS = ["tab-registry", "tab-bond", "tab-book", "tab-rounds"];

const ADDRESS = /^me1[02-9ac-hj-np-z]{38,58}$/;

export const isContractAddress = (value) => typeof value === "string" && ADDRESS.test(value);

const camel = (kind) => kind.replace(/-([a-z])/g, (_, letter) => letter.toUpperCase());
const aliases = (kind) => {
  const bare = kind.replace(/^tab-/, "");
  return new Set([kind, kind.replace(/-/g, "_"), camel(kind), bare]);
};

const asHeight = (value) => {
  const number = typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  return Number.isSafeInteger(number) && number > 0 ? number : undefined;
};

/** The address and instantiate height an entry names, if it names one. */
function entryOf(value) {
  if (isContractAddress(value)) return { address: value, height: undefined };
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const address = [value.address, value.contract, value.contract_address, value.txs?.instantiate?.contract, value.instantiate?.contract].find(isContractAddress);
  if (address === undefined) return undefined;
  const height = [value.instantiate_height, value.instantiateHeight, value.height, value.txs?.instantiate?.height, value.instantiate?.height]
    .map(asHeight)
    .find((h) => h !== undefined);
  return { address, height };
}

/** Every (kind, entry) found anywhere under `node`. */
function search(node, found, path) {
  if (node === null || typeof node !== "object") return;
  for (const [key, value] of Object.entries(node)) {
    for (const kind of KINDS) {
      if (!aliases(kind).has(key)) continue;
      const entry = entryOf(value);
      if (entry !== undefined) found.push({ kind, ...entry, where: `${path}.${key}` });
    }
    // Superseded deployments are history, never the live address.
    if (key === "superseded") continue;
    search(value, found, `${path}.${key}`);
  }
}

/**
 * Reads every record of `network` in `dir`. Returns the contracts by kind and
 * the problems found (conflicts). Never throws on a missing folder.
 */
export function readRecords(dir, network) {
  let names = [];
  try {
    names = readdirSync(dir).filter((name) => name.startsWith(`${network}-`) && name.endsWith(".json")).sort();
  } catch {
    names = [];
  }
  const found = [];
  for (const name of names) {
    const raw = name.slice(network.length + 1, -".json".length);
    const record = JSON.parse(readFileSync(join(dir, name), "utf8"));
    const kind = KINDS.find((k) => aliases(k).has(raw));
    if (kind !== undefined) {
      const entry = entryOf(record);
      if (entry !== undefined) found.push({ kind, ...entry, where: name });
      continue;
    }
    if (raw === "contracts" || raw === "deployment" || raw === "deploy") search(record, found, name);
  }
  return fold(found);
}

/** Folds the findings into one entry per kind, or names the conflict. */
export function fold(found) {
  const contracts = {};
  const problems = [];
  for (const kind of KINDS) {
    const entries = found.filter((entry) => entry.kind === kind);
    const addresses = [...new Set(entries.map((entry) => entry.address))];
    if (addresses.length > 1) {
      problems.push(`${kind} has ${addresses.length} addresses in the records (${entries.map((e) => `${e.where}: ${e.address}`).join(", ")})`);
      continue;
    }
    if (addresses.length === 1) {
      const heights = entries.map((entry) => entry.height).filter((h) => h !== undefined);
      contracts[kind] = { address: addresses[0], height: heights.length === 0 ? undefined : Math.min(...heights) };
    }
  }
  return { contracts, problems };
}

/**
 * The first height the indexer must read: the lowest instantiate height of the
 * core contracts it indexes, or undefined when a height is missing.
 */
export function startHeight(contracts) {
  const heights = CORE_KINDS.filter((kind) => contracts[kind] !== undefined).map((kind) => contracts[kind].height);
  if (heights.length === 0 || heights.some((h) => h === undefined)) return undefined;
  return Math.min(...heights);
}

/**
 * The height of the first transaction of `<network>-launch.json`'s deploy
 * batch (its `txs` entries named `deploy: ...`), or undefined without one.
 * An indexer that starts there misses nothing of the launch.
 */
export function launchStartHeight(dir, network) {
  let record;
  try {
    record = JSON.parse(readFileSync(join(dir, `${network}-launch.json`), "utf8"));
  } catch {
    return undefined;
  }
  const heights = Object.entries(record?.txs ?? {})
    .filter(([name]) => name.startsWith("deploy:"))
    .map(([, tx]) => asHeight(tx?.height))
    .filter((height) => height !== undefined);
  return heights.length === 0 ? undefined : Math.min(...heights);
}

/** Where a network's indexer starts: the launch's first deploy transaction, else the lowest core instantiate height. */
export const indexerStartHeight = (dir, network, contracts) => launchStartHeight(dir, network) ?? startHeight(contracts);
