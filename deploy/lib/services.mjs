// Tab's own services on a deployment: register each one in
// apps/services/services.json, post its Bond, take the Curated tier through
// curation, and pause the ones that are retired, all through the designed
// paths (registration by the owner; tier and pause only by curation after
// the registry's timelock). Shared by deploy.mjs --services and services.mjs.
//
// Every step is idempotent: a service already registered by this owner is
// left alone, one curated is not proposed again, one paused is not paused
// again. Curation proposals are keyed by the exact services they cover, so a
// later run for new services never reuses an earlier, executed proposal.

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { REPO_DIR } from "./networks.mjs";
import { applyQueued, executeMsg, smart, throughCuration, wasmExecuteCosmosMsg } from "./kit.mjs";

/** The services file the gateway and the deploy step share. */
export function readServicesFile(file = resolve(REPO_DIR, "apps/services/services.json")) {
  return JSON.parse(readFileSync(file, "utf8"));
}

/** The registry's record of `serviceId`, or null when it is not registered. */
export async function serviceRecord(network, registry, serviceId) {
  try {
    return (await smart(network, registry, { service: { service_id: serviceId } })).service;
  } catch (err) {
    if (/unknown service/.test(err.message)) return null;
    throw err;
  }
}

/**
 * Registers and bonds every service in `file` that is not registered yet,
 * from `owner` (who must hold an active ME ID), with `owner` as operator and
 * collection; posts `bondUmec` for each from `bondFrom`. Returns the services'
 * registry records afterwards.
 */
export async function registerAndBond(run, { network, registry, bond, owner, bondFrom, file, bondUmec, only }) {
  const records = {};
  for (const s of file.services) {
    if (only && !only.includes(s.serviceId)) continue;
    const label = `register ${s.serviceId}`;
    let record = await serviceRecord(network, registry, s.serviceId);
    if (record && record.owner !== owner.address) {
      throw new Error(`${s.serviceId} is registered by ${record.owner}, not ${owner.address}; pick another id`);
    }
    if (!record) {
      await run.send(label, owner, [
        executeMsg(owner.address, registry, {
          register_service: {
            service_id: s.serviceId,
            operator: owner.address,
            collections: [{ denom: file.denom, address: owner.address }],
            prices: s.tools.map((t) => ({ tool: t.tool, denom: file.denom, unit_price: t.unitPrice })),
            settlement_window_secs: file.settlementWindowSecs,
            dispute_window_secs: file.disputeWindowSecs,
          },
        }),
      ]);
      record = await serviceRecord(network, registry, s.serviceId);
    }
    // Whatever was ever staked counts as posted, so a rerun never bonds twice.
    const ledger = await smart(network, bond, { ledger: { service_id: s.serviceId } });
    const position = ledger.positions.find((p) => p.denom === file.denom);
    if (!position || BigInt(position.staked) === 0n) {
      await run.send(`bond ${s.serviceId}`, bondFrom, [
        executeMsg(bondFrom.address, bond, { deposit: { service_id: s.serviceId } }, [{ denom: file.denom, amount: bondUmec.toString() }]),
      ]);
    }
    records[s.serviceId] = record;
  }
  return records;
}

/**
 * Takes the Curated tier for every service in `serviceIds` that does not hold
 * it yet, through one curation proposal and the registry's timelock.
 */
export async function curate(run, { network, registry, curation, ownerDid, serviceIds, proposer, voter, applier }) {
  const pending = [];
  for (const id of serviceIds) {
    const record = await serviceRecord(network, registry, id);
    if (!record) throw new Error(`${id} is not registered; register it first`);
    if (record.tier !== "curated") pending.push(id);
  }
  if (pending.length === 0) return [];
  const key = `curate ${pending.join(", ")}`;
  await throughCuration(run, {
    key,
    title: `Curated tier for ${pending.join(", ")}`,
    description: `${pending.join(", ")} are Tab's own bonded paid services; settlements with them count toward credit.`,
    msgs: pending.map((id) =>
      wasmExecuteCosmosMsg(registry, { queue_change: { target: { service: { service_id: id } }, change: { set_tier: { tier: "curated", owner_did: ownerDid } } } }),
    ),
    curation,
    proposer,
    voter,
  });
  await applyQueued(run, { key, registry, sender: applier });
  return pending;
}

/**
 * Pauses every service in `serviceIds` that is not paused yet, through one
 * curation proposal and the registry's timelock. A paused service keeps its
 * history: settlement and disputes go on, new deliveries are refused.
 */
export async function pause(run, { network, registry, curation, serviceIds, proposer, voter, applier }) {
  const pending = [];
  for (const id of serviceIds) {
    const record = await serviceRecord(network, registry, id);
    if (!record) throw new Error(`${id} is not registered`);
    if (!record.paused) pending.push(id);
  }
  if (pending.length === 0) return [];
  const key = `pause ${pending.join(", ")}`;
  await throughCuration(run, {
    key,
    title: `Pause ${pending.join(", ")}`,
    description: `${pending.join(", ")} are retired in favour of Tab's paid services; pausing keeps their history and lets every open tab settle.`,
    msgs: pending.map((id) => wasmExecuteCosmosMsg(registry, { queue_change: { target: { service: { service_id: id } }, change: { set_paused: { paused: true } } } })),
    curation,
    proposer,
    voter,
  });
  await applyQueued(run, { key, registry, sender: applier });
  return pending;
}
