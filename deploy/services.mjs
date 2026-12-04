// Puts Tab's own paid services on the testnet deployment the records name:
// registers each service in apps/services/services.json that is not there
// yet (owner, operator and collection: the `services` roster key, which needs
// an active ME ID), posts its Bond from that key, takes the Curated tier for
// every one through the 2 of 3 curation and the registry's timelock, and,
// with --pause, pauses retired services the same way (their history stays;
// open tabs still settle). Never migrates a contract.
//
// Every step is recorded in deploy/records/testnet-services.json and skipped
// when the record or the chain already holds it.
//
// Usage: node services.mjs --network testnet [--bond <umec>] [--pause <id,id>] [--dry-run]

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { RECORDS_DIR, networkFromArgs } from "./lib/networks.mjs";
import { rest } from "./lib/chain.mjs";
import { Record, Run, signerFromFile, smart } from "./lib/kit.mjs";
import { curate, pause, readServicesFile, registerAndBond, serviceRecord } from "./lib/services.mjs";

const network = networkFromArgs();
const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const dryRun = args.includes("--dry-run");
const bondUmec = BigInt(option("--bond") ?? "5000000"); // 0.05 MEC per service
if (bondUmec <= 0n || bondUmec > 50_000_000n) {
  console.error("error: --bond must be 1 to 50000000 umec (0.5 MEC)");
  process.exit(1);
}
const toPause = (option("--pause") ?? "").split(",").map((s) => s.trim()).filter(Boolean);

const deployment = JSON.parse(readFileSync(resolve(RECORDS_DIR, `${network.name}-contracts.json`), "utf8"));
const addr = Object.fromEntries(Object.entries(deployment.contracts).map(([name, c]) => [name, c.address]));
const file = readServicesFile();

const owner = await signerFromFile(network, resolve(network.keysDir, "services.mnemonic"));
const did = await rest(network, `/metaearth/did/did?address=${owner.address}`);
const info = did.body?.info;
if (info?.status !== "DID_STATUS_ACTIVE" || info?.kycLevel === "KYC_LEVEL_NONE") {
  console.error(`the services key ${owner.address} needs an active ME ID at KYC level 1 or more to register services`);
  process.exit(3);
}

console.log(`== ${network.name}: registry ${addr["tab-registry"]}`);
for (const s of file.services) {
  const record = await serviceRecord(network, addr["tab-registry"], s.serviceId);
  console.log(`  ${s.serviceId.padEnd(14)} ${record ? `${record.tier}${record.paused ? ", paused" : ""}` : "not registered"}  ${s.tools.map((t) => `${t.tool} ${t.unitPrice}`).join(", ")}`);
}
for (const id of toPause) {
  const record = await serviceRecord(network, addr["tab-registry"], id);
  console.log(`  ${id.padEnd(14)} ${record ? `${record.tier}${record.paused ? ", paused" : ""}` : "not registered"}  (to pause)`);
}
if (dryRun) process.exit(0);

const record = new Record(resolve(RECORDS_DIR, `${network.name}-services.json`), {
  network: network.name,
  chain_id: network.chainId,
  about: "Tab's paid services on testnet: registration, Bonds, curation and the pause of retired services, written by deploy/services.mjs.",
});
const run = await new Run(network, record).init();
const stewards = await Promise.all(["steward-1", "steward-2"].map((name) => signerFromFile(network, resolve(network.keysDir, `${name}.mnemonic`))));
record.data.owner = owner.address;
record.data.bond_umec_each = bondUmec.toString();
record.data.services_file = file.services.map((s) => ({ service_id: s.serviceId, name: s.name, prices: s.tools.map((t) => ({ tool: t.tool, denom: file.denom, unit_price: t.unitPrice })) }));
record.save();

// The owner posts every Bond; keep it able to.
const need = bondUmec * BigInt(file.services.length) + 2_000_000n;
const have = BigInt((await owner.client.getBalance(owner.address, network.denom)).amount);
if (have < need) throw new Error(`the services key holds ${have} umec; registering and bonding needs about ${need}`);

await registerAndBond(run, { network, registry: addr["tab-registry"], bond: addr["tab-bond"], owner, bondFrom: owner, file, bondUmec });
const curated = await curate(run, {
  network,
  registry: addr["tab-registry"],
  curation: addr.curation,
  ownerDid: info.did,
  serviceIds: file.services.map((s) => s.serviceId),
  proposer: stewards[0],
  voter: stewards[1],
  applier: owner,
});
if (curated.length > 0) console.log(`curated ${curated.join(", ")}`);
if (toPause.length > 0) {
  const paused = await pause(run, { network, registry: addr["tab-registry"], curation: addr.curation, serviceIds: toPause, proposer: stewards[0], voter: stewards[1], applier: owner });
  if (paused.length > 0) console.log(`paused ${paused.join(", ")}`);
}

record.data.read_back = {};
for (const id of [...file.services.map((s) => s.serviceId), ...toPause]) {
  const service = await serviceRecord(network, addr["tab-registry"], id);
  const tools = file.services.find((s) => s.serviceId === id)?.tools.map((t) => t.tool) ?? [];
  const billing = await smart(network, addr["tab-registry"], { billing: { service_id: id, denom: file.denom, tools } });
  const ledger = await smart(network, addr["tab-bond"], { ledger: { service_id: id } });
  record.data.read_back[id] = {
    tier: service.tier,
    paused: service.paused,
    operator: service.operator,
    prices: billing.prices,
    bond: ledger.positions.find((p) => p.denom === file.denom) ?? null,
  };
}
record.data.read_back_at = new Date().toISOString();
record.save();
console.log(JSON.stringify(record.data.read_back, null, 2));
console.log(`record ${record.file}`);
