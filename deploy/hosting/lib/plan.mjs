/**
 * The desired state of every Cloud Run service and job, as declarative
 * definitions for `gcloud run services replace` and `gcloud run jobs replace`.
 *
 * Pure: it takes the configuration, the image tag, the public URLs, the
 * contracts (when deployed) and which optional secrets exist, and returns
 * plain objects. Secrets appear only as Secret Manager references.
 *
 * Sizing, chosen by cost (asia-southeast1 list prices):
 * - every service scales to zero and is billed per request, except the
 *   gateway, whose delivery queue flushes on a timer after the response and so
 *   needs CPU outside requests while an instance lives (`cpu-throttling:
 *   false`); it still scales to zero when idle;
 * - the gateway runs at most one instance: one operator key owns one account
 *   sequence, and the prepay ledger is one append-only file;
 * - the indexer ingests only on `POST /tick` (`INDEXER_INGEST=request`) and
 *   the keeper only on its `POST /tick`, each called by Cloud Scheduler every
 *   minute, so neither holds an always-allocated CPU (one would cost about as
 *   much as everything else together). A Cloud Run job is no cheaper: jobs bill
 *   at least a minute per run. The tick runs inside a request, so its database
 *   transaction never sits on a throttled CPU.
 */

/** Cloud Run's own address for a service: https://<name>-<project number>.<region>.run.app */
export const runUrl = (name, projectNumber, region) => `https://${name}-${projectNumber}.${region}.run.app`;

/**
 * The services every run deploys: the testnet four, and on mainnet the AI
 * service and the read-only indexer (neither holds a key).
 */
export const SERVICES = ["tab-gateway", "tab-indexer", "tab-keeper", "tab-ai", "tab-ai-mainnet", "tab-indexer-mainnet"];

/**
 * The mainnet services that send transactions, each from its own mainnet key
 * and within a daily fee budget. They are left out of every run (deploy,
 * secrets, IAM, bucket, schedule, record, `--only`) until `config.json` sets
 * `mainnet.writers` to true, so that no hosted writer signs on mainnet while
 * the launch script holds the operator key and claims the round.
 */
export const MAINNET_WRITERS = ["tab-gateway-mainnet", "tab-keeper-mainnet"];

/** Whether the mainnet writers are enabled in `config`. */
export const writersEnabled = (config) => config.mainnet?.writers === true;

/** The services a run deploys and records for `config`. */
export const deployedServices = (config) => (writersEnabled(config) ? [...SERVICES, ...MAINNET_WRITERS] : [...SERVICES]);

/** Every service name this plan knows, enabled or not, for URLs. */
export const ALL_SERVICES = [...SERVICES, ...MAINNET_WRITERS];

/**
 * The secrets a run may create, fill, grant or reference: the mainnet key
 * secrets (whose key files exist under keys/mainnet) only once the writers are
 * enabled, so a default run never uploads a mainnet key.
 */
export function secretsFor(config) {
  if (!writersEnabled(config)) return { ...config.gcp.secrets };
  const mainnet = Object.fromEntries(Object.entries(config.mainnet.secrets).map(([key, entry]) => [`mainnet.${key}`, entry]));
  return { ...config.gcp.secrets, ...mainnet };
}

/** The service accounts a run creates: the mainnet writers' own only once enabled. */
export const serviceAccountsFor = (config) => [...config.gcp.serviceAccounts, ...(writersEnabled(config) ? config.mainnet.serviceAccounts : [])];

/**
 * What a mainnet writer's image must contain: the daily fee budget and the
 * mainnet services file. An image built before them would sign on mainnet
 * with no budget, so the deploy refuses it.
 */
export const WRITER_IMAGE_NEEDS = ["packages/chain/src/fee-budget.ts", "apps/services/services.mainnet.json"];

/** Why the images of commit `tag` cannot run a mainnet writer (`has(path)` says whether the commit holds a file); empty when they can. */
export function writerImageProblems(tag, has) {
  return WRITER_IMAGE_NEEDS.filter((path) => !has(path)).map((path) => `the images of ${tag} predate ${path}; build from a commit that has it (gcp.mjs build record) before deploying a mainnet writer`);
}

/**
 * The network each service reads. Everything reads `config.network` (testnet)
 * except the `-mainnet` services, configured for `config.mainnet`: the AI
 * image (the web app's round drafter on both networks), the indexer (read
 * only), and, once enabled, the gateway and the keeper.
 */
export const NETWORK_OF = { "tab-ai-mainnet": "mainnet", "tab-indexer-mainnet": "mainnet", "tab-gateway-mainnet": "mainnet", "tab-keeper-mainnet": "mainnet" };
export const networkOf = (name, config) => (NETWORK_OF[name] === "mainnet" ? config.mainnet.network : config.network);

/** The AI service of each network, for the web app's per-network NEXT_PUBLIC_AI_URL_<NETWORK>. */
export const AI_SERVICE_OF = { testnet: "tab-ai", mainnet: "tab-ai-mainnet" };
/** The indexer of each network, for the web app's per-network NEXT_PUBLIC_INDEXER_URL_<NETWORK>. */
export const INDEXER_SERVICE_OF = { testnet: "tab-indexer", mainnet: "tab-indexer-mainnet" };
/** The gateway of each network, for NEXT_PUBLIC_SERVICE_DIRECTORY_<NETWORK>; the mainnet one only once enabled. */
export const GATEWAY_SERVICE_OF = { testnet: "tab-gateway", mainnet: "tab-gateway-mainnet" };
/** The indexers, which reach Cloud SQL through the connector. */
export const INDEXERS = ["tab-indexer", "tab-indexer-mainnet"];

/**
 * The most the mainnet writers may spend on fees per UTC day, in umec, and
 * each one's share. Each enforces its own share from the chain (the fees its
 * key paid today, read back by account sequence) before it signs, so the two
 * together never pass the total: 0.02 MEC a day.
 */
export const MAINNET_FEE_BUDGET_UMEC = { total: 2_000_000, "tab-gateway-mainnet": 1_000_000, "tab-keeper-mainnet": 1_000_000 };

/**
 * Each service's health route. Cloud Run's front end answers exactly `/healthz`
 * itself (a Google 404 that never reaches the container), so the hosted checks
 * use the `/health` alias every service also serves.
 */
export const HEALTH_PATHS = Object.fromEntries(ALL_SERVICES.map((name) => [name, "/health"]));
/**
 * The jobs, two per indexer, all run by hand (executing a Cloud Run job needs
 * the operator's own Google Cloud access; none is reachable over HTTP):
 * - `<indexer>-migrate` applies the indexer's migrations (the service applies them on start too);
 * - `<indexer>-rescan` moves the indexer's cursor back to a height, so the
 *   scheduled ticks read from there again. Bare it refuses and changes
 *   nothing; `deploy/hosting/rescan.mjs <height> [--network mainnet]` runs it with the height.
 */
export const JOBS_OF = {
  "tab-indexer": ["tab-indexer-migrate", "tab-indexer-rescan"],
  "tab-indexer-mainnet": ["tab-indexer-mainnet-migrate", "tab-indexer-mainnet-rescan"],
};
export const JOBS = Object.values(JOBS_OF).flat();
/** The jobs that deploy with `services` (with `--only`, just those of the named indexers). */
export const jobsOf = (services) => services.flatMap((name) => JOBS_OF[name] ?? []);

/** Each job's command line after `node`; the rescan's height is added per execution. */
export const JOB_ARGS = Object.fromEntries(JOBS.map((job) => [job, [job.endsWith("-migrate") ? "apps/indexer/dist/migrate.js" : "apps/indexer/dist/rescan.js"]]));

/** The `gcloud run jobs execute` arguments that rescan the hosted indexer `indexer` from `height`. */
export function rescanExecution(height, region, indexer = "tab-indexer") {
  if (!Number.isSafeInteger(height) || height < 1) throw new Error("the rescan needs a block height of at least 1");
  const job = JOBS_OF[indexer]?.find((name) => name.endsWith("-rescan"));
  if (job === undefined) throw new Error(`${indexer} is not an indexer`);
  return ["run", "jobs", "execute", job, `--region=${region}`, "--wait", `--args=${[...JOB_ARGS[job], "--from", String(height)].join(",")}`];
}

/** Which image each service and job runs. */
export const IMAGE_OF = {
  "tab-gateway": "gateway",
  "tab-indexer": "indexer",
  "tab-keeper": "keeper",
  "tab-ai": "ai",
  "tab-ai-mainnet": "ai",
  "tab-indexer-mainnet": "indexer",
  "tab-gateway-mainnet": "gateway",
  "tab-keeper-mainnet": "keeper",
  ...Object.fromEntries(JOBS.map((job) => [job, "indexer"])),
};

export const IMAGES = ["gateway", "indexer", "keeper", "ai"];

/**
 * Which service account each service runs as, when not its own. The mainnet
 * AI service reads exactly the secrets `tab-ai` reads (the one AI token the
 * web app holds, and the Anthropic key), so it runs as `tab-ai`; the mainnet
 * indexer holds no key and reads exactly what `tab-indexer` reads (the
 * database password, the tick secret, the Cloud SQL connector), so it runs as
 * `tab-indexer`. The mainnet gateway and keeper hold mainnet keys, so each has
 * its own account that no testnet service shares.
 */
export const ACCOUNT_OF = { "tab-ai-mainnet": "tab-ai", "tab-indexer-mainnet": "tab-indexer" };
export const accountOf = (name) => ACCOUNT_OF[name] ?? name;

const plain = (name, value) => ({ name, value: String(value) });
const secret = (name, secretName) => ({ name, valueFrom: { secretKeyRef: { name: secretName, key: "latest" } } });

const addressEnv = (contracts, entries) =>
  entries.filter(([kind]) => contracts[kind] !== undefined).map(([kind, name]) => plain(name, contracts[kind].address));

/**
 * The environment of every service and job, by name. `contracts` are the
 * testnet records; `mainnetContracts` the mainnet records, read only by the
 * `-mainnet` services. `mainnetStartHeight` is where the mainnet indexer
 * starts reading (the first transaction of the mainnet deploy batch).
 */
export function environments({ config, urls, contracts, mainnetContracts = {}, startHeight, mainnetStartHeight, optionalSecrets, appUrl }) {
  const s = config.gcp.secrets;
  const ms = config.mainnet.secrets ?? {};
  const sql = config.gcp.sql;
  const connection = `${config.gcp.project}:${config.gcp.region}:${sql.instance}`;
  // Cloud Run's front end is the one proxy, and it appends the client's address to X-Forwarded-For last.
  const trustProxy = (name) => plain(name, "1");
  const network = [plain("ME_CHAIN_ID", config.chainId)];
  const mainnetNetwork = [plain("ME_CHAIN_ID", config.mainnet.chainId)];
  // One Cloud SQL instance, one user, one database per network.
  const databaseOf = (name) => [
    // postgres.js takes a socket when the host is a path; a URL cannot carry one, so the host comes from PGHOST.
    plain("DATABASE_URL", `postgres:///${name}`),
    plain("PGHOST", `/cloudsql/${connection}`),
    plain("PGUSER", sql.user),
    secret("PGPASSWORD", s.dbPassword.name),
  ];
  const database = databaseOf(sql.database);
  const mainnetDatabase = databaseOf(config.mainnet.database);
  const indexerOf = (chain, db, addresses, height) => [
    ...chain,
    ...db,
    ...addresses,
    ...(height === undefined ? [] : [plain("INDEXER_START_HEIGHT", height)]),
    // CPU is there only during requests, so ingestion runs inside one: Cloud Scheduler's POST /tick.
    plain("INDEXER_INGEST", "request"),
    secret("INDEXER_TICK_SECRET", s.indexerTickSecret.name),
    trustProxy("INDEXER_TRUST_PROXY"),
  ];
  const indexer = indexerOf(
    network,
    database,
    addressEnv(contracts, [
      ["tab-registry", "TAB_REGISTRY_ADDRESS"],
      ["tab-bond", "TAB_BOND_ADDRESS"],
      ["tab-book", "TAB_BOOK_ADDRESS"],
      ["tab-rounds", "TAB_ROUNDS_ADDRESS"],
      ["tab-vault", "TAB_VAULT_ADDRESS"],
    ]),
    startHeight,
  );
  // What both AI services share: the web app's origin, one proxy, one token (the app holds one), the model key.
  const aiCommon = [
    ...(appUrl === undefined ? [] : [plain("NEXT_PUBLIC_APP_URL", appUrl), plain("AI_ALLOWED_ORIGIN", appUrl)]),
    trustProxy("AI_TRUST_PROXY"),
    secret("AI_API_TOKEN", s.aiApiToken.name),
    ...(optionalSecrets.has(s.anthropicApiKey.name) ? [secret("ANTHROPIC_API_KEY", s.anthropicApiKey.name)] : []),
  ];
  const out = {
    "tab-gateway": [
      ...network,
      // The gateway meters with book and registry; the services beside it
      // (tab.explain) explain calls to every Tab contract the records name.
      ...addressEnv(contracts, [
        ["tab-book", "TAB_BOOK_ADDRESS"],
        ["tab-registry", "TAB_REGISTRY_ADDRESS"],
        ["tab-bond", "TAB_BOND_ADDRESS"],
        ["tab-rounds", "TAB_ROUNDS_ADDRESS"],
        ["tab-vault", "TAB_VAULT_ADDRESS"],
      ]),
      plain("GATEWAY_PUBLIC_URL", urls["tab-gateway"]),
      trustProxy("GATEWAY_TRUST_PROXY"),
      secret("GATEWAY_OPERATOR_MNEMONIC", s.operatorMnemonic.name),
      secret("DEMO_SERVICES_TOKEN", s.demoServicesToken.name),
      // tab.explain's optional AI summary, only when the key exists.
      ...(optionalSecrets.has(s.anthropicApiKey.name) ? [secret("ANTHROPIC_API_KEY", s.anthropicApiKey.name)] : []),
    ],
    "tab-indexer": indexer,
    "tab-indexer-migrate": [...network, ...database],
    "tab-indexer-rescan": [...network, ...database],
    "tab-keeper": [
      ...network,
      ...addressEnv(contracts, [
        ["tab-book", "TAB_BOOK_ADDRESS"],
        ["tab-rounds", "TAB_ROUNDS_ADDRESS"],
        // Phase two: the vault tasks, and release_vaults on the bond.
        ["tab-vault", "TAB_VAULT_ADDRESS"],
        ["tab-bond", "TAB_BOND_ADDRESS"],
      ]),
      plain("INDEXER_API_URL", urls["tab-indexer"]),
      // Ticks come from Cloud Scheduler every minute; the in-process loop runs at start and then only once an hour.
      plain("KEEPER_TICK_MS", 3_600_000),
      secret("KEEPER_MNEMONIC", s.keeperMnemonic.name),
      secret("KEEPER_SHARED_SECRET", s.keeperSharedSecret.name),
    ],
    "tab-ai": [
      ...network,
      ...addressEnv(contracts, [
        ["tab-book", "TAB_BOOK_ADDRESS"],
        ["tab-registry", "TAB_REGISTRY_ADDRESS"],
        ["tab-bond", "TAB_BOND_ADDRESS"],
        ["tab-rounds", "TAB_ROUNDS_ADDRESS"],
        ["tab-vault", "TAB_VAULT_ADDRESS"],
      ]),
      plain("INDEXER_API_URL", urls["tab-indexer"]),
      ...aiCommon,
    ],
    // The same AI image on mainnet: no vault there (phase two is testnet only).
    // It does not read tab-indexer-mainnet yet, so "first payment to this person" stays unknown.
    "tab-ai-mainnet": [
      ...mainnetNetwork,
      ...addressEnv(mainnetContracts, [
        ["tab-book", "TAB_BOOK_ADDRESS"],
        ["tab-registry", "TAB_REGISTRY_ADDRESS"],
        ["tab-bond", "TAB_BOND_ADDRESS"],
        ["tab-rounds", "TAB_ROUNDS_ADDRESS"],
      ]),
      ...aiCommon,
    ],
    // The same indexer image on mainnet, read only: its own database on the
    // same instance, the four mainnet contracts (no vault on mainnet), from
    // the first transaction of the mainnet deploy batch.
    "tab-indexer-mainnet": indexerOf(
      mainnetNetwork,
      mainnetDatabase,
      addressEnv(mainnetContracts, [
        ["tab-registry", "TAB_REGISTRY_ADDRESS"],
        ["tab-bond", "TAB_BOND_ADDRESS"],
        ["tab-book", "TAB_BOOK_ADDRESS"],
        ["tab-rounds", "TAB_ROUNDS_ADDRESS"],
      ]),
      mainnetStartHeight,
    ),
    "tab-indexer-mainnet-migrate": [...mainnetNetwork, ...mainnetDatabase],
    "tab-indexer-mainnet-rescan": [...mainnetNetwork, ...mainnetDatabase],
  };
  if (!writersEnabled(config)) return out;
  // The mainnet writers, once enabled: each from its own mainnet key, each within its share of the daily fee budget.
  out["tab-gateway-mainnet"] = [
    ...mainnetNetwork,
    ...addressEnv(mainnetContracts, [
      ["tab-book", "TAB_BOOK_ADDRESS"],
      ["tab-registry", "TAB_REGISTRY_ADDRESS"],
      ["tab-bond", "TAB_BOND_ADDRESS"],
      ["tab-rounds", "TAB_ROUNDS_ADDRESS"],
    ]),
    plain("GATEWAY_PUBLIC_URL", urls["tab-gateway-mainnet"]),
    trustProxy("GATEWAY_TRUST_PROXY"),
    // Only the services registered on mainnet (tab.explain, tab.watch, tab.grants), metered in umec.
    plain("GATEWAY_SERVICES_FILE", config.mainnet.servicesFile),
    plain("GATEWAY_FEE_BUDGET_UMEC_PER_DAY", MAINNET_FEE_BUDGET_UMEC["tab-gateway-mainnet"]),
    secret("GATEWAY_OPERATOR_MNEMONIC", ms.operatorMnemonic.name),
    secret("DEMO_SERVICES_TOKEN", s.demoServicesToken.name),
    ...(optionalSecrets.has(s.anthropicApiKey.name) ? [secret("ANTHROPIC_API_KEY", s.anthropicApiKey.name)] : []),
  ];
  out["tab-keeper-mainnet"] = [
    ...mainnetNetwork,
    // No vault on mainnet, so no bond either (release_vaults is the bond's only keeper task).
    ...addressEnv(mainnetContracts, [
      ["tab-book", "TAB_BOOK_ADDRESS"],
      ["tab-rounds", "TAB_ROUNDS_ADDRESS"],
    ]),
    plain("INDEXER_API_URL", urls["tab-indexer-mainnet"]),
    plain("KEEPER_TICK_MS", 3_600_000),
    // Delegated settlement is left out of mainnet.
    plain("KEEPER_DELEGATED_SETTLE", "0"),
    plain("KEEPER_FEE_BUDGET_UMEC_PER_DAY", MAINNET_FEE_BUDGET_UMEC["tab-keeper-mainnet"]),
    secret("KEEPER_MNEMONIC", ms.keeperMnemonic.name),
    secret("KEEPER_SHARED_SECRET", s.keeperSharedSecret.name),
  ];
  return out;
}

const SHAPE = {
  "tab-gateway": { port: 44010, cpu: "1", memory: "512Mi", maxScale: 1, concurrency: 80, timeout: 60, alwaysCpu: true },
  "tab-indexer": { port: 44020, cpu: "1", memory: "512Mi", maxScale: 2, concurrency: 80, timeout: 60, alwaysCpu: false },
  "tab-keeper": { port: 44030, cpu: "1", memory: "512Mi", maxScale: 1, concurrency: 10, timeout: 300, alwaysCpu: false },
  "tab-ai": { port: 44040, cpu: "1", memory: "512Mi", maxScale: 1, concurrency: 20, timeout: 120, alwaysCpu: false },
  "tab-ai-mainnet": { port: 44040, cpu: "1", memory: "512Mi", maxScale: 1, concurrency: 20, timeout: 120, alwaysCpu: false },
  // A tick that reads a round's lines at their height took 26 s in a local catch-up; room to spare.
  "tab-indexer-mainnet": { port: 44020, cpu: "1", memory: "512Mi", maxScale: 2, concurrency: 80, timeout: 180, alwaysCpu: false },
  "tab-gateway-mainnet": { port: 44010, cpu: "1", memory: "512Mi", maxScale: 1, concurrency: 80, timeout: 60, alwaysCpu: true },
  "tab-keeper-mainnet": { port: 44030, cpu: "1", memory: "512Mi", maxScale: 1, concurrency: 10, timeout: 300, alwaysCpu: false },
};

/** The bucket each gateway's prepay ledger lives in; the networks never share one. */
export const ledgerBucketOf = (name, config) => (name === "tab-gateway-mainnet" ? config.mainnet.ledgerBucket : config.gcp.ledgerBucket);

/** The Cloud Scheduler tick of each ticking service: its job, header and secret, and its attempt deadline. */
export function ticks(config) {
  const schedule = config.gcp.schedule;
  const mainnet = config.mainnet.schedule;
  const s = config.gcp.secrets;
  const list = [
    { job: schedule.keeperTick, service: "tab-keeper", header: "X-Keeper-Secret", secret: s.keeperSharedSecret.name, deadline: "120s" },
    { job: schedule.indexerTick, service: "tab-indexer", header: "X-Indexer-Secret", secret: s.indexerTickSecret.name, deadline: "60s" },
    { job: mainnet.indexerTick, service: "tab-indexer-mainnet", header: "X-Indexer-Secret", secret: s.indexerTickSecret.name, deadline: "180s" },
  ];
  if (writersEnabled(config)) list.push({ job: mainnet.keeperTick, service: "tab-keeper-mainnet", header: "X-Keeper-Secret", secret: s.keeperSharedSecret.name, deadline: "300s" });
  return list;
}

/** A Cloud Run service definition (Knative serving v1). */
export function serviceDefinition({ name, config, image, env, revisionTag }) {
  const shape = SHAPE[name];
  const sql = config.gcp.sql;
  const annotations = {
    "autoscaling.knative.dev/minScale": "0",
    "autoscaling.knative.dev/maxScale": String(shape.maxScale),
    "run.googleapis.com/cpu-throttling": String(!shape.alwaysCpu),
    "run.googleapis.com/startup-cpu-boost": "true",
    "run.googleapis.com/execution-environment": "gen2",
  };
  if (INDEXERS.includes(name)) annotations["run.googleapis.com/cloudsql-instances"] = `${config.gcp.project}:${config.gcp.region}:${sql.instance}`;
  const container = {
    image,
    ports: [{ name: "http1", containerPort: shape.port }],
    env,
    resources: { limits: { cpu: shape.cpu, memory: shape.memory } },
  };
  const spec = {
    containerConcurrency: shape.concurrency,
    timeoutSeconds: shape.timeout,
    serviceAccountName: `${accountOf(name)}@${config.gcp.project}.iam.gserviceaccount.com`,
    containers: [container],
  };
  if (name === "tab-gateway" || name === "tab-gateway-mainnet") {
    container.volumeMounts = [{ name: "ledger", mountPath: "/data" }];
    spec.volumes = [
      {
        name: "ledger",
        csi: {
          driver: "gcsfuse.run.googleapis.com",
          readOnly: false,
          // The image runs as the unprivileged `node` user (uid and gid 1000).
          volumeAttributes: { bucketName: ledgerBucketOf(name, config), mountOptions: "uid=1000,gid=1000,file-mode=600,dir-mode=700" },
        },
      },
    ];
  }
  return {
    apiVersion: "serving.knative.dev/v1",
    kind: "Service",
    metadata: {
      name,
      labels: { "cloud.googleapis.com/location": config.gcp.region, app: "tab" },
      annotations: { "run.googleapis.com/ingress": "all" },
    },
    spec: {
      template: {
        metadata: { labels: { app: "tab", revision: revisionTag }, annotations },
        spec,
      },
    },
  };
}

/** A Cloud Run job definition (run.googleapis.com v1). */
export function jobDefinition({ name, config, image, env, revisionTag }) {
  const sql = config.gcp.sql;
  if (!JOBS.includes(name)) throw new Error(`no job named ${name}`);
  const args = JOB_ARGS[name];
  return {
    apiVersion: "run.googleapis.com/v1",
    kind: "Job",
    metadata: {
      name,
      labels: { "cloud.googleapis.com/location": config.gcp.region, app: "tab" },
      annotations: { "run.googleapis.com/launch-stage": "GA" },
    },
    spec: {
      template: {
        metadata: {
          labels: { app: "tab", revision: revisionTag },
          annotations: { "run.googleapis.com/cloudsql-instances": `${config.gcp.project}:${config.gcp.region}:${sql.instance}`, "run.googleapis.com/execution-environment": "gen2" },
        },
        spec: {
          parallelism: 1,
          taskCount: 1,
          template: {
            spec: {
              maxRetries: 0,
              timeoutSeconds: "600",
              serviceAccountName: `tab-indexer@${config.gcp.project}.iam.gserviceaccount.com`,
              containers: [{ image, command: ["node"], args, env, resources: { limits: { cpu: "1", memory: "512Mi" } } }],
            },
          },
        },
      },
    },
  };
}
