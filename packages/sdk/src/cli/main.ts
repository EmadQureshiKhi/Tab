/**
 * `tab`: the executable entry point of this package.
 *
 * `mcp` serves the four tools, and is what the `mcpServers`
 * stanza launches. `agent new` creates the agent's own key in a mode 600 file
 * and prints the address, public key and signed consent its owner adds; `key`
 * prints a configured key's address and public key. `connect` writes the
 * stanza. `doctor` checks the key, the network, the contracts and the agent's
 * registration. `status` and `settle` are the two tools a person reaches for
 * outside a model, one to see what is owed and one to pay it. `authorise`
 * lets a service bill the agent. `delegate` (in `delegate.ts`) lets a person
 * grant an address the right to settle their tabs from their balance, and
 * `settle --as` is that delegate's side. `agent update` (an owner's list of
 * the services an agent may use) and `cover` (the cover pool) are in
 * `book-v2.ts`, for tab-book 0.6.0 on.
 *
 * ## stdout belongs to the protocol
 *
 * Under `mcp` the process speaks MCP over stdout, so this file writes every
 * human-readable line to stderr and every machine-readable payload to stdout,
 * and the two never mix. `--json` on `status`, `settle` and `doctor` puts a
 * single JSON document on stdout and nothing else, which is what makes the
 * commands scriptable.
 *
 * ## `settle` does not broadcast unless it is told to
 *
 * A settlement spends real funds, and a command that spends by default is a
 * command somebody runs to see what it does. So `tab settle` is a dry run unless
 * `--broadcast` is passed: it resolves the strategy and the service, reports
 * exactly what would be sent, and sends nothing. The MCP
 * tool has the same `dryRun` field for the same reason, defaulted the other way
 * because a model calling `tab_settle` has already decided.
 */

import { resolve as resolvePath } from "node:path";

import { chainConfig, createMnemonicFile, loadKeyFromEnv, signAddAgentConsent, type MeKey } from "@tabai/chain/node";
import { ok, type Result } from "@tabai/shared";

import { validationError } from "../errors.js";
import { TAB_MCP_SERVER_INFO, createTabMcpServer, stderrLogger, type ServingHttp } from "../mcp/server.js";
import { AGENT_KEY_PREFIX, CONTRACT_VARIABLES, resolveContracts, resolveTabMcpSettings, type TabContracts, type TabMcpSettings } from "../mcp/settings.js";
import { detectMcpClients } from "./client-config.js";
import type { IndexerFetch } from "../mcp/indexer-client.js";
import { runConnect } from "./connect.js";
import { runDoctor, type CheckStatus, type DoctorReport } from "./doctor.js";
import { createChainContext, type McpChain } from "../mcp/chain-context.js";
import {
  authoriseSigner,
  checkAgainstCap,
  DEFAULT_AUTHORISE_EXPIRY,
  parseExpiry,
  readAuthorisationBounds,
  sendAuthorise,
  sendRevokeAuthorisation,
} from "../mcp/authorise.js";
import type { TabToolsetOptions } from "../mcp/toolset.js";
import { runDelegate, runSettleAs, type DelegateOptions } from "./delegate.js";
import { commitWarning, keyDirectory, keyFilePath, prepareKeyDirectory } from "./key-file.js";
import { describeServices, parseServices, runAgentUpdate, runCover } from "./book-v2.js";
import { runRound } from "./round.js";
import type { TreeFetch } from "../rounds/tree.js";
import { runWebhook } from "./webhook.js";
import { plainJson, plainLine } from "../text.js";

/** The name the help text uses: the package's `bin` entry. */
export const CLI_NAME = "tab";

export interface CliIo {
  /** Machine-readable output. Under `mcp` this is the protocol stream and nothing else writes to it. */
  out(line: string): void;
  /** Everything a person reads. */
  err(line: string): void;
}

const processIo: CliIo = {
  out: (line) => process.stdout.write(`${line}\n`),
  err: (line) => process.stderr.write(`${line}\n`),
};

/**
 * The one way out for every command. Names, notes and error texts come from
 * lists, nodes and contracts: none of them may steer the terminal, or start a
 * line of its own that looks like one of ours. So `err` prints one line a
 * call, whatever is in it.
 */
const guarded = (io: CliIo): CliIo => ({
  out: (text) => io.out(plainJson(text)),
  err: (line) => io.err(plainLine(line)),
});

/** Prints a text of our own that has several lines. */
const errLines = (io: CliIo, text: string): void => {
  for (const line of text.split("\n")) io.err(line);
};

export interface CliOptions {
  readonly io?: CliIo;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  /** `false` refuses `--broadcast`, so a test can never send. */
  readonly allowBroadcast?: boolean;
  /** The fetch `doctor` reads REST and service endpoints with, so a test never reaches the network. */
  readonly fetchImpl?: IndexerFetch;
  /** A ready chain client for `connect`, `doctor`, `status` and `settle`; a test hands in a stand-in. */
  readonly chain?: McpChain;
  readonly signingFor?: TabToolsetOptions["signingFor"];
  /** Milliseconds since the epoch, for expiries; injected in tests. */
  readonly now?: () => number;
  /** The fetch `round` publishes and reads trees with; injected in tests. */
  readonly treeFetch?: TreeFetch;
  /** How `round` waits between looks at the chain; injected in tests. */
  readonly wait?: (ms: number) => Promise<void>;
  /** Receives the listening server once `mcp --http` has bound it, so a test can close it. */
  readonly onServing?: (serving: ServingHttp) => void;
}

// ---------------------------------------------------------------- flags

/** A flag parse. Everything is `--name value`, or `--name` (optionally `--name=true|false`) for a boolean. */
export interface Flags {
  readonly positional: readonly string[];
  readonly values: Readonly<Record<string, string>>;
  readonly booleans: ReadonlySet<string>;
}

const BOOLEAN_FLAGS = new Set(["help", "version", "json", "dry-run", "broadcast", "http", "another"]);

export function parseFlags(argv: readonly string[]): Result<Flags> {
  const positional: string[] = [];
  const values: Record<string, string> = {};
  const booleans = new Set<string>();

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index]!;
    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }
    const body = token.slice(2);
    const equals = body.indexOf("=");
    if (equals >= 0) {
      const name = body.slice(0, equals);
      const written = body.slice(equals + 1);
      if (BOOLEAN_FLAGS.has(name)) {
        // A boolean written out takes `true` or `false` and nothing else.
        if (written !== "true" && written !== "false") {
          return validationError("FLAG_NOT_BOOLEAN", `\`--${name}\` takes no value; write \`--${name}\` or \`--${name}=false\``, { details: { flag: name } });
        }
        if (written === "true") booleans.add(name);
        continue;
      }
      values[name] = written;
      continue;
    }
    // A boolean flag never takes the token after it, so `--dry-run claude-code`
    // stays a dry run with `claude-code` left as a positional.
    if (BOOLEAN_FLAGS.has(body)) {
      booleans.add(body);
      continue;
    }
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) {
      return validationError("FLAG_VALUE_MISSING", `\`--${body}\` needs a value`, { details: { flag: body } });
    }
    values[body] = next;
    index += 1;
  }
  return ok({ positional, values, booleans });
}

// ---------------------------------------------------------------- rendering

/** Fixed-width so the check names line up in a terminal. */
const markOf = (status: CheckStatus): string =>
  status === "pass" ? "  ok  " : status === "warn" ? " warn " : status === "fail" ? " FAIL " : " skip ";

function renderDoctor(report: DoctorReport, io: CliIo): void {
  io.err("");
  for (const check of report.checks) {
    io.err(`[${markOf(check.status)}] ${check.name}: ${check.detail}`);
    if (check.hint !== undefined) io.err(`           ${check.hint}`);
  }
  io.err("");
  io.err(
    `${report.counts.pass} passed, ${report.counts.warn} warned, ${report.counts.fail} failed, ${report.counts.skip} skipped`,
  );
  io.err(report.ok ? "This installation can read the deployment." : "This installation is not usable as configured.");
}

const HELP = `${CLI_NAME} - payout rounds and post-paid billing on ME Network, both on verified ME IDs

Usage
  ${CLI_NAME} <command> [options]

Commands
  round              Payout rounds: check a payout list against live ME IDs, create and fund a round, approve its
                     split, pay everyone, close it. A dry run unless --broadcast is given; safe to run again.
  mcp                Serve the four Tab tools over MCP. This is what an MCP client launches.
  connect            Write the tab server into an MCP client's config. Never writes a key.
  doctor             Check the installation. Every check is a keyless read.
  agent new          Create this agent's own key (a mode 600 file in ~/.tab/keys, never printed) and print what its owner
                     pastes into the Tab app: the address, the public key and the agent's signed consent.
  agent update       Set the services an agent may use (tab-book 0.6.0 on), signed with the owner's own key,
                     never the agent key; a service left out bills nothing, whatever the agent authorised.
  key                The agent key's address and public key (--new <path> creates a key without a consent).
  authorise          Let one service bill this agent, up to a maximum, until an expiry (signed with the agent key);
                     --revoke <service_id> ends it. Shows the owner's cap and the person's limit first.
  status             What the person owes, may still spend, and has settled.
  settle             Pay down a tab. A dry run unless --broadcast is given.
                     --as <owner me1..> settles the owner's due tabs from their balance under their grant to you.
  cover              The cover pool (tab-book 0.6.0 on): read it; fund adds to it from your key; claim pays a
                     curated service, signed by its operator or owner, for a delinquent tab's overdue deliveries.
                     fund and claim are dry runs unless --broadcast is given.
  delegate           Delegated settlement through authz: grant <me1..> lets an address settle your tabs on tab-book
                     with your funds (settle_own and settle_batch_own only, which pay only your tabs; a budget, an expiry; signed with your own key,
                     never the agent key); revoke <me1..> ends it; list shows grants.
  webhook            Tab's events sent to an endpoint of yours: add <url>, list, test <id>, rotate <id>, remove <id>.
                     Signed with the key of a service, an owner, an agent or a round's creator or approver; no transaction.

Options
  round      check --csv <file> --region <id> [--min-kyc <1-5>] [--denom <d>] [--json]
             check --round <id> [--tree <file>] [--json]
             create --csv <file> --title <t> --purpose <p> --region <id> --approvers <me1..,me1..> [--quorum 2]
             [--min-kyc 1] [--approve-by 3d|<date>] [--pay-by 3d|<date>] [--pool <baseUnits>] [--refund-to <me1..>]
             [--denom <d>] [--skips refuse|leave-out|keep] [--state <file>] [--another] [--indexer-url <url>]
             approve <id> --tree <file> [--csv <file>]    rebuilds the tree and refuses one the chain does not hold;
             with the creator's payout list it checks every line against the tree and shows the notes, which the
             tree does not hold
             status <id> [--tree <file>]
             claim <id> --tree <file> [--payee <me1..>] [--batch 25]
             close <id> | cancel <id>
             all that send: [--key-file <path>] [--key-style standard|evm] [--broadcast] [--json]
             create writes <list>.<network>.round.json beside the list and the tree file; the same command
             run again carries on from it, and stops if that record pays anything but this list. --state
             <file> alone carries on with a record as it stands. While you have an open round of the same title,
             purpose, region and coin, create stops in case this is that one again; --another says it is not.
             --region is an id such as me_earth (test ME IDs) or, on mainnet, ken; check says when there is none like it.
             An indexer named with --indexer-url can stand in for --tree
  mcp        --http [--port <n>] [--host <h>] [--endpoint <p>]   serve streamable HTTP instead of stdio
  connect    --client <id> | --config <path> | --dry-run
             clients: ${detectMcpClients()
               .filter((target) => target.configPath !== undefined)
               .map((target) => target.id)
               .join(", ")}
  doctor     --client <id> | --config <path> | --json
  agent new  --owner-did <did> [--network testnet|mainnet] [--book <me1..>] [--out <path>]
             [--services <id,id,..|*>] [--json]
  agent update <agent me1..> --services <id,id,..|*> [--key-file <path>] [--key-style standard|evm]
             [--dry-run] [--json]
  key        [--new <path>] [--json]
  authorise  <service_id> [--denom <d>] --max <baseUnits> [--expiry 30d|<date>] [--dry-run] [--json]
             --revoke <service_id> [--denom <d>] [--json]
  status     --agent <me1..> --did <id> --asset <chainId:denom> --history-limit <n> --json
             [--service <id> [--tool <name>]]   also say whether a call to that service would be served, and why not
  settle     --service <id> [--asset <chainId:denom>] [--amount <baseUnits>]
             [--mode auto|agent|link] [--strategy <id>] --broadcast --json
             --as <owner me1..> [--service <id>] [--denom <d>] [--key-file <path>] [--key-style standard|evm]
             [--broadcast] [--json]
  cover      [--denom <d>] [--json]
             fund --amount <baseUnits> [--denom <d>] [--key-file <path>] [--key-style standard|evm]
             [--broadcast] [--json]
             claim --did <id> --service <id> [--denom <d>] [--key-file <path>] [--key-style standard|evm]
             [--broadcast] [--json]
  delegate   grant <me1..> --budget <baseUnits> [--denom <d>] [--expiry 7d|<date>] [--calls <n>]
             [--keys settle_own,settle_batch_own] [--key-file <path>] [--key-style standard|evm] [--dry-run] [--json]
             revoke <me1..> [--key-file <path>] [--key-style standard|evm] [--dry-run] [--json]
             list --owner <me1..> | --delegate <me1..> [--denom <d>] [--json]
  webhook    add <https url> [--types round.*,settlement.recorded] [--service <id>] [--did <id>] [--round <n>]
             all of them: [--key-file <path>] [--key-style standard|evm] [--indexer-url <url>] [--json]
  every command  --network testnet|mainnet, over ME_CHAIN_ID

Environment
  ME_CHAIN_ID                 mechain_400-1 for testnet (the default), me-chain for mainnet
  ME_RPC_URL, ME_REST_URL     the chain's endpoints; default to the network's public ones
  TAB_BOOK_ADDRESS            tab-book, and TAB_REGISTRY_ADDRESS, TAB_BOND_ADDRESS, TAB_ROUNDS_ADDRESS; with none set,
                              the contracts Tab deployed on the network. Set them all for another deployment
  TAB_AGENT_MNEMONIC_FILE     a mode 600 file holding the Agent's own mnemonic (never the owner's)
  TAB_AGENT_FEE_GRANTER       the owner address that sponsors the Agent's gas, if any
  TAB_OWNER_MNEMONIC_FILE     the person's own key, for round, delegate grant and revoke, agent update and
                              cover fund (or --key-file)
  GATEWAY_OPERATOR_MNEMONIC_FILE  a service's operator key, for cover claim (or --key-file)
  TAB_DELEGATE_MNEMONIC_FILE  the delegate's key, for settle --as (or --key-file)
  TAB_SERVICE_DIRECTORY       where services are called: a JSON file or a gateway's /services URL
  TAB_PREPAY_MAX_BASE_UNITS   prepay one call on a 402 up to this much; unset never prepays
  NEXT_PUBLIC_APP_URL         the Tab web app, for the owner's settle link
  TAB_AUTO_SETTLE_AT          settle automatically once the open amount reaches this many base units

Run it with one line, installed from npm or from a checkout of the repository:
  npx -y @trytabai/sdk mcp
  node packages/sdk/bin/tab.mjs mcp

Configuration
  tab.config.mjs beside your project may also declare the Agent address, service
  endpoints, a claim signer, a prepay payer and payment strategies. The chain records
  no service endpoint, so tab_call needs one from the directory or the config.
  connect writes only a key file's path, never a key.
`;

// ---------------------------------------------------------------- commands

async function settingsFor(flags: Flags, options: CliOptions): Promise<TabMcpSettings> {
  return resolveTabMcpSettings({
    ...(flags.values["agent"] === undefined ? {} : { agent: flags.values["agent"] }),
    ...(flags.values["indexer-url"] === undefined ? {} : { indexerUrl: flags.values["indexer-url"] }),
    ...(flags.values["rest-url"] === undefined ? {} : { restUrl: flags.values["rest-url"] }),
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.env === undefined ? {} : { env: options.env }),
    logger: stderrLogger,
  });
}

async function commandMcp(flags: Flags, options: CliOptions): Promise<number> {
  const io = options.io ?? processIo;
  const server = await createTabMcpServer({
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.env === undefined ? {} : { env: options.env }),
    logger: stderrLogger,
  });

  if (flags.booleans.has("http") || flags.values["port"] !== undefined) {
    const port = Number.parseInt(flags.values["port"] ?? "44014", 10);
    if (!Number.isInteger(port) || port < 1 || port > 65_535) {
      io.err(`tab: --port must be a TCP port, received \`${flags.values["port"] ?? ""}\``);
      return 1;
    }
    const served = await server.serveHttp({
      port,
      ...(flags.values["host"] === undefined ? {} : { host: flags.values["host"] }),
      ...(flags.values["endpoint"] === undefined ? {} : { endpoint: flags.values["endpoint"] }),
    });
    if (!served.ok) {
      io.err(`tab: ${served.error.message}`);
      return 1;
    }
    io.err(`tab: MCP over streamable HTTP at http://${served.value.host}:${served.value.port}${served.value.endpoint}`);
    options.onServing?.(served.value);
    // Held open by the listening socket. The process exits when it is closed.
    return 0;
  }

  const served = await server.serveStdio();
  if (!served.ok) {
    io.err(`tab: ${served.error.message}`);
    return 1;
  }
  return 0;
}

async function commandConnect(flags: Flags, options: CliOptions): Promise<number> {
  const io = options.io ?? processIo;
  const settings = await settingsFor(flags, options);
  const report = await runConnect({
    settings,
    ...(flags.values["client"] === undefined ? {} : { client: flags.values["client"] }),
    ...(flags.values["config"] === undefined ? {} : { configPath: flags.values["config"] }),
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.chain === undefined ? {} : { chain: options.chain }),
    dryRun: flags.booleans.has("dry-run"),
    logger: stderrLogger,
  });

  if (!report.ok) {
    io.err(`tab connect: ${report.error.message}`);
    return 1;
  }

  const value = report.value;
  io.err("");
  io.err(`Client   ${value.client}`);
  io.err(`Config   ${value.configPath}`);
  io.err(`Registry ${value.preflight.registry ?? "not configured"}`);
  io.err(`         ${value.preflight.note}`);
  io.err("");

  if (!value.changed) {
    io.err(`Already connected. \`${value.configPath}\` already runs the tab server, so nothing was written.`);
  } else if (value.dryRun) {
    io.err("Dry run. Nothing was written. This is the change that would be made:");
    io.err("");
    errLines(io, value.diff);
  } else {
    io.err(value.hadStanza ? "Updated the tab server stanza." : "Added the tab server stanza.");
    if (value.backupPath !== undefined) io.err(`Backed up the previous config to ${value.backupPath}`);
    io.err("");
    errLines(io, value.diff);
  }

  io.err("");
  io.err("No private key was written: the agent key is named only by its file's path (TAB_AGENT_MNEMONIC_FILE).");
  io.err("");
  io.err("Next");
  io.err(
    value.client === "custom"
      ? "  1. Restart the client that reads that file, so it picks up the new server."
      : `  1. Restart ${value.client} so it picks up the new server.`,
  );
  io.err("  2. Ask it to run tab_discover, which lists the services registered on Tab.");
  io.err(`  3. Check the whole installation with: ${CLI_NAME} doctor --config ${value.configPath}`);
  return 0;
}

async function commandDoctor(flags: Flags, options: CliOptions): Promise<number> {
  const io = options.io ?? processIo;
  const settings = await settingsFor(flags, options);

  let clientConfigPath = flags.values["config"];
  if (clientConfigPath === undefined) {
    const detected = detectMcpClients({
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    });
    const named = flags.values["client"];
    const chosen = named === undefined ? detected.find((t) => t.present) : detected.find((t) => t.id === named);
    clientConfigPath = chosen?.configPath;
  }

  const report = await runDoctor({
    settings,
    ...(options.env === undefined ? {} : { env: options.env }),
    ...(clientConfigPath === undefined ? {} : { clientConfigPath }),
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
    ...(options.chain === undefined ? {} : { chain: options.chain }),
    logger: stderrLogger,
  });

  if (flags.booleans.has("json")) {
    io.out(JSON.stringify(report, null, 2));
  } else {
    renderDoctor(report, io);
  }
  return report.ok ? 0 : 1;
}

/** Which of a tab's deliveries are still unsettled, from the sequence it is settled through and its last one. */
function describeDeliveries(settledSeq: number, lastSeq: number): string {
  if (lastSeq === 0) return "no deliveries yet";
  if (lastSeq <= settledSeq) return `every delivery settled, through ${lastSeq}`;
  if (lastSeq === settledSeq + 1) return `delivery ${lastSeq} unsettled`;
  return `deliveries ${settledSeq + 1} to ${lastSeq} unsettled`;
}

async function commandStatus(flags: Flags, options: CliOptions): Promise<number> {
  const io = options.io ?? processIo;
  const settings = await settingsFor(flags, options);
  const server = await createTabMcpServer({ settings, logger: stderrLogger, ...(options.chain === undefined ? {} : { chain: options.chain }) });

  const output = await server.toolset.status({
    ...(flags.values["agent"] === undefined ? {} : { agent: flags.values["agent"] }),
    ...(flags.values["did"] === undefined ? {} : { did: flags.values["did"] }),
    ...(flags.values["asset"] === undefined ? {} : { asset: flags.values["asset"] }),
    ...(flags.values["history-limit"] === undefined
      ? {}
      : { historyLimit: Number.parseInt(flags.values["history-limit"], 10) }),
    ...(flags.values["service"] === undefined ? {} : { serviceId: flags.values["service"] }),
    ...(flags.values["tool"] === undefined ? {} : { tool: flags.values["tool"] }),
  });

  if (flags.booleans.has("json")) {
    io.out(JSON.stringify(output, null, 2));
    return output.error === undefined ? 0 : 1;
  }

  /** The `--service` check, said the same way whether or not the rest could be read. */
  const sayCheck = (): void => {
    const check = output.check;
    if (check === undefined) return;
    io.err(`  check ${check.serviceId}${check.tool === null ? "" : ` ${check.tool}`} in ${check.asset}: ${check.wouldServe ? "nothing on chain stands in the way" : "would be refused"}`);
    for (const reason of check.reasons) {
      io.err(`    ${reason.code}: ${reason.message}`);
      if (reason.fix !== undefined) io.err(`      fix: ${reason.fix}`);
    }
  };
  io.err("");
  io.err(`Agent  ${output.agent ?? "not configured"}`);
  io.err(`Person ${output.did ?? "unknown"}`);
  if (output.bookVersion !== undefined && output.bookVersion !== null) io.err(`Book   tab-book ${output.bookVersion}`);
  if (output.error !== undefined) {
    io.err(`  ${output.error.code}: ${output.error.message}`);
    sayCheck();
    return 1;
  }
  if (output.agentInfo !== null) io.err(`  services     ${describeServices(output.agentInfo.services)}`);
  const person = output.person;
  if (person !== null) {
    io.err(`  ME ID        ${person.meId}${person.kycLevel === null ? "" : `, KYC level ${person.kycLevel}`}${person.region === null ? "" : `, region ${person.region}`}`);
    io.err(`  tier         ${person.tier}${person.frozen ? " (frozen)" : ""}`);
  }
  for (const entry of output.perAsset) {
    io.err(`  ${entry.asset}`);
    io.err(`    credit limit  ${entry.creditLimitBaseUnits}`);
    io.err(`    open amount   ${entry.openAmountBaseUnits}`);
    io.err(`    headroom      ${entry.headroomBaseUnits}`);
    io.err(`    delinquent    ${String(entry.delinquent)}`);
    for (const tab of entry.tabs) io.err(`    tab ${tab.serviceId}: open ${tab.openBaseUnits}, ${describeDeliveries(tab.settledSeq, tab.lastSeq)}`);
  }
  io.err(`  open disputes ${output.openDisputes}`);
  io.err(`  settlements ${output.settlements.length}`);
  for (const settlement of output.settlements) {
    io.err(`    ${settlement.serviceId}  ${settlement.amountBaseUnits} ${settlement.asset}  ${settlement.onTime ? "on time" : "late"}`);
  }
  sayCheck();
  return 0;
}

/** The options the delegated-settlement commands take. */
async function delegateOptions(flags: Flags, options: CliOptions): Promise<DelegateOptions> {
  const signing = options.signingFor;
  return {
    io: options.io ?? processIo,
    settings: await settingsFor(flags, options),
    env: options.env ?? process.env,
    ...(options.chain === undefined ? {} : { chain: options.chain }),
    ...(signing === undefined ? {} : { signingFor: (key: MeKey, chain: McpChain) => signing(key, chain, undefined) }),
    ...(options.allowBroadcast === undefined ? {} : { allowBroadcast: options.allowBroadcast }),
    ...(options.now === undefined ? {} : { now: options.now }),
  };
}

async function commandSettle(flags: Flags, options: CliOptions): Promise<number> {
  if (flags.values["as"] !== undefined) return runSettleAs(flags, await delegateOptions(flags, options));
  const io = options.io ?? processIo;
  const broadcast = flags.booleans.has("broadcast");

  if (broadcast && options.allowBroadcast === false) {
    io.err("tab settle: broadcasting is disabled in this process");
    return 1;
  }

  // The strategy comes from `tab.config`, loaded by the toolset the first time a
  // Settlement needs one. Nothing is loaded here, so a dry run that fails for
  // another reason never touches a signer.
  const settings = await settingsFor(flags, options);
  const server = await createTabMcpServer({
    settings,
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.chain === undefined ? {} : { chain: options.chain }),
    ...(options.signingFor === undefined ? {} : { signingFor: options.signingFor }),
    logger: stderrLogger,
  });

  const output = await server.toolset.settle({
    ...(flags.values["service"] === undefined ? {} : { serviceId: flags.values["service"] }),
    ...(flags.values["asset"] === undefined ? {} : { asset: flags.values["asset"] }),
    ...(flags.values["amount"] === undefined ? {} : { amountBaseUnits: flags.values["amount"] }),
    ...(flags.values["strategy"] === undefined ? {} : { strategyId: flags.values["strategy"] }),
    ...(flags.values["mode"] === undefined ? {} : { mode: flags.values["mode"] }),
    dryRun: !broadcast,
  });

  if (flags.booleans.has("json")) {
    io.out(JSON.stringify(output, null, 2));
    return output.ok ? 0 : 1;
  }

  io.err("");
  if (!output.ok) {
    io.err(`tab settle: ${output.error?.code ?? "FAILED"}: ${output.error?.message ?? "the settlement was not built"}`);
    return 1;
  }
  if (output.outcome === "owner_link") {
    io.err("Your owner pays this one. Nothing was sent.");
    io.err(`  amount      ${output.amountBaseUnits}`);
    io.err(`  link        ${output.settleLink ?? "none"}`);
    if (output.note !== undefined && output.note !== null) io.err(`  ${output.note}`);
    return 0;
  }
  if (output.dryRun) {
    io.err("Dry run. Nothing was broadcast.");
    io.err(`  chain id    ${String(output.chainId)}`);
    io.err(`  amount      ${output.amountBaseUnits} (due ${output.dueBaseUnits ?? "unknown"})`);
    if (output.note !== undefined && output.note !== null) io.err(`  ${output.note}`);
    io.err("");
    io.err("Add --broadcast to send it. This spends real funds.");
    return 0;
  }
  io.err("Broadcast.");
  io.err(`  tx          ${output.txHash ?? "unknown"}`);
  io.err(`  amount      ${output.amountBaseUnits}`);
  io.err(`  through seq ${output.settledThroughSeq ?? "pending"}`);
  return 0;
}

/**
 * `tab key`: the agent's own key, for its owner to add.
 *
 * `--new <path>` creates a fresh 24-word mnemonic in a new mode 600 file (never
 * over an existing one) and prints what the owner pastes into the Tab app's add
 * agent screen: the address and the 33-byte public key in base64. Without it,
 * the key `TAB_AGENT_MNEMONIC_FILE` names is loaded and the same two lines are
 * printed. The mnemonic itself is never printed. `--json` prints one document.
 */
async function commandKey(flags: Flags, options: CliOptions): Promise<number> {
  const io = options.io ?? processIo;
  const created = flags.values["new"];
  let key: MeKey;
  if (created !== undefined) {
    const made = await createMnemonicFile(created);
    if (!made.ok) {
      io.err(`tab key: ${made.error.message}`);
      return 1;
    }
    key = made.value;
    const exposed = commitWarning(resolvePath(created));
    if (exposed !== undefined) io.err(exposed);
  } else {
    const loaded = await loadKeyFromEnv(options.env ?? process.env, AGENT_KEY_PREFIX);
    if (!loaded.ok) {
      io.err(`tab key: ${loaded.error.message}`);
      return 1;
    }
    key = loaded.value;
  }
  const pubkey = Buffer.from(key.pubkey).toString("base64");
  if (flags.booleans.has("json")) {
    io.out(JSON.stringify({ address: key.address, pubkey, ...(created === undefined ? {} : { mnemonicFile: created }) }, null, 2));
    return 0;
  }
  io.out(`address ${key.address}`);
  io.out(`pubkey  ${pubkey}`);
  if (created !== undefined) {
    io.err("");
    io.err(`The mnemonic is in ${created} (mode 600). Back it up; it is never printed.`);
    io.err("For a service: name this address as its operator in the Tab app, and send it a little MEC for fees.");
    io.err(`For an agent, use ${CLI_NAME} agent new instead: it also signs the consent the agent's owner needs.`);
  }
  return 0;
}

/**
 * `tab agent new`: the one step on the agent's side before its owner adds it.
 *
 * Creates a fresh 24-word mnemonic in a new mode 600 file (default
 * `~/.tab/keys/<network>-<address>.mnemonic`, or `--out`, which is warned about
 * when git could commit it; never over an existing file, never printed),
 * derives the standard secp256k1 agent key, and signs tab-book's add-agent
 * consent for the named owner (`tab-on-me/add-agent/v1`, chain id, tab-book
 * address, owner DID). The book is `--book`, then `TAB_BOOK_ADDRESS`, then
 * Tab's own on the network. It prints the three values the owner pastes into the
 * Tab app's add agent screen: address, public key (base64, 33 bytes) and
 * consent signature (base64, 64 bytes). Those three stdout lines never change,
 * since the app reads them. `--services` names the services the owner should
 * limit the agent to (tab-book 0.6.0 on): it is checked, carried in `--json`
 * as `services`, and said on stderr, since only the owner can set it.
 *
 * `tab agent update` is the owner's side: see `book-v2.ts`.
 */
async function commandAgent(flags: Flags, options: CliOptions): Promise<number> {
  const io = options.io ?? processIo;
  if (flags.positional[1] === "update") return runAgentUpdate(flags, await delegateOptions(flags, options));
  if (flags.positional[1] !== "new") {
    io.err(`tab agent: the subcommands are \`new\` and \`update\`, for example: ${CLI_NAME} agent new --owner-did <did> --network testnet`);
    return 1;
  }
  const ownerDid = flags.values["owner-did"]?.trim();
  if (ownerDid === undefined || !/^[A-Za-z0-9:._-]{1,128}$/.test(ownerDid)) {
    io.err("tab agent new: --owner-did must name the owner's ME ID number (DID), as their Tab app shows it");
    return 1;
  }
  const env = options.env ?? process.env;
  const network = chainConfig(flags.values["network"] ?? env["ME_CHAIN_ID"]?.trim() ?? "testnet");
  if (!network.ok) {
    io.err(`tab agent new: ${network.error.message}`);
    return 1;
  }
  const { chainId, key: networkName } = network.value.network;
  const named: Partial<Record<keyof TabContracts, string>> = {};
  for (const [kind, variable] of Object.entries(CONTRACT_VARIABLES) as [keyof TabContracts, string][]) {
    const text = ((kind === "book" ? flags.values["book"] : undefined) ?? env[variable])?.trim();
    if (text !== undefined && text !== "") named[kind] = text;
  }
  const book = resolveContracts(named, chainId).contracts.book;
  if (book === undefined) {
    io.err(`tab agent new: name the tab-book contract with --book or TAB_BOOK_ADDRESS${named.book === undefined ? "" : `, not ${named.book}`}; the consent is bound to it`);
    return 1;
  }
  const servicesText = flags.values["services"];
  const services = servicesText === undefined ? undefined : parseServices(servicesText);
  if (services !== undefined && !services.ok) {
    io.err(`tab agent new: ${services.error.message}`);
    return 1;
  }
  const directory = keyDirectory(env);
  const chosen = flags.values["out"] === undefined ? undefined : resolvePath(options.cwd ?? process.cwd(), flags.values["out"]);
  if (chosen === undefined) {
    const prepared = prepareKeyDirectory(directory);
    if (!prepared.ok) {
      io.err(`tab agent new: ${prepared.error.message}`);
      return 1;
    }
  }
  const pathFor = (address: string): string => chosen ?? keyFilePath(directory, networkName, address);
  const made = await createMnemonicFile(pathFor);
  if (!made.ok) {
    io.err(`tab agent new: ${made.error.message}`);
    return 1;
  }
  const out = pathFor(made.value.address);
  const exposed = commitWarning(out);
  if (exposed !== undefined) io.err(exposed);
  const consent = signAddAgentConsent({ chainId, book, ownerDid }, made.value);
  if (!consent.ok) {
    io.err(`tab agent new: ${consent.error.message}`);
    return 1;
  }
  const printed = {
    address: made.value.address,
    pubkey: Buffer.from(made.value.pubkey).toString("base64"),
    consent: Buffer.from(consent.value).toString("base64"),
    ownerDid,
    chainId,
    book,
    mnemonicFile: out,
    // The owner sets these when adding the agent (tab-book 0.6.0 on); the consent does not cover them.
    ...(services === undefined ? {} : { services: services.value }),
  };
  if (flags.booleans.has("json")) {
    io.out(JSON.stringify(printed, null, 2));
    return 0;
  }
  io.out(`address  ${printed.address}`);
  io.out(`pubkey   ${printed.pubkey}`);
  io.out(`consent  ${printed.consent}`);
  io.err("");
  io.err(`Give these three lines to the owner of ME ID ${ownerDid}: they add this agent in the Tab app on ${printed.chainId}.`);
  io.err(`The consent is for tab-book ${book}${named.book === undefined ? " (Tab's own)" : ""}.`);
  if (services !== undefined) {
    io.err(
      `Ask them to limit it to ${describeServices(services.value)} when they add it, or afterwards with: ${CLI_NAME} agent update ${printed.address} --services ${services.value.join(",")} (signed with their key; tab-book 0.6.0 on).`,
    );
  }
  io.err(`The mnemonic is in ${out} (mode 600). Back it up; it is never printed.`);
  io.err(`Then: TAB_AGENT_MNEMONIC_FILE=${out} ${CLI_NAME} connect, and ${CLI_NAME} doctor.`);
  return 0;
}

/**
 * `tab authorise <service_id> --denom <d> --max <amount> --expiry <date|duration>`
 * and `tab authorise --revoke <service_id> --denom <d>`, signed with the agent key.
 *
 * Before signing it reads and prints what bounds the authorisation: the
 * owner's cap on this agent, the person's credit limit and headroom, and the
 * authorisation in force. A maximum above the cap is refused here, since the
 * book could never honour it, and so is a service the owner's services list
 * leaves out (tab-book 0.6.0 on), with the owner's command that adds it.
 * `--dry-run` stops after printing.
 */
async function commandAuthorise(flags: Flags, options: CliOptions): Promise<number> {
  const io = options.io ?? processIo;
  const settings = await settingsFor(flags, options);
  const context = createChainContext({
    settings,
    ...(options.chain === undefined ? {} : { chain: options.chain }),
    ...(options.signingFor === undefined ? {} : { signingFor: options.signingFor }),
  });
  const revoking = flags.values["revoke"];
  const serviceId = revoking ?? flags.positional[1];
  if (serviceId === undefined) {
    io.err(`tab authorise: name the service, for example: ${CLI_NAME} authorise tab.explain --denom umec --max 10000000 --expiry 30d`);
    return 1;
  }
  const denom = flags.values["denom"] ?? settings.network.assets[0]?.denom ?? "umec";
  const json = flags.booleans.has("json");
  const say = (line: string): void => {
    if (!json) io.err(line);
  };
  const agent = await context.agent();
  if (!agent.ok || agent.value === undefined) {
    io.err(`tab authorise: ${agent.ok ? "no agent key is configured; set TAB_AGENT_MNEMONIC_FILE" : agent.error.message}`);
    return 1;
  }
  const chain = await context.chain();
  const book = await context.book();
  const registry = context.contract("registry");
  if (!chain.ok || !book.ok || !registry.ok) {
    io.err(`tab authorise: ${!chain.ok ? chain.error.message : !book.ok ? book.error.message : !registry.ok ? registry.error.message : ""}`);
    return 1;
  }
  const plan = await readAuthorisationBounds({ chain: chain.value, book: book.value, registry: registry.value }, agent.value, serviceId, denom);
  if (!plan.ok) {
    io.err(`tab authorise: ${plan.error.code}: ${plan.error.message}`);
    return 1;
  }
  const p = plan.value;
  say("");
  say(`Agent        ${p.agent} (ME ID ${p.did})`);
  say(`Service      ${p.serviceId} in ${p.denom}`);
  say(`Owner's cap  ${p.cap.max} (spent ${p.cap.spent})`);
  say(`Credit limit ${p.limit} (headroom ${p.headroom})`);
  say(
    p.existing === undefined
      ? "In force     no authorisation"
      : `In force     up to ${p.existing.max} (billed ${p.existing.spent}) until ${new Date(p.existing.expiry * 1000).toISOString()}`,
  );
  for (const note of p.notes) say(`Note         ${note}`);

  const signer = async () => {
    const built = await authoriseSigner(context);
    if (!built.ok) io.err(`tab authorise: ${built.error.code}: ${built.error.message}`);
    return built;
  };
  const report = (result: Record<string, unknown>): number => {
    if (json) io.out(JSON.stringify(result, (_key, value) => (typeof value === "bigint" ? value.toString(10) : value), 2));
    return 0;
  };
  const bounds = { cap: p.cap, limit: p.limit, headroom: p.headroom, existing: p.existing ?? null };

  if (revoking !== undefined) {
    if (p.existing === undefined) {
      io.err(`tab authorise: ${p.serviceId} is not authorised in ${p.denom}; nothing to revoke`);
      return 1;
    }
    const built = await signer();
    if (!built.ok) return 1;
    const sent = await sendRevokeAuthorisation(built.value, p.serviceId, p.denom);
    if (!sent.ok) {
      io.err(`tab authorise: ${sent.error.code}: ${sent.error.message}`);
      return 1;
    }
    say(`Revoked. ${p.serviceId} can no longer bill this agent in ${p.denom}. Transaction ${sent.value.hash}`);
    return report({ action: "revoked", serviceId: p.serviceId, denom: p.denom, txHash: sent.value.hash, ...bounds });
  }

  const maxText = flags.values["max"];
  if (maxText === undefined || !/^[0-9]{1,39}$/.test(maxText)) {
    io.err(`tab authorise: --max must be a whole number of base units; the owner's cap is ${p.cap.max}`);
    return 1;
  }
  const max = BigInt(maxText);
  const capped = checkAgainstCap(p, max);
  if (!capped.ok) {
    io.err(`tab authorise: ${capped.error.code}: ${capped.error.message}`);
    return 1;
  }
  const expiry = parseExpiry(flags.values["expiry"] ?? DEFAULT_AUTHORISE_EXPIRY, Math.floor((options.now?.() ?? Date.now()) / 1000));
  if (!expiry.ok) {
    io.err(`tab authorise: ${expiry.error.message}`);
    return 1;
  }
  say(`Authorise    up to ${max} until ${new Date(expiry.value * 1000).toISOString()}`);
  if (max > p.limit && p.limit > 0n) say(`Note         the maximum is above the person's credit limit; calls beyond the limit answer 402`);
  if (flags.booleans.has("dry-run")) {
    say("Dry run. Nothing was signed.");
    return report({ action: "dry_run", serviceId: p.serviceId, denom: p.denom, max, expiry: expiry.value, ...bounds });
  }
  const built = await signer();
  if (!built.ok) return 1;
  const sent = await sendAuthorise(built.value, p.serviceId, p.denom, max, expiry.value);
  if (!sent.ok) {
    io.err(`tab authorise: ${sent.error.code}: ${sent.error.message}`);
    return 1;
  }
  say(`Authorised. Transaction ${sent.value.hash}`);
  return report({ action: "authorised", serviceId: p.serviceId, denom: p.denom, max, expiry: expiry.value, txHash: sent.value.hash, ...bounds });
}

// ---------------------------------------------------------------- entry

/** Runs one invocation and answers a process exit code. Never throws. */
export async function runCli(argv: readonly string[], outer: CliOptions = {}): Promise<number> {
  const io = guarded(outer.io ?? processIo);
  const given: CliOptions = { ...outer, io };
  const parsed = parseFlags(argv);
  if (!parsed.ok) {
    io.err(`tab: ${parsed.error.message}`);
    return 1;
  }
  const flags = parsed.value;
  let options = given;
  const named = flags.values["network"];
  if (named !== undefined) {
    // Every command takes `--network`, and a name that is not one is refused: falling back to a default could act on the wrong chain.
    const network = chainConfig(named);
    if (!network.ok) {
      io.err(`tab: --network: ${network.error.message}`);
      return 1;
    }
    options = { ...given, env: { ...(given.env ?? process.env), ME_CHAIN_ID: network.value.network.chainId } };
  }
  const command = flags.positional[0];

  if (flags.booleans.has("version")) {
    io.out(TAB_MCP_SERVER_INFO.version);
    return 0;
  }
  if (command === undefined || flags.booleans.has("help") || command === "help") {
    errLines(io, HELP);
    return command === undefined || command === "help" || flags.booleans.has("help") ? 0 : 1;
  }

  try {
    switch (command) {
      case "mcp":
        return await commandMcp(flags, options);
      case "connect":
        return await commandConnect(flags, options);
      case "doctor":
        return await commandDoctor(flags, options);
      case "status":
        return await commandStatus(flags, options);
      case "settle":
        return await commandSettle(flags, options);
      case "key":
        return await commandKey(flags, options);
      case "agent":
        return await commandAgent(flags, options);
      case "authorise":
        return await commandAuthorise(flags, options);
      case "delegate":
        return await runDelegate(flags, await delegateOptions(flags, options));
      case "cover":
        return await runCover(flags, await delegateOptions(flags, options));
      case "round":
        return await runRound(flags, {
          ...(await delegateOptions(flags, options)),
          ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
          ...(options.treeFetch === undefined ? {} : { treeFetch: options.treeFetch }),
          ...(options.wait === undefined ? {} : { wait: options.wait }),
        });
      case "webhook":
        return await runWebhook(flags, await delegateOptions(flags, options));
      default:
        io.err(`tab: \`${command}\` is not a command. Run \`${CLI_NAME} help\` for the list.`);
        return 1;
    }
  } catch (error) {
    // The commands are written not to reach here. A bug that does should still
    // leave a message and an exit code rather than an unhandled rejection.
    io.err(`tab: ${command} failed unexpectedly: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
