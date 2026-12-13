#!/usr/bin/env node
/**
 * Provisions and deploys Tab's back end on Google Cloud, idempotently.
 *
 *   node deploy/hosting/gcp.mjs [step ...] [--tag <commit>] [--only <service>[,<service>]] [--allow-dirty]
 *
 * Steps, in order (all of them when none is named):
 *   keys      create the testnet operator and keeper key files under keys/ if missing (mode 600, never printed)
 *   secrets   one Secret Manager secret per key, token and password; versions only when the value changed
 *   sql       the Cloud SQL Postgres instance, one database per network, and the user's password from the secret
 *   bucket    the Cloud Storage bucket each gateway's prepay ledger lives in
 *   iam       one service account per service, each granted only its own secrets and resources
 *   build     the four images from `git archive HEAD` with Cloud Build (refuses a dirty tree)
 *   deploy    the Cloud Run services and each indexer's two jobs (migrate, rescan), wired from deploy/records:
 *             the testnet four, plus tab-ai-mainnet and tab-indexer-mainnet (from the mainnet records);
 *             with --only, just the named services and the named indexers' jobs
 *   migrate   apply each indexer's migrations with its migrate job
 *   schedule  the keeper ticks and the indexer ingests, every minute, paused until configured
 *   record    write deploy/hosting/gcp.json
 *
 * The mainnet writers (tab-gateway-mainnet, tab-keeper-mainnet) and everything
 * only they use (their mainnet key secrets, service accounts, ledger bucket and
 * keeper tick) are left out of every step until config.json sets
 * `mainnet.writers` to true; until then `--only` refuses them too.
 *
 * Every gcloud call runs with the `tab` configuration (CLOUDSDK_ACTIVE_CONFIG_NAME)
 * and `--project=tab-on-me`; the default configuration is never touched. No
 * secret value is printed or placed on a command line.
 */

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { configured } from "./lib/configured.mjs";
import {
  ALL_SERVICES,
  deployedServices,
  environments,
  HEALTH_PATHS,
  IMAGES,
  IMAGE_OF,
  jobDefinition,
  JOBS_OF,
  jobsOf,
  ledgerBucketOf,
  MAINNET_WRITERS,
  networkOf,
  runUrl,
  secretsFor,
  serviceAccountsFor,
  serviceDefinition,
  ticks,
  writerImageProblems,
  writersEnabled,
} from "./lib/plan.mjs";
import { indexerStartHeight, readRecords, startHeight } from "./lib/records.mjs";
import { gcloudFor, gitState, googleApi, HOSTING, keysDir, log, recordsDir, run } from "./lib/sh.mjs";

const STEPS = ["keys", "secrets", "sql", "bucket", "iam", "build", "deploy", "migrate", "schedule", "record"];
const config = JSON.parse(readFileSync(join(HOSTING, "config.json"), "utf8"));
const RECORD = join(HOSTING, "gcp.json");
const VERCEL_RECORD = join(HOSTING, "vercel-projects.json");
const { project, region } = config.gcp;
const gcloud = gcloudFor(config);
const SERVICES = deployedServices(config);
const writers = writersEnabled(config);
/** Every secret this run may touch: the mainnet key secrets only once the writers are enabled. */
const SECRETS = secretsFor(config);
const SERVICE_ACCOUNTS = serviceAccountsFor(config);

const readJson = (path) => (existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : undefined);
const saEmail = (name) => `${name}@${project}.iam.gserviceaccount.com`;

// ------------------------------------------------------------------ arguments

const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const option = (name) => {
  const index = argv.indexOf(name);
  return index >= 0 ? argv[index + 1] : undefined;
};
const VALUED = ["--tag", "--only"];
const named = argv.filter((arg, index) => STEPS.includes(arg) && !VALUED.includes(argv[index - 1]));
const unknown = argv.filter((arg, index) => !arg.startsWith("--") && !STEPS.includes(arg) && !VALUED.includes(argv[index - 1]));
if (unknown.length > 0) {
  log(`unknown step ${unknown.join(", ")}; steps are ${STEPS.join(", ")}`);
  process.exit(64);
}
/** `--only a,b`: deploy just these services (no job), leaving every other revision as it is. */
const only = option("--only")?.split(",").filter((name) => name !== "");
if (only !== undefined) {
  const strangers = only.filter((name) => !SERVICES.includes(name));
  if (only.length === 0 || strangers.length > 0) {
    const disabled = strangers.filter((name) => MAINNET_WRITERS.includes(name));
    log(
      `--only takes service names from ${SERVICES.join(", ")}${strangers.length > 0 ? `; unknown: ${strangers.join(", ")}` : ""}` +
        (disabled.length > 0 ? `; ${disabled.join(" and ")} deploy only once config.json sets mainnet.writers to true` : ""),
    );
    process.exit(64);
  }
}
const steps = named.length === 0 ? STEPS : STEPS.filter((step) => named.includes(step));
// --only narrows a deploy; it must never widen into a build, a schedule change or a migration of everything.
if (only !== undefined && (named.length === 0 || steps.some((step) => !["deploy", "record"].includes(step)))) {
  log("--only goes with the deploy step (and record) named explicitly, for example: deploy record --only tab-ai-mainnet");
  process.exit(64);
}

// ------------------------------------------------------------------ keys

async function ensureKeys() {
  const dir = keysDir();
  // The agent key is stored for a hosted agent; no hosted service reads it today.
  const { operatorMnemonic, keeperMnemonic, agentMnemonic } = config.gcp.secrets;
  for (const entry of [operatorMnemonic, keeperMnemonic, agentMnemonic]) {
    const file = join(dir, entry.keyFile);
    if (existsSync(file)) {
      log(`keys: ${entry.keyFile} exists (kept as is)`);
      continue;
    }
    // A fresh secp256k1 key at m/44'/118'/0'/0/0, from the deploy package's cosmjs.
    const { DirectSecp256k1HdWallet } = await import("@cosmjs/proto-signing");
    const wallet = await DirectSecp256k1HdWallet.generate(24, { prefix: "me" });
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    writeFileSync(file, `${wallet.mnemonic}\n`, { flag: "wx", mode: 0o600 });
    const [account] = await wallet.getAccounts();
    log(`keys: wrote ${entry.keyFile} (mode 600) for ${account.address}`);
  }
}

// ------------------------------------------------------------------ secrets

const secretExists = (name) => gcloud(["secrets", "describe", name, "--format=value(name)"], { allowFail: true }) !== null;

function latestValue(name) {
  return gcloud(["secrets", "versions", "access", "latest", `--secret=${name}`], { allowFail: true, label: `read ${name}` });
}

function ensureSecret(name) {
  if (secretExists(name)) return;
  gcloud(["secrets", "create", name, "--replication-policy=user-managed", `--locations=${region}`, "--labels=app=tab"]);
  log(`secrets: created ${name}`);
}

function addVersion(name, value) {
  gcloud(["secrets", "versions", "add", name, "--data-file=-"], { input: value, label: `add a version of ${name}` });
}

/** Creates every secret and its first version; returns the names that hold a version. */
function ensureSecrets() {
  const dir = keysDir();
  const present = new Set();
  for (const entry of Object.values(SECRETS)) {
    if (entry.keyFile !== undefined) {
      const file = join(dir, entry.keyFile);
      if (!existsSync(file)) {
        log(`secrets: ${entry.name} skipped, ${entry.keyFile} does not exist`);
        continue;
      }
      if ((statSync(file).mode & 0o077) !== 0) throw new Error(`${file} must be mode 600`);
      const value = readFileSync(file, "utf8").trim();
      ensureSecret(entry.name);
      if (latestValue(entry.name) !== value) {
        addVersion(entry.name, value);
        log(`secrets: ${entry.name} now holds ${entry.keyFile}`);
      } else {
        log(`secrets: ${entry.name} is current`);
      }
      present.add(entry.name);
    } else if (entry.generate !== undefined) {
      ensureSecret(entry.name);
      if (latestValue(entry.name) === null) {
        addVersion(entry.name, randomBytes(entry.generate).toString("base64url"));
        log(`secrets: ${entry.name} generated`);
      } else {
        log(`secrets: ${entry.name} is set`);
      }
      present.add(entry.name);
    } else if (entry.optional && secretExists(entry.name) && latestValue(entry.name) !== null) {
      present.add(entry.name);
      log(`secrets: ${entry.name} is set (optional)`);
    }
  }
  return present;
}

/** The configured secrets that hold an enabled version, found without reading any value. */
function secretsWithValues() {
  const present = new Set();
  for (const entry of Object.values(SECRETS)) {
    const versions = gcloud.json(["secrets", "versions", "list", entry.name, "--filter=state=ENABLED", "--limit=1"], { allowFail: true });
    if (Array.isArray(versions) && versions.length > 0) present.add(entry.name);
  }
  return present;
}

// ------------------------------------------------------------------ sql

async function ensureSql() {
  const sql = config.gcp.sql;
  const instance = gcloud.json(["sql", "instances", "describe", sql.instance], { allowFail: true });
  if (instance === null) {
    log(`sql: creating ${sql.instance} (${sql.tier}, ${sql.storageGb} GB ${sql.storageType}); this takes several minutes`);
    gcloud(
      [
        "sql",
        "instances",
        "create",
        sql.instance,
        `--database-version=${sql.version}`,
        `--edition=${sql.edition}`,
        `--tier=${sql.tier}`,
        `--region=${region}`,
        "--availability-type=zonal",
        `--storage-type=${sql.storageType}`,
        `--storage-size=${sql.storageGb}`,
        "--no-storage-auto-increase",
        // The indexer rebuilds every table from the chain, so backups would only cost.
        "--no-backup",
        "--deletion-protection",
        // A public address with no authorised networks: only the Cloud SQL connector (IAM) reaches it.
        "--assign-ip",
        "--ssl-mode=ENCRYPTED_ONLY",
        "--database-flags=max_connections=50",
      ],
      { passStderr: true },
    );
  } else {
    log(`sql: ${sql.instance} exists (${instance.settings?.tier}, ${instance.state})`);
  }
  const databases = gcloud.json(["sql", "databases", "list", `--instance=${sql.instance}`]) ?? [];
  // One database per network on the one instance: testnet's and mainnet's indexers never share tables.
  for (const name of [sql.database, config.mainnet.database]) {
    if (databases.some((db) => db.name === name)) continue;
    gcloud(["sql", "databases", "create", name, `--instance=${sql.instance}`]);
    log(`sql: created database ${name}`);
  }
  // The password travels in a request body, never on a command line.
  const password = latestValue(config.gcp.secrets.dbPassword.name);
  if (password === null) throw new Error(`run the secrets step first: ${config.gcp.secrets.dbPassword.name} has no value`);
  const base = `https://sqladmin.googleapis.com/v1/projects/${project}/instances/${sql.instance}/users`;
  const users = await googleApi(gcloud, "GET", base);
  const exists = (users.body?.items ?? []).some((user) => user.name === sql.user);
  const answer = exists
    ? await googleApi(gcloud, "PUT", `${base}?name=${encodeURIComponent(sql.user)}`, { name: sql.user, password })
    : await googleApi(gcloud, "POST", base, { name: sql.user, password });
  if (!answer.ok) throw new Error(`sql: setting the ${sql.user} user failed (${answer.status}): ${answer.body?.error?.message ?? ""}`);
  await waitForOperation(answer.body);
  log(`sql: user ${sql.user} ${exists ? "password matched to the secret" : "created"}`);
}

async function waitForOperation(operation) {
  if (operation?.name === undefined || operation.status === "DONE") return;
  gcloud(["sql", "operations", "wait", operation.name, "--timeout=600"], { allowFail: true });
}

// ------------------------------------------------------------------ bucket

/** The gateways this run provisions; each has its own ledger bucket. */
const gateways = () => ["tab-gateway", ...(writers ? ["tab-gateway-mainnet"] : [])];

function ensureBucket() {
  for (const gateway of gateways()) {
    const bucket = `gs://${ledgerBucketOf(gateway, config)}`;
    if (gcloud(["storage", "buckets", "describe", bucket, "--format=value(name)"], { allowFail: true }) !== null) {
      log(`bucket: ${bucket} exists`);
      continue;
    }
    gcloud(["storage", "buckets", "create", bucket, `--location=${region}`, "--uniform-bucket-level-access", "--public-access-prevention", "--default-storage-class=STANDARD"]);
    gcloud(["storage", "buckets", "update", bucket, "--update-labels=app=tab"]);
    log(`bucket: created ${bucket}`);
  }
}

// ------------------------------------------------------------------ iam

/** Which secrets each service account may read. */
function secretGrants(present) {
  const s = config.gcp.secrets;
  const grants = {
    "tab-gateway": [s.operatorMnemonic.name, s.demoServicesToken.name, s.anthropicApiKey.name],
    "tab-indexer": [s.dbPassword.name, s.indexerTickSecret.name],
    "tab-keeper": [s.keeperMnemonic.name, s.keeperSharedSecret.name],
    "tab-ai": [s.aiApiToken.name, s.anthropicApiKey.name],
  };
  if (writers) {
    const m = config.mainnet.secrets;
    // Each mainnet key is readable by its own mainnet service account only.
    grants["tab-gateway-mainnet"] = [m.operatorMnemonic.name, s.demoServicesToken.name, s.anthropicApiKey.name];
    grants["tab-keeper-mainnet"] = [m.keeperMnemonic.name, s.keeperSharedSecret.name];
  }
  for (const name of Object.keys(grants)) grants[name] = grants[name].filter((secret) => present.has(secret) || secretExists(secret));
  return grants;
}

function ensureIam(present) {
  const accounts = gcloud.json(["iam", "service-accounts", "list"]) ?? [];
  for (const name of SERVICE_ACCOUNTS) {
    if (accounts.some((account) => account.email === saEmail(name))) continue;
    gcloud(["iam", "service-accounts", "create", name, `--display-name=Tab ${name.replace(/^tab-/, "")}`]);
    log(`iam: created ${saEmail(name)}`);
  }
  for (const [account, secrets] of Object.entries(secretGrants(present))) {
    for (const secret of secrets) {
      gcloud(["secrets", "add-iam-policy-binding", secret, `--member=serviceAccount:${saEmail(account)}`, "--role=roles/secretmanager.secretAccessor", "--condition=None"]);
    }
    log(`iam: ${account} reads ${secrets.join(", ") || "no secret"}`);
  }
  // The indexer (service and jobs) reaches Cloud SQL through the connector.
  gcloud(["projects", "add-iam-policy-binding", project, `--member=serviceAccount:${saEmail("tab-indexer")}`, "--role=roles/cloudsql.client", "--condition=None"]);
  // Each gateway reads and writes its ledger, in its own bucket only.
  for (const gateway of gateways()) {
    gcloud(["storage", "buckets", "add-iam-policy-binding", `gs://${ledgerBucketOf(gateway, config)}`, `--member=serviceAccount:${saEmail(gateway)}`, "--role=roles/storage.objectUser"]);
  }
  log(`iam: tab-indexer is a Cloud SQL client; ${gateways().join(" and ")} each use their own ledger bucket`);
}

// ------------------------------------------------------------------ build

async function build() {
  const git = gitState();
  if (git.dirty && !flag("--allow-dirty")) throw new Error("build: tracked files differ from HEAD; commit first (the images are built from `git archive HEAD`)");
  const stage = mkdtempSync(join(tmpdir(), "tab-build-"));
  try {
    run("git", ["archive", "--format=tar", "-o", join(stage, "src.tar"), "HEAD"]);
    const source = join(stage, "src");
    mkdirSync(source);
    run("tar", ["-xf", join(stage, "src.tar"), "-C", source]);
    const id = gcloud(
      [
        "builds",
        "submit",
        source,
        `--config=${join(source, "deploy/hosting/cloudbuild.yaml")}`,
        `--substitutions=_REGISTRY=${config.gcp.registry},_TAG=${git.short}`,
        `--region=${region}`,
        "--async",
        "--format=value(id)",
      ],
      { label: "gcloud builds submit" },
    ).trim();
    log(`build: ${id} for ${git.short}; waiting`);
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 15_000));
      const status = gcloud(["builds", "describe", id, `--region=${region}`, "--format=value(status)"]).trim();
      if (status === "SUCCESS") break;
      if (!["QUEUED", "WORKING", "PENDING"].includes(status)) throw new Error(`build ${id} ended ${status}; gcloud builds log ${id} --region=${region}`);
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  const built = imagesAt(git.short);
  log(`build: pushed ${Object.keys(built.images).join(", ")} at ${git.short}`);
  return built;
}

/** The pushed images of one commit tag, pinned by digest. */
function imagesAt(tag) {
  const images = {};
  for (const image of IMAGES) {
    const digest = gcloud(["artifacts", "docker", "images", "describe", `${config.gcp.registry}/${image}:${tag}`, "--format=value(image_summary.digest)"]).trim();
    images[image] = `${config.gcp.registry}/${image}@${digest}`;
  }
  return { tag, images };
}

// ------------------------------------------------------------------ deploy

function projectNumber() {
  return gcloud(["projects", "describe", project, "--format=value(projectNumber)"]).trim();
}

export function urlsFor(number) {
  return Object.fromEntries(ALL_SERVICES.map((name) => [name, runUrl(name, number, region)]));
}

/** The wiring every definition is built from: the testnet records, and the mainnet ones for the -mainnet services. */
function wiring() {
  const { contracts, problems } = readRecords(recordsDir(), config.network);
  if (problems.length > 0) throw new Error(`the deploy records disagree:\n${problems.join("\n")}`);
  const mainnet = readRecords(recordsDir(), config.mainnet.network);
  if (mainnet.problems.length > 0) throw new Error(`the mainnet deploy records disagree:\n${mainnet.problems.join("\n")}`);
  const appUrl = readJson(VERCEL_RECORD)?.app?.url;
  return {
    contracts,
    mainnetContracts: mainnet.contracts,
    startHeight: startHeight(contracts),
    mainnetStartHeight: indexerStartHeight(recordsDir(), config.mainnet.network, mainnet.contracts),
    appUrl,
  };
}

function deploy(built, present) {
  const names = only ?? SERVICES;
  // A mainnet writer signs on mainnet: never from images that predate its fee budget.
  if (names.some((name) => MAINNET_WRITERS.includes(name))) {
    const problems = writerImageProblems(built.tag, (path) => run("git", ["cat-file", "-e", `${built.tag}:${path}`], { allowFail: true }) !== null);
    if (problems.length > 0) throw new Error(problems.join("\n"));
  }
  const urls = urlsFor(projectNumber());
  const w = wiring();
  const env = environments({ config, urls, ...w, optionalSecrets: present });
  const stage = mkdtempSync(join(tmpdir(), "tab-run-"));
  try {
    for (const name of names) {
      const file = join(stage, `${name}.json`);
      writeFileSync(file, JSON.stringify(serviceDefinition({ name, config, image: built.images[IMAGE_OF[name]], env: env[name], revisionTag: built.tag })));
      gcloud(["run", "services", "replace", file, `--region=${region}`], { label: `deploy ${name}` });
      gcloud(["run", "services", "add-iam-policy-binding", name, `--region=${region}`, "--member=allUsers", "--role=roles/run.invoker"]);
      log(`deploy: ${name} at ${urls[name]}`);
    }
    for (const name of only === undefined ? jobsOf(SERVICES) : jobsOf(only)) {
      const file = join(stage, `${name}.json`);
      writeFileSync(file, JSON.stringify(jobDefinition({ name, config, image: built.images[IMAGE_OF[name]], env: env[name], revisionTag: built.tag })));
      gcloud(["run", "jobs", "replace", file, `--region=${region}`], { label: `deploy ${name}` });
      log(`deploy: job ${name}`);
    }
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
  return { urls, env, ...w };
}

function migrate() {
  for (const [indexer, jobs] of Object.entries(JOBS_OF)) {
    const job = jobs.find((name) => name.endsWith("-migrate"));
    gcloud(["run", "jobs", "execute", job, `--region=${region}`, "--wait"], { label: `run ${job}`, passStderr: true });
    log(`migrate: ${indexer}'s schema is current`);
  }
}

// ------------------------------------------------------------------ schedule

async function upsertSchedule(body, active) {
  const base = `https://cloudscheduler.googleapis.com/v1/projects/${project}/locations/${region}/jobs`;
  const id = body.name.split("/").pop();
  const existing = await googleApi(gcloud, "GET", `${base}/${id}`);
  const answer =
    existing.status === 404
      ? await googleApi(gcloud, "POST", base, body)
      : await googleApi(gcloud, "PATCH", `${base}/${id}?updateMask=schedule,timeZone,httpTarget,attemptDeadline,retryConfig,description`, body);
  if (!answer.ok) throw new Error(`schedule: ${id} failed (${answer.status}): ${answer.body?.error?.message ?? ""}`);
  const state = answer.body.state;
  if (active && state !== "ENABLED") await googleApi(gcloud, "POST", `${base}/${id}:resume`, {});
  if (!active && state === "ENABLED") await googleApi(gcloud, "POST", `${base}/${id}:pause`, {});
  log(`schedule: ${id} ${active ? "running" : "paused until configured"}`);
}

/**
 * The keeper and the indexer each tick on a POST every minute. Both services
 * are public (their reads are), so each tick carries its service's shared
 * secret in a header; Cloud Scheduler stores that header with the job.
 */
async function schedule(state) {
  const ready = configured(state.env);
  const prefix = `projects/${project}/locations/${region}/jobs`;
  for (const tick of ticks(config)) {
    const value = latestValue(tick.secret);
    if (value === null) throw new Error(`run the secrets step first: ${tick.secret} has no value`);
    await upsertSchedule(
      {
        name: `${prefix}/${tick.job.name}`,
        description: `One ${tick.service} tick (POST /tick) every minute`,
        schedule: tick.job.cron,
        timeZone: "Etc/UTC",
        attemptDeadline: tick.deadline,
        retryConfig: { retryCount: 0 },
        httpTarget: { uri: `${state.urls[tick.service]}/tick`, httpMethod: "POST", headers: { [tick.header]: value } },
      },
      ready[tick.service].ok,
    );
  }
}

// ------------------------------------------------------------------ record

function record(built, state, present) {
  const ready = configured(state.env);
  const sql = config.gcp.sql;
  const health = HEALTH_PATHS;
  const out = {
    project,
    region,
    commit: built.tag,
    updatedAt: new Date().toISOString(),
    images: built.images,
    services: Object.fromEntries(
      SERVICES.map((name) => [
        name,
        { url: state.urls[name], health: `${state.urls[name]}${health[name]}`, network: networkOf(name, config), configured: ready[name].ok, missing: ready[name].missing },
      ]),
    ),
    jobs: jobsOf(SERVICES),
    scheduler: Object.fromEntries(ticks(config).map(({ job, service }) => [job.name, { target: `${state.urls[service]}/tick`, cron: job.cron, active: ready[service].ok }])),
    contracts: Object.fromEntries(Object.entries(state.contracts).map(([kind, entry]) => [kind, entry.address])),
    mainnetContracts: Object.fromEntries(Object.entries(state.mainnetContracts).map(([kind, entry]) => [kind, entry.address])),
    indexerStartHeight: state.startHeight ?? null,
    mainnetIndexerStartHeight: state.mainnetStartHeight ?? null,
    mainnetWriters: writers,
    appUrl: state.appUrl ?? null,
    sql: {
      instance: sql.instance,
      connectionName: `${project}:${region}:${sql.instance}`,
      version: sql.version,
      tier: sql.tier,
      storage: `${sql.storageGb} GB ${sql.storageType}`,
      database: sql.database,
      mainnetDatabase: config.mainnet.database,
      user: sql.user,
    },
    ledgerBucket: config.gcp.ledgerBucket,
    ...(writers ? { mainnetLedgerBucket: config.mainnet.ledgerBucket } : {}),
    serviceAccounts: SERVICE_ACCOUNTS.map(saEmail),
    // Names only, and only the secrets that hold a value.
    secrets: Object.values(SECRETS)
      .map((entry) => entry.name)
      .filter((name) => present.has(name)),
  };
  writeFileSync(RECORD, `${JSON.stringify(out, null, 2)}\n`);
  log(`record: wrote ${RECORD}`);
}

// ------------------------------------------------------------------ main

async function main() {
  log(`gcp: project ${project}, region ${region}, steps ${steps.join(" ")}`);
  if (steps.includes("keys")) await ensureKeys();
  let present = steps.includes("secrets") ? ensureSecrets() : undefined;
  if (steps.includes("sql")) await ensureSql();
  if (steps.includes("bucket")) ensureBucket();
  present ??= secretsWithValues();
  if (steps.includes("iam")) ensureIam(present);
  const previous = readJson(RECORD);
  let built = previous === undefined ? undefined : { tag: previous.commit, images: previous.images };
  if (steps.includes("build")) built = await build();
  const tag = option("--tag");
  if (tag !== undefined) built = imagesAt(tag);
  const needsState = steps.some((step) => ["deploy", "schedule", "record"].includes(step));
  if (!needsState) return;
  if (built === undefined) throw new Error("no images yet: run the build step (or pass --tag)");
  let state;
  if (steps.includes("deploy")) {
    state = deploy(built, present);
  } else {
    const urls = urlsFor(projectNumber());
    const w = wiring();
    state = { urls, ...w, env: environments({ config, urls, ...w, optionalSecrets: present }) };
  }
  if (steps.includes("migrate")) migrate();
  if (steps.includes("schedule")) await schedule(state);
  if (steps.includes("record")) record(built, state, present);
}

await main().catch((error) => {
  log(`gcp: ${error.message}`);
  process.exitCode = 1;
});
