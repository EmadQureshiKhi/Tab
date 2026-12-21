#!/usr/bin/env node
/**
 * Creates (once) and deploys the web app and the docs as their own Vercel
 * projects, with their environment, idempotently.
 *
 *   node deploy/hosting/vercel.mjs [projects] [env] [deploy] [record] [--allow-dirty]
 *
 *   projects  create tab-on-me-app (root apps/app) and tab-on-me-docs (root apps/docs) if missing
 *   env       upsert every variable: URLs, each network's AI service and indexer (and gateway once hosted), the one AI token, the contract addresses
 *   deploy    a production deployment of each from `git archive HEAD`
 *   record    write deploy/hosting/vercel-projects.json
 *
 * Only the two projects named in config.json are ever read or changed, by name
 * and then by id; the CLI is never linked interactively. The AI token goes
 * from Secret Manager to Vercel in a request body, never on a command line.
 * Build settings live in apps/app/vercel.json and apps/docs/vercel.json.
 */

import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { AI_SERVICE_OF, ALL_SERVICES, GATEWAY_SERVICE_OF, INDEXER_SERVICE_OF, runUrl, writersEnabled } from "./lib/plan.mjs";
import { readRecords } from "./lib/records.mjs";
import { gcloudFor, gitState, HOSTING, log, recordsDir, run } from "./lib/sh.mjs";

const STEPS = ["projects", "env", "deploy", "record"];
const config = JSON.parse(readFileSync(join(HOSTING, "config.json"), "utf8"));
const RECORD = join(HOSTING, "vercel-projects.json");
const APPS = ["app", "docs"];

const argv = process.argv.slice(2);
const named = argv.filter((arg) => STEPS.includes(arg));
const unknown = argv.filter((arg) => !arg.startsWith("--") && !STEPS.includes(arg));
if (unknown.length > 0) {
  log(`unknown step ${unknown.join(", ")}; steps are ${STEPS.join(", ")}`);
  process.exit(64);
}
const steps = named.length === 0 ? STEPS : STEPS.filter((step) => named.includes(step));

/** One Vercel REST call through the logged-in CLI; the body travels on stdin. */
function api(method, path, body, { allowFail = false } = {}) {
  const args = ["api", path, "-X", method, "--raw"];
  if (body !== undefined) args.push("--input", "-");
  const out = run("vercel", args, { input: body === undefined ? undefined : JSON.stringify(body), allowFail, label: `vercel api ${method} ${path.split("?")[0]}` });
  return out === null ? null : JSON.parse(out || "null");
}

const readJson = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined);

// ------------------------------------------------------------------ projects

function project(app) {
  return api("GET", `/v9/projects/${config.vercel[app].project}`, undefined, { allowFail: true });
}

function ensureProjects() {
  const out = {};
  for (const app of APPS) {
    const { project: name, rootDirectory } = config.vercel[app];
    let found = project(app);
    if (found === null || found.id === undefined) {
      found = api("POST", "/v11/projects", { name, framework: "nextjs", rootDirectory });
      log(`projects: created ${name} (${found.id})`);
    } else {
      log(`projects: ${name} exists (${found.id})`);
    }
    if (found.rootDirectory !== rootDirectory || found.nodeVersion !== config.vercel.nodeVersion || found.framework !== "nextjs") {
      found = api("PATCH", `/v9/projects/${found.id}`, { rootDirectory, nodeVersion: config.vercel.nodeVersion, framework: "nextjs" });
      log(`projects: ${name} set to root ${rootDirectory}, Node ${config.vercel.nodeVersion}`);
    }
    out[app] = found;
  }
  return out;
}

// ------------------------------------------------------------------ env

/** The public address: the project's own domain when config.json names one, else its .vercel.app alias. */
const productionUrl = (app) =>
  config.vercel[app].domain !== undefined ? `https://${config.vercel[app].domain}` : readJson(RECORD)?.[app]?.url ?? `https://${config.vercel[app].project}.vercel.app`;

const CONTRACT_ENV = { probe: "TAB_PROBE", "tab-book": "TAB_BOOK", "tab-registry": "TAB_REGISTRY", "tab-bond": "TAB_BOND", "tab-rounds": "TAB_ROUNDS", "tab-vault": "TAB_VAULT" };

/**
 * The variables of each project, without the AI token. `aiUrls`,
 * `gatewayUrls` and `indexerUrls` hold each network's service by network name
 * (`{ testnet, mainnet }`): the app's server picks the one of the network a
 * request is for. A network without one (no mainnet gateway until the mainnet
 * writers are enabled) gets no variable.
 */
export function variables({ appUrl, docsUrl, aiUrls, gatewayUrls = {}, indexerUrls = {}, contracts, network }) {
  const addresses = Object.entries(CONTRACT_ENV)
    .filter(([kind]) => contracts[kind] !== undefined)
    .map(([kind, part]) => [`NEXT_PUBLIC_${part}_${network.toUpperCase()}`, contracts[kind].address]);
  const each = (urls, name, suffix = "") => Object.entries(urls).filter(([, url]) => url !== undefined).map(([key, url]) => [`${name}_${key.toUpperCase()}`, `${url}${suffix}`]);
  return {
    app: [
      ["ME_CHAIN_ID", config.chainId],
      ["NEXT_PUBLIC_APP_URL", appUrl],
      ["NEXT_PUBLIC_DOCS_URL", docsUrl],
      ...each(aiUrls, "NEXT_PUBLIC_AI_URL"),
      ...each(gatewayUrls, "NEXT_PUBLIC_SERVICE_DIRECTORY", "/services"),
      // The app's /api/indexer/<network> route forwards its allowlisted reads here; unset, the app reads the node.
      ...each(indexerUrls, "NEXT_PUBLIC_INDEXER_URL"),
      ...addresses,
    ],
    docs: [["NEXT_PUBLIC_APP_URL", appUrl], ["NEXT_PUBLIC_DOCS_URL", docsUrl]],
  };
}

/** Each network's AI service, gateway and indexer for the app; the mainnet gateway only once the writers are enabled. */
export function serviceUrls(urls, cfg) {
  const of = (map) => Object.fromEntries(Object.entries(map).map(([name, service]) => [name, urls[service]]));
  const gatewayUrls = of(GATEWAY_SERVICE_OF);
  if (!writersEnabled(cfg)) delete gatewayUrls.mainnet;
  return { aiUrls: of(AI_SERVICE_OF), gatewayUrls, indexerUrls: of(INDEXER_SERVICE_OF) };
}

function setEnv(projects) {
  const gcloud = gcloudFor(config);
  const number = gcloud(["projects", "describe", config.gcp.project, "--format=value(projectNumber)"]).trim();
  const urls = Object.fromEntries(ALL_SERVICES.map((name) => [name, runUrl(name, number, config.gcp.region)]));
  const { contracts, problems } = readRecords(recordsDir(), config.network);
  if (problems.length > 0) throw new Error(`the deploy records disagree:\n${problems.join("\n")}`);
  const vars = variables({ appUrl: productionUrl("app"), docsUrl: productionUrl("docs"), ...serviceUrls(urls, config), contracts, network: config.network });
  const targets = ["production", "preview"];
  for (const app of APPS) {
    const body = vars[app].map(([key, value]) => ({ key, value, type: "plain", target: targets }));
    if (app === "app") {
      const token = gcloud(["secrets", "versions", "access", "latest", `--secret=${config.gcp.secrets.aiApiToken.name}`], { label: "read the AI token" });
      body.push({ key: "AI_API_TOKEN", value: token, type: "sensitive", target: targets });
    }
    // One variable per request: the CLI's `api --input` sends an object body only. The answer is never printed.
    for (const entry of body) api("POST", `/v10/projects/${projects[app].id}/env?upsert=true`, entry);
    log(`env: ${config.vercel[app].project} has ${body.map((entry) => entry.key).join(", ")}`);
  }
}

// ------------------------------------------------------------------ deploy

function deploy(projects) {
  const git = gitState();
  if (git.dirty && !argv.includes("--allow-dirty")) throw new Error("deploy: tracked files differ from HEAD; commit first (deployments upload `git archive HEAD`)");
  const stage = mkdtempSync(join(tmpdir(), "tab-vercel-"));
  const out = {};
  try {
    run("git", ["archive", "--format=tar", "-o", join(stage, "src.tar"), "HEAD"]);
    const source = join(stage, "src");
    mkdirSync(source);
    run("tar", ["-xf", join(stage, "src.tar"), "-C", source]);
    for (const app of APPS) {
      log(`deploy: ${config.vercel[app].project} from ${git.short}; building on Vercel`);
      run("vercel", ["deploy", "--prod", "--yes", "--meta", `commit=${git.short}`], {
        cwd: source,
        env: { VERCEL_ORG_ID: projects[app].accountId, VERCEL_PROJECT_ID: projects[app].id },
        label: `vercel deploy ${config.vercel[app].project}`,
      });
      // The CLI's output differs between a terminal and an agent; the API names the deployment either way.
      const latest = api("GET", `/v6/deployments?projectId=${projects[app].id}&target=production&limit=1`).deployments?.[0];
      if (latest?.state !== "READY" || latest.meta?.commit !== git.short) throw new Error(`deploy: ${config.vercel[app].project}'s latest production deployment is not this one (${latest?.state ?? "none"})`);
      out[app] = { deployment: `https://${latest.url}`, commit: git.short };
      log(`deploy: ${config.vercel[app].project} at ${out[app].deployment}`);
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  return out;
}

// ------------------------------------------------------------------ record

function record(projects, deployed) {
  const previous = readJson(RECORD) ?? {};
  const out = { updatedAt: new Date().toISOString() };
  for (const app of APPS) {
    const fresh = api("GET", `/v9/projects/${projects[app].id}`);
    const aliases = fresh.targets?.production?.alias ?? [];
    const preferred = `${config.vercel[app].project}.vercel.app`;
    const vercelHost = aliases.includes(preferred) ? preferred : aliases.find((alias) => alias.endsWith(".vercel.app")) ?? previous[app]?.vercelUrl?.replace(/^https:\/\//, "");
    // The project's own domain, once it serves production, is its public address.
    const domain = config.vercel[app].domain;
    const host = domain !== undefined && aliases.includes(domain) ? domain : vercelHost;
    out[app] = {
      project: config.vercel[app].project,
      id: projects[app].id,
      rootDirectory: config.vercel[app].rootDirectory,
      url: host === undefined ? null : `https://${host}`,
      vercelUrl: vercelHost === undefined ? null : `https://${vercelHost}`,
      deployment: deployed?.[app]?.deployment ?? previous[app]?.deployment ?? null,
      commit: deployed?.[app]?.commit ?? previous[app]?.commit ?? null,
      protection: fresh.ssoProtection?.deploymentType ?? "none",
    };
  }
  writeFileSync(RECORD, `${JSON.stringify(out, null, 2)}\n`);
  log(`record: wrote ${RECORD}`);
  return out;
}

async function main() {
  const expected = Object.fromEntries(APPS.map((app) => [app, productionUrl(app)]));
  const projects = steps.includes("projects") ? ensureProjects() : Object.fromEntries(APPS.map((app) => [app, project(app)]));
  for (const app of APPS) if (projects[app]?.id === undefined) throw new Error(`${config.vercel[app].project} does not exist yet: run the projects step`);
  if (steps.includes("env")) setEnv(projects);
  const deployed = steps.includes("deploy") ? deploy(projects) : undefined;
  if (steps.includes("record")) {
    const written = record(projects, deployed);
    for (const app of APPS) {
      if (written[app].url !== expected[app]) log(`record: ${app} is served at ${written[app].url}; run env and deploy again so its URLs match`);
    }
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  await main().catch((error) => {
    log(`vercel: ${error.message}`);
    process.exitCode = 1;
  });
}
