/**
 * Which version of each Tab contract a network runs, read from the chain, and
 * what the app may offer at that version.
 *
 * A network can run two versions of Tab for weeks: testnet takes new code
 * first, and a mainnet migration waits the registry's migrate delay. So the
 * app never decides by the network's name. It reads each contract's cw2 record
 * (the raw key `contract_info`) and offers a control only where the contract
 * that would receive it takes it: an old contract refuses a message or a field
 * it does not know.
 *
 * Words about one record follow that record's own fields where it has them (a
 * round's `return_rule`, an agent's `revoked_at`, a Bond position's
 * `credit_ends`), because an upgraded contract keeps old records as they were.
 * The features below decide only what the contract does from now on.
 */

import { restGet, versionAtLeast, CHAIN_ERROR, type ContractVersion, type MeChainConfig } from "@tabai/chain";
import { fromBase64 } from "@trytabai/explain";
import { err, ok, type Result } from "@tabai/shared";

import type { ContractAddresses } from "../config/contract-kinds";

/** `contract_info` in base64: the raw key under which cw2 stores a contract's name and version. */
export const CONTRACT_INFO_KEY = "Y29udHJhY3RfaW5mbw==";

/** The cw2 record of the contract at `address`, or `null` when it stores none. */
export async function readContractVersion(config: MeChainConfig, address: string): Promise<Result<ContractVersion | null>> {
  let answer;
  try {
    answer = await restGet(config, `/cosmwasm/wasm/v1/contract/${address}/raw/${CONTRACT_INFO_KEY}`, { timeoutMs: 10_000, retry: { attempts: 2 } });
  } catch (error) {
    return err({ category: "UPSTREAM", code: CHAIN_ERROR.readFailed, message: `the contract's version could not be read: ${error instanceof Error ? error.message : String(error)}`, retryable: true });
  }
  const data = (answer.body as { data?: unknown } | null)?.data;
  if (answer.status !== 200 || (data !== null && data !== undefined && typeof data !== "string")) {
    return err({ category: "UPSTREAM", code: CHAIN_ERROR.malformedResponse, message: `the contract's version answered HTTP ${answer.status}`, retryable: true });
  }
  if (data === null || data === undefined || data === "") return ok(null);
  try {
    const parsed = JSON.parse(new TextDecoder().decode(fromBase64(data))) as { contract?: unknown; version?: unknown };
    if (typeof parsed.contract === "string" && typeof parsed.version === "string") return ok({ contract: parsed.contract, version: parsed.version });
  } catch {
    // Reported below.
  }
  return err({ category: "CHAIN", code: CHAIN_ERROR.malformedResponse, message: `the cw2 record of ${address} could not be read`, retryable: false });
}

/**
 * The version each Tab contract on this network reports; `undefined` where it
 * is not deployed, or its version is not known: the read failed, or the
 * record is missing or names another contract.
 */
export interface TabVersions {
  readonly book: string | undefined;
  readonly bond: string | undefined;
  readonly registry: string | undefined;
  readonly rounds: string | undefined;
  /** Deployed contracts whose version could not be read this time, so the app reads them again. */
  readonly unread?: readonly string[];
}

export const NO_VERSIONS: TabVersions = { book: undefined, bond: undefined, registry: undefined, rounds: undefined };

/**
 * Reads the four versions at once. A contract whose version cannot be read
 * counts as unknown, which the features below treat as the old version: a
 * control for the new one never shows on a guess.
 */
export async function readTabVersions(config: MeChainConfig, contracts: ContractAddresses): Promise<TabVersions> {
  const unread: string[] = [];
  const one = async (address: string | undefined, name: string): Promise<string | undefined> => {
    if (address === undefined) return undefined;
    const read = await readContractVersion(config, address);
    if (!read.ok) unread.push(name);
    return read.ok && read.value !== null && read.value.contract === name ? read.value.version : undefined;
  };
  const [book, bond, registry, rounds] = await Promise.all([
    one(contracts["tab-book"], "tab-book"),
    one(contracts["tab-bond"], "tab-bond"),
    one(contracts["tab-registry"], "tab-registry"),
    one(contracts["tab-rounds"], "tab-rounds"),
  ]);
  return { book, bond, registry, rounds, ...(unread.length === 0 ? {} : { unread }) };
}

/**
 * What the contracts on this network do, by the versions they report. Every
 * entry is false while a version is unknown, so a control for the new code
 * never shows on a guess; the `...Known` entries say whether a version was
 * read at all, so words that differ between versions are said only then.
 */
export interface TabFeatures {
  readonly bookKnown: boolean;
  readonly bondKnown: boolean;
  readonly roundsKnown: boolean;
  /** tab-book 0.6.0: the cover pool (`cover_pool`, `fund_cover`, `claim_cover`). */
  readonly coverPool: boolean;
  /** tab-book 0.6.0: `add_agent` and `update_agent` take `services`. */
  readonly agentServices: boolean;
  /** tab-book 0.6.0: a refund lowers the spending of the agent that made the delivery. */
  readonly refundLowersSpent: boolean;
  /** tab-book 0.6.0: an escalated dispute curation never rules on is split in half (refunded before). */
  readonly splitOnSilence: boolean;
  /** tab-book 0.6.0: a lost dispute takes away the one-dispute-per-tab exemption for a while. */
  readonly lostDisputeCooldown: boolean;
  /** tab-bond 0.4.0: a requested withdrawal keeps counting toward credit during the credit grace. */
  readonly bondCreditGrace: boolean;
  /** tab-rounds 0.4.0: a new round returns what it did not pay to its contributors, pro rata. */
  readonly roundsProRata: boolean;
}

const at = (version: string | undefined, least: readonly [number, number, number]): boolean => version !== undefined && versionAtLeast(version, least);

export function tabFeatures(versions: TabVersions): TabFeatures {
  const book = at(versions.book, [0, 6, 0]);
  return {
    bookKnown: versions.book !== undefined,
    bondKnown: versions.bond !== undefined,
    roundsKnown: versions.rounds !== undefined,
    coverPool: book,
    agentServices: book,
    refundLowersSpent: book,
    splitOnSilence: book,
    lostDisputeCooldown: book,
    bondCreditGrace: at(versions.bond, [0, 4, 0]),
    roundsProRata: at(versions.rounds, [0, 4, 0]),
  };
}
