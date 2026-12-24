/**
 * Tab's contracts on each network, so every tool explains a call to Tab and
 * reads an agent's authorisations whichever network the caller names.
 *
 * The deploy records beside this repository (`deploy/records/<network>-contracts.json`)
 * name the contracts of both networks; for the network the service runs on
 * the `TAB_*_ADDRESS` environment is laid over them and wins where both name
 * a contract. A record that is missing or unreadable names nothing, and a
 * tool then explains calls to that network's contracts as calls to a
 * contract that is not Tab's.
 */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { Deployment } from "@trytabai/explain";
import { isMeAddress, ME_MAINNET, ME_TESTNET, type MeNetwork } from "@tabai/shared";

/** The deploy records, relative to this package once built. */
export const RECORDS_DIR = fileURLToPath(new URL("../../../deploy/records/", import.meta.url));

const KINDS = ["tab-book", "tab-registry", "tab-bond", "tab-rounds", "tab-vault"] as const;

/** The contracts `<network>-contracts.json` in `dir` names, or none. */
export function recordedDeployment(network: MeNetwork, dir: string = RECORDS_DIR): Deployment {
  const file = join(dir, `${network.key}-contracts.json`);
  if (!existsSync(file)) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(file, "utf8")) as unknown;
  } catch {
    return {};
  }
  const contracts = (parsed as { contracts?: Record<string, { address?: unknown } | undefined> } | null)?.contracts ?? {};
  const out: Record<string, string> = {};
  for (const kind of KINDS) {
    const address = contracts[kind]?.address;
    if (typeof address === "string" && isMeAddress(address)) out[kind] = address;
  }
  return out as Deployment;
}

/** Both networks' contracts by chain id, with `overrides` laid over the home network's. */
export function deploymentsFor(home: MeNetwork, overrides: Deployment, dir: string = RECORDS_DIR): Record<string, Deployment> {
  const out: Record<string, Deployment> = {};
  for (const network of [ME_TESTNET, ME_MAINNET]) out[network.chainId] = recordedDeployment(network, dir);
  out[home.chainId] = { ...out[home.chainId], ...overrides };
  return out;
}
