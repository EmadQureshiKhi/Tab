import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { configured } from "../lib/configured.mjs";
import {
  AI_SERVICE_OF,
  ALL_SERVICES,
  deployedServices,
  environments,
  HEALTH_PATHS,
  IMAGE_OF,
  INDEXER_SERVICE_OF,
  jobDefinition,
  JOBS,
  jobsOf,
  MAINNET_FEE_BUDGET_UMEC,
  MAINNET_WRITERS,
  networkOf,
  rescanExecution,
  runUrl,
  secretsFor,
  serviceAccountsFor,
  serviceDefinition,
  SERVICES,
  ticks,
  WRITER_IMAGE_NEEDS,
  writerImageProblems,
} from "../lib/plan.mjs";
import { rescanRequest, rescanTarget } from "../rescan.mjs";

const live = JSON.parse(readFileSync(new URL("../config.json", import.meta.url), "utf8"));
/** The configuration with the mainnet writers disabled. */
const config = { ...live, mainnet: { ...live.mainnet, writers: false } };
const urls = Object.fromEntries(ALL_SERVICES.map((name) => [name, runUrl(name, "123", "asia-southeast1")]));
/** The same configuration with the mainnet writers enabled. */
const withWriters = { ...config, mainnet: { ...config.mainnet, writers: true } };

test("config.json says whether the mainnet writers are enabled", () => {
  assert.equal(typeof live.mainnet.writers, "boolean");
});
const M = "me1gfpyysjzgfpyysjzgfpyysjzgfpyysjzgfpyysjzgfpyysjzgfpqslvu0q";
const mainnetDeployed = {
  "tab-registry": { address: M, height: 20 },
  "tab-bond": { address: M, height: 20 },
  "tab-book": { address: M, height: 20 },
  "tab-rounds": { address: M, height: 20 },
};
const A = "me1yg603fzc5cfhw5qhudzfzqddlux6qx2eckmvfjr80fkzn8t2cjcssjep5z";
const deployed = {
  "tab-registry": { address: A, height: 10 },
  "tab-bond": { address: A, height: 10 },
  "tab-book": { address: A, height: 10 },
  "tab-rounds": { address: A, height: 10 },
};

const names = (env) => env.map((entry) => entry.name);
const value = (env, name) => env.find((entry) => entry.name === name);

test("Cloud Run URLs follow the project number form", () => {
  assert.equal(urls["tab-keeper"], "https://tab-keeper-123.asia-southeast1.run.app");
});

test("before the contracts exist, only the AI service is configured", () => {
  const env = environments({ config, urls, contracts: {}, startHeight: undefined, optionalSecrets: new Set(), appUrl: undefined });
  const ready = configured(env);
  assert.equal(ready["tab-ai"].ok, true);
  assert.deepEqual(ready["tab-gateway"].missing, ["TAB_BOOK_ADDRESS", "TAB_REGISTRY_ADDRESS"]);
  assert.deepEqual(ready["tab-keeper"].missing, ["TAB_BOOK_ADDRESS"]);
  assert.equal(ready["tab-indexer"].ok, false);
});

test("once the records name every contract, every service is configured", () => {
  const env = environments({ config, urls, contracts: deployed, mainnetContracts: mainnetDeployed, startHeight: 10, mainnetStartHeight: 15, optionalSecrets: new Set(), appUrl: "https://app.example" });
  for (const [service, state] of Object.entries(configured(env))) assert.equal(state.ok, true, `${service}: ${state.missing.join(", ")}`);
  assert.equal(value(env["tab-indexer"], "INDEXER_START_HEIGHT").value, "10");
  assert.equal(value(env["tab-ai"], "AI_ALLOWED_ORIGIN").value, "https://app.example");
  assert.equal(value(env["tab-keeper"], "INDEXER_API_URL").value, urls["tab-indexer"]);
  assert.equal(value(env["tab-gateway"], "GATEWAY_PUBLIC_URL").value, urls["tab-gateway"]);
  assert.equal(value(env["tab-gateway"], "GATEWAY_TRUST_PROXY").value, "1", "or every caller shares one allowance: Google's front end is the peer of all of them");
  // The services beside the gateway explain calls to every recorded Tab contract.
  assert.equal(value(env["tab-gateway"], "TAB_BOND_ADDRESS").value, value(env["tab-ai"], "TAB_BOND_ADDRESS").value);
  assert.equal(value(env["tab-gateway"], "TAB_ROUNDS_ADDRESS").value, value(env["tab-ai"], "TAB_ROUNDS_ADDRESS").value);
});

test("every secret is a Secret Manager reference, and each service sees only its own", () => {
  const env = environments({ config, urls, contracts: deployed, startHeight: 10, optionalSecrets: new Set(["tab-anthropic-api-key"]), appUrl: undefined });
  const secretsOf = (service) => env[service].filter((entry) => entry.valueFrom !== undefined).map((entry) => entry.valueFrom.secretKeyRef.name);
  assert.deepEqual(secretsOf("tab-gateway"), ["tab-gateway-operator-mnemonic", "tab-demo-services-token", "tab-anthropic-api-key"]);
  assert.deepEqual(secretsOf("tab-indexer"), ["tab-db-password", "tab-indexer-tick-secret"]);
  assert.deepEqual(secretsOf("tab-keeper"), ["tab-keeper-mnemonic", "tab-keeper-shared-secret"]);
  assert.deepEqual(secretsOf("tab-ai"), ["tab-ai-api-token", "tab-anthropic-api-key"]);
  // The app holds one AI token, so both AI services read the same secrets.
  assert.deepEqual(secretsOf("tab-ai-mainnet"), ["tab-ai-api-token", "tab-anthropic-api-key"]);
  for (const service of SERVICES) {
    for (const entry of env[service]) {
      if (/MNEMONIC|TOKEN|SECRET|PASSWORD|API_KEY/.test(entry.name)) assert.notEqual(entry.valueFrom, undefined, `${service} ${entry.name} must be a reference`);
    }
  }
});

test("the gateway is one instance with CPU outside requests and a durable ledger; the rest scale to zero billed per request", () => {
  const env = environments({ config, urls, contracts: {}, startHeight: undefined, optionalSecrets: new Set(), appUrl: undefined });
  const gateway = serviceDefinition({ name: "tab-gateway", config, image: "img", env: env["tab-gateway"], revisionTag: "abc" });
  const annotations = gateway.spec.template.metadata.annotations;
  assert.equal(annotations["autoscaling.knative.dev/maxScale"], "1");
  assert.equal(annotations["autoscaling.knative.dev/minScale"], "0");
  assert.equal(annotations["run.googleapis.com/cpu-throttling"], "false");
  assert.equal(gateway.spec.template.spec.volumes[0].csi.volumeAttributes.bucketName, config.gcp.ledgerBucket);
  assert.equal(gateway.spec.template.spec.containers[0].volumeMounts[0].mountPath, "/data");
  for (const name of ["tab-indexer", "tab-keeper", "tab-ai", "tab-ai-mainnet"]) {
    const definition = serviceDefinition({ name, config, image: "img", env: env[name], revisionTag: "abc" });
    assert.equal(definition.spec.template.metadata.annotations["run.googleapis.com/cpu-throttling"], "true", name);
    assert.equal(definition.spec.template.metadata.annotations["autoscaling.knative.dev/minScale"], "0", name);
    // The mainnet AI service runs as tab-ai, which already reads exactly its secrets.
    const account = name === "tab-ai-mainnet" ? "tab-ai" : name;
    assert.equal(definition.spec.template.spec.serviceAccountName, `${account}@tab-on-me.iam.gserviceaccount.com`);
  }
  const indexer = serviceDefinition({ name: "tab-indexer", config, image: "img", env: env["tab-indexer"], revisionTag: "abc" });
  assert.equal(indexer.spec.template.metadata.annotations["run.googleapis.com/cloudsql-instances"], "tab-on-me:asia-southeast1:tab-pg");
});

test("the indexer ingests only on its scheduled POST /tick, and its jobs only migrate or move the cursor back", () => {
  const env = environments({ config, urls, contracts: {}, startHeight: undefined, optionalSecrets: new Set(), appUrl: undefined });
  assert.equal(value(env["tab-indexer"], "INDEXER_INGEST").value, "request");
  assert.equal(value(env["tab-indexer"], "INDEXER_TRUST_PROXY").value, "1", "or every reader of /v1 shares one allowance");
  assert.equal(value(env["tab-indexer"], "INDEXER_TICK_SECRET").valueFrom.secretKeyRef.name, "tab-indexer-tick-secret");
  assert.throws(() => jobDefinition({ name: "tab-indexer-ingest", config, image: "img", env: [], revisionTag: "abc" }), /no job named/);
  const migrate = jobDefinition({ name: "tab-indexer-migrate", config, image: "img", env: env["tab-indexer-migrate"], revisionTag: "abc" });
  assert.deepEqual(migrate.spec.template.spec.template.spec.containers[0].args, ["apps/indexer/dist/migrate.js"]);
  assert.deepEqual(names(env["tab-indexer-migrate"]), ["ME_CHAIN_ID", "DATABASE_URL", "PGHOST", "PGUSER", "PGPASSWORD"]);
  assert.deepEqual(JOBS, ["tab-indexer-migrate", "tab-indexer-rescan", "tab-indexer-mainnet-migrate", "tab-indexer-mainnet-rescan"]);
  // With --only, a service brings only its own jobs.
  assert.deepEqual(jobsOf(["tab-ai-mainnet"]), []);
  assert.deepEqual(jobsOf(["tab-indexer-mainnet"]), ["tab-indexer-mainnet-migrate", "tab-indexer-mainnet-rescan"]);
  // Bare, the rescan job has no height and refuses; the height comes with each execution.
  const rescan = jobDefinition({ name: "tab-indexer-rescan", config, image: "img", env: env["tab-indexer-rescan"], revisionTag: "abc" });
  const container = rescan.spec.template.spec.template.spec.containers[0];
  assert.deepEqual(container.command, ["node"]);
  assert.deepEqual(container.args, ["apps/indexer/dist/rescan.js"]);
  assert.equal(rescan.spec.template.spec.template.spec.serviceAccountName, "tab-indexer@tab-on-me.iam.gserviceaccount.com");
  assert.equal(rescan.spec.template.metadata.annotations["run.googleapis.com/cloudsql-instances"], "tab-on-me:asia-southeast1:tab-pg");
  // Only the database: no chain key, no tick secret, no contract.
  assert.deepEqual(names(env["tab-indexer-rescan"]), ["ME_CHAIN_ID", "DATABASE_URL", "PGHOST", "PGUSER", "PGPASSWORD"]);
});

test("a hosted rescan executes the job with one height, waits for it, and refuses a height the indexer never reads", () => {
  assert.deepEqual(rescanExecution(5844237, "asia-southeast1"), [
    "run",
    "jobs",
    "execute",
    "tab-indexer-rescan",
    "--region=asia-southeast1",
    "--wait",
    "--args=apps/indexer/dist/rescan.js,--from,5844237",
  ]);
  for (const bad of [0, -1, 1.5, Number.NaN, "5844237"]) assert.throws(() => rescanExecution(bad, "asia-southeast1"), /block height/);
  assert.deepEqual(rescanRequest(["5844237"], 5821130), { ok: true, height: 5844237, dryRun: false });
  assert.deepEqual(rescanRequest(["5844237", "--dry-run"], 5821130), { ok: true, height: 5844237, dryRun: true });
  assert.match(rescanRequest(["5821129"], 5821130).reason, /below the indexer's start height 5821130/);
  for (const argv of [[], ["1", "2"], ["abc"], ["0"], ["12.5"], ["-5"]]) assert.equal(rescanRequest(argv, 5821130).ok, false, argv.join(" "));
});

test("tab-ai-mainnet is the AI image on me-chain, wired only from the mainnet records: no vault, no indexer", () => {
  const M = "me1gfpyysjzgfpyysjzgfpyysjzgfpyysjzgfpyysjzgfpyysjzgfpqslvu0q";
  const mainnet = {
    "tab-registry": { address: M, height: 20 },
    "tab-bond": { address: M, height: 20 },
    "tab-book": { address: M, height: 20 },
    "tab-rounds": { address: M, height: 20 },
    // Even a recorded vault stays off mainnet's AI service (phase two is testnet only).
    "tab-vault": { address: M, height: 20 },
  };
  const env = environments({ config, urls, contracts: { ...deployed, "tab-vault": { address: A, height: 10 } }, mainnetContracts: mainnet, startHeight: 10, optionalSecrets: new Set(["tab-anthropic-api-key"]), appUrl: "https://app.example" });
  const ai = env["tab-ai-mainnet"];
  assert.deepEqual(names(ai), [
    "ME_CHAIN_ID",
    "TAB_BOOK_ADDRESS",
    "TAB_REGISTRY_ADDRESS",
    "TAB_BOND_ADDRESS",
    "TAB_ROUNDS_ADDRESS",
    "NEXT_PUBLIC_APP_URL",
    "AI_ALLOWED_ORIGIN",
    "AI_TRUST_PROXY",
    "AI_API_TOKEN",
    "ANTHROPIC_API_KEY",
  ]);
  assert.equal(value(ai, "ME_CHAIN_ID").value, "me-chain");
  for (const name of ["TAB_BOOK_ADDRESS", "TAB_REGISTRY_ADDRESS", "TAB_BOND_ADDRESS", "TAB_ROUNDS_ADDRESS"]) assert.equal(value(ai, name).value, M, name);
  assert.equal(value(ai, "AI_ALLOWED_ORIGIN").value, "https://app.example");
  // The testnet AI service is unchanged: testnet chain, testnet addresses, the vault and the hosted indexer.
  assert.equal(value(env["tab-ai"], "ME_CHAIN_ID").value, "mechain_400-1");
  assert.equal(value(env["tab-ai"], "TAB_BOOK_ADDRESS").value, A);
  assert.equal(value(env["tab-ai"], "TAB_VAULT_ADDRESS").value, A);
  assert.equal(value(env["tab-ai"], "INDEXER_API_URL").value, urls["tab-indexer"]);
  assert.equal(configured(env)["tab-ai-mainnet"].ok, true);

  const definition = serviceDefinition({ name: "tab-ai-mainnet", config, image: "img", env: ai, revisionTag: "abc" });
  assert.equal(definition.metadata.name, "tab-ai-mainnet");
  assert.deepEqual(definition.spec.template.spec.containers[0].ports, [{ name: "http1", containerPort: 44040 }]);
  // One instance, so the service's daily ceiling on model calls is the whole day's.
  assert.equal(definition.spec.template.metadata.annotations["autoscaling.knative.dev/maxScale"], "1");
  assert.equal(definition.spec.template.metadata.annotations["run.googleapis.com/cloudsql-instances"], undefined);
  assert.equal(IMAGE_OF["tab-ai-mainnet"], IMAGE_OF["tab-ai"]);
  assert.equal(HEALTH_PATHS["tab-ai-mainnet"], "/health");
  assert.equal(networkOf("tab-ai-mainnet", config), "mainnet");
  assert.equal(networkOf("tab-ai", config), "testnet");
  assert.deepEqual(AI_SERVICE_OF, { testnet: "tab-ai", mainnet: "tab-ai-mainnet" });
});

test("without mainnet records, tab-ai-mainnet still starts (explanations of an unrecorded contract refuse) and names me-chain", () => {
  const env = environments({ config, urls, contracts: deployed, startHeight: 10, optionalSecrets: new Set(), appUrl: undefined });
  assert.deepEqual(names(env["tab-ai-mainnet"]), ["ME_CHAIN_ID", "AI_TRUST_PROXY", "AI_API_TOKEN"]);
  assert.equal(configured(env)["tab-ai-mainnet"].ok, true);
});

test("every service has a health path, an image, a shape and a configuration rule", () => {
  const env = environments({ config: withWriters, urls, contracts: deployed, mainnetContracts: mainnetDeployed, startHeight: 10, mainnetStartHeight: 15, optionalSecrets: new Set(), appUrl: undefined });
  const ready = configured(env);
  for (const name of ALL_SERVICES) {
    assert.equal(typeof HEALTH_PATHS[name], "string", name);
    assert.equal(typeof IMAGE_OF[name], "string", name);
    assert.notEqual(ready[name], undefined, name);
    assert.doesNotThrow(() => serviceDefinition({ name, config, image: "img", env: env[name], revisionTag: "abc" }), name);
  }
});

test("tab-indexer-mainnet is the indexer image on me-chain: its own database, the four mainnet contracts, from the launch, on its own tick", () => {
  const env = environments({ config, urls, contracts: { ...deployed, "tab-vault": { address: A, height: 10 } }, mainnetContracts: { ...mainnetDeployed, "tab-vault": { address: M, height: 20 } }, startHeight: 10, mainnetStartHeight: 16562239, optionalSecrets: new Set(), appUrl: undefined });
  const indexer = env["tab-indexer-mainnet"];
  assert.deepEqual(names(indexer), [
    "ME_CHAIN_ID",
    "DATABASE_URL",
    "PGHOST",
    "PGUSER",
    "PGPASSWORD",
    "TAB_REGISTRY_ADDRESS",
    "TAB_BOND_ADDRESS",
    "TAB_BOOK_ADDRESS",
    "TAB_ROUNDS_ADDRESS",
    "INDEXER_START_HEIGHT",
    "INDEXER_INGEST",
    "INDEXER_TICK_SECRET",
    "INDEXER_TRUST_PROXY",
  ]);
  assert.equal(value(indexer, "ME_CHAIN_ID").value, "me-chain");
  assert.equal(value(indexer, "DATABASE_URL").value, "postgres:///tab_mainnet");
  assert.equal(value(env["tab-indexer"], "DATABASE_URL").value, "postgres:///tab");
  assert.equal(value(indexer, "INDEXER_START_HEIGHT").value, "16562239");
  assert.equal(value(indexer, "INDEXER_INGEST").value, "request");
  assert.equal(value(indexer, "TAB_BOOK_ADDRESS").value, M);
  // Never a testnet address, and no vault on mainnet even when one is recorded.
  assert.equal(indexer.some((entry) => entry.value === A), false);
  assert.equal(value(indexer, "TAB_VAULT_ADDRESS"), undefined);
  for (const job of ["tab-indexer-mainnet-migrate", "tab-indexer-mainnet-rescan"]) {
    assert.deepEqual(names(env[job]), ["ME_CHAIN_ID", "DATABASE_URL", "PGHOST", "PGUSER", "PGPASSWORD"], job);
    assert.equal(value(env[job], "DATABASE_URL").value, "postgres:///tab_mainnet", job);
    const definition = jobDefinition({ name: job, config, image: "img", env: env[job], revisionTag: "abc" });
    assert.equal(definition.spec.template.metadata.annotations["run.googleapis.com/cloudsql-instances"], "tab-on-me:asia-southeast1:tab-pg");
  }
  assert.equal(configured(env)["tab-indexer-mainnet"].ok, true);

  const definition = serviceDefinition({ name: "tab-indexer-mainnet", config, image: "img", env: indexer, revisionTag: "abc" });
  const annotations = definition.spec.template.metadata.annotations;
  assert.equal(annotations["run.googleapis.com/cloudsql-instances"], "tab-on-me:asia-southeast1:tab-pg");
  assert.equal(annotations["autoscaling.knative.dev/minScale"], "0");
  assert.equal(annotations["run.googleapis.com/cpu-throttling"], "true");
  assert.equal(definition.spec.template.spec.serviceAccountName, "tab-indexer@tab-on-me.iam.gserviceaccount.com");
  assert.ok(definition.spec.template.spec.timeoutSeconds >= 120);
  assert.equal(IMAGE_OF["tab-indexer-mainnet"], "indexer");
  assert.equal(networkOf("tab-indexer-mainnet", config), "mainnet");
  assert.deepEqual(INDEXER_SERVICE_OF, { testnet: "tab-indexer", mainnet: "tab-indexer-mainnet" });

  const tick = ticks(config).find((entry) => entry.service === "tab-indexer-mainnet");
  assert.equal(tick.job.name, "tab-indexer-mainnet-tick");
  assert.equal(tick.header, "X-Indexer-Secret");
  // The scheduler waits as long as the service may take.
  assert.equal(Number.parseInt(tick.deadline, 10), definition.spec.template.spec.timeoutSeconds);

  assert.deepEqual(rescanExecution(16562239, "asia-southeast1", "tab-indexer-mainnet").slice(0, 4), ["run", "jobs", "execute", "tab-indexer-mainnet-rescan"]);
  assert.throws(() => rescanExecution(16562239, "asia-southeast1", "tab-keeper"), /not an indexer/);
  assert.deepEqual(rescanTarget(["5"]), { ok: true, network: "testnet", indexer: "tab-indexer", startKey: "indexerStartHeight" });
  assert.deepEqual(rescanTarget(["5", "--network", "mainnet"]), { ok: true, network: "mainnet", indexer: "tab-indexer-mainnet", startKey: "mainnetIndexerStartHeight" });
  assert.equal(rescanTarget(["5", "--network", "devnet"]).ok, false);
  assert.deepEqual(rescanRequest(["16562300", "--network", "mainnet"], 16562239), { ok: true, height: 16562300, dryRun: false });
  assert.match(rescanRequest(["16562000", "--network", "mainnet"], 16562239).reason, /below the indexer's start height/);
});

test("the mainnet writers stay out of every run until config.json enables them", () => {
  assert.equal(config.mainnet.writers, false);
  assert.deepEqual(deployedServices(config), SERVICES);
  for (const name of MAINNET_WRITERS) assert.equal(SERVICES.includes(name), false, name);
  const env = environments({ config, urls, contracts: deployed, mainnetContracts: mainnetDeployed, startHeight: 10, mainnetStartHeight: 15, optionalSecrets: new Set(), appUrl: undefined });
  for (const name of MAINNET_WRITERS) assert.equal(env[name], undefined, name);
  assert.equal(configured(env)["tab-gateway-mainnet"], undefined);
  assert.deepEqual(
    ticks(config).map((tick) => tick.job.name),
    ["tab-keeper-tick", "tab-indexer-tick", "tab-indexer-mainnet-tick"],
  );
  // No testnet service ever reads a mainnet key.
  const keys = Object.values(config.mainnet.secrets).map((entry) => entry.name);
  for (const [name, entries] of Object.entries(env)) {
    for (const entry of entries) assert.equal(keys.includes(entry.valueFrom?.secretKeyRef?.name), false, `${name} ${entry.name}`);
  }
  // The mainnet key secrets are not in the list the secrets step walks by default.
  for (const entry of Object.values(config.gcp.secrets)) assert.equal(String(entry.keyFile ?? "").startsWith("mainnet/"), false, entry.name);
});

test("once enabled, the mainnet gateway and keeper read only mainnet: own keys, own accounts, own ledger, no vault, no delegated settlement, a daily fee budget", () => {
  assert.deepEqual(deployedServices(withWriters), [...SERVICES, ...MAINNET_WRITERS]);
  const env = environments({ config: withWriters, urls, contracts: { ...deployed, "tab-vault": { address: A, height: 10 } }, mainnetContracts: mainnetDeployed, startHeight: 10, mainnetStartHeight: 15, optionalSecrets: new Set(["tab-anthropic-api-key"]), appUrl: undefined });
  const gateway = env["tab-gateway-mainnet"];
  const keeper = env["tab-keeper-mainnet"];
  assert.deepEqual(names(gateway), [
    "ME_CHAIN_ID",
    "TAB_BOOK_ADDRESS",
    "TAB_REGISTRY_ADDRESS",
    "TAB_BOND_ADDRESS",
    "TAB_ROUNDS_ADDRESS",
    "GATEWAY_PUBLIC_URL",
    "GATEWAY_TRUST_PROXY",
    "GATEWAY_SERVICES_FILE",
    "GATEWAY_FEE_BUDGET_UMEC_PER_DAY",
    "GATEWAY_OPERATOR_MNEMONIC",
    "DEMO_SERVICES_TOKEN",
    "ANTHROPIC_API_KEY",
  ]);
  assert.deepEqual(names(keeper), [
    "ME_CHAIN_ID",
    "TAB_BOOK_ADDRESS",
    "TAB_ROUNDS_ADDRESS",
    "INDEXER_API_URL",
    "KEEPER_TICK_MS",
    "KEEPER_DELEGATED_SETTLE",
    "KEEPER_FEE_BUDGET_UMEC_PER_DAY",
    "KEEPER_MNEMONIC",
    "KEEPER_SHARED_SECRET",
  ]);
  for (const entries of [gateway, keeper]) {
    assert.equal(value(entries, "ME_CHAIN_ID").value, "me-chain");
    assert.equal(entries.some((entry) => entry.value === A), false);
  }
  assert.equal(value(gateway, "GATEWAY_OPERATOR_MNEMONIC").valueFrom.secretKeyRef.name, "tab-mainnet-operator-mnemonic");
  assert.equal(value(keeper, "KEEPER_MNEMONIC").valueFrom.secretKeyRef.name, "tab-mainnet-keeper-mnemonic");
  assert.equal(value(gateway, "GATEWAY_SERVICES_FILE").value, "apps/services/services.mainnet.json");
  assert.equal(value(gateway, "GATEWAY_PUBLIC_URL").value, urls["tab-gateway-mainnet"]);
  assert.equal(value(gateway, "GATEWAY_TRUST_PROXY").value, "1");
  assert.equal(value(keeper, "INDEXER_API_URL").value, urls["tab-indexer-mainnet"]);
  assert.equal(value(keeper, "KEEPER_DELEGATED_SETTLE").value, "0");
  assert.equal(value(keeper, "TAB_VAULT_ADDRESS"), undefined);
  assert.equal(value(keeper, "TAB_BOND_ADDRESS"), undefined);
  // The two shares together never pass 0.02 MEC (2,000,000 umec) of fees a UTC day.
  const gatewayBudget = Number(value(gateway, "GATEWAY_FEE_BUDGET_UMEC_PER_DAY").value);
  const keeperBudget = Number(value(keeper, "KEEPER_FEE_BUDGET_UMEC_PER_DAY").value);
  assert.ok(gatewayBudget > 0 && keeperBudget > 0);
  assert.ok(gatewayBudget + keeperBudget <= MAINNET_FEE_BUDGET_UMEC.total);
  assert.equal(MAINNET_FEE_BUDGET_UMEC.total, 2_000_000);
  const ready = configured(env);
  assert.equal(ready["tab-gateway-mainnet"].ok, true);
  assert.equal(ready["tab-keeper-mainnet"].ok, true);

  const g = serviceDefinition({ name: "tab-gateway-mainnet", config: withWriters, image: "img", env: gateway, revisionTag: "abc" });
  assert.equal(g.spec.template.spec.serviceAccountName, "tab-gateway-mainnet@tab-on-me.iam.gserviceaccount.com");
  assert.equal(g.spec.template.metadata.annotations["autoscaling.knative.dev/maxScale"], "1");
  const bucket = g.spec.template.spec.volumes[0].csi.volumeAttributes.bucketName;
  assert.equal(bucket, withWriters.mainnet.ledgerBucket);
  assert.notEqual(bucket, withWriters.gcp.ledgerBucket);
  const k = serviceDefinition({ name: "tab-keeper-mainnet", config: withWriters, image: "img", env: keeper, revisionTag: "abc" });
  assert.equal(k.spec.template.spec.serviceAccountName, "tab-keeper-mainnet@tab-on-me.iam.gserviceaccount.com");
  assert.equal(k.spec.template.metadata.annotations["autoscaling.knative.dev/maxScale"], "1");
  assert.deepEqual(
    ticks(withWriters).map((tick) => tick.job.name),
    ["tab-keeper-tick", "tab-indexer-tick", "tab-indexer-mainnet-tick", "tab-keeper-mainnet-tick"],
  );
});

test("a default run never touches the mainnet keys: their secrets and service accounts join only once the writers are enabled", () => {
  const names = (secrets) => Object.values(secrets).map((entry) => entry.name);
  assert.equal(names(secretsFor(config)).some((name) => name.startsWith("tab-mainnet-")), false);
  assert.equal(Object.values(secretsFor(config)).some((entry) => String(entry.keyFile ?? "").startsWith("mainnet/")), false);
  assert.deepEqual(serviceAccountsFor(config), config.gcp.serviceAccounts);
  assert.deepEqual(
    names(secretsFor(withWriters)).filter((name) => name.startsWith("tab-mainnet-")),
    ["tab-mainnet-operator-mnemonic", "tab-mainnet-keeper-mnemonic"],
  );
  assert.deepEqual(
    Object.values(secretsFor(withWriters)).map((entry) => entry.keyFile).filter((file) => String(file).startsWith("mainnet/")),
    ["mainnet/operator.mnemonic", "mainnet/keeper.mnemonic"],
  );
  assert.deepEqual(serviceAccountsFor(withWriters), [...config.gcp.serviceAccounts, "tab-gateway-mainnet", "tab-keeper-mainnet"]);
});

test("a mainnet writer is never deployed from images that predate its fee budget or the mainnet services file", () => {
  assert.deepEqual(WRITER_IMAGE_NEEDS, ["packages/chain/src/fee-budget.ts", "apps/services/services.mainnet.json"]);
  assert.deepEqual(writerImageProblems("abc123", () => true), []);
  const old = writerImageProblems("80112e6b7a04", () => false);
  assert.equal(old.length, 2);
  assert.match(old[0], /images of 80112e6b7a04 predate packages\/chain\/src\/fee-budget\.ts/);
  assert.equal(writerImageProblems("abc123", (path) => path.endsWith(".ts")).length, 1);
});
