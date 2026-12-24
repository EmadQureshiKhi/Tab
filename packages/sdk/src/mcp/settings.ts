/**
 * Where the MCP server gets its settings, and the order it prefers them in.
 *
 * Three sources, most specific first:
 *
 * 1. the options handed to {@link resolveTabMcpSettings}, which is what a test
 *    and an embedding host use;
 * 2. a `tab.config.{ts,mts,mjs,js,cjs}` file, imported only when `TAB_CONFIG`
 *    (or `configPath`) names it at start; one found by walking up from the
 *    working directory is pointed out in the log and never imported;
 * 3. the environment, which is what the `mcpServers` stanza `tab connect` writes
 *    actually carries.
 *
 * Every environment variable read here: `ME_CHAIN_ID`, `ME_RPC_URL`,
 * `ME_REST_URL`, `TAB_BOOK_ADDRESS`, `TAB_REGISTRY_ADDRESS`, `TAB_BOND_ADDRESS`,
 * `TAB_ROUNDS_ADDRESS`, `TAB_SERVICE_DIRECTORY`, `NEXT_PUBLIC_APP_URL`, `TAB_AGENT_ADDRESS`,
 * `TAB_AGENT_FEE_GRANTER`, `TAB_PREPAY_MAX_BASE_UNITS`, `TAB_OWNER_DID`,
 * `TAB_AUTO_SETTLE_AT`, `TAB_CONFIG`, `INDEXER_API_URL` (or `INDEXER_PORT`),
 * and the agent key's source under the `TAB_AGENT` prefix; each is declared in
 * the tracked `.env.example`.
 *
 * ## The agent key is named, never carried
 *
 * The Agent's key is read through `@tabai/chain/node` from
 * `TAB_AGENT_MNEMONIC_FILE` (a mode 600 file; what `tab connect` writes, as a
 * path), `TAB_AGENT_MNEMONIC` or `TAB_AGENT_PRIVATE_KEY`, and only when
 * something needs it: signing a claim or a settlement, deriving the Agent's
 * address when no Agent address is configured (so `tab_status` loads it then),
 * and `tab doctor`, which loads it to check it and never signs. `tab_discover`
 * never loads it. It is the Agent's own capped, revocable key; the owner's key
 * is never a setting, and a key that turns out to be an owner's main key is
 * refused.
 *
 * ## Tab's own contracts are the default, and never half of a set
 *
 * With no contract named, the addresses are the ones Tab deployed on the
 * network (`TAB_DEPLOYMENTS`), so a fresh install works. The contracts of one
 * deployment only make sense together (a claim is signed for one book, priced
 * by the registry that book reads), so as soon as one configured address is not
 * Tab's own, or cannot be read as an address, the others are left unset and
 * reported by name rather than filled in from another deployment.
 *
 * ## Nothing hosted is assumed
 *
 * No default service, gateway or indexer is filled in: those are hosts, and the
 * tools say what is missing by name rather than reaching one nobody chose.
 */

import { keySourceFromEnv, loadKeyFromEnv, type MeKey } from "@tabai/chain/node";
import { ME_TESTNET, isMeAddress, isMeChainId, networkFor, type MeAddress, type MeNetwork, type Result } from "@tabai/shared";

import { TAB_DEPLOYMENTS, type TabDeployment } from "../deployments.js";
import type { TabServiceEntry } from "../payments/config.js";
import { findTabConfig, loadTabConfig, type TabConfig } from "../payments/config.js";
import { defaultLogger, type Logger } from "../logger.js";
import { parseAutoSettleAt, type AutoSettlePolicy } from "../payments/auto-settle.js";
import type { MeteringClaimSigner } from "../http/claim.js";
import type { PrepayPayer } from "../x402/wire.js";

/** A factory a config declares for something that signs. Called only when needed. */
export type SignerFactory<T> = () => T | undefined | Promise<T | undefined>;

/** The env prefix the Agent's key loads from. */
export const AGENT_KEY_PREFIX = "TAB_AGENT";

/** Tab's contracts on the configured network. */
export interface TabContracts {
  readonly book?: MeAddress;
  readonly registry?: MeAddress;
  readonly bond?: MeAddress;
  readonly rounds?: MeAddress;
}

/** The variable that names each contract. */
export const CONTRACT_VARIABLES = {
  book: "TAB_BOOK_ADDRESS",
  registry: "TAB_REGISTRY_ADDRESS",
  bond: "TAB_BOND_ADDRESS",
  rounds: "TAB_ROUNDS_ADDRESS",
} as const satisfies Record<keyof TabContracts, string>;

/** How {@link TabMcpSettings.sources} starts for an address that is Tab's own deployment, named by nobody. */
export const DEPLOYMENT_SOURCE = "default (Tab's deployment on ";

/**
 * The address each contract resolves to, from what was named explicitly.
 *
 * `named` holds the text given for a contract, whether or not it is an address.
 * A name that is no address stays unset. Contracts nobody named take Tab's own
 * address on `chainId` only while everything named is Tab's own too: see the
 * module comment.
 */
export function resolveContracts(
  named: Readonly<Partial<Record<keyof TabContracts, string>>>,
  chainId: string,
): { readonly contracts: TabContracts; readonly defaulted: readonly (keyof TabContracts)[] } {
  const own: TabDeployment | undefined = isMeChainId(chainId) ? TAB_DEPLOYMENTS[chainId] : undefined;
  const kinds = Object.keys(CONTRACT_VARIABLES) as (keyof TabContracts)[];
  const ownSet = own !== undefined && kinds.every((kind) => named[kind] === undefined || named[kind] === own[kind]);
  const contracts: { -readonly [K in keyof TabContracts]: TabContracts[K] } = {};
  const defaulted: (keyof TabContracts)[] = [];
  for (const kind of kinds) {
    const text = named[kind];
    if (text !== undefined) {
      if (isMeAddress(text)) contracts[kind] = text;
    } else if (ownSet) {
      contracts[kind] = own[kind];
      defaulted.push(kind);
    }
  }
  return { contracts, defaulted };
}

/** The settings every tool reads. Each field is resolved or explicitly absent. */
export interface TabMcpSettings {
  /** The config file the operator named at start, whose strategies `tab_settle` may use; nothing else is ever imported. */
  readonly configPath?: string | undefined;
  /** The chain's CometBFT RPC endpoint. */
  readonly rpcUrl: string;
  readonly contracts: TabContracts;
  /** The web app's base URL, for the owner's settle link. */
  readonly appUrl: string | undefined;
  /** Where service endpoints are listed: a JSON file path or an http(s) URL (the gateway's `/services`). */
  readonly serviceDirectory: string | undefined;
  /** Loads the Agent's own key, when one is configured. Called only when something is signed. */
  readonly agentKey: (() => Promise<Result<MeKey>>) | undefined;
  /** Who sponsors the Agent's gas through a fee grant, usually its owner. */
  readonly feeGranter: MeAddress | undefined;
  /** The most one prepaid call may cost in the network's default denom; unset means never prepay. */
  readonly prepayMax: bigint | undefined;
  /** Whose person's tab a metered call lands on. Undefined until one is configured. */
  readonly agent: MeAddress | undefined;
  /** The person (ME ID) the Agent belongs to, when configured. */
  readonly ownerDid: string | undefined;
  /** Absolute base URL of the indexer read API, or undefined when none is configured. */
  readonly indexerUrl: string | undefined;
  /** The network every denom is named against. */
  readonly network: MeNetwork;
  /** The chain's REST endpoint, used by `doctor` and by nothing that signs. */
  readonly restUrl: string;
  /** The endpoint directory, keyed by service id. */
  readonly services: readonly TabServiceEntry[];
  /** Which strategy `tab_settle` settles through when the call names none. */
  readonly strategyId: string | undefined;
  /** The claim signer factory for metered calls. */
  readonly claimSigner: SignerFactory<MeteringClaimSigner> | undefined;
  /** The prepay payer factory, for `tab_call`'s prepaid fallback. */
  readonly prepay: SignerFactory<PrepayPayer> | undefined;
  /** When `tab_call` settles on its own. Undefined is off. */
  readonly autoSettle: AutoSettlePolicy | undefined;
  /** Where each setting came from, so `doctor` can print it. */
  readonly sources: Readonly<Record<string, string>>;
}

/** Explicit settings, which beat both the config file and the environment. */
export interface TabMcpSettingsOptions {
  readonly rpcUrl?: string;
  readonly contracts?: TabContracts;
  readonly appUrl?: string;
  readonly serviceDirectory?: string;
  readonly agentKey?: () => Promise<Result<MeKey>>;
  readonly feeGranter?: string;
  readonly prepayMax?: bigint;
  readonly agent?: string;
  readonly ownerDid?: string;
  readonly chainId?: string;
  readonly indexerUrl?: string;
  readonly restUrl?: string;
  readonly services?: readonly TabServiceEntry[];
  readonly strategyId?: string;
  readonly claimSigner?: SignerFactory<MeteringClaimSigner>;
  readonly prepay?: SignerFactory<PrepayPayer>;
  /** Auto-settle once the open amount reaches this many base units. Beats `tab.config` and `TAB_AUTO_SETTLE_AT`. */
  readonly autoSettleAt?: string | number | bigint;
  /** The directory a relative `configPath` is read from. Defaults to the working directory. */
  readonly cwd?: string;
  /** A `tab.config` file to load. Beats `TAB_CONFIG`; with neither, no file is loaded. */
  readonly configPath?: string;
  /** A config handed in as a value, or `false` to load none whatever the environment says. */
  readonly config?: TabConfig | false;
  readonly env?: NodeJS.ProcessEnv;
  readonly logger?: Logger;
}

/** ME Network testnet, used when nothing names a chain. */
export const DEFAULT_CHAIN_ID = ME_TESTNET.chainId;

const trimmed = (value: string | undefined): string | undefined => {
  const text = value?.trim();
  return text === undefined || text === "" ? undefined : text;
};

/**
 * The indexer read API the environment names. When only `INDEXER_PORT` is set
 * the indexer is taken to be local, which is exactly the developer case.
 */
const indexerUrlFromEnv = (env: NodeJS.ProcessEnv): { value: string; source: string } | undefined => {
  const declared = trimmed(env["INDEXER_API_URL"]);
  if (declared !== undefined) return { value: declared, source: "env INDEXER_API_URL" };
  const port = trimmed(env["INDEXER_PORT"]);
  if (port !== undefined && /^[0-9]{1,5}$/.test(port)) {
    return { value: `http://127.0.0.1:${port}`, source: "env INDEXER_PORT" };
  }
  return undefined;
};

/** Keeps the first entry for each service id, so a more specific source wins. */
function mergeServices(...groups: readonly (readonly TabServiceEntry[])[]): readonly TabServiceEntry[] {
  const byId = new Map<string, TabServiceEntry>();
  for (const group of groups) {
    for (const entry of group) {
      if (typeof entry?.serviceId !== "string" || typeof entry?.endpoint !== "string") continue;
      if (!byId.has(entry.serviceId)) byId.set(entry.serviceId, entry);
    }
  }
  return [...byId.values()];
}

/**
 * Resolves the settings, loading the `tab.config` file the operator named.
 *
 * A config file is code, and this process holds the agent's key, so a file is
 * imported only when `TAB_CONFIG` (or `configPath`) names it at start. One that
 * merely sits in the working directory is pointed out and left alone: an agent
 * may be started inside a checkout somebody else wrote.
 *
 * Never fails. A config file that cannot be imported is logged and skipped
 * rather than taking the server down: the tools each report their own missing
 * settings by name, which is a better message than a startup failure that names
 * a file the caller may not have known existed.
 */
export async function resolveTabMcpSettings(options: TabMcpSettingsOptions = {}): Promise<TabMcpSettings> {
  const env = options.env ?? process.env;
  const logger = options.logger ?? defaultLogger;
  const sources: Record<string, string> = {};

  let config: TabConfig = {};
  const configPath = options.config === undefined ? (trimmed(options.configPath) ?? trimmed(env["TAB_CONFIG"])) : undefined;
  if (options.config !== undefined) {
    if (options.config !== false) {
      config = options.config;
      sources["config"] = "supplied";
    }
  } else if (configPath !== undefined) {
    const loaded = await loadTabConfig({
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
      configPath,
      registry: false,
      logger,
    });
    if (loaded.ok) {
      config = loaded.value.config;
      if (loaded.value.path !== undefined) sources["config"] = loaded.value.path;
    } else {
      logger.warn("tab config could not be loaded; continuing without it", {
        code: loaded.error.code,
        message: loaded.error.message,
      });
    }
  } else {
    const nearby = findTabConfig(options.cwd === undefined ? {} : { cwd: options.cwd });
    if (nearby.ok && nearby.value !== undefined) {
      logger.warn("a tab config file was found and not loaded; set TAB_CONFIG to its path to use it", { path: nearby.value });
    }
  }

  const pick = (
    key: string,
    explicit: string | undefined,
    fromConfig: string | undefined,
    fromEnv: { value: string; source: string } | undefined,
  ): string | undefined => {
    if (trimmed(explicit) !== undefined) {
      sources[key] = "options";
      return trimmed(explicit);
    }
    if (trimmed(fromConfig) !== undefined) {
      sources[key] = "tab.config";
      return trimmed(fromConfig);
    }
    if (fromEnv !== undefined) {
      sources[key] = fromEnv.source;
      return fromEnv.value;
    }
    return undefined;
  };
  const fromEnv = (name: string): { value: string; source: string } | undefined => {
    const value = trimmed(env[name]);
    return value === undefined ? undefined : { value, source: `env ${name}` };
  };

  const rawAgent = pick("agent", options.agent, config.agent, fromEnv("TAB_AGENT_ADDRESS"));
  const agent = rawAgent !== undefined && isMeAddress(rawAgent) ? rawAgent : undefined;
  if (rawAgent !== undefined && agent === undefined) {
    logger.warn("the configured agent is not a bech32 me1 address and was ignored", { agent: rawAgent });
    delete sources["agent"];
  }

  const ownerDid = pick("ownerDid", options.ownerDid, config.ownerDid, fromEnv("TAB_OWNER_DID"));

  const chainIdText = pick("chainId", options.chainId, undefined, fromEnv("ME_CHAIN_ID"));
  let network = chainIdText === undefined ? undefined : networkFor(chainIdText);
  if (network === undefined) {
    if (chainIdText !== undefined) {
      logger.warn("the configured chain id is not a ME network, so testnet is used", { chainId: chainIdText });
    }
    network = ME_TESTNET;
    sources["chainId"] = "default (ME Network testnet)";
  }

  const restUrl = pick("restUrl", options.restUrl, undefined, fromEnv("ME_REST_URL")) ?? network.restUrl;
  if (sources["restUrl"] === undefined) sources["restUrl"] = `default (${network.name} public REST)`;

  const indexerUrl = pick("indexerUrl", options.indexerUrl, config.indexerUrl, indexerUrlFromEnv(env));

  const services = mergeServices(options.services ?? [], config.services ?? []);
  if (services.length > 0) sources["services"] = options.services === undefined ? "tab.config" : "options";

  const strategyId = trimmed(options.strategyId);
  if (strategyId !== undefined) sources["strategyId"] = "options";

  const claimSigner = options.claimSigner ?? (typeof config.claimSigner === "function" ? config.claimSigner : undefined);
  if (claimSigner !== undefined) sources["claimSigner"] = options.claimSigner === undefined ? "tab.config" : "options";

  const prepay = options.prepay ?? (typeof config.prepay === "function" ? config.prepay : undefined);
  if (prepay !== undefined) sources["prepay"] = options.prepay === undefined ? "tab.config" : "options";

  // Auto-settle: options, then tab.config, then TAB_AUTO_SETTLE_AT. A value that is not a
  // whole number of base units is reported and leaves it off, like every other setting here.
  const autoSettleSource =
    options.autoSettleAt !== undefined
      ? { value: options.autoSettleAt, source: "options" }
      : config.autoSettle?.atBaseUnits !== undefined
        ? { value: config.autoSettle.atBaseUnits, source: "tab.config" }
        : trimmed(env["TAB_AUTO_SETTLE_AT"]) !== undefined
          ? { value: trimmed(env["TAB_AUTO_SETTLE_AT"]), source: "env TAB_AUTO_SETTLE_AT" }
          : undefined;
  let autoSettle: AutoSettlePolicy | undefined;
  if (autoSettleSource !== undefined) {
    const parsed = parseAutoSettleAt(autoSettleSource.value, autoSettleSource.source);
    if (parsed.ok) {
      autoSettle = parsed.value;
      if (autoSettle !== undefined) sources["autoSettle"] = autoSettleSource.source;
    } else {
      logger.warn("auto-settle is off: its amount is not a whole number of base units", {
        code: parsed.error.code,
        message: parsed.error.message,
      });
    }
  }

  const rpcUrl = pick("rpcUrl", options.rpcUrl, undefined, fromEnv("ME_RPC_URL")) ?? network.rpcUrl;
  if (sources["rpcUrl"] === undefined) sources["rpcUrl"] = `default (${network.name} public RPC)`;

  const named: Partial<Record<keyof TabContracts, string>> = {};
  for (const [kind, variable] of Object.entries(CONTRACT_VARIABLES) as [keyof TabContracts, string][]) {
    const raw = pick(kind, options.contracts?.[kind], undefined, fromEnv(variable));
    if (raw === undefined) continue;
    named[kind] = raw;
    if (isMeAddress(raw)) continue;
    logger.warn(`${variable} is not a bech32 me1 address and was ignored`, { value: raw });
    delete sources[kind];
  }
  const { contracts, defaulted } = resolveContracts(named, network.chainId);
  for (const kind of defaulted) sources[kind] = `${DEPLOYMENT_SOURCE}${network.name})`;

  const appUrl = pick("appUrl", options.appUrl, undefined, fromEnv("NEXT_PUBLIC_APP_URL"))?.replace(/\/+$/, "");
  const serviceDirectory = pick("serviceDirectory", options.serviceDirectory, undefined, fromEnv("TAB_SERVICE_DIRECTORY"));
  const feeGranterText = pick("feeGranter", options.feeGranter, undefined, fromEnv("TAB_AGENT_FEE_GRANTER"));
  const feeGranter = feeGranterText !== undefined && isMeAddress(feeGranterText) ? feeGranterText : undefined;
  if (feeGranterText !== undefined && feeGranter === undefined) {
    logger.warn("TAB_AGENT_FEE_GRANTER is not a bech32 me1 address and was ignored", { value: feeGranterText });
    delete sources["feeGranter"];
  }

  let prepayMax = options.prepayMax;
  const prepayText = trimmed(env["TAB_PREPAY_MAX_BASE_UNITS"]);
  if (prepayMax !== undefined) sources["prepayMax"] = "options";
  else if (prepayText !== undefined) {
    if (/^[0-9]{1,30}$/.test(prepayText)) {
      prepayMax = BigInt(prepayText);
      sources["prepayMax"] = "env TAB_PREPAY_MAX_BASE_UNITS";
    } else {
      logger.warn("TAB_PREPAY_MAX_BASE_UNITS is not a whole number of base units, so prepaying is off");
    }
  }

  let agentKey = options.agentKey;
  if (agentKey !== undefined) sources["agentKey"] = "options";
  else {
    const named = keySourceFromEnv(env, AGENT_KEY_PREFIX);
    if (!named.ok) logger.warn("the agent key is misconfigured", { message: named.error.message });
    else if (named.value !== undefined) {
      const source = named.value;
      sources["agentKey"] =
        "mnemonicFile" in source ? `env ${AGENT_KEY_PREFIX}_MNEMONIC_FILE (${source.mnemonicFile})` : "mnemonic" in source ? `env ${AGENT_KEY_PREFIX}_MNEMONIC` : `env ${AGENT_KEY_PREFIX}_PRIVATE_KEY`;
      let loaded: Promise<Result<MeKey>> | undefined;
      agentKey = () => {
        loaded ??= loadKeyFromEnv(env, AGENT_KEY_PREFIX).then((result) => {
          if (!result.ok) loaded = undefined;
          return result;
        });
        return loaded;
      };
    }
  }

  return {
    rpcUrl,
    contracts,
    appUrl,
    serviceDirectory,
    agentKey,
    feeGranter,
    prepayMax,
    agent,
    ownerDid,
    indexerUrl,
    network,
    restUrl,
    services,
    strategyId,
    claimSigner,
    prepay,
    autoSettle,
    configPath,
    sources,
  };
}
