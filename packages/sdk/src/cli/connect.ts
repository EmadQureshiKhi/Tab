/**
 * `tab connect`: the one line of configuration.
 *
 * The whole adoption story is this command. It finds the MCP client's server
 * list, reads the deployment keylessly so it can tell the caller what they are
 * about to be connected to, merges one `mcpServers.tab` stanza, backs up what
 * was there, and prints the diff.
 *
 * ## Read before write
 *
 * The keyless read happens first and its result is reported whether it succeeded
 * or not. A `connect` that silently wrote a stanza pointing at a registry that
 * does not answer would look like success and behave like a broken install, and
 * the person running it would find out from a model instead of from the command.
 * The read never blocks the write: a deployment that is temporarily down is not
 * a reason to refuse to configure a client against it.
 *
 * ## Nothing here is a secret
 *
 * The stanza carries a command, its arguments, and at most two URLs. Every value
 * in it is publishable. {@link assertNoSecret} runs over the `tab` stanza
 * before anything is written, so the property is enforced rather than asserted
 * in a comment.
 */

import { resolve as resolvePath } from "node:path";

import type { Result } from "@tabai/shared";
import { ok } from "@tabai/shared";

import { validationError } from "../errors.js";
import type { Logger } from "../logger.js";
import { createChainContext, type McpChain } from "../mcp/chain-context.js";
import { CONTRACT_VARIABLES, DEPLOYMENT_SOURCE, type TabContracts, type TabMcpSettings } from "../mcp/settings.js";
import {
  buildTabStanza,
  chooseMcpClient,
  detectMcpClients,
  mergeTabStanza,
  readClientConfig,
  renderConfig,
  unifiedDiff,
  writeClientConfig,
  type McpClientTarget,
  type StanzaEnv,
  type TabStanza,
} from "./client-config.js";

export interface ConnectOptions {
  readonly settings: TabMcpSettings;
  /** `claude-code`, `claude-desktop`, `cursor`, `windsurf` or `vscode`. */
  readonly client?: string;
  /** An explicit config file, which beats `client` and skips detection. */
  readonly configPath?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly os?: string;
  readonly cwd?: string;
  /** Injectable clock, so a backup name is testable. */
  readonly now?: () => Date;
  /** Work out and print everything, and write nothing. */
  readonly dryRun?: boolean;
  /** A ready chain client for the preflight read; a test hands in a stand-in. */
  readonly chain?: McpChain;
  readonly logger?: Logger;
}

/** What the chain said when it was asked, before anything was written. */
export interface ConnectPreflight {
  /** The tab-registry read, when one is configured. */
  readonly registry: string | undefined;
  /** Services registered, or null when the registry was not read. */
  readonly services: number | null;
  readonly note: string;
}

export interface ConnectReport {
  readonly client: string;
  readonly configPath: string;
  /** False when the file already said exactly this. */
  readonly changed: boolean;
  /** True when a `tab` stanza was already there, so a message can say updated. */
  readonly hadStanza: boolean;
  readonly backupPath: string | undefined;
  readonly stanza: TabStanza;
  /** Empty when nothing changed. */
  readonly diff: string;
  readonly preflight: ConnectPreflight;
  readonly dryRun: boolean;
}

/** The environment values that belong in a stanza. Publishable, all of them, and a key file's path. */
export function stanzaEnv(settings: TabMcpSettings, env: NodeJS.ProcessEnv, cwd: string = process.cwd()): StanzaEnv {
  const values: Record<string, string> = {};
  values["ME_CHAIN_ID"] = settings.network.chainId;
  const copy = (name: string, value: string | undefined): void => {
    if (value !== undefined && value.trim() !== "") values[name] = value.trim();
  };
  copy("ME_RPC_URL", env["ME_RPC_URL"]);
  copy("ME_REST_URL", env["ME_REST_URL"]);
  // Only an address somebody chose: Tab's own deployment is what the server uses
  // when none is named, so writing it down would only pin a copy that can go stale.
  for (const [kind, variable] of Object.entries(CONTRACT_VARIABLES) as [keyof TabContracts, string][]) {
    if (settings.sources[kind]?.startsWith(DEPLOYMENT_SOURCE) !== true) copy(variable, settings.contracts[kind]);
  }
  // An address is public, and without it tab_call has no Agent to meter against.
  copy("TAB_AGENT_ADDRESS", settings.agent ?? env["TAB_AGENT_ADDRESS"]);
  // The key's file path only; a mnemonic or private key in the environment is never copied.
  // An MCP client launches the server from its own working directory, so paths are made absolute.
  const absolute = (value: string | undefined): string | undefined => (value === undefined || value.trim() === "" ? undefined : resolvePath(cwd, value.trim()));
  copy("TAB_AGENT_MNEMONIC_FILE", absolute(env["TAB_AGENT_MNEMONIC_FILE"]));
  copy("TAB_AGENT_FEE_GRANTER", settings.feeGranter);
  copy("TAB_SERVICE_DIRECTORY", settings.serviceDirectory === undefined || /^https?:\/\//.test(settings.serviceDirectory) ? settings.serviceDirectory : absolute(settings.serviceDirectory));
  copy("TAB_PREPAY_MAX_BASE_UNITS", settings.prepayMax?.toString(10));
  copy("NEXT_PUBLIC_APP_URL", settings.appUrl);
  copy("TAB_AUTO_SETTLE_AT", env["TAB_AUTO_SETTLE_AT"]);
  copy("INDEXER_API_URL", settings.indexerUrl ?? env["INDEXER_API_URL"]);
  return values;
}

/** Reads the deployment, keylessly, so `connect` can say what it connected to. */
async function preflight(settings: TabMcpSettings, chain: McpChain | undefined): Promise<ConnectPreflight> {
  const registry = settings.contracts.registry;
  if (registry === undefined) {
    return { registry: undefined, services: null, note: "no tab-registry address is configured (TAB_REGISTRY_ADDRESS), so tab_discover has nothing to read yet" };
  }
  const context = createChainContext({ settings, ...(chain === undefined ? {} : { chain }) });
  const client = await context.chain();
  if (!client.ok) return { registry, services: null, note: `the chain did not answer: ${client.error.message}` };
  const services = await client.value.smartQuery<{ services: unknown[] }>(registry, { services: { limit: 100 } });
  if (!services.ok) return { registry, services: null, note: `the registry could not be read: ${services.error.message}` };
  return { registry, services: services.value.services.length, note: `${services.value.services.length} service(s) registered on ${settings.network.chainId}` };
}

/** Resolves which file to write, from `--config`, then `--client`, then detection. */
function resolveTarget(options: ConnectOptions): Result<{ id: string; configPath: string }> {
  if (options.configPath !== undefined) {
    return ok({ id: options.client ?? "custom", configPath: options.configPath });
  }
  const detected = detectMcpClients({
    ...(options.os === undefined ? {} : { os: options.os }),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
  });
  if (options.client !== undefined) {
    const named: McpClientTarget | undefined = detected.find((target) => target.id === options.client);
    if (named === undefined || named.configPath === undefined) {
      return validationError(
        "CLIENT_UNKNOWN",
        `\`${options.client}\` is not an MCP client this command knows on this platform; the known ones are ${detected
          .filter((target) => target.configPath !== undefined)
          .map((target) => target.id)
          .join(", ")}`,
        { details: { client: options.client } },
      );
    }
    return ok({ id: named.id, configPath: named.configPath });
  }
  const chosen = chooseMcpClient(detected);
  if (!chosen.ok) return chosen;
  if (chosen.value.configPath === undefined) {
    return validationError("CLIENT_UNKNOWN", `\`${chosen.value.id}\` has no config path on this platform`);
  }
  return ok({ id: chosen.value.id, configPath: chosen.value.configPath });
}

/**
 * Runs the command.
 *
 * Every failure is a `Result`, including a config file that will not parse. The
 * one thing this never does is write over something it could not read.
 */
export async function runConnect(options: ConnectOptions): Promise<Result<ConnectReport>> {
  const env = options.env ?? process.env;
  const at = (options.now ?? (() => new Date()))();
  const dryRun = options.dryRun ?? false;

  const target = resolveTarget(options);
  if (!target.ok) return target;

  const read = readClientConfig(target.value.configPath);
  if (!read.ok) return read;

  const stanza = buildTabStanza(stanzaEnv(options.settings, env, options.cwd ?? process.cwd()));
  const merged = mergeTabStanza(read.value.document, stanza);
  if (!merged.ok) return merged;

  const checked = await preflight(options.settings, options.chain);

  const before = read.value.existed ? renderConfig(read.value.document) : "";
  const after = renderConfig(merged.value.merged);
  const diff = merged.value.changed ? unifiedDiff(before, after) : "";

  if (dryRun) {
    return ok({
      client: target.value.id,
      configPath: target.value.configPath,
      changed: merged.value.changed,
      hadStanza: merged.value.hadStanza,
      backupPath: undefined,
      stanza,
      diff,
      preflight: checked,
      dryRun: true,
    });
  }

  const written = writeClientConfig(target.value.configPath, merged.value, read.value.existed, at);
  if (!written.ok) return written;

  return ok({
    client: target.value.id,
    configPath: target.value.configPath,
    changed: written.value.wrote,
    hadStanza: merged.value.hadStanza,
    backupPath: written.value.backupPath,
    stanza,
    diff,
    preflight: checked,
    dryRun: false,
  });
}
