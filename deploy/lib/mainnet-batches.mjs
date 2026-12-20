// Tab's mainnet launch, and each later move to new contract code, as batches
// the owner approves one at a time.
//
// Every batch is plain data built here from fixed inputs (network, signer
// addresses, artifact hashes, parameters, people, amounts and dates) and
// nothing else: no chain reads, no clock, no record. Its id is SHA-256 of its
// canonical JSON (keys sorted, estimates left out), so an approval names the
// exact transactions and goes stale when any input changes. mainnet.mjs sends
// only the scripted steps of a batch whose id the owner approved, iterating
// this same object; human steps (signed in ME Pass, or Keplr where ME Pass
// cannot sign) are listed for the app and checked on chain, never sent.
//
// Values only known while a batch runs are placeholders, as probe.mjs words
// them: `{$ref: "<step>#<field>"}` is an output of an earlier step (a code
// id, a proposal id, a queued change), `{$runtime: "<what>"}` is filled when
// the transaction is built (a claim's time, nonce and signature), and
// `{$app: "<what>"}` is computed by the app when a person signs. A
// `{$b64json: value}` (mainnet-send.mjs) is JSON the chain takes as base64,
// kept readable in the plan and encoded when the transaction is built.

import { createHash } from "node:crypto";
import { toBase64, toUtf8 } from "@cosmjs/encoding";
import { estimateFee } from "./mainnet-probe.mjs";
import { instantiate2Address } from "./kit.mjs";
import { MAINNET, bondInstantiate, bookInstantiate, curationInstantiate, registryInstantiate, roundsInstantiate } from "./params.mjs";
import { jsonLater } from "./mainnet-send.mjs";
import { noteHashHex } from "./signing.mjs";
import { fromHex } from "@cosmjs/encoding";

export const SCHEMA = "tab-on-me/mainnet-batch/v1";
export const BATCHES = ["deploy", "services", "owner", "usdt", "exit", "round", "harden", "upgrade", "upgrade-apply", "upgrade-cancel"];

/** The batches that move deployed contracts to new code; built only when the inputs name an upgrade. */
export const UPGRADE_BATCHES = ["upgrade", "upgrade-apply", "upgrade-cancel"];

/** The contracts mainnet gets (the vault stays on testnet), in deploy order. */
export const CONTRACTS = [
  { name: "curation", artifact: "cw3_fixed_multisig.wasm", label: "tab-curation" },
  { name: "tab-rounds", artifact: "tab_rounds.wasm", label: "tab-rounds" },
  { name: "tab-registry", artifact: "tab_registry.wasm", label: "tab-registry" },
  { name: "tab-bond", artifact: "tab_bond.wasm", label: "tab-bond" },
  { name: "tab-book", artifact: "tab_book.wasm", label: "tab-book" },
];

/** The node's minimum gas price the batches are approved at; a different live price makes the run stop. */
export const GAS_PRICE = { text: "0.02umec", numerator: 2n, denominator: 100n };

/**
 * Gas per transaction as measured on testnet (deploy/records/testnet-*.json,
 * same contract code, me-hub v2.0.20), rounded up. Mainnet ran v2.0.19 until
 * its v2.0.20 upgrade (height 16559125): there a store simulated at 6.6 to
 * 7.2 gas per wasm byte against 37 to 41 on testnet, and the probe's
 * executes used about 0.82 of testnet's gas, so these are the high figures.
 */
export const TESTNET_GAS = {
  storePerByte: 42,
  instantiate: { curation: 250_000, "tab-rounds": 215_000, "tab-registry": 275_000, "tab-bond": 290_000, "tab-book": 420_000 },
  send: 110_000,
  multiSendBase: 120_000,
  multiSendPerOutput: 30_000,
  registerService: 265_000,
  bondDeposit: 265_000,
  curationProposeBase: 290_000,
  curationProposePerMsg: 15_000,
  curationVote: 230_000,
  curationExecuteBase: 310_000,
  curationExecutePerMsg: 65_000,
  applyChange: 200_000,
  registerOwner: 200_000,
  addAgent: 225_000,
  authorise: 275_000,
  recordBase: 420_000,
  recordPerItem: 180_000,
  settle: 570_000,
  settleBatchBase: 450_000,
  settleBatchPerItem: 130_000,
  openDispute: 280_000,
  acceptDispute: 320_000,
  authzGrant: 140_000,
  authzExecSettle: 620_000,
  authzRevoke: 105_000,
  bondRequestWithdraw: 255_000,
  createRound: 280_000,
  proposeSplit: 225_000,
  sealTree: 220_000,
  approveSplit: 260_000,
  claimBase: 250_000,
  claimPerLeaf: 75_000,
  closeRound: 225_000,
  // Testnet's four-contract upgrade proposal used 410,764 gas to propose and
  // 602,896 to execute (one CodeInfo read per queued migrate); each migration
  // applied alone used 270,000 to 305,000. A version change that backfills
  // stored state costs more: plan simulates every migration on live state and
  // prints its gas beside these figures.
  curationProposePerMigrate: 30_000,
  curationExecutePerMigrate: 80_000,
  applyMigrateBase: 150_000,
  applyMigratePerChange: 350_000,
  curationExecutePerCancel: 40_000,
};

/** Each batch may spend at most this share of its estimated fees on scripted steps (hashed, enforced at send). */
const FEE_CEILING_PERCENT = 200n;

/** Gas money each Tab key gets from the deployer; what it does not use stays on that key. */
export const FUNDING_UMEC = {
  "steward-1": 100_000n,
  "steward-2": 100_000n,
  operator: 200_000n,
  agent: 100_000n,
  delegate: 100_000n,
};

/** The registry's timelock once the launch runs are done (MAINNET.registry_timelock_secs). */
export const PRODUCTION_TIMELOCK_SECS = MAINNET.registry_timelock_secs;

// ---------------------------------------------------------------- placeholders

export const ref = (step, field, index) => ({ $ref: index === undefined ? `${step}#${field}` : `${step}#${field}[${index}]` });
export const runtime = (what) => ({ $runtime: what });
export const app = (what) => ({ $app: what });
const PLACEHOLDER_KEYS = ["$ref", "$runtime", "$app"];

export function isPlaceholder(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 1 && PLACEHOLDER_KEYS.includes(Object.keys(value)[0]);
}

/**
 * `value` with every `$ref` replaced from `refs` and every `$runtime` from
 * `fill(what, path)`; `$app` placeholders stay (only a person's app fills them).
 */
export function resolvePlaceholders(value, refs, fill = () => undefined, path = []) {
  if (isPlaceholder(value)) {
    if (value.$ref !== undefined) {
      if (!(value.$ref in refs)) throw new Error(`${value.$ref} is not known yet`);
      return refs[value.$ref];
    }
    if (value.$runtime !== undefined) {
      const filled = fill(value.$runtime, path);
      if (filled === undefined) throw new Error(`nothing fills ${value.$runtime} at ${path.join(".")}`);
      return filled;
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((item, i) => resolvePlaceholders(item, refs, fill, [...path, i]));
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, resolvePlaceholders(v, refs, fill, [...path, k])]));
  }
  return value;
}

/**
 * Whether `actual` is exactly `planned` apart from its placeholders: the same
 * keys, the same array lengths, equal values, and a filled value (no object
 * left unresolved) wherever the plan has a placeholder. Returns the first
 * difference as a path, or null.
 */
export function differenceFromPlan(planned, actual, path = "") {
  if (isPlaceholder(planned)) {
    if (actual === undefined || isPlaceholder(actual)) return `${path || "/"}: ${JSON.stringify(planned)} is not filled`;
    return null;
  }
  if (Array.isArray(planned)) {
    if (!Array.isArray(actual) || actual.length !== planned.length) return `${path || "/"}: expected ${planned.length} items`;
    for (let i = 0; i < planned.length; i += 1) {
      const d = differenceFromPlan(planned[i], actual[i], `${path}/${i}`);
      if (d) return d;
    }
    return null;
  }
  if (planned !== null && typeof planned === "object") {
    if (actual === null || typeof actual !== "object" || Array.isArray(actual)) return `${path || "/"}: expected an object`;
    const want = Object.keys(planned).sort();
    const got = Object.keys(actual).sort();
    if (JSON.stringify(want) !== JSON.stringify(got)) return `${path || "/"}: keys ${JSON.stringify(got)} instead of ${JSON.stringify(want)}`;
    for (const k of want) {
      const d = differenceFromPlan(planned[k], actual[k], `${path}/${k}`);
      if (d) return d;
    }
    return null;
  }
  return planned === actual ? null : `${path || "/"}: ${JSON.stringify(actual)} instead of ${JSON.stringify(planned)}`;
}

// ---------------------------------------------------------------- ids

/** Fields that only inform people (estimates, where to sign, why): not part of what is approved. */
const DISPLAY_ONLY = new Set(["est", "where", "why"]);

/** JSON with object keys sorted at every depth and the display-only fields left out. */
export function canonicalJson(value) {
  const strip = (v) => {
    if (Array.isArray(v)) return v.map(strip);
    if (v !== null && typeof v === "object") {
      return Object.fromEntries(
        Object.keys(v)
          .filter((k) => !DISPLAY_ONLY.has(k))
          .sort()
          .map((k) => [k, strip(v[k])]),
      );
    }
    if (typeof v === "bigint") return v.toString();
    return v;
  };
  return JSON.stringify(strip(value));
}

/** The approval id of a batch: the first 16 hex digits of SHA-256 of its canonical JSON. */
export function batchId(batch) {
  return createHash("sha256").update(canonicalJson(batch)).digest("hex").slice(0, 16);
}

/**
 * Whether `approved` may send `batch`: exactly its id, and never a
 * provisional batch (one still missing an input, such as a person's address).
 */
export function approvalError(batch, approved) {
  const id = batchId(batch);
  if (approved === undefined || approved === null || approved === "") return `batch ${batch.name} (${id}) is not approved: pass --approved-batch ${id} once the owner approves it`;
  if (approved !== id) return `--approved-batch ${approved} does not name batch ${batch.name} as planned now (${id}); nothing was sent`;
  if (batch.provisional.length > 0) return `batch ${batch.name} is provisional (${batch.provisional.join("; ")}); nothing was sent`;
  return null;
}

// ---------------------------------------------------------------- messages

const coins = (denom, amount) => [{ denom, amount: String(amount) }];
const b64json = (value) => toBase64(toUtf8(JSON.stringify(value)));

function execute(x, contract, msg, funds = []) {
  return { type: "execute", contract, address: x.addresses[contract], msg, funds };
}

/** A CosmosMsg for a curation proposal: a wasm execute on a Tab contract, its message base64 as on chain. */
function proposalMsg(x, contract, msg) {
  return { wasm: { execute: { contract_addr: x.addresses[contract], msg: b64json(msg), funds: [] } } };
}

const signer = (x, role) => {
  const s = x.signers[role];
  if (!s) throw new Error(`no signer ${role}`);
  return { role, address: s.address, ...(s.human ? { human: s.human } : {}) };
};

// ---------------------------------------------------------------- steps

function step(x, id, role, msgs, gas, extra = {}) {
  const s = signer(x, role);
  const fee = estimateFee(x.network, GAS_PRICE, gas);
  return { id, kind: s.human ? "human" : "tx", signer: s, msgs, ...extra, est: { gas, fee_umec: fee.toString() } };
}

const wait = (id, until, why) => ({ id, kind: "wait", until, why });
const check = (id, what) => ({ id, kind: "check", what });
const move = (denom, amount, from, to, fate) => ({ denom, amount: String(amount), from, to, fate });

/** Every fate a moved coin can have, in the words the plan prints. */
export const FATES = {
  kept: "stays on a Tab key (gas money; can be sent back)",
  bond: "a Bond: returned to the service owner after request_withdraw and the 11.5-day notice",
  collected: "paid to the services' collection address (the operator key, Tab's own): can be sent back",
  "protocol fee": "the 0.5% protocol fee, paid to the treasury",
  escrow: "held by tab-book for a dispute, refunded to the owner when the service accepts",
  payout: "paid out by the round to its payees",
  leaving: "a Bond under its withdrawal notice: it backs no credit from the request on, and the service owner withdraws it to their own address once the 11.5-day notice ends",
};

// ---------------------------------------------------------------- inputs

/**
 * Everything a batch depends on, checked and given predicted contract
 * addresses. `x.people.serviceOwner` (Arham) may be missing: batches that
 * need it are then provisional.
 */
export function prepare(inputs) {
  const x = structuredClone(inputs);
  // An instantiate2 address follows from checksum, creator and salt only, so a
  // rehearsal on testnet with the testnet deployer needs salts of its own.
  const salt = (name) => `tab-on-me/${x.network.name}${x.rehearsal ? "-rehearsal" : ""}/g${x.generation}/${name}`;
  x.salts = Object.fromEntries(CONTRACTS.map((c) => [c.name, salt(c.name)]));
  x.addresses = Object.fromEntries(
    CONTRACTS.map((c) => {
      const sha = x.artifacts[c.name]?.sha256;
      if (!/^[0-9a-f]{64}$/.test(sha ?? "")) throw new Error(`no artifact hash for ${c.name}`);
      return [c.name, instantiate2Address(fromHex(sha), x.signers.deployer.address, toUtf8(x.salts[c.name]), x.network.prefix)];
    }),
  );
  x.provisional = [];
  if (!x.people?.owner?.address || !x.people.owner.did) throw new Error("the owner's address and DID are required");
  if (!x.people.serviceOwner?.address || !x.people.serviceOwner.did) {
    x.provisional.push("the service owner's address and ME ID are not known yet");
    x.people.serviceOwner = { address: "<service owner address>", did: "<service owner DID>" };
  }
  x.signers.owner = { address: x.people.owner.address, human: x.people.owner.signsIn ?? "ME Pass" };
  x.signers["service owner"] = { address: x.people.serviceOwner.address, human: x.people.serviceOwner.signsIn ?? "ME Pass" };
  x.signers["owner (Keplr)"] = { address: x.people.owner.address, human: "Keplr (ME Pass signs contract calls only)" };
  return x;
}

// ---------------------------------------------------------------- batch 1: deploy

function deployBatch(x) {
  const d = x.signers.deployer.address;
  const listed = [x.addresses["tab-rounds"], x.addresses["tab-bond"], x.addresses["tab-book"]];
  const p = x.params;
  const instantiate = {
    curation: curationInstantiate(["steward-1", "steward-2", "steward-3"].map((r) => x.signers[r].address), p),
    "tab-rounds": roundsInstantiate(p),
    "tab-registry": registryInstantiate({ curation: x.addresses.curation, tabContracts: listed }, p),
    "tab-bond": bondInstantiate({ registry: x.addresses["tab-registry"] }, p),
    "tab-book": bookInstantiate({ registry: x.addresses["tab-registry"], bond: x.addresses["tab-bond"], curation: x.addresses.curation, treasury: x.treasury }, p),
  };
  // The registry administers every Tab contract and itself; curation has no admin.
  const admins = { curation: "", "tab-rounds": x.addresses["tab-registry"], "tab-registry": x.addresses["tab-registry"], "tab-bond": x.addresses["tab-registry"], "tab-book": x.addresses["tab-registry"] };
  const outputs = ["steward-1", "steward-2"].map((r) => ({ address: x.signers[r].address, role: r, coins: coins("umec", FUNDING_UMEC[r]) }));
  const steps = [
    step(x, "fund stewards", "deployer", [{ type: "multi_send", from: d, outputs }], TESTNET_GAS.multiSendBase + TESTNET_GAS.multiSendPerOutput * outputs.length, {
      moves: outputs.map((o) => move("umec", o.coins[0].amount, "deployer", o.role, "kept")),
      why: "gas for the two stewards who propose and vote (steward-3 is the spare)",
    }),
  ];
  for (const c of CONTRACTS) {
    const a = x.artifacts[c.name];
    steps.push(
      step(x, `store ${c.name}`, "deployer", [{ type: "store", artifact: c.artifact, sha256: a.sha256, bytes: a.bytes, ...(a.built_from ? { built_from: a.built_from } : {}), upload: "gzip level 9" }], TESTNET_GAS.storePerByte * a.bytes, {
        outputs: ["code_id"],
      }),
    );
  }
  for (const c of CONTRACTS) {
    steps.push(
      step(
        x,
        `instantiate ${c.name}`,
        "deployer",
        [{ type: "instantiate2", contract: c.name, address: x.addresses[c.name], code_id: ref(`store ${c.name}`, "code_id"), admin: admins[c.name], label: c.label, msg: instantiate[c.name], salt: x.salts[c.name], fix_msg: false, funds: [] }],
        TESTNET_GAS.instantiate[c.name],
      ),
    );
  }
  steps.push(check("read back", "every stored code hash against deploy/checksums.txt; every contract's code, admin, creator and config against the messages above; curation's voters and 2 of 3 threshold"));
  return { title: "Deploy curation, rounds, registry, bond and book", steps, instantiate, admins };
}

// ---------------------------------------------------------------- batch 2: services

/** Tab's own services as the service owner registers them: both denoms, Tab's operator key as operator and collection. */
export function serviceRegistrations(x) {
  return x.services.map((s) => ({
    service_id: s.service_id,
    operator: x.signers.operator.address,
    collections: ["umec", "uusdt"].map((denom) => ({ denom, address: x.signers.operator.address })),
    prices: s.tools
      .flatMap((t) => [
        { tool: t.tool, denom: "umec", unit_price: String(t.umec) },
        { tool: t.tool, denom: "uusdt", unit_price: String(t.uusdt) },
      ])
      .sort((a, b) => (a.tool === b.tool ? a.denom.localeCompare(b.denom) : a.tool.localeCompare(b.tool))),
    settlement_window_secs: x.params.service_settlement_window_secs,
    dispute_window_secs: x.params.service_dispute_window_secs,
  }));
}

/** Curation's three steps for `changes` (queue_change messages on the registry), then the timelock and one apply per change. */
function throughCurationSteps(x, key, title, description, changes) {
  const msgs = changes.map((c) => proposalMsg(x, "tab-registry", { queue_change: c }));
  const propose = `curation propose ${key}`;
  const exec = `curation execute ${key}`;
  const steps = [
    step(x, propose, "steward-1", [execute(x, "curation", { propose: { title, description, msgs, latest: null } })], TESTNET_GAS.curationProposeBase + TESTNET_GAS.curationProposePerMsg * msgs.length, {
      outputs: ["proposal_id"],
      decoded: changes,
    }),
    step(x, `curation vote ${key}`, "steward-2", [execute(x, "curation", { vote: { proposal_id: ref(propose, "proposal_id"), vote: "yes" } })], TESTNET_GAS.curationVote),
    step(x, exec, "steward-1", [execute(x, "curation", { execute: { proposal_id: ref(propose, "proposal_id") } })], TESTNET_GAS.curationExecuteBase + TESTNET_GAS.curationExecutePerMsg * msgs.length, {
      outputs: ["change_id", "eta"],
    }),
    wait(`wait ${key}`, ref(exec, "eta"), `the registry's timelock (${x.params.registry_launch_timelock_secs / 3600} h at launch) from the execution`),
  ];
  changes.forEach((c, i) => {
    steps.push(step(x, `apply ${key} ${i + 1}`, "deployer", [execute(x, "tab-registry", { apply_change: { change_id: ref(exec, "change_id", i) } })], TESTNET_GAS.applyChange, { applies: c }));
  });
  return steps;
}

function servicesBatch(x) {
  const regs = serviceRegistrations(x);
  const steps = [
    step(x, "fund operator", "deployer", [{ type: "send", from: x.signers.deployer.address, to: x.signers.operator.address, role: "operator", amount: coins("umec", FUNDING_UMEC.operator) }], TESTNET_GAS.send, {
      moves: [move("umec", FUNDING_UMEC.operator, "deployer", "operator", "kept")],
      why: "gas for record_deliveries",
    }),
  ];
  for (const r of regs) {
    steps.push(step(x, `register ${r.service_id}`, "service owner", [execute(x, "tab-registry", { register_service: r })], TESTNET_GAS.registerService, { where: "Tab mini program in ME Pass: Services, New service" }));
  }
  for (const r of regs) {
    steps.push(
      step(x, `bond ${r.service_id}`, "deployer", [execute(x, "tab-bond", { deposit: { service_id: r.service_id } }, coins("umec", x.amounts.bondUmec))], TESTNET_GAS.bondDeposit, {
        moves: [move("umec", x.amounts.bondUmec, "deployer", `Bond of ${r.service_id}`, "bond")],
      }),
    );
  }
  const changes = regs.map((r) => ({ target: { service: { service_id: r.service_id } }, change: { set_tier: { tier: "curated", owner_did: x.people.serviceOwner.did } } }));
  steps.push(
    ...throughCurationSteps(
      x,
      "curate",
      `Curated tier for ${regs.map((r) => r.service_id).join(", ")}`,
      `${regs.map((r) => r.service_id).join(", ")} are Tab's own bonded paid services; settlements with them count toward credit.`,
      changes,
    ),
  );
  steps.push(check("read back services", "each service's owner, operator, collections, prices, windows, tier and Bond"));
  return { title: "Register, bond and curate Tab's services", steps };
}

// ---------------------------------------------------------------- batch 3: owner run (MEC)

/** One metered call per service: the first tool of each, one unit, at its MEC price. */
function deliveryItems(x, picks, denom) {
  return picks.map(({ service_id, tool, price }) => ({
    agent: x.signers.agent.address,
    service_id,
    denom,
    tool,
    units: 1,
    expected_unit_price: String(price),
    issued_at: runtime("block time when sent"),
    nonce: runtime("the agent's next nonce with the service"),
    delegate_pubkey: null,
    signature: runtime("the agent key's claim signature"),
  }));
}

const feeOf = (amount, bps) => (BigInt(amount) * BigInt(bps)) / 10_000n;

/** The moves of paying `amount` to a service: collection minus the protocol fee, the fee to the treasury. */
function settleMoves(x, denom, amount, from) {
  const fee = feeOf(amount, x.params.protocol_fee_bps);
  return [move(denom, BigInt(amount) - fee, from, "collection (operator key)", "collected"), move(denom, fee, from, "treasury", "protocol fee")];
}

function ownerBatch(x) {
  const o = x.people.owner;
  const picks = x.services.map((s) => ({ service_id: s.service_id, tool: s.tools[0].tool, price: s.tools[0].umec }));
  const total = picks.reduce((n, p) => n + BigInt(p.price), 0n);
  const agentOutputs = ["agent", ...(x.delegation ? ["delegate"] : [])].map((r) => ({ address: x.signers[r].address, role: r, coins: coins("umec", FUNDING_UMEC[r]) }));
  const steps = [
    step(x, "fund agent keys", "deployer", [{ type: "multi_send", from: x.signers.deployer.address, outputs: agentOutputs }], TESTNET_GAS.multiSendBase + TESTNET_GAS.multiSendPerOutput * agentOutputs.length, {
      moves: agentOutputs.map((a) => move("umec", a.coins[0].amount, "deployer", a.role, "kept")),
      why: "gas for the agent's authorisations and the delegate's settlement",
    }),
    step(x, "register owner", "owner", [execute(x, "tab-book", { register_owner: { guardian: null } })], TESTNET_GAS.registerOwner, { where: "Tab mini program in ME Pass: Identity, Register" }),
    step(
      x,
      "add agent",
      "owner",
      [
        execute(x, "tab-book", {
          add_agent: {
            agent: x.signers.agent.address,
            pubkey: x.agent.pubkey,
            caps: [
              { denom: "umec", max_spend: String(x.amounts.agentCapUmec) },
              { denom: "uusdt", max_spend: String(x.amounts.agentCapUusdt) },
            ],
            expiry: x.dates.agentExpiry,
            label: x.agent.label,
            signature: x.agent.consent,
          },
        }),
      ],
      TESTNET_GAS.addAgent,
      { where: "Tab mini program in ME Pass: Agents, New agent (paste the agent's consent)" },
    ),
  ];
  for (const s of x.services) {
    steps.push(
      step(x, `authorise ${s.service_id}`, "agent", [execute(x, "tab-book", { authorise: { service_id: s.service_id, denom: "umec", max: String(x.amounts.authoriseUmec), expiry: x.dates.agentExpiry } })], TESTNET_GAS.authorise),
    );
  }
  steps.push(
    step(x, "record deliveries", "operator", [execute(x, "tab-book", { record_deliveries: { items: deliveryItems(x, picks, "umec") } })], TESTNET_GAS.recordBase + TESTNET_GAS.recordPerItem * (picks.length - 1), {
      charges: picks.map((p) => ({ service_id: p.service_id, tool: p.tool, denom: "umec", amount: String(p.price) })),
    }),
    step(
      x,
      "settle",
      "owner",
      [execute(x, "tab-book", { settle_batch: { items: picks.map((p) => ({ did: o.did, service_id: p.service_id, denom: "umec", through_seq: 1 })) } }, coins("umec", total))],
      TESTNET_GAS.settleBatchBase + TESTNET_GAS.settleBatchPerItem * picks.length,
      { where: "Tab mini program in ME Pass: Home, Settle everything due", moves: settleMoves(x, "umec", total, "owner") },
    ),
  );
  // A dispute the service accepts: the owner escrows the charge and gets it back.
  const disputed = picks.at(-1);
  const disputeKey = { did: o.did, service_id: disputed.service_id, denom: "umec", seq: 2 };
  steps.push(
    step(x, "record disputed delivery", "operator", [execute(x, "tab-book", { record_deliveries: { items: deliveryItems(x, [disputed], "umec") } })], TESTNET_GAS.recordBase, {
      charges: [{ service_id: disputed.service_id, tool: disputed.tool, denom: "umec", amount: String(disputed.price) }],
    }),
    step(x, "open dispute", "owner", [execute(x, "tab-book", { open_dispute: { ...disputeKey, reason_hash: noteHashHex("Launch run: a dispute the service accepts") } }, coins("umec", disputed.price))], TESTNET_GAS.openDispute, {
      where: `Tab mini program in ME Pass: Charges, ${disputed.service_id}, the second call, Dispute`,
      moves: [move("umec", disputed.price, "owner", "tab-book escrow", "escrow")],
    }),
    step(x, "accept dispute", "operator", [execute(x, "tab-book", { accept_dispute: disputeKey })], TESTNET_GAS.acceptDispute, {
      why: "the service accepts, so tab-book refunds the escrow to the owner at once",
    }),
  );
  if (x.delegation) {
    const first = picks[0];
    steps.push(
      step(
        x,
        "grant settlement",
        "owner (Keplr)",
        [
          {
            type: "authz_grant",
            granter: o.address,
            grantee: x.signers.delegate.address,
            authorization: {
              type: "/cosmwasm.wasm.v1.ContractExecutionAuthorization",
              grants: [
                {
                  contract: x.addresses["tab-book"],
                  limit: { type: "/cosmwasm.wasm.v1.MaxFundsLimit", amounts: coins("umec", x.amounts.delegateBudgetUmec) },
                  filter: { type: "/cosmwasm.wasm.v1.AcceptedMessageKeysFilter", keys: ["settle_own", "settle_batch_own"] },
                },
              ],
            },
            expiration: x.dates.grantExpiry,
          },
        ],
        TESTNET_GAS.authzGrant,
        { where: "Tab web app with Keplr (the ME Pass phrase imported, EVM-style address): Identity, Delegated settlement" },
      ),
      step(x, "record delegated delivery", "operator", [execute(x, "tab-book", { record_deliveries: { items: deliveryItems(x, [first], "umec") } })], TESTNET_GAS.recordBase, {
        charges: [{ service_id: first.service_id, tool: first.tool, denom: "umec", amount: String(first.price) }],
      }),
      step(
        x,
        "delegate settles",
        "delegate",
        [
          {
            type: "authz_exec",
            grantee: x.signers.delegate.address,
            msgs: [{ ...execute(x, "tab-book", { settle_own: { did: o.did, service_id: first.service_id, denom: "umec", through_seq: 2 } }, coins("umec", first.price)), sender: o.address }],
          },
        ],
        TESTNET_GAS.authzExecSettle,
        { moves: settleMoves(x, "umec", first.price, "owner (through the grant)") },
      ),
      step(x, "revoke settlement", "owner (Keplr)", [{ type: "authz_revoke", granter: o.address, grantee: x.signers.delegate.address, msg_type_url: "/cosmwasm.wasm.v1.MsgExecuteContract" }], TESTNET_GAS.authzRevoke, {
        where: "Tab web app with Keplr: Identity, Delegated settlement, Revoke",
      }),
    );
  }
  steps.push(check("read back owner run", `the owner record, the agent and its caps, nothing open on any tab (every charge settled, the disputed one refunded), no delinquency${x.delegation ? ", the grant gone" : ""}`));
  return { title: `Owner run in MEC: register, agent, metered calls, settlement, an accepted dispute${x.delegation ? ", delegated settlement" : ""}`, steps };
}

// ---------------------------------------------------------------- batch 4: USDT run

function usdtBatch(x) {
  const o = x.people.owner;
  const s = x.services.find((v) => v.service_id === x.usdt.service_id);
  if (!s) throw new Error(`the USDT service ${x.usdt.service_id} is not among the services`);
  const picks = s.tools.slice(0, 2).map((t) => ({ service_id: s.service_id, tool: t.tool, price: t.uusdt }));
  const total = picks.reduce((n, p) => n + BigInt(p.price), 0n);
  const steps = [
    step(x, "bond in USDT", "owner", [execute(x, "tab-bond", { deposit: { service_id: s.service_id } }, coins("uusdt", x.amounts.bondUusdt))], TESTNET_GAS.bondDeposit, {
      where: `Tab mini program in ME Pass: Services, ${s.service_id}, Add to Bond (USDT)`,
      moves: [move("uusdt", x.amounts.bondUusdt, "owner", `Bond of ${s.service_id}`, "bond")],
    }),
    step(x, `authorise ${s.service_id} in USDT`, "agent", [execute(x, "tab-book", { authorise: { service_id: s.service_id, denom: "uusdt", max: String(x.amounts.authoriseUusdt), expiry: x.dates.agentExpiry } })], TESTNET_GAS.authorise),
    step(x, "record USDT deliveries", "operator", [execute(x, "tab-book", { record_deliveries: { items: deliveryItems(x, picks, "uusdt") } })], TESTNET_GAS.recordBase + TESTNET_GAS.recordPerItem * (picks.length - 1), {
      charges: picks.map((p) => ({ service_id: p.service_id, tool: p.tool, denom: "uusdt", amount: String(p.price) })),
    }),
    step(x, "settle in USDT", "owner", [execute(x, "tab-book", { settle: { did: o.did, service_id: s.service_id, denom: "uusdt", through_seq: picks.length } }, coins("uusdt", total))], TESTNET_GAS.settle, {
      where: "Tab mini program in ME Pass: Home, Settle (USDT)",
      moves: settleMoves(x, "uusdt", total, "owner"),
    }),
    check("read back USDT run", "the USDT Bond, nothing open on the USDT tab"),
  ];
  return { title: "USDT run: a USDT Bond, metered calls billed in USDT, settled in USDT", steps };
}

// ---------------------------------------------------------------- batch 5: a Bond taken back

/**
 * The service owner asks for one service's whole MEC Bond back on launch
 * day, after the owner run settled with it (so that settlement was recorded
 * as bonded). The request takes the Bond out of the free Bond at once and
 * starts the notice; the withdrawal itself is the service owner's, in the
 * app, once the notice ends (11.5 days on mainnet), and is not part of any
 * batch.
 */
function exitBatch(x) {
  const e = x.exit;
  if (!x.services.some((s) => s.service_id === e.service_id)) throw new Error(`the Bond to take back, ${e.service_id}, is not among the services`);
  if (x.usdt?.service_id === e.service_id) throw new Error(`${e.service_id} carries the USDT run; take back another service's Bond`);
  const steps = [
    check("before the request", `the owner run's settlement with ${e.service_id} is on chain and was recorded as bonded, so the request cannot take that away`),
    step(x, "request withdrawal", "service owner", [execute(x, "tab-bond", { request_withdraw: { service_id: e.service_id, denom: e.denom, amount: String(e.amount) } })], TESTNET_GAS.bondRequestWithdraw, {
      where: `Tab mini program in ME Pass: Services, ${e.service_id}, Bond, Take the Bond back (Use the whole free Bond), Review withdrawal request`,
      moves: [move(e.denom, e.amount, `Bond of ${e.service_id}`, "service owner", "leaving")],
    }),
    check("read back exit", `the whole Bond of ${e.service_id} is pending, nothing of it is free, and the notice ends ${x.params.bond_notice_secs} s after the request: the date the service owner may withdraw it`),
  ];
  return { title: `Take back the Bond of ${e.service_id}: the withdrawal request, with the notice running on chain`, steps };
}

// ---------------------------------------------------------------- batch 6: payout round (Merkle mode)

/** The round's lines: each payee once, with the note whose hash the leaf carries. */
export function roundLines(x) {
  return x.round.payees.map((p) => ({ address: p.address, did: p.did, amount: String(p.amount), note: p.note, note_hash: noteHashHex(p.note) }));
}

function roundBatch(x) {
  const o = x.people.owner;
  const lines = roundLines(x);
  const total = lines.reduce((n, l) => n + BigInt(l.amount), 0n);
  const create = "create round";
  const steps = [
    step(
      x,
      create,
      "owner",
      [
        execute(
          x,
          "tab-rounds",
          {
            create_round: {
              region: x.round.region,
              min_kyc: x.round.minKyc,
              denom: "umec",
              approvers: [o.address, x.people.serviceOwner.address],
              quorum: 2,
              approve_by: x.dates.approveBy,
              pay_by: x.dates.payBy,
              refund_to: o.address,
              title: x.round.title,
              purpose_hash: noteHashHex(x.round.purpose),
              mode: "merkle",
            },
          },
          coins("umec", total),
        ),
      ],
      TESTNET_GAS.createRound,
      { where: "Tab mini program in ME Pass: Rounds, New round (Merkle mode)", outputs: ["round_id"], moves: lines.map((l) => move("umec", l.amount, "owner", `payee ${l.address}`, "payout")) },
    ),
    step(x, "propose split", "owner", [execute(x, "tab-rounds", { propose_split: { round_id: ref(create, "round_id"), records_hash: app("SHA-256 of the records the split was built from"), draft_hash: app("SHA-256 of the draft as reviewed") } })], TESTNET_GAS.proposeSplit, {
      where: "the round's page: Propose split",
    }),
    step(x, "seal tree", "owner", [execute(x, "tab-rounds", { seal_tree: { round_id: ref(create, "round_id"), root: app("the root of the lines below for this round id and split version"), line_count: lines.length, total: String(total) } })], TESTNET_GAS.sealTree, {
      where: "the round's page: Seal (Merkle tree of the lines)",
      lines,
    }),
    step(x, "owner approves", "owner", [execute(x, "tab-rounds", { approve_split: { round_id: ref(create, "round_id"), split_hash: app("the tree split hash the app shows") } })], TESTNET_GAS.approveSplit, { where: "the round's page: Approve" }),
    step(x, "service owner approves", "service owner", [execute(x, "tab-rounds", { approve_split: { round_id: ref(create, "round_id"), split_hash: app("the tree split hash the app shows") } })], TESTNET_GAS.approveSplit, {
      where: "the round's page: Approve (quorum)",
    }),
    step(
      x,
      "claim",
      "deployer",
      [execute(x, "tab-rounds", { claim: { round_id: ref(create, "round_id"), claims: runtime("every leaf of the tree the approvers approved on chain, with its proof") } })],
      TESTNET_GAS.claimBase + TESTNET_GAS.claimPerLeaf * lines.length,
    ),
    step(x, "close round", "deployer", [execute(x, "tab-rounds", { close_round: { round_id: ref(create, "round_id") } })], TESTNET_GAS.closeRound),
    check("read back round", "the round closed with every leaf paid and nothing returned"),
  ];
  return { title: `Payout round in Merkle mode, region ${x.round.region}`, steps };
}

// ---------------------------------------------------------------- batch 7: harden

function hardenBatch(x) {
  const steps = throughCurationSteps(
    x,
    "timelock",
    `Raise the registry's timelock to ${PRODUCTION_TIMELOCK_SECS / 3600} h`,
    "The launch runs are done; every later change waits the production timelock.",
    [{ target: { config: {} }, change: { set_timelock: { timelock_secs: PRODUCTION_TIMELOCK_SECS } } }],
  );
  steps.push(check("read back timelock", `the registry's timelock_secs is ${PRODUCTION_TIMELOCK_SECS}`));
  return { title: `Raise the registry's timelock from 1 h to ${PRODUCTION_TIMELOCK_SECS / 3600} h`, steps };
}

// ---------------------------------------------------------------- batches 8 to 10: an upgrade

/*
 * Moving the deployed contracts to new code, in three batches. `x.upgrade`
 * names the release (its step ids and record keys carry it, so a later
 * release never collides), the deployed addresses (read from the deployment
 * record, never predicted: new artifacts predict other addresses), the
 * registry's migrate delay, and for each contract, in apply order with the
 * registry last (V2_ORDER), the code it runs, the new artifact, its migrate
 * message, the cw2 version it moves to, the config fields the migration
 * sets, and every problem that keeps the batches provisional (a `$todo` left
 * in a message, a message the contract's schema refuses, an artifact that is
 * the live code, checksums not committed yet).
 *
 *   upgrade         stores the new codes, simulates every migration together
 *                   as the registry against live state, and has curation queue
 *                   the registry's `migrate` of each contract in one proposal;
 *                   it ends with the queued changes read back. The migrate delay
 *                   (35 days on mainnet) then runs on chain.
 *   upgrade-apply   from the changes' eta, for the registry's 7-day apply
 *                   window: applies every change in one transaction (all
 *                   migrate or none do) and reads every contract back.
 *   upgrade-cancel  curation cancels the queued changes, should review find a
 *                   problem while they wait.
 *
 * apply and cancel name the change ids by `$ref` to the upgrade batch's
 * execution, so all three ids are known, and can be approved, before
 * anything is sent. Once the upgrade batch has run, apply is built from the
 * plan it recorded (`x.upgrade.queued`), so its id holds whatever the
 * working tree holds during the wait; cancel needs only the deployed
 * contracts, so review can always cancel, even mid-rebuild.
 */

const upgradeView = (x) => ({ ...x, addresses: x.upgrade.addresses });

/** What an upgrade moves and checks: the queued plan once the upgrade batch ran, else today's. */
export function upgradePlan(u) {
  if (u.queued) return u.queued;
  return {
    migrate_delay_secs: u.migrate_delay_secs,
    contracts: u.contracts.map((c) => ({
      name: c.name,
      address: u.addresses[c.name],
      from_code_id: c.from_code_id,
      artifact: c.artifact,
      sha256: c.sha256,
      version: c.version,
      msg: c.msg,
      config: c.config,
    })),
  };
}

/** The Tab contracts an upgrade of the set moves, in apply order: all but curation. */
const upgradeNames = (u) => u.names ?? u.contracts.map((c) => c.name);
const proposalOf = (x, contract, msg) => ({ wasm: { execute: { contract_addr: x.addresses[contract], msg: jsonLater(msg), funds: [] } } });

function upgradeBatch(x) {
  const u = x.upgrade;
  const y = upgradeView(x);
  const r = u.release;
  const d = y.signers.deployer.address;
  const outputs = ["steward-1", "steward-2"].map((role) => ({ address: y.signers[role].address, role, coins: coins("umec", FUNDING_UMEC[role]) }));
  const steps = [
    step(y, `fund stewards ${r}`, "deployer", [{ type: "multi_send", from: d, outputs }], TESTNET_GAS.multiSendBase + TESTNET_GAS.multiSendPerOutput * outputs.length, {
      moves: outputs.map((o) => move("umec", o.coins[0].amount, "deployer", o.role, "kept")),
      why: "gas for the stewards who propose and vote on this upgrade, and on its cancellation should review need one",
    }),
  ];
  for (const c of u.contracts) {
    steps.push(
      step(y, `store ${c.name} ${r}`, "deployer", [{ type: "store", artifact: c.artifact, sha256: c.sha256, bytes: c.bytes, ...(c.built_from ? { built_from: c.built_from } : {}), upload: "gzip level 9" }], TESTNET_GAS.storePerByte * c.bytes, {
        outputs: ["code_id"],
      }),
    );
  }
  steps.push(
    check(
      `before queueing ${r}`,
      `each stored code's hash as planned; each contract still runs the code it is moved from (${u.contracts.map((c) => `${c.name} code ${c.from_code_id}`).join(", ")}) under its own cw2 name, at a version no newer than the one it moves to, with no migrate of it queued; and every migration, simulated together in one transaction sent as the registry in the order below, accepted against live state`,
    ),
  );
  const changes = u.contracts.map((c) => ({
    target: { config: {} },
    change: { migrate: { contract: u.addresses[c.name], new_code_id: ref(`store ${c.name} ${r}`, "code_id"), msg: jsonLater(c.msg) } },
  }));
  const key = `upgrade ${r}`;
  const propose = `curation propose ${key}`;
  const exec = `curation execute ${key}`;
  const n = changes.length;
  steps.push(
    step(
      y,
      propose,
      "steward-1",
      [
        execute(y, "curation", {
          propose: {
            title: `Move ${u.contracts.map((c) => `${c.name} to ${c.version}`).join(", ")} (${r})`,
            description: `Curation queues the registry's migrate of each Tab contract to its ${r} code; every migration waits the registry's migrate delay (${u.migrate_delay_secs / 86_400} days) and applies in one transaction.`,
            msgs: changes.map((c) => proposalOf(y, "tab-registry", { queue_change: c })),
            latest: null,
          },
        }),
      ],
      TESTNET_GAS.curationProposeBase + TESTNET_GAS.curationProposePerMigrate * n,
      { outputs: ["proposal_id"] },
    ),
    step(y, `curation vote ${key}`, "steward-2", [execute(y, "curation", { vote: { proposal_id: ref(propose, "proposal_id"), vote: "yes" } })], TESTNET_GAS.curationVote),
    step(y, exec, "steward-1", [execute(y, "curation", { execute: { proposal_id: ref(propose, "proposal_id") } })], TESTNET_GAS.curationExecuteBase + TESTNET_GAS.curationExecutePerMigrate * n, {
      outputs: ["change_id", "eta"],
    }),
    check(
      `read back queued ${r}`,
      `each change queued in this order as a config change migrating its contract to the code stored above with the message above, its eta at least the registry's migrate delay (${u.migrate_delay_secs} s) after it was queued and its apply window 7 days; the run prints that window`,
    ),
  );
  return { title: `Upgrade ${r}: store ${u.contracts.map((c) => `${c.name} ${c.version}`).join(", ")} and queue their migrations`, steps };
}

function upgradeApplyBatch(x) {
  const u = { ...x.upgrade, ...upgradePlan(x.upgrade) };
  const y = upgradeView(x);
  const r = u.release;
  const exec = `curation execute upgrade ${r}`;
  const steps = [
    check(
      `before applying ${r}`,
      "each change still queued as planned and inside its apply window (the run stops before the eta and says when); each contract still runs the code it is moved from; the config, admin and cw2 version each migration starts from, kept for the read-back",
    ),
    step(
      y,
      `apply ${r}`,
      "deployer",
      u.contracts.map((c, i) => execute(y, "tab-registry", { apply_change: { change_id: ref(exec, "change_id", i) } })),
      TESTNET_GAS.applyMigrateBase + TESTNET_GAS.applyMigratePerChange * u.contracts.length,
      { why: "every queued migration in one transaction: all apply or none do, so no contract ever runs beside another's older version" },
    ),
    check(
      `read back ${r}`,
      `each contract runs the code stored by the upgrade batch with the registry still its admin; its last history entry is this migration with the planned message; cw2 keeps its name at the new version (${u.contracts.map((c) => `${c.name} ${c.version}`).join(", ")}); every config field keeps its value but the ones the migration sets, and those are as planned`,
    ),
  ];
  return { title: `Upgrade ${r}: apply the queued migrations once the migrate delay has passed`, steps };
}

function upgradeCancelBatch(x) {
  const u = x.upgrade;
  const y = upgradeView(x);
  const r = u.release;
  const exec = `curation execute upgrade ${r}`;
  const key = `cancel ${r}`;
  const propose = `curation propose ${key}`;
  const msgs = upgradeNames(u).map((_, i) => proposalOf(y, "tab-registry", { cancel_change: { change_id: ref(exec, "change_id", i) } }));
  const steps = [
    check(`before cancelling ${r}`, `each change the upgrade batch queued is still queued (not applied, not expired) and migrates one of ${upgradeNames(u).join(", ")}; the code each runs, kept for the read-back`),
    step(
      y,
      propose,
      "steward-1",
      [
        execute(y, "curation", {
          propose: {
            title: `Cancel the queued ${r} migrations`,
            description: `Curation drops every migration the ${r} upgrade queued; each contract keeps the code it runs.`,
            msgs,
            latest: null,
          },
        }),
      ],
      TESTNET_GAS.curationProposeBase + TESTNET_GAS.curationProposePerMsg * msgs.length,
      { outputs: ["proposal_id"] },
    ),
    step(y, `curation vote ${key}`, "steward-2", [execute(y, "curation", { vote: { proposal_id: ref(propose, "proposal_id"), vote: "yes" } })], TESTNET_GAS.curationVote),
    step(y, `curation execute ${key}`, "steward-1", [execute(y, "curation", { execute: { proposal_id: ref(propose, "proposal_id") } })], TESTNET_GAS.curationExecuteBase + TESTNET_GAS.curationExecutePerCancel * msgs.length, {
      why: "a cancellation acts at once: no timelock",
    }),
    check(`read back cancelled ${r}`, "none of the changes is queued any more, and each contract still runs the code it was to be moved from"),
  ];
  return { title: `Upgrade ${r}: cancel the queued migrations`, steps };
}

// ---------------------------------------------------------------- the batches

const BUILDERS = {
  deploy: deployBatch,
  services: servicesBatch,
  owner: ownerBatch,
  usdt: usdtBatch,
  exit: exitBatch,
  round: roundBatch,
  harden: hardenBatch,
  upgrade: upgradeBatch,
  "upgrade-apply": upgradeApplyBatch,
  "upgrade-cancel": upgradeCancelBatch,
};

/**
 * What keeps an upgrade batch provisional: for upgrade, every problem of
 * today's plan; for apply, those too until the upgrade batch has recorded the
 * plan it queued; cancel never (it moves no code).
 */
function upgradeProblems(name, u) {
  if (name === "upgrade-cancel") return [];
  if (name === "upgrade-apply" && u.queued) return [];
  return u.problems;
}

/** Which batches carry the service owner's address or ME ID. */
const NEEDS_SERVICE_OWNER = new Set(["services", "exit", "round"]);

/** Every batch for `inputs`, each with its id. */
export function buildBatches(inputs) {
  const x = prepare(inputs);
  const out = {};
  for (const name of BATCHES) {
    if (name === "usdt" && !x.usdt) continue;
    if (name === "exit" && !x.exit) continue;
    const upgrading = UPGRADE_BATCHES.includes(name);
    if (upgrading && !x.upgrade) continue;
    const built = BUILDERS[name](x);
    const scriptedFees = built.steps.filter((s) => s.kind === "tx").reduce((n, s) => n + BigInt(s.est.fee_umec), 0n);
    const batch = {
      schema: SCHEMA,
      name,
      network: x.network.name,
      chain_id: x.network.chainId,
      gas_price: GAS_PRICE.text,
      fee_floor_umec: x.network.feeFloor.toString(),
      // Scripted steps may spend at most this on fees in total.
      fee_ceiling_umec: (((scriptedFees * FEE_CEILING_PERCENT) / 100n + 9_999n) / 10_000n * 10_000n).toString(),
      title: built.title,
      contracts: upgrading ? x.upgrade.addresses : x.addresses,
      provisional: upgrading ? upgradeProblems(name, x.upgrade) : NEEDS_SERVICE_OWNER.has(name) ? x.provisional : [],
      steps: built.steps,
    };
    if (upgrading) {
      // What the batch moves and checks, so its id names it: for upgrade and
      // apply the codes moved from and to, the messages, versions and config
      // fields; for cancel only the contracts.
      batch.release = x.upgrade.release;
      batch.upgrade =
        name === "upgrade-cancel"
          ? { contracts: upgradeNames(x.upgrade).map((n) => ({ name: n, address: x.upgrade.addresses[n] })) }
          : name === "upgrade-apply"
            ? upgradePlan(x.upgrade)
            : upgradePlan({ ...x.upgrade, queued: null });
    }
    if (name === "deploy") batch.parameters = { mainnet: x.params, generation: x.generation, salts: x.salts, admins: built.admins };
    out[name] = { batch, id: batchId(batch) };
  }
  return { batches: out, prepared: x };
}

// ---------------------------------------------------------------- costs

/** Fees, coins moved by fate and what each signer needs, for one batch. */
export function costs(batch) {
  const fees = {};
  const needs = {};
  const moved = {};
  const add = (table, key, denom, amount) => {
    table[key] ??= {};
    table[key][denom] = (BigInt(table[key][denom] ?? 0n) + BigInt(amount)).toString();
  };
  let feeTotal = 0n;
  let scripted = 0n;
  for (const s of batch.steps) {
    if (!s.est) continue;
    const fee = BigInt(s.est.fee_umec);
    feeTotal += fee;
    if (s.kind === "tx") scripted += fee;
    add(fees, s.signer.role, "umec", fee);
    add(needs, s.signer.role, "umec", fee);
    for (const m of s.msgs) {
      const funds = m.funds ?? m.amount ?? (m.outputs ? m.outputs.flatMap((o) => o.coins) : []);
      for (const c of funds) add(needs, s.signer.role, c.denom, c.amount);
      for (const inner of m.msgs ?? []) for (const c of inner.funds ?? []) add(needs, "owner", c.denom, c.amount);
    }
    for (const mv of s.moves ?? []) add(moved, mv.fate, mv.denom, mv.amount);
  }
  return { fees_umec: feeTotal.toString(), scripted_fees_umec: scripted.toString(), fees_by_signer: fees, needs_by_signer: needs, moved_by_fate: moved };
}
