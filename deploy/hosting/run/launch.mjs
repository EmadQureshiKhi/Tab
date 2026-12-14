#!/usr/bin/env node
/**
 * The container entry point for Tab's hosted back end.
 *
 *   node deploy/hosting/run/launch.mjs <gateway|indexer|keeper|ai|services> [--once]
 *
 * A hosted service must never crash-loop, but the gateway, the indexer and the
 * keeper exit with code 2 when the contracts they serve are not configured yet.
 * This entry point checks the names each one needs before starting it:
 *
 * - all present: it runs the service's own `main.js` (for the gateway, the
 *   paid services beside it on 127.0.0.1) and forwards SIGTERM and SIGINT;
 * - any missing, or the service exits with code 2 (its "configuration is
 *   wrong" exit), it serves a small stub on the service's port instead, which
 *   answers every request with 503 and a JSON body naming what is missing or
 *   the service's own last error line.
 *
 * With `--once` (the indexer's one-tick job) a missing configuration is
 * reported and the process exits 0, so a scheduled run is not a failure.
 *
 * Values are never printed: only variable names, and the service's own error
 * lines, which name variables and never echo them.
 */

import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");

/**
 * What each service needs. `required` is a list of alternatives: each inner
 * list is satisfied when any one of its names is set and not blank.
 */
export const APPS = {
  gateway: {
    service: "tab-gateway",
    portVariable: "GATEWAY_PORT",
    defaultPort: 44010,
    required: [["TAB_BOOK_ADDRESS"], ["TAB_REGISTRY_ADDRESS"], ["GATEWAY_OPERATOR_MNEMONIC", "GATEWAY_OPERATOR_MNEMONIC_FILE", "GATEWAY_OPERATOR_PRIVATE_KEY"]],
    processes: [
      // The services listen on loopback only; the gateway is their one way in.
      { name: "services", script: "apps/services/dist/main.js", env: { DEMO_SERVICES_HOST: "127.0.0.1" } },
      { name: "gateway", script: "apps/gateway/dist/main.js", env: {} },
    ],
  },
  indexer: {
    service: "tab-indexer",
    portVariable: "INDEXER_PORT",
    defaultPort: 44020,
    required: [
      ["DATABASE_URL"],
      ["INDEXER_START_HEIGHT"],
      ["TAB_BOOK_ADDRESS", "TAB_REGISTRY_ADDRESS", "TAB_BOND_ADDRESS", "TAB_ROUNDS_ADDRESS", "TAB_VAULT_ADDRESS"],
    ],
    processes: [{ name: "indexer", script: "apps/indexer/dist/main.js", env: {} }],
  },
  keeper: {
    service: "tab-keeper",
    portVariable: "KEEPER_PORT",
    defaultPort: 44030,
    required: [["TAB_BOOK_ADDRESS"], ["INDEXER_API_URL"]],
    processes: [{ name: "keeper", script: "apps/keeper/dist/main.js", env: {} }],
  },
  ai: {
    service: "tab-ai",
    portVariable: "AI_PORT",
    defaultPort: 44040,
    required: [],
    processes: [{ name: "ai", script: "apps/ai/dist/main.js", env: {} }],
  },
  services: {
    service: "tab-services",
    portVariable: undefined,
    defaultPort: 44011,
    required: [],
    processes: [{ name: "services", script: "apps/services/dist/main.js", env: {} }],
  },
};

/** The exit code every Tab service uses for "the configuration is wrong". */
export const CONFIG_EXIT_CODE = 2;
/** Cloud Run allows ten seconds between SIGTERM and SIGKILL. */
const STOP_GRACE_MS = 9_000;
/** How many of a service's last stderr lines a config_invalid stub shows. */
const KEPT_LINES = 5;

const isSet = (env, name) => typeof env[name] === "string" && env[name].trim() !== "";

/** The unmet requirements, each as the alternatives that would meet it. */
export function missingConfig(spec, env) {
  return spec.required.filter((alternatives) => !alternatives.some((name) => isSet(env, name))).map((alternatives) => alternatives.join(" or "));
}

/** The port the service listens on, which the stub must take in its place. */
export function listenPort(spec, env) {
  const raw = (spec.portVariable === undefined ? undefined : env[spec.portVariable]) ?? env.PORT;
  const port = Number(raw?.trim());
  return Number.isInteger(port) && port > 0 && port < 65_536 ? port : spec.defaultPort;
}

/** The body every stub request gets. */
export function stubBody(spec, state) {
  const base = { service: spec.service, status: state.status };
  if (state.status === "not_configured") {
    return { ...base, missing: state.missing, message: `${spec.service} is not configured yet: set ${state.missing.join("; ")}` };
  }
  return { ...base, lines: state.lines, message: `${spec.service} refused its configuration (exit ${CONFIG_EXIT_CODE}); see lines` };
}

/** A request handler for the stub. Pure: tests call it without a socket. */
export function stubHandler(spec, state) {
  const body = JSON.stringify(stubBody(spec, state));
  return (_request, response) => {
    response.writeHead(503, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
    response.end(body);
  };
}

function serveStub(spec, state, port) {
  const server = createServer(stubHandler(spec, state));
  server.listen(port, "0.0.0.0", () => {
    process.stderr.write(`${JSON.stringify({ event: state.status, service: spec.service, port, ...(state.missing ? { missing: state.missing } : {}) })}\n`);
  });
  const stop = () => server.close(() => process.exit(0));
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
}

/** Starts every process of `spec`; resolves with the first exit. */
function runAll(spec, env) {
  const children = [];
  const lines = [];
  let stopping = false;
  const exited = new Promise((resolve) => {
    for (const entry of spec.processes) {
      const child = spawn(process.execPath, [join(REPO, entry.script), ...process.argv.slice(3)], {
        cwd: REPO,
        env: { ...env, ...entry.env },
        stdio: ["ignore", "inherit", "pipe"],
      });
      child.stderr.on("data", (chunk) => {
        process.stderr.write(chunk);
        for (const line of String(chunk).split("\n")) {
          if (line.trim() === "") continue;
          lines.push(line.slice(0, 500));
          if (lines.length > KEPT_LINES) lines.shift();
        }
      });
      child.on("exit", (code, signal) => resolve({ name: entry.name, code: code ?? (signal === null ? 1 : 128), stopping }));
      children.push(child);
    }
  });
  const stopAll = (signal) => {
    stopping = true;
    for (const child of children) if (child.exitCode === null) child.kill(signal);
    setTimeout(() => {
      for (const child of children) if (child.exitCode === null) child.kill("SIGKILL");
    }, STOP_GRACE_MS).unref();
  };
  return { exited, stopAll, children, lines: () => [...lines] };
}

async function main(argv, env) {
  const name = argv[0];
  const spec = APPS[name];
  if (spec === undefined) {
    process.stderr.write(`usage: launch.mjs <${Object.keys(APPS).join("|")}> [--once]\n`);
    return 64;
  }
  const once = argv.includes("--once");
  const missing = missingConfig(spec, env);
  if (missing.length > 0) {
    if (once) {
      process.stderr.write(`${JSON.stringify({ event: "not_configured", service: spec.service, missing })}\n`);
      return 0;
    }
    serveStub(spec, { status: "not_configured", missing }, listenPort(spec, env));
    return undefined;
  }

  const run = runAll(spec, env);
  const forward = (signal) => run.stopAll(signal);
  process.once("SIGTERM", () => forward("SIGTERM"));
  process.once("SIGINT", () => forward("SIGINT"));
  const first = await run.exited;
  const allExited = () =>
    Promise.all(run.children.map((child) => (child.exitCode === null && child.signalCode === null ? new Promise((resolve) => child.once("exit", resolve)) : undefined)));
  if (first.stopping) {
    // A requested stop: wait for every child, then leave with the first one's code.
    await allExited();
    return first.code;
  }
  // One process ended on its own: stop the rest before the port is reused or the container leaves.
  run.stopAll("SIGTERM");
  await allExited();
  if (first.code === CONFIG_EXIT_CODE && !once) {
    serveStub(spec, { status: "config_invalid", lines: run.lines() }, listenPort(spec, env));
    return undefined;
  }
  process.stderr.write(`${JSON.stringify({ event: "exited", service: spec.service, process: first.name, code: first.code })}\n`);
  return first.code === 0 && spec.processes.length > 1 ? 1 : first.code;
}

if (process.argv[1] !== undefined && fileURLToPath(import.meta.url) === process.argv[1]) {
  const code = await main(process.argv.slice(2), process.env);
  if (code !== undefined) process.exitCode = code;
}
