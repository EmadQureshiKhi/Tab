// What moving deployed Tab contracts to new code needs, shared by
// upgrade.mjs (the testnet sets) and mainnet.mjs (the upgrade batches):
// each contract's migrate schema and crate version, the version-2 messages,
// the registry's queued migrations, a read-only simulation of the migrations
// sent as the registry (the wasm admin of every Tab contract), the read-back
// after they apply, and the changes to a <network>-contracts.json record.
//
// The simulation is the only check that runs a migrate message through the
// contract against live state before the migration is queued: a contract
// refuses a wrong field only when the migration applies, which is 35 days
// after it was queued on mainnet. The node simulates a transaction without
// checking its signatures, so the registry's address can be its signer.

import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { CosmWasmClient, wasmTypes } from "@cosmjs/cosmwasm";
import { toBase64, toUtf8 } from "@cosmjs/encoding";
import { Registry, encodePubkey } from "@cosmjs/proto-signing";
import { SignMode } from "cosmjs-types/cosmos/tx/signing/v1beta1/signing";
import { SimulateRequest, SimulateResponse } from "cosmjs-types/cosmos/tx/v1beta1/service";
import { AuthInfo, TxBody, TxRaw } from "cosmjs-types/cosmos/tx/v1beta1/tx";
import { REPO_DIR } from "./networks.mjs";
import { rest } from "./chain.mjs";
import { smart } from "./kit.mjs";
import { V2_ORDER, v2Migrate } from "./params.mjs";

/** A change applies only from its eta until this long after it (tab-registry's `APPLY_GRACE_SECS`). */
export const APPLY_GRACE_SECS = 7 * 86_400;

const MIGRATE_OP = "CONTRACT_CODE_HISTORY_OPERATION_TYPE_MIGRATE";

/** JSON with object keys sorted at every depth, to compare values whatever their key order. */
export function sortedJson(value) {
  const sort = (v) => {
    if (Array.isArray(v)) return v.map(sort);
    if (v !== null && typeof v === "object") return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sort(v[k])]));
    return v;
  };
  return JSON.stringify(sort(value));
}

const same = (a, b) => sortedJson(a) === sortedJson(b);

// ---------------------------------------------------------------- source

/** The JSON schema of `contract`'s MigrateMsg in contracts/schema, or null when there is none. */
export function migrateSchema(contract, repo = REPO_DIR) {
  const file = resolve(repo, "contracts/schema", contract, `${contract}.json`);
  if (!existsSync(file)) return null;
  return JSON.parse(readFileSync(file, "utf8")).migrate ?? null;
}

/** The version in a contract crate's Cargo.toml (the workspace's when it inherits it). */
export function crateVersion(contract, repo = REPO_DIR) {
  const own = readFileSync(resolve(repo, "contracts/contracts", contract, "Cargo.toml"), "utf8");
  const pkg = /\[package\]([\s\S]*?)(?:\n\[|$)/.exec(own)?.[1] ?? "";
  const direct = /^version\s*=\s*"([^"]+)"/m.exec(pkg)?.[1];
  if (direct) return direct;
  if (!/^version\.workspace\s*=\s*true/m.test(pkg)) throw new Error(`no version in contracts/contracts/${contract}/Cargo.toml`);
  const workspace = readFileSync(resolve(repo, "contracts/Cargo.toml"), "utf8");
  const section = /\[workspace\.package\]([\s\S]*?)(?:\n\[|$)/.exec(workspace)?.[1] ?? "";
  const version = /^version\s*=\s*"([^"]+)"/m.exec(section)?.[1];
  if (!version) throw new Error("no [workspace.package] version in contracts/Cargo.toml");
  return version;
}

/** -1, 0 or 1 as version `a` is below, equal to or above `b` (dotted numbers). */
export function compareVersions(a, b) {
  const pa = String(a).split(".").map(Number);
  const pb = String(b).split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const d = (pa[i] ?? 0) - (pb[i] ?? 0);
    if (d !== 0) return d < 0 ? -1 : 1;
  }
  return 0;
}

/** `names` in the order migrations are queued and applied (`V2_ORDER`, the registry last). */
export function inApplyOrder(names) {
  const unknown = names.filter((n) => !V2_ORDER.includes(n));
  if (unknown.length > 0) throw new Error(`no apply order for ${unknown.join(", ")} (V2_ORDER in deploy/lib/params.mjs)`);
  return V2_ORDER.filter((n) => names.includes(n));
}

/**
 * The v2 migration of each named contract of a set: its message (resolved for
 * the set's `addresses`), the config fields the read-back expects, the crate
 * version it migrates to and every problem that stops it from being queued,
 * in apply order.
 */
export function v2Migrations(network, names, addresses, { repo = REPO_DIR } = {}) {
  return inApplyOrder(names).map((name) => {
    const { msg, config, problems } = v2Migrate(network, name, addresses, { schema: migrateSchema(name, repo) });
    return { name, msg, config, version: crateVersion(name, repo), problems };
  });
}

// ---------------------------------------------------------------- chain reads

/** cw2's stored name and version of a contract, read raw, or null. */
export async function cw2(network, address) {
  const key = Buffer.from("contract_info").toString("base64");
  const { body } = await rest(network, `/cosmwasm/wasm/v1/contract/${address}/raw/${encodeURIComponent(key)}`);
  return body?.data ? JSON.parse(Buffer.from(body.data, "base64").toString("utf8")) : null;
}

/** A contract's code history (`entries`, oldest first). */
export async function codeHistory(network, address) {
  return (await rest(network, `/cosmwasm/wasm/v1/contract/${address}/history`)).body?.entries ?? [];
}

/** The on-chain SHA-256 of a stored code, lower-case hex, or null. */
export async function codeHash(network, codeId) {
  const { body } = await rest(network, `/cosmwasm/wasm/v1/code/${codeId}`);
  const hash = String(body?.code_info?.data_hash ?? "").toLowerCase();
  return /^[0-9a-f]{64}$/.test(hash) ? hash : null;
}

/** The newest stored code id on a network, so a simulation can name the codes a store would create. */
export async function lastCodeId(network) {
  const { body } = await rest(network, "/cosmwasm/wasm/v1/code?pagination.reverse=true&pagination.limit=1");
  const id = Number(body?.code_infos?.[0]?.code_id);
  if (!Number.isSafeInteger(id)) throw new Error(`${network.name}: could not read the newest code id`);
  return id;
}

/** A queued registry change as the registry answers it, with a `migrate` change's message decoded. */
function decodeChange(c) {
  const migrate = c.change?.migrate;
  return {
    id: Number(c.id),
    target: c.target,
    kind: Object.keys(c.change ?? {})[0],
    change: c.change,
    ...(migrate ? { contract: migrate.contract, new_code_id: Number(migrate.new_code_id), msg: JSON.parse(Buffer.from(migrate.msg, "base64").toString("utf8") || "{}") } : {}),
    proposer: c.proposer,
    queued_at: Number(c.queued_at),
    eta: Number(c.eta),
    expires_at: Number(c.expires_at),
  };
}

/** Every change the registry holds queued, oldest first. */
export async function queuedChanges(network, registry) {
  const out = [];
  let start = null;
  for (;;) {
    const { changes } = await smart(network, registry, { pending_changes: { service_id: null, start_after: start, limit: 20 } });
    out.push(...changes.map(decodeChange));
    if (changes.length < 20) return out;
    start = Number(changes.at(-1).id);
  }
}

/** One queued change, or null once it has applied, been cancelled or been pruned. */
export async function queuedChange(network, registry, changeId) {
  try {
    const { change } = await smart(network, registry, { pending_change: { change_id: changeId } });
    return decodeChange(change);
  } catch (error) {
    if (/no queued change/.test(error.message)) return null;
    throw error;
  }
}

// ---------------------------------------------------------------- simulation

const messages = new Registry(wasmTypes);

/** A MsgStoreCode of gzipped bytes, from `sender`. */
export const storeMsg = (sender, gzipped) => ({ typeUrl: "/cosmwasm.wasm.v1.MsgStoreCode", value: { sender, wasmByteCode: gzipped } });

/** The MsgMigrateContract the registry sends when a `migrate` change applies. */
export const migrateMsg = (registry, contract, codeId, msg) => ({
  typeUrl: "/cosmwasm.wasm.v1.MsgMigrateContract",
  value: { sender: registry, contract, codeId: BigInt(codeId), msg: toUtf8(JSON.stringify(msg)) },
});

// Any well-formed key serves: a simulation checks no signature, and an
// account that has a key keeps its own.
const STAND_IN_KEY = encodePubkey({ type: "tendermint/PubKeySecp256k1", value: toBase64(new Uint8Array([2, ...new Uint8Array(32).fill(1)])) });

/**
 * Simulates `msgs` (cosmjs EncodeObjects, any senders, a contract among them)
 * as ONE transaction against the latest block, reads only. Returns
 * `{ ok: true, gas }` or `{ ok: false, error }` with the chain's words.
 */
export async function simulateAs(network, msgs) {
  const client = await CosmWasmClient.connect(network.rpc);
  try {
    // The signers, in the order the chain derives them: each message's sender, first appearance first.
    const senders = [...new Set(msgs.map((m) => m.value.sender))];
    const signerInfos = [];
    for (const sender of senders) {
      const sequence = await client.getSequence(sender).then((s) => s.sequence, () => 0);
      signerInfos.push({ publicKey: STAND_IN_KEY, modeInfo: { single: { mode: SignMode.SIGN_MODE_DIRECT } }, sequence: BigInt(sequence) });
    }
    const body = TxBody.fromPartial({ messages: msgs.map((m) => messages.encodeAsAny(m)), memo: "" });
    const auth = AuthInfo.fromPartial({ signerInfos, fee: { amount: [], gasLimit: 0n } });
    const raw = TxRaw.fromPartial({ bodyBytes: TxBody.encode(body).finish(), authInfoBytes: AuthInfo.encode(auth).finish(), signatures: senders.map(() => new Uint8Array()) });
    const request = SimulateRequest.encode(SimulateRequest.fromPartial({ txBytes: TxRaw.encode(raw).finish() })).finish();
    const answer = await client.forceGetQueryClient().queryAbci("/cosmos.tx.v1beta1.Service/Simulate", request);
    const out = SimulateResponse.decode(answer.value);
    return { ok: true, gas: Number(out.gasInfo?.gasUsed ?? 0n) };
  } catch (error) {
    // The node's answer, without the long query wrapper around it.
    const text = String(error.message).replace(/^Query failed with \(\d+\): rpc error: code = \w+ desc = /, "");
    return { ok: false, error: text.replace(/ With gas wanted: .*$/s, "") };
  } finally {
    client.disconnect();
  }
}

// ---------------------------------------------------------------- read-back

/**
 * Whether every field the config had before keeps its value, at any depth
 * (a migration may add fields), apart from the top-level fields in `changed`,
 * which the migration sets.
 */
export function configKept(before, after, changed = []) {
  const kept = (b, a) => {
    if (Array.isArray(b)) return Array.isArray(a) && b.length === a.length && b.every((item, i) => kept(item, a[i]));
    if (b === null || typeof b !== "object" || a === null || typeof a !== "object") return JSON.stringify(b) === JSON.stringify(a);
    return Object.keys(b).every((k) => kept(b[k], a[k]));
  };
  if (before === null || typeof before !== "object" || after === null || typeof after !== "object") return false;
  return Object.keys(before).every((k) => changed.includes(k) || kept(before[k], after[k]));
}

/**
 * The read-back of one applied migration, each check true or false: the
 * code, the unchanged admin, the last history entry (this migration, with
 * the planned message), the cw2 name and new version, every other config
 * field kept and each field the migration sets as planned.
 */
export function migrationChecks({ planned, info, history, cw2Before, cw2After, configBefore, configAfter }) {
  const last = history.at(-1);
  return {
    code_id: Number(info?.code_id) === planned.code_id,
    admin_unchanged: info?.admin === planned.admin,
    last_history_entry_is_this_migration: last?.operation === MIGRATE_OP && Number(last.code_id) === planned.code_id && same(last.msg ?? {}, planned.msg),
    cw2_name_unchanged: Boolean(cw2Before?.contract) && cw2After?.contract === cw2Before.contract,
    cw2_version: cw2After?.version === planned.version,
    config_kept: configKept(configBefore, configAfter, Object.keys(planned.config ?? {})),
    config_set: Object.entries(planned.config ?? {}).every(([k, v]) => same(configAfter?.[k], v)),
  };
}

/**
 * Whether a queued change is the planned migration: a config change that
 * migrates `contract` to `code_id` with `msg`, applying no sooner than the
 * migrate delay after it was queued and for the registry's apply window.
 */
export function queuedAsPlanned(change, planned, migrateDelaySecs) {
  return {
    queued: change !== null,
    target_config: change !== null && same(change.target, { config: {} }),
    migrates_contract: change?.contract === planned.contract,
    to_code: change?.new_code_id === planned.code_id,
    with_message: change !== null && same(change.msg, planned.msg),
    waits_the_migrate_delay: change !== null && change.eta - change.queued_at >= migrateDelaySecs,
    apply_window: change !== null && change.expires_at - change.eta === APPLY_GRACE_SECS,
  };
}

/** The names of the checks that failed. */
export const failedChecks = (checks) => Object.entries(checks).filter(([, ok]) => ok !== true && ok !== "ok").map(([k]) => k);

// ---------------------------------------------------------------- records

/**
 * The code each contract of a <network>-contracts.json was instantiated
 * from: `{ name: { sha256, bytes, built_from } }`. The launch batches are
 * built from these, so their ids and predicted addresses stay those of the
 * launch after the artifacts move on.
 */
export function launchArtifacts(deployment) {
  const out = {};
  for (const [name, contract] of Object.entries(deployment.contracts ?? {})) {
    const sha256 = contract.instantiated_sha256 ?? deployment.codes?.[name]?.sha256;
    const code = deployment.codes?.[name]?.sha256 === sha256 ? deployment.codes[name] : (deployment.superseded_codes ?? []).find((c) => c.contract === name && c.sha256 === sha256);
    if (!code || !Number.isSafeInteger(code.bytes)) throw new Error(`${name}: the record keeps no bytes for its launch code ${sha256}`);
    out[name] = { sha256, bytes: code.bytes, built_from: code.built_from };
  }
  return out;
}

/**
 * Records migrations curation queued in a <network>-contracts.json document:
 * `queued_upgrades[name]` holds the new code and the change until it applies
 * or is cancelled (`pnpm verify:chain` accepts a live code that differs from
 * today's checksums while the code that replaces it is queued).
 */
export function recordQueued(doc, entries) {
  doc.queued_upgrades ??= {};
  for (const e of entries) {
    doc.queued_upgrades[e.name] = {
      code_id: e.code_id,
      artifact: e.artifact,
      sha256: e.sha256,
      built_from: e.built_from,
      bytes: e.bytes,
      change_id: e.change_id,
      eta: e.eta,
      expires_at: e.expires_at,
      msg: e.msg,
      reason: e.reason,
      queued_at: e.at,
    };
  }
  return doc;
}

/**
 * Records one applied migration: the old code moves to `superseded_codes`
 * (bytes kept), the new one becomes the contract's code, the fields the
 * migration set go under `parameters.applied[name]`, and the queued entry goes.
 */
export function recordApplied(doc, { name, code, reason, config = {}, at }) {
  const old = doc.codes[name];
  const contract = doc.contracts[name];
  if (old.sha256 !== code.sha256) {
    contract.instantiated_code_id ??= old.code_id;
    contract.instantiated_sha256 ??= old.sha256;
    doc.superseded_codes ??= [];
    doc.superseded_codes.push({
      contract: name,
      code_id: old.code_id,
      artifact: old.artifact,
      sha256: old.sha256,
      built_from: old.built_from ?? null,
      bytes: old.bytes,
      replaced_by_code_id: code.code_id,
      reason,
      superseded_at: at,
    });
  }
  doc.codes[name] = { artifact: code.artifact, sha256: code.sha256, built_from: code.built_from, bytes: code.bytes, code_id: code.code_id, data_hash_checked_at: at };
  contract.code_id = code.code_id;
  if (Object.keys(config).length > 0) {
    doc.parameters ??= {};
    doc.parameters.applied ??= {};
    doc.parameters.applied[name] = { ...doc.parameters.applied[name], ...config };
  }
  if (doc.queued_upgrades) {
    delete doc.queued_upgrades[name];
    if (Object.keys(doc.queued_upgrades).length === 0) delete doc.queued_upgrades;
  }
  return doc;
}

/** Records cancelled migrations: each queued entry moves to `cancelled_upgrades`. */
export function recordCancelled(doc, names, { at, reason }) {
  for (const name of names) {
    const queued = doc.queued_upgrades?.[name];
    if (!queued) continue;
    doc.cancelled_upgrades ??= [];
    doc.cancelled_upgrades.push({ contract: name, ...queued, cancelled_at: at, cancel_reason: reason });
    delete doc.queued_upgrades[name];
  }
  if (doc.queued_upgrades && Object.keys(doc.queued_upgrades).length === 0) delete doc.queued_upgrades;
  return doc;
}
