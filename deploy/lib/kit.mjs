// Shared steps for the Tab deploy scripts: signers from key files, a record
// file that remembers every transaction (and every hash before it is polled),
// wasm messages, the curation multisig's propose, vote and execute, and the
// registry's timelocked changes.
//
// Every transaction goes through `Run.send`: if the record already holds it,
// nothing is sent; if a hash was saved but not confirmed, that hash is polled;
// otherwise it is simulated, broadcast once and polled (lib/chain.mjs).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { SigningCosmWasmClient } from "@cosmjs/cosmwasm";
import { Sha256, sha256 } from "@cosmjs/crypto";
import { fromBech32, toAscii, toBase64, toBech32, toUtf8 } from "@cosmjs/encoding";
import { RECORDS_DIR, accountLink, txLink } from "./networks.mjs";
import { confirmTx, minGasPrice, rest, sendOnce, sleep, walletFromFile } from "./chain.mjs";

/** A signing client for the key in `file`; the mnemonic is never printed. */
export async function signerFromFile(network, file) {
  const wallet = await walletFromFile(file, network.prefix);
  const [{ address }] = await wallet.getAccounts();
  // The public RPC drops a connection now and then; connecting sends nothing, so try again.
  let client;
  for (let attempt = 1; ; attempt += 1) {
    try {
      client = await SigningCosmWasmClient.connectWithSigner(network.rpc, wallet);
      break;
    } catch (err) {
      if (attempt >= 4) throw err;
      await sleep(2_000 * attempt);
    }
  }
  const chainId = await client.getChainId();
  if (chainId !== network.chainId) {
    throw new Error(`connected to ${chainId}, expected ${network.chainId}`);
  }
  return { address, client };
}

/** A JSON record file with `txs` (done), `pending` (broadcast, not yet confirmed) and free fields. */
export class Record {
  constructor(file, init) {
    this.file = file;
    this.data = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : { ...init };
    this.data.txs ??= {};
    this.data.pending ??= {};
  }

  save() {
    this.data.updated_at = new Date().toISOString();
    mkdirSync(dirname(this.file), { recursive: true });
    writeFileSync(this.file, `${JSON.stringify(this.data, null, 2)}\n`);
  }
}

/**
 * One scripted run against one network: a gas price, a record and a log.
 * With `feeBudget = { left }` (umec, a bigint) no transaction is signed whose
 * fee is above what is left, and every fee paid is taken off it.
 */
export class Run {
  constructor(network, record) {
    this.network = network;
    this.record = record;
  }

  async init() {
    this.price = await minGasPrice(this.network);
    return this;
  }

  /** Whether the record already holds a confirmed transaction for `label`. */
  done(label) {
    return Boolean(this.record.data.txs[label]?.hash);
  }

  /**
   * Sends `messages` from `signer` once under `label`, or resumes a saved hash.
   * Returns the confirmed result with its events, or `null` when the record
   * already holds the transaction (callers keep what they need from it).
   */
  async send(label, signer, messages, extra = () => ({})) {
    const { data } = this.record;
    if (this.done(label)) return null;
    let result;
    const pending = data.pending[label];
    if (pending) {
      console.log(`${label}: resuming ${pending}`);
      result = await confirmTx(signer.client, pending, label);
    } else {
      // Other runs sign with the same keys: a CheckTx sequence mismatch put
      // nothing in the mempool, so it is sent again after the sequence is re-read.
      for (let attempt = 1; ; attempt += 1) {
        try {
          result = await sendOnce({
            client: signer.client,
            network: this.network,
            price: this.price,
            address: signer.address,
            label,
            messages,
            maxFee: this.feeBudget?.left,
            onHash: (hash) => {
              data.pending[label] = hash;
              this.record.save();
            },
          });
          break;
        } catch (err) {
          if (attempt >= 5 || !/refused at broadcast \(code 32\)|account sequence mismatch/.test(err.message)) throw err;
          console.warn(`${label}: account sequence mismatch (another run signed with this key); re-reading and sending again`);
          await sleep(6_000 * attempt);
        }
      }
    }
    if (this.feeBudget && result.fee !== undefined) this.feeBudget.left -= BigInt(result.fee);
    data.txs[label] = {
      hash: result.hash,
      height: result.height,
      signer: signer.address,
      gas_simulated: result.gasSimulated,
      gas_wanted: result.gasWanted,
      gas_used: result.gasUsed,
      fee_umec: result.fee,
      link: txLink(this.network, result.hash),
      at: new Date().toISOString(),
      ...extra(result),
    };
    delete data.pending[label];
    this.record.save();
    console.log(`${label.padEnd(44)} gas ${String(result.gasUsed).padStart(10)}  ${txLink(this.network, result.hash)}`);
    return result;
  }

  /** Simulated gas for `messages` from `signer`, or the chain's error. Sends nothing. */
  async simulate(signer, messages) {
    try {
      return { ok: true, gas: await signer.client.simulate(signer.address, messages, "") };
    } catch (err) {
      return { ok: false, error: err.message };
    }
  }

  link(address) {
    return accountLink(this.network, address);
  }
}

// ---------------------------------------------------------------- messages

export const json = (value) => toUtf8(JSON.stringify(value));

export function executeMsg(sender, contract, msg, funds = []) {
  return {
    typeUrl: "/cosmwasm.wasm.v1.MsgExecuteContract",
    value: { sender, contract, msg: json(msg), funds },
  };
}

/** A CosmosMsg (contract JSON) executing `msg` on `contract`, for a multisig proposal. */
export function wasmExecuteCosmosMsg(contract, msg, funds = []) {
  return { wasm: { execute: { contract_addr: contract, msg: toBase64(json(msg)), funds } } };
}

/**
 * The address `MsgInstantiateContract2` gives (wasmd's predictable address,
 * ADR-028 module hash, no message bytes). Written out here because cosmjs's
 * own `instantiate2Address` decodes the creator with no length limit, which
 * the bech32 library it ships with now refuses.
 */
export function instantiate2Address(checksum, creator, salt, prefix) {
  if (checksum.length !== 32) throw new Error("checksum must be 32 bytes");
  if (salt.length < 1 || salt.length > 64) throw new Error("salt must be 1 to 64 bytes");
  const creatorData = fromBech32(creator, 90).data;
  const u64 = (n) => {
    const out = new Uint8Array(8);
    new DataView(out.buffer).setBigUint64(0, BigInt(n));
    return out;
  };
  const key = new Uint8Array([
    ...toAscii("wasm"),
    0x00,
    ...u64(checksum.length),
    ...checksum,
    ...u64(creatorData.length),
    ...creatorData,
    ...u64(salt.length),
    ...salt,
    ...u64(0),
  ]);
  const data = new Sha256(sha256(toAscii("module"))).update(key).digest();
  return toBech32(prefix, data);
}

// ---------------------------------------------------------------- chain reads

/** Smart query through REST; returns the parsed `data` or throws with the node's text. */
export async function smart(network, contract, query) {
  const path = `/cosmwasm/wasm/v1/contract/${contract}/smart/${toBase64(json(query))}`;
  const { status, body } = await rest(network, path);
  if (status !== 200) {
    throw new Error(`query ${JSON.stringify(query)} on ${contract}: HTTP ${status} ${JSON.stringify(body)}`);
  }
  return body.data;
}

/** `contract_info` of an address, or null when there is no contract there. */
export async function contractInfo(network, address) {
  const { status, body } = await rest(network, `/cosmwasm/wasm/v1/contract/${address}`);
  if (status === 200 && body?.contract_info) return body.contract_info;
  return null;
}

/** The latest block's time in whole seconds. */
export async function chainSeconds(network) {
  const { body } = await rest(network, "/cosmos/base/tendermint/v1beta1/blocks/latest");
  const time = body?.block?.header?.time;
  if (!time) throw new Error("no latest block time");
  return Math.floor(Date.parse(time) / 1000);
}

/** Waits until the chain's block time is at least `seconds`. */
export async function untilChainTime(network, seconds, what) {
  for (;;) {
    // A long wait outlives the odd dropped connection: read again a little later.
    const now = await chainSeconds(network).catch((err) => {
      console.warn(`reading block time failed (${err.message}); trying again`);
      return null;
    });
    if (now === null) {
      await sleep(15_000);
      continue;
    }
    if (now >= seconds) return now;
    const wait = Math.min(seconds - now, 30);
    console.log(`waiting ${seconds - now}s of block time for ${what}`);
    await sleep(wait * 1000 + 2_000);
  }
}

/** Attributes of every event of `type` in a transaction's events. */
export function eventsOf(events, type) {
  return events
    .filter((event) => event.type === type)
    .map((event) => Object.fromEntries(event.attributes.map((a) => [a.key, a.value])));
}

// ---------------------------------------------------------------- curation

/**
 * Takes `msgs` through the 2 of 3 curation multisig: steward 1 proposes (its
 * vote counts), steward 2 votes yes, steward 1 executes. Every change the
 * execution queued in the registry is saved under `record.data.changes[key]`;
 * with `queues: false` (messages that act at once or wait on another
 * contract's own delay, such as proposing a vault) none is expected.
 */
export async function throughCuration(run, { key, title, description, msgs, curation, proposer, voter, queues = true }) {
  const { data } = run.record;
  data.changes ??= {};
  const entry = (data.changes[key] ??= { title });

  if (entry.proposal_id === undefined) {
    const result = await run.send(`curation propose ${key}`, proposer, [
      executeMsg(proposer.address, curation, { propose: { title, description, msgs, latest: null } }),
    ]);
    const events = result?.events ?? (await proposer.client.getTx(data.txs[`curation propose ${key}`].hash)).events;
    const id = eventsOf(events, "wasm").map((a) => a.proposal_id).find(Boolean);
    if (!id) throw new Error(`curation propose ${key}: no proposal_id in the events`);
    entry.proposal_id = Number(id);
    run.record.save();
  }

  let proposal = await smart(run.network, curation, { proposal: { proposal_id: entry.proposal_id } });
  if (proposal.status === "open") {
    await run.send(`curation vote ${key}`, voter, [
      executeMsg(voter.address, curation, { vote: { proposal_id: entry.proposal_id, vote: "yes" } }),
    ]);
    proposal = await smart(run.network, curation, { proposal: { proposal_id: entry.proposal_id } });
  }
  if (proposal.status === "passed") {
    await run.send(`curation execute ${key}`, proposer, [
      executeMsg(proposer.address, curation, { execute: { proposal_id: entry.proposal_id } }),
    ]);
    proposal = await smart(run.network, curation, { proposal: { proposal_id: entry.proposal_id } });
  }
  if (proposal.status !== "executed") {
    throw new Error(`curation proposal ${entry.proposal_id} (${key}) is ${proposal.status}, not executed`);
  }
  if (entry.queued === undefined) {
    const executed = data.txs[`curation execute ${key}`];
    if (!executed) throw new Error(`curation proposal ${entry.proposal_id} was executed outside this record`);
    const { events } = await proposer.client.getTx(executed.hash);
    entry.queued = eventsOf(events, "wasm-tab_change_queued").map((a) => ({
      change_id: Number(a.change_id),
      target: a.target,
      kind: a.kind,
      eta: Number(a.eta),
    }));
    if (queues && entry.queued.length === 0) throw new Error(`curation execute ${key}: no tab_change_queued event`);
    run.record.save();
  }
  return entry;
}

/** Applies every change queued under `key` once its `eta` has passed, from `sender`. */
export async function applyQueued(run, { key, registry, sender }) {
  const entry = run.record.data.changes[key];
  for (const change of entry.queued) {
    const label = `apply ${key} ${change.change_id}`;
    if (run.done(label)) continue;
    await untilChainTime(run.network, change.eta, `change ${change.change_id} (${change.kind})`);
    // A block whose time equals `eta` may still be ahead of the next block's
    // context; retry a refused simulation a few times before giving up.
    const msg = [executeMsg(sender.address, registry, { apply_change: { change_id: change.change_id } })];
    for (let attempt = 1; ; attempt += 1) {
      const sim = await run.simulate(sender, msg);
      if (sim.ok) break;
      if (attempt >= 6) throw new Error(`${label}: simulation keeps failing: ${sim.error}`);
      await sleep(6_000);
    }
    const result = await run.send(label, sender, msg);
    change.applied_at_height = result?.height ?? change.applied_at_height;
    run.record.save();
  }
}

// ---------------------------------------------------------------- records

/**
 * Writes `<network>-<contract>.json` for each contract in a deploy record: the
 * address, current code, admin and instantiation, which the app's deployments
 * generator and `verify` read. Transactions stay in the deploy record.
 */
export function writeContractViews(network, data, dir = RECORDS_DIR) {
  for (const [name, contract] of Object.entries(data.contracts)) {
    const code = data.codes[name];
    const instantiate = data.txs[`instantiate ${name}`];
    const view = {
      network: network.name,
      chain_id: network.chainId,
      about: `A view of ${network.name}-contracts.json for one contract, written by the deploy scripts; transactions live there.`,
      contract: contract.address,
      contract_link: contract.link,
      code_id: code.code_id,
      code_sha256: code.sha256,
      code_built_from: code.built_from ?? null,
      artifact: code.artifact,
      instantiated_code_id: contract.instantiated_code_id ?? code.code_id,
      admin: contract.admin,
      creator: data.deployer,
      label: contract.label,
      instantiate_tx: instantiate.hash,
      instantiate_height: instantiate.height,
    };
    writeFileSync(join(dir, `${network.name}-${name}.json`), `${JSON.stringify(view, null, 2)}\n`);
  }
}
