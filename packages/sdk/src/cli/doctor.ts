/**
 * `tab doctor`: checks keys, network, contracts and the agent's registration.
 *
 * The point of the command is that a person who has just run `tab connect` can
 * find out whether it worked before they ask a model to spend anything. Every
 * check is a read: the agent key is loaded to derive its address and compare
 * its public key with the one its owner registered, but nothing is signed or
 * sent, and no key material is printed. Then the network (REST and RPC answer
 * the configured chain id), Tab's contracts (each answers its `config` query),
 * the agent on tab-book (registered, not revoked, not expired, its owner not
 * frozen, the services it authorised), its balance or fee grant for gas, and
 * every service endpoint in the directory.
 *
 * ## Four outcomes, not two
 *
 * A check answers `pass`, `warn`, `fail` or `skip`, and the distinction carries
 * weight. A missing indexer is a `warn`: the tools read the chain directly and
 * keep working, so it is not a broken installation. A REST endpoint that answers
 * the wrong chain id is a `fail`: every address in the configuration names a
 * contract on a different chain, and anything built on top of it would be wrong
 * rather than absent. `skip` is for a check whose input was
 * not configured, which is a statement about the configuration and not about the
 * deployment.
 */

import type { Logger } from "../logger.js";
import { silentLogger } from "../logger.js";
import { field, isRecord, path as jsonPath } from "../mcp/json.js";
import { createIndexerReadClient, type IndexerFetch } from "../mcp/indexer-client.js";
import { createChainContext, type McpChain } from "../mcp/chain-context.js";
import { createServiceDirectory, type DirectoryEntry } from "../mcp/directory.js";
import { authoriseFix } from "../mcp/authorise.js";
import { isNotFound, queryFeeAllowance, type MeChainClient, type TabBookContractTypes } from "@tabai/chain";
import type { TabMcpSettings } from "../mcp/settings.js";
import { readClientConfig, TAB_SERVER_KEY, assertNoSecret } from "./client-config.js";

export type CheckStatus = "pass" | "warn" | "fail" | "skip";

export interface DoctorCheck {
  /** Short and stable, so a script can grep for one. */
  readonly name: string;
  readonly status: CheckStatus;
  /** What was found, in one sentence. */
  readonly detail: string;
  /** What to do about it, when there is something to do. */
  readonly hint?: string;
}

export interface DoctorReport {
  readonly checks: readonly DoctorCheck[];
  /** True when nothing failed. Warnings do not make a report unhealthy. */
  readonly ok: boolean;
  readonly counts: Readonly<Record<CheckStatus, number>>;
}

export interface DoctorOptions {
  readonly settings: TabMcpSettings;
  readonly env?: NodeJS.ProcessEnv;
  /** The MCP client config to inspect, when the caller resolved one. */
  readonly clientConfigPath?: string;
  readonly fetchImpl?: IndexerFetch;
  /** A ready chain client; a test hands in a stand-in. Connected from settings when absent. */
  readonly chain?: McpChain;
  readonly logger?: Logger;
  /** How long any one network read may take. Defaults to 10 seconds. */
  readonly timeoutMs?: number;
}

const pass = (name: string, detail: string): DoctorCheck => ({ name, status: "pass", detail });
const warn = (name: string, detail: string, hint?: string): DoctorCheck => ({
  name,
  status: "warn",
  detail,
  ...(hint === undefined ? {} : { hint }),
});
const bad = (name: string, detail: string, hint?: string): DoctorCheck => ({
  name,
  status: "fail",
  detail,
  ...(hint === undefined ? {} : { hint }),
});
const skip = (name: string, detail: string, hint?: string): DoctorCheck => ({
  name,
  status: "skip",
  detail,
  ...(hint === undefined ? {} : { hint }),
});

const reason = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Runs every check and answers the whole report. Never throws, never signs. */
export async function runDoctor(options: DoctorOptions): Promise<DoctorReport> {
  const settings = options.settings;
  const logger = options.logger ?? silentLogger;
  const timeoutMs = options.timeoutMs ?? 10_000;
  const checks: DoctorCheck[] = [];

  // ---- the runtime
  const [major = 0, minor = 0] = process.versions.node.split(".").map((part) => Number.parseInt(part, 10));
  const nodeOk = major > 22 || (major === 22 && minor >= 11);
  checks.push(
    nodeOk
      ? pass("node", `Node ${process.versions.node}`)
      : bad("node", `Node ${process.versions.node}`, "the MCP server needs Node 22.11 or later (global fetch and WebSocket)"),
  );

  // ---- the agent key: loaded to compare, never printed and never used to sign
  const context = createChainContext({ settings, ...(options.chain === undefined ? {} : { chain: options.chain }) });
  const key = await context.key();
  if (!key.ok) checks.push(bad("agent-key", key.error.message, "TAB_AGENT_MNEMONIC_FILE must name a mode 600 file with the agent's own mnemonic"));
  else if (key.value === undefined) {
    checks.push(
      warn("agent-key", "no agent key is configured", "set TAB_AGENT_MNEMONIC_FILE; without it tab_call sends unsigned calls (refused by a Tab gateway) and tab_settle can only return the owner's link"),
    );
  } else checks.push(pass("agent-key", `loads, standard secp256k1, address ${key.value.address} (${settings.sources["agentKey"] ?? "unknown source"})`));
  const agent = await context.agent();
  const agentAddress = agent.ok ? agent.value : undefined;
  if (agentAddress === undefined) checks.push(warn("agent", "no Agent address is configured or derivable", "set TAB_AGENT_MNEMONIC_FILE or TAB_AGENT_ADDRESS"));

  // ---- ME Network, keyless
  checks.push(await chainCheck(settings, options.fetchImpl, timeoutMs));
  const chain = await context.chain();
  if (!chain.ok) checks.push(bad("rpc", chain.error.message, "check ME_RPC_URL"));
  else {
    const height = await chain.value.getHeight();
    checks.push(height.ok ? pass("rpc", `${settings.rpcUrl} answers ${settings.network.chainId} at height ${height.value}`) : bad("rpc", height.error.message));
  }

  // ---- Tab's contracts
  let contractsOk = chain.ok;
  for (const kind of ["book", "registry", "bond", "rounds"] as const) {
    // An agent needs the book and the registry; the other two only some commands.
    const needed = kind === "book" || kind === "registry";
    const address = context.contract(kind);
    if (!address.ok) {
      checks.push(needed ? bad(`tab-${kind}`, address.error.message) : warn(`tab-${kind}`, address.error.message));
      if (needed) contractsOk = false;
      continue;
    }
    if (!chain.ok) continue;
    const config = await chain.value.smartQuery<Record<string, unknown>>(address.value, { config: {} });
    if (config.ok) checks.push(pass(`tab-${kind}`, `${address.value} answers its config query, from ${settings.sources[kind] ?? "the settings"}`));
    else {
      checks.push(bad(`tab-${kind}`, `${address.value} did not answer as tab-${kind}: ${config.error.message}`, "check the address and the network"));
      if (kind !== "rounds") contractsOk = false;
    }
  }

  // ---- the agent on tab-book
  const listed = await createServiceDirectory({ configured: settings.services, source: settings.serviceDirectory }).entries();
  const entries: readonly DirectoryEntry[] = listed.ok ? [...listed.value.values()] : [];
  if (!listed.ok) checks.push(warn("service-directory", listed.error.message, "set TAB_SERVICE_DIRECTORY to a gateway's /services URL or a JSON file"));
  else if (entries.length === 0) checks.push(warn("service-directory", "no service endpoints are listed", "set TAB_SERVICE_DIRECTORY; the chain records no URL, so tab_call needs one"));
  else checks.push(pass("service-directory", `${entries.length} service endpoint(s) listed`));

  if (contractsOk && chain.ok && agentAddress !== undefined) {
    const book = await context.book();
    const info = book.ok ? await book.value.agent(agentAddress) : book;
    if (!info.ok) checks.push(bad("agent-registration", info.error.message));
    else if (info.value === null) {
      checks.push(bad("agent-registration", `${agentAddress} is not an agent on tab-book`, "the owner adds it in the Tab app with this address and its public key"));
    } else {
      const now = Math.floor(Date.now() / 1000);
      const problems: string[] = [];
      if (info.value.revoked) problems.push("revoked by its owner");
      if (info.value.expiry <= now) problems.push("past its expiry");
      if (key.ok && key.value !== undefined && Buffer.from(key.value.pubkey).toString("base64") !== info.value.pubkey) problems.push("registered with another public key");
      const bookAddress = context.contract("book");
      const owner = bookAddress.ok ? await chain.value.smartQuery<TabBookContractTypes.OwnerResponse>(bookAddress.value, { owner: { did: info.value.did } }) : undefined;
      if (owner?.ok === true && owner.value.owner.frozen) problems.push("its owner froze every agent");
      if (owner?.ok === true && owner.value.owner.main === agentAddress) problems.push("it is the owner's own main address");
      const ownerBy = bookAddress.ok ? await chain.value.smartQuery<unknown>(bookAddress.value, { owner_by_address: { address: agentAddress } }) : undefined;
      if (ownerBy?.ok === true) problems.push("this key is a registered owner's main key");
      if (ownerBy !== undefined && !ownerBy.ok && !isNotFound(ownerBy.error)) problems.push(`the owner check failed: ${ownerBy.error.message}`);
      checks.push(
        problems.length === 0
          ? pass("agent-registration", `${agentAddress} is an agent of ME ID ${info.value.did}, caps ${info.value.caps.map((cap) => `${cap.spent}/${cap.max_spend} ${cap.denom}`).join(", ") || "none"}`)
          : bad("agent-registration", `${agentAddress}: ${problems.join("; ")}`),
      );
      const auths = bookAddress.ok
        ? await chain.value.smartQuery<TabBookContractTypes.AuthorisationsResponse>(bookAddress.value, { authorisations: { agent: agentAddress, limit: 100 } })
        : undefined;
      if (auths !== undefined && !auths.ok) checks.push(warn("authorisations", `the authorisations could not be read: ${auths.error.message}`));
      if (auths?.ok === true) {
        // Every authorisation in force or lapsed, then every listed service without one.
        const denom = settings.network.assets[0]?.denom ?? "umec";
        const capOf = (d: string): string => info.value?.caps.find((cap) => cap.denom === d)?.max_spend ?? "<base units up to the owner's cap>";
        const lines = auths.value.authorisations.map(
          (auth) =>
            `${auth.service_id}: billed ${auth.spent} of ${auth.max} ${auth.denom}, ${auth.expiry > now ? `until ${new Date(auth.expiry * 1000).toISOString()}` : "EXPIRED"}${BigInt(auth.spent) >= BigInt(auth.max) ? " (used up)" : ""}`,
        );
        const live = new Set(auths.value.authorisations.filter((auth) => auth.expiry > now && BigInt(auth.spent) < BigInt(auth.max)).map((auth) => auth.service_id));
        const needed = [...new Set([...entries.map((entry) => entry.serviceId), ...auths.value.authorisations.map((auth) => auth.service_id)])].filter((id) => !live.has(id));
        const listing = lines.length === 0 ? "none" : lines.join("; ");
        checks.push(
          needed.length === 0
            ? pass("authorisations", listing)
            : warn(
                "authorisations",
                `${listing}; none usable for ${needed.join(", ")}`,
                `run, with this agent's key: ${needed.map((id) => authoriseFix(id, denom, capOf(denom))).join(" ; ")}`,
              ),
        );
      }
      // Gas: the agent pays its own fees unless its owner sponsors them.
      const balance = await chain.value.getBalance(agentAddress, settings.network.feeDenom);
      if (settings.feeGranter !== undefined) {
        const allowance = await queryFeeAllowance(chain.value as MeChainClient, settings.feeGranter, agentAddress);
        checks.push(
          allowance.ok && allowance.value !== null
            ? pass("gas", `${settings.feeGranter} sponsors this agent's fees`)
            : warn("gas", `no fee grant from ${settings.feeGranter} was found`, "the owner turns on gas sponsorship for this agent in the Tab app"),
        );
      } else if (balance.ok) {
        checks.push(
          balance.value >= settings.network.minFee * 5n
            ? pass("gas", `the agent holds ${balance.value} ${settings.network.feeDenom} for its own fees`)
            : warn("gas", `the agent holds ${balance.value} ${settings.network.feeDenom}`, "fund it, or set TAB_AGENT_FEE_GRANTER to an owner who sponsors its gas"),
        );
      }
    }
  }

  // ---- each listed service endpoint
  checks.push(...(await endpointChecks(entries, options.fetchImpl, timeoutMs)));
  checks.push(
    settings.appUrl === undefined
      ? warn("app-url", "NEXT_PUBLIC_APP_URL is not set", "tab_settle cannot hand the owner a settle link without it")
      : pass("app-url", `owner settle links open ${settings.appUrl}`),
  );

  // ---- the indexer read API, optional
  if (settings.indexerUrl !== undefined) {
    const indexer = createIndexerReadClient({ baseUrl: settings.indexerUrl, timeoutMs, logger, ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }) });
    const health = await indexer.health();
    checks.push(health.ok ? pass("indexer-api", `${indexer.baseUrl} is healthy`) : warn("indexer-api", `${indexer.baseUrl} did not answer: ${health.error.message}`));
  }

  // ---- the MCP client config
  checks.push(clientConfigCheck(options.clientConfigPath));

  const counts: Record<CheckStatus, number> = { pass: 0, warn: 0, fail: 0, skip: 0 };
  for (const check of checks) counts[check.status] += 1;
  return { checks, ok: counts.fail === 0, counts };
}

/**
 * `GET <rest>/cosmos/base/tendermint/v1beta1/node_info`, and the network it
 * names against the configured chain id.
 */
async function chainCheck(
  settings: TabMcpSettings,
  fetchImpl: IndexerFetch | undefined,
  timeoutMs: number,
): Promise<DoctorCheck> {
  const send = fetchImpl ?? (globalThis as { fetch?: IndexerFetch }).fetch;
  if (send === undefined) return skip("chain", "this host has no global fetch");
  const url = `${settings.restUrl.replace(/\/+$/, "")}/cosmos/base/tendermint/v1beta1/node_info`;
  const expected = settings.network.chainId;
  try {
    const signal = (globalThis as { AbortSignal?: { timeout?: (ms: number) => unknown } }).AbortSignal?.timeout?.(timeoutMs);
    const response = await withTimeout(
      send(url, { method: "GET", headers: { accept: "application/json" }, ...(signal === undefined ? {} : { signal }) }),
      timeoutMs,
      "node_info",
    );
    if (response.status < 200 || response.status >= 300) {
      return bad("chain", `${url} answered ${response.status}`, "check ME_REST_URL");
    }
    const body = await response.json();
    const network = jsonPath(body, "default_node_info", "network");
    const version = jsonPath(body, "application_version", "version");
    if (network !== expected) {
      return bad(
        "chain",
        `the REST endpoint answers chain id ${String(network)} and the configuration expects ${expected}`,
        "every contract address in the configuration names a contract on one chain; reading a different one would produce confident wrong answers",
      );
    }
    return pass("chain", `${expected}${typeof version === "string" ? ` running ${version}` : ""} at ${settings.restUrl}`);
  } catch (error) {
    return bad("chain", `${url} could not be read: ${reason(error)}`, "check ME_REST_URL and the network");
  }
}

/** A `GET /health` against each listed Service endpoint (Cloud Run intercepts `/healthz`). */
async function endpointChecks(
  services: readonly DirectoryEntry[],
  fetchImpl: IndexerFetch | undefined,
  timeoutMs: number,
): Promise<readonly DoctorCheck[]> {
  if (services.length === 0) return [];
  const send = fetchImpl ?? (globalThis as { fetch?: IndexerFetch }).fetch;
  if (send === undefined) return [skip("service-endpoints", "this host has no global fetch")];

  const signal = (globalThis as { AbortSignal?: { timeout?: (ms: number) => unknown } }).AbortSignal?.timeout?.(timeoutMs);
  const results = await Promise.all(
    services.map(async (entry) => {
      const url = `${entry.endpoint.replace(/\/+$/, "")}/health`;
      try {
        const response = await send(url, { method: "GET", ...(signal === undefined ? {} : { signal }) });
        return { entry, reachable: response.status >= 200 && response.status < 500, status: response.status };
      } catch (error) {
        return { entry, reachable: false, status: reason(error) };
      }
    }),
  );

  const unreachable = results.filter((result) => !result.reachable);
  if (unreachable.length === 0) {
    return [pass("service-endpoints", `${results.length} service endpoint(s) answered`)];
  }
  return [
    warn(
      "service-endpoints",
      `${unreachable.length} of ${results.length} service endpoint(s) did not answer: ${unreachable
        .map((result) => `${result.entry.serviceId} at ${result.entry.endpoint} (${String(result.status)})`)
        .join(", ")}`,
      "a service that is down is not a broken installation, but tab_call against it will fail",
    ),
  ];
}

/** Is the `tab` stanza in the client config, and is it free of credentials? */
function clientConfigCheck(path: string | undefined): DoctorCheck {
  if (path === undefined) {
    return skip("mcp-client-config", "no MCP client config was named", "run `tab connect`, or pass --config");
  }
  const read = readClientConfig(path);
  if (!read.ok) return bad("mcp-client-config", read.error.message);
  if (!read.value.existed) {
    return warn("mcp-client-config", `\`${path}\` does not exist yet`, "run `tab connect` to write it");
  }
  const servers = field(read.value.document, "mcpServers");
  const stanza = field(servers, TAB_SERVER_KEY);
  if (stanza === undefined) {
    return warn("mcp-client-config", `\`${path}\` has no \`${TAB_SERVER_KEY}\` server`, "run `tab connect`");
  }
  const secret = assertNoSecret(stanza, `the \`${TAB_SERVER_KEY}\` stanza in ${path}`);
  if (!secret.ok) return bad("mcp-client-config", secret.error.message);
  const command = isRecord(stanza) ? stanza["command"] : undefined;
  return pass("mcp-client-config", `\`${path}\` runs the tab server with \`${String(command)}\` and carries no credential`);
}

/** A promise with a deadline, so one slow endpoint does not hold the whole report. */
function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${label} did not answer within ${ms}ms`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error: unknown) => {
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      },
    );
  });
}
