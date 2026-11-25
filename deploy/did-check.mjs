// Keyless live checks of ME ID reads on testnet. Sends nothing.
//
// 1. REST /metaearth/did/did for a known ME ID, a fresh random address, a
//    bound sub-account and an invalid address, with the exact answers.
// 2. Smart queries (CosmWasmClient.queryContractSmart over RPC) against an
//    existing testnet contract that runs a live `Did` read inside the
//    contract, for the same addresses: the error text a contract sees.
// 3. The same through our own tab-probe, once deployed (did_raw and whois).
// 4. A preflight for probe.mjs on real transactions (see below).
// 5. The ME ID status of the testnet roster (console only).
//
// Results go to deploy/records/testnet-did-check.json.
//
// Usage: node did-check.mjs --network testnet

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { CosmWasmClient } from "@cosmjs/cosmwasm";
import { Random } from "@cosmjs/crypto";
import { toBech32 } from "@cosmjs/encoding";
import { decodeTxRaw } from "@cosmjs/proto-signing";
import { REPO_DIR, networkFromArgs } from "./lib/networks.mjs";
import { eventAttributes, minGasPrice, rest } from "./lib/chain.mjs";

const network = networkFromArgs();

// A testnet ME ID at KYC level 2 with a bound sub-account.
const KNOWN = "me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq";
const KNOWN_SUB_ACCOUNT = "me1lvhhra885pvu4llkts0eukfkmz8mqj7ezh9nsk";
// An existing testnet contract (code 128) whose `raw` query performs a live
// `Did` read inside the contract and returns the result or the error text.
const DID_READER = "me1gv0usa90eudmnh38crsfqza4hle2k9z4e950dr2ny687e76aql4symuwwj";

const fresh = toBech32(network.prefix, Random.getBytes(20));
const subjects = {
  known_level_two: KNOWN,
  fresh_random: fresh,
  sub_account: KNOWN_SUB_ACCOUNT,
  invalid: "me1invalid",
};

const out = {
  network: network.name,
  chain_id: network.chainId,
  at: new Date().toISOString(),
  subjects,
};

const nodeInfo = await rest(network, "/cosmos/base/tendermint/v1beta1/node_info");
out.app_version = nodeInfo.body?.application_version?.version ?? null;
out.min_gas_price = (await minGasPrice(network)).text;
console.log(`${network.chainId} ${out.app_version}, minimum gas price ${out.min_gas_price}`);

console.log("\nREST /metaearth/did/did");
out.rest = {};
for (const [name, address] of Object.entries(subjects)) {
  const answer = await rest(network, `/metaearth/did/did?address=${encodeURIComponent(address)}`);
  out.rest[name] = answer;
  console.log(`  ${name.padEnd(16)} ${answer.status} ${JSON.stringify(answer.body)}`);
}

const client = await CosmWasmClient.connect(network.rpc);

async function smart(contract, msg) {
  try {
    return { ok: true, data: await client.queryContractSmart(contract, msg) };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

console.log(`\nInside a contract: ${DID_READER} {"raw":{"address"}}`);
out.existing_contract = { address: DID_READER, code_id: (await client.getContract(DID_READER)).codeId, answers: {} };
for (const [name, address] of Object.entries(subjects)) {
  const answer = await smart(DID_READER, { raw: { address } });
  out.existing_contract.answers[name] = answer;
  console.log(`  ${name.padEnd(16)} ${JSON.stringify(answer.data ?? answer.error)}`);
}

// Preflight for probe.mjs on real transactions: tx search and lookup work on
// this RPC, the event keys yield the code id and contract address, and a
// transaction can be found by sender and sequence (the no-resend fallback).
console.log("\nPreflight: searchTx, getTx and event keys on the existing contract's transactions");
{
  const [instantiated] = await client.searchTx(`instantiate._contract_address='${DID_READER}'`);
  const contractFromEvent = eventAttributes(instantiated.events, "instantiate")._contract_address;
  const codeIdFromEvent = eventAttributes(instantiated.events, "instantiate").code_id;
  const [stored] = await client.searchTx(`store_code.code_id='${codeIdFromEvent}'`);
  const storedCodeId = eventAttributes(stored.events, "store_code").code_id;
  const viaGetTx = await client.getTx(instantiated.hash);
  const signer = decodeTxRaw(instantiated.tx).authInfo.signerInfos[0];
  const creator = eventAttributes(instantiated.events, "message").sender;
  const [bySequence] = await client.searchTx(`tx.acc_seq='${creator}/${signer.sequence}'`);
  out.preflight = {
    instantiate_tx: instantiated.hash,
    contract_from_event: contractFromEvent,
    store_tx: stored.hash,
    code_id_from_event: storedCodeId,
    get_tx_found: Boolean(viaGetTx),
    found_by_sequence: bySequence?.hash === instantiated.hash,
  };
  out.preflight.ok =
    contractFromEvent === DID_READER &&
    storedCodeId === codeIdFromEvent &&
    out.preflight.get_tx_found &&
    out.preflight.found_by_sequence;
  console.log(`  ${JSON.stringify(out.preflight)}`);
}

const probeRecords = resolve(REPO_DIR, "deploy/records/testnet-probe.json");
const probe = existsSync(probeRecords) ? JSON.parse(readFileSync(probeRecords, "utf8")).contract : undefined;
if (probe) {
  console.log(`\nOur tab-probe ${probe}`);
  out.tab_probe = { address: probe, did_raw: {}, whois: {} };
  for (const [name, address] of Object.entries(subjects)) {
    const raw = await smart(probe, { did_raw: { address } });
    const whois = await smart(probe, { whois: { address } });
    out.tab_probe.did_raw[name] = raw;
    out.tab_probe.whois[name] = whois;
    console.log(`  ${name.padEnd(16)} did_raw ${JSON.stringify(raw.data ?? raw.error)}`);
    console.log(`  ${"".padEnd(16)} whois   ${JSON.stringify(whois.data ?? whois.error)}`);
  }
} else {
  console.log("\ntab-probe is not deployed yet; skipping its queries");
}

mkdirSync(dirname(network.didCheckRecords), { recursive: true });
writeFileSync(network.didCheckRecords, `${JSON.stringify(out, null, 2)}\n`);
console.log(`\nwrote ${network.didCheckRecords}`);

// The roster lives in git-ignored keys/; its status is printed, never recorded.
const roster = resolve(network.keysDir, "roster.json");
if (existsSync(roster)) {
  console.log("\nTeam roster ME ID status (not recorded)");
  for (const { role, address } of JSON.parse(readFileSync(roster, "utf8"))) {
    const did = await rest(network, `/metaearth/did/did?address=${address}`);
    const bank = await rest(network, `/cosmos/bank/v1beta1/balances/${address}`);
    const info = did.body?.info;
    const umec = bank.body?.balances?.find((b) => b.denom === network.denom)?.amount ?? "0";
    const id = info ? `${info.kycLevel} ${info.status} ${info.regionId}` : "no ME ID";
    console.log(`  ${role.padEnd(12)} ${address} ${id}, ${umec} umec`);
  }
}
