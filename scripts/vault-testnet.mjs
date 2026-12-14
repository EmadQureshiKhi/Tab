#!/usr/bin/env node
// Tab Vault (phase two) end to end on testnet, against the deployed vault.
//
//   node scripts/vault-testnet.mjs [--deposit <umec>] [--lender <roster role>]
//
// Steps (each recorded in deploy/records/testnet-vault.json and never sent
// twice; a rerun continues where it stopped):
//  1. Preflight: the vault is the book's and the bond's vault and is listed in
//     the registry; owner-a is not delinquent; the services key funds the
//     lender (`payee-5` by default) and tops up owner-a for the dispute
//     escrow and the settlement.
//  2. The lender deposits (0.25 MEC by default).
//  3. Agent a1 is billed one call with tab.explain and one with tab.watch in
//     one `record_deliveries` (signed claims), about 150 s after the deposit
//     so the settlement window ends after the lender's hold.
//  4. The services key (owner and operator of both) takes an advance on each
//     of owner-a's two tabs: 80% of face minus the 1.5% discount, paid at once.
//  5. owner-a disputes the tab.watch delivery and the service accepts: the
//     vault books the loss at once (`on_dispute_refund`), and with no other
//     holdback from tab.watch the service's Bond covers it (`bond_taken`).
//  6. After the 300 s hold, the lender requests to redeem every share: idle
//     cash fills part at once, the rest waits while tab.explain's advance is out.
//  7. owner-a settles tab.explain: the vault is repaid, keeps the discount
//     (realised income, a new share price point), the queue is filled, and
//     the holdback becomes payable to tab.explain.
//  8. The lender withdraws; anyone (the lender) sends `pay_service`.
// Every figure is read back from chain and kept in the record. The deployer
// sends nothing. Needs `pnpm build` and deploy/node_modules.

import { existsSync, readFileSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const deployLib = (name) => import(join(REPO, "deploy", "lib", name));
if (!existsSync(join(REPO, "deploy", "node_modules"))) {
  console.error("vault run: run `pnpm install --ignore-workspace` in deploy/ first");
  process.exit(1);
}
const { NETWORKS, RECORDS_DIR } = await deployLib("networks.mjs");
const { sleep } = await deployLib("chain.mjs");
const { Record, Run, signerFromFile, executeMsg, smart, eventsOf, chainSeconds, untilChainTime } = await deployLib("kit.mjs");
const chainLib = await import(join(REPO, "packages/chain/dist/node.js"));

const network = NETWORKS.testnet;
const args = process.argv.slice(2);
const option = (name, fallback) => (args.includes(name) ? args[args.indexOf(name) + 1] : fallback);
const DEPOSIT = BigInt(option("--deposit", "25000000"));
const LENDER_ROLE = option("--lender", "payee-5");
const DENOM = "umec";
const FEE_ROOM = 300_000n; // fees for a handful of transactions at the floor
const A = "tab.explain";
const B = "tab.watch";

const die = (message) => {
  console.error(`\nvault run FAILED: ${message}`);
  process.exit(1);
};
const step = (title) => console.log(`\n== ${title}`);

const deployment = JSON.parse(readFileSync(join(RECORDS_DIR, "testnet-contracts.json"), "utf8"));
const address = (name) => deployment.contracts[name]?.address ?? die(`no ${name} in testnet-contracts.json; run deploy.mjs first`);
const BOOK = address("tab-book");
const BOND = address("tab-bond");
const REGISTRY = address("tab-registry");
const VAULT = address("tab-vault");
const services = JSON.parse(readFileSync(join(REPO, "apps/services/services.json"), "utf8")).services;
const tool = (serviceId) => services.find((s) => s.serviceId === serviceId).tools[0];

const book = (query) => smart(network, BOOK, query);
const vault = (query) => smart(network, VAULT, query);

const record = new Record(join(RECORDS_DIR, "testnet-vault.json"), {
  network: "testnet",
  chain_id: network.chainId,
  about: "Tab Vault (phase two) on testnet: a lender, two advances, a financed dispute covered by the Bond, a queued redemption filled by a settlement, holdback paid out. Written by scripts/vault-testnet.mjs.",
});
const { data } = record;
const run = await new Run(network, record).init();

/** Sends once under `label` and returns the transaction's events, from the record's hash on a rerun. */
async function send(label, signer, msgs) {
  const result = await run.send(label, signer, msgs);
  if (result !== null) return result.events;
  return (await signer.client.getTx(data.txs[label].hash)).events;
}
const one = (events, type) => eventsOf(events, `wasm-${type}`)[0];

/** The vault's state at one step; a rerun keeps the one it recorded then. */
async function snapshot(label) {
  if (data.snapshots?.[label]) return data.snapshots[label];
  const [pool, history, lender] = await Promise.all([
    vault({ pool: {} }),
    vault({ price_history: { start_after: null, limit: 100 } }),
    vault({ lender: { address: lenderKey.address } }),
  ]);
  const services = {};
  for (const id of [A, B]) {
    const [exposure, free] = await Promise.all([vault({ service: { service_id: id } }), smart(network, BOND, { free: { service_id: id, denom: DENOM } })]);
    services[id] = { ...exposure, free_bond: free.free };
  }
  data.snapshots ??= {};
  data.snapshots[label] = { at: await chainSeconds(network), pool, price_points: history.points, lender, services };
  record.save();
  console.log(`  ${label}: assets ${pool.total_assets}, idle ${pool.idle}, advanced ${pool.advanced}, income ${pool.income}, losses ${pool.losses}, price ${pool.share_price}, queued ${pool.queued_shares}`);
  return data.snapshots[label];
}

// ---------------------------------------------------------------- keys

const owner = await signerFromFile(network, join(network.keysDir, "owner-a.mnemonic"));
const operator = await signerFromFile(network, join(network.keysDir, "services.mnemonic"));
const lenderKey = await signerFromFile(network, join(network.keysDir, `${LENDER_ROLE}.mnemonic`));
const agentFile = join(network.keysDir, "e2e", "agent-a1.mnemonic");
if (!existsSync(agentFile)) die("agent a1's key is missing; run scripts/e2e-testnet.mjs first");
const agentKey = await chainLib.loadKey({ mnemonicFile: agentFile });
if (!agentKey.ok) die(agentKey.error.message);
const agent = agentKey.value;
const did = (await book({ owner_by_address: { address: owner.address } })).owner.did;
Object.assign(data, {
  contracts: { book: BOOK, bond: BOND, registry: REGISTRY, vault: VAULT },
  people: { owner_a: { did, main: owner.address, agent: agent.address }, services_key: operator.address, lender: { role: LENDER_ROLE, address: lenderKey.address } },
  deposit_umec: data.deposit_umec ?? DEPOSIT.toString(),
});
record.save();
const deposit = BigInt(data.deposit_umec);

// ---------------------------------------------------------------- 1. preflight

step("preflight");
{
  const [bookConfig, bondConfig, registryConfig, vaultConfig] = await Promise.all([book({ config: {} }), smart(network, BOND, { config: {} }), smart(network, REGISTRY, { config: {} }), vault({ config: {} })]);
  if (bookConfig.vault !== VAULT) die(`tab-book's vault is ${bookConfig.vault}, not ${VAULT}; run deploy.mjs first`);
  if (bondConfig.vault !== VAULT) die(`tab-bond's vault is ${bondConfig.vault}, not ${VAULT}`);
  if (!registryConfig.tab_contracts.includes(VAULT)) die("the registry does not list the vault yet");
  data.params = vaultConfig.params;
  const owed = (await book({ owner: { did } })).owner;
  if (owed.delinquent_tabs > 0 && !run.done("advance tab.explain")) die(`owner-a has ${owed.delinquent_tabs} delinquent tab(s); settle them first, advances are refused for a delinquent person`);
  record.save();
  const balance = async (who) => BigInt((await who.client.getBalance(who.address, DENOM)).amount);
  const lenderNeeds = deposit + FEE_ROOM;
  if (!run.done("lender deposit") && (await balance(lenderKey)) < lenderNeeds) {
    const amount = lenderNeeds - (await balance(lenderKey));
    await send("fund lender", operator, [{ typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: { fromAddress: operator.address, toAddress: lenderKey.address, amount: [{ denom: DENOM, amount: amount.toString() }] } }]);
  }
  // The escrow of one tab.watch call (refunded), one tab.explain call to settle, and fees.
  const ownerNeeds = BigInt(tool(A).unitPrice) + BigInt(tool(B).unitPrice) + FEE_ROOM;
  if (!run.done("settle tab.explain") && (await balance(owner)) < ownerNeeds) {
    const amount = ownerNeeds - (await balance(owner));
    await send("fund owner-a", operator, [{ typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: { fromAddress: operator.address, toAddress: owner.address, amount: [{ denom: DENOM, amount: amount.toString() }] } }]);
  }
  await snapshot("before");
}

// ---------------------------------------------------------------- 2. deposit

step("the lender deposits");
{
  const events = await send("lender deposit", lenderKey, [executeMsg(lenderKey.address, VAULT, { deposit: {} }, [{ denom: DENOM, amount: deposit.toString() }])]);
  const e = one(events, "tab_vault_deposited");
  data.deposited ??= { ...e, at: Number(data.deposited_at ?? (await chainSeconds(network))) };
  record.save();
  console.log(`  deposited ${e.amount} for ${e.shares} shares`);
}

// ---------------------------------------------------------------- 3. deliveries

step("agent a1 is billed by tab.explain and tab.watch");
if (!run.done("record deliveries")) {
  // Recorded about 150 s after the deposit, so the 300 s settlement window ends after the lender's 300 s hold.
  await untilChainTime(network, data.deposited.at + 150, "the deliveries (150 s after the deposit)");
  const now = BigInt(await chainSeconds(network));
  const items = [];
  for (const serviceId of [A, B]) {
    const t = tool(serviceId);
    const nonce = BigInt((await book({ nonce: { agent: agent.address, service_id: serviceId } })).nonce) + 1n;
    const claim = { chainId: network.chainId, book: BOOK, serviceId, agent: agent.address, denom: DENOM, tool: t.tool, units: 1n, unitPrice: BigInt(t.unitPrice), issuedAt: now, nonce };
    const signature = chainLib.signClaim(claim, agent);
    if (!signature.ok) die(signature.error.message);
    items.push({ agent: agent.address, service_id: serviceId, denom: DENOM, tool: t.tool, units: 1, expected_unit_price: t.unitPrice, issued_at: Number(now), nonce: Number(nonce), delegate_pubkey: null, signature: Buffer.from(signature.value).toString("base64") });
  }
  const events = await send("record deliveries", operator, [executeMsg(operator.address, BOOK, { record_deliveries: { items } })]);
  const recorded = eventsOf(events, "wasm-tab_delivery_recorded");
  if (recorded.length !== 2) die(`expected 2 deliveries, got ${recorded.length}: ${JSON.stringify(eventsOf(events, "wasm-tab_delivery_rejected"))}`);
  data.deliveries = Object.fromEntries(recorded.map((r) => [r.service_id, { seq: Number(r.seq), amount: r.amount }]));
  record.save();
}
console.log(`  ${A} delivery ${data.deliveries[A].seq}, ${B} delivery ${data.deliveries[B].seq}`);

// ---------------------------------------------------------------- 4. advances

step("tab.explain and tab.watch take advances on owner-a's tabs");
for (const serviceId of [A, B]) {
  const label = `advance ${serviceId}`;
  const through = data.deliveries[serviceId].seq;
  const events = await send(label, operator, [executeMsg(operator.address, VAULT, { advance: { service_id: serviceId, did, denom: DENOM, through_seq: through } })]);
  const e = one(events, "tab_vault_advanced");
  if (!e) die(`${label}: no tab_vault_advanced event`);
  data.advances ??= {};
  data.advances[serviceId] = e;
  record.save();
  console.log(`  ${serviceId}: face ${e.face}, paid now ${e.paid}, discount ${e.discount}, holdback ${e.holdback} (deliveries ${e.from_seq} to ${e.through_seq})`);
}
await snapshot("after the advances");

// ---------------------------------------------------------------- 5. a financed dispute, refunded

step("owner-a disputes the financed tab.watch delivery; the service accepts");
{
  const seq = data.deliveries[B].seq;
  await send("open_dispute tab.watch", owner, [
    executeMsg(owner.address, BOOK, { open_dispute: { did, service_id: B, denom: DENOM, seq, reason_hash: "00".repeat(32) } }, [{ denom: DENOM, amount: data.deliveries[B].amount }]),
  ]);
  const events = await send("accept_dispute tab.watch", operator, [executeMsg(operator.address, BOOK, { accept_dispute: { did, service_id: B, denom: DENOM, seq } })]);
  const loss = one(events, "tab_vault_loss");
  const taken = one(events, "tab_bond_taken");
  if (!loss) die("accept_dispute: the vault booked no loss (tab_vault_loss missing)");
  data.dispute_loss = { loss, bond_taken: taken ?? null };
  record.save();
  console.log(`  loss ${loss.loss}: ${loss.from_holdback} from holdback, ${loss.from_bond} from the Bond, ${loss.uncovered} uncovered`);
  if (BigInt(loss.uncovered) !== 0n) die("lenders lost money: the Bond did not cover the loss");
}
await snapshot("after the dispute");

// ---------------------------------------------------------------- 6. a queued redemption

step("after the hold, the lender redeems every share");
{
  await untilChainTime(network, data.deposited.at + Number(data.params.min_hold_secs) + 2, "the lender's hold");
  const shares = data.redeem_shares ?? (await vault({ lender: { address: lenderKey.address } })).shares;
  data.redeem_shares = shares;
  record.save();
  let events;
  for (let attempt = 1; ; attempt += 1) {
    try {
      events = await send("request_redeem", lenderKey, [executeMsg(lenderKey.address, VAULT, { request_redeem: { shares } })]);
      break;
    } catch (err) {
      // A block a second short of the hold is refused at simulation: wait a block.
      if (attempt >= 4 || !/hold|held|min_hold|too early/i.test(err.message)) throw err;
      await sleep(6_000);
    }
  }
  data.redeem = { requested: one(events, "tab_vault_redeem_requested"), filled_at_once: one(events, "tab_vault_queue_filled") ?? null };
  record.save();
}
const queued = await snapshot("after the redemption request");
if (BigInt(queued.pool.queued_shares) === 0n) console.warn("  note: nothing waited in the queue (idle cash covered the whole request)");

// ---------------------------------------------------------------- 7. settlement repays the vault

step("owner-a settles tab.explain");
{
  const seq = data.deliveries[A].seq;
  const due = data.settle_due ?? (await book({ due: { did, service_id: A, denom: DENOM, through_seq: seq } })).due;
  data.settle_due = due;
  record.save();
  const events = await send("settle tab.explain", owner, [executeMsg(owner.address, BOOK, { settle: { did, service_id: A, denom: DENOM, through_seq: seq } }, [{ denom: DENOM, amount: due }])]);
  data.settlement = { collected: one(events, "tab_vault_collected"), queue_filled: one(events, "tab_vault_queue_filled") ?? null, settled: one(events, "tab_settled") };
  record.save();
  const c = data.settlement.collected;
  if (!c) die("settle: the vault collected nothing (tab_vault_collected missing)");
  console.log(`  vault received ${c.amount}: principal ${c.principal}, income ${c.income} (realised discount, after ${c.fee} to the treasury), holdback for the service ${c.to_service}`);
}
await snapshot("after the settlement");

// ---------------------------------------------------------------- 8. withdraw and pay the service

step("the lender withdraws; the holdback is paid to tab.explain");
{
  const lender = await vault({ lender: { address: lenderKey.address } });
  if (BigInt(lender.queued) > 0n && !run.done("process_queue")) {
    await send("process_queue", lenderKey, [executeMsg(lenderKey.address, VAULT, { process_queue: { limit: null } })]);
  }
  const events = await send("withdraw", lenderKey, [executeMsg(lenderKey.address, VAULT, { withdraw: { limit: null } })]);
  data.withdrawn = one(events, "tab_vault_withdrawn");
  const owed = (await vault({ service: { service_id: A } })).payable;
  if (BigInt(owed) > 0n || run.done("pay_service tab.explain")) {
    const paid = await send("pay_service tab.explain", lenderKey, [executeMsg(lenderKey.address, VAULT, { pay_service: { service_id: A } })]);
    data.service_paid = one(paid, "tab_vault_service_paid");
  }
  record.save();
  console.log(`  withdrew ${data.withdrawn?.amount}; paid ${data.service_paid?.amount ?? 0} to ${A}`);
}
const after = await snapshot("after");

// ---------------------------------------------------------------- outcome

// The lender is paid twice: what idle cash filled at the request (paid in that
// message) and what the settlement filled later (withdraw).
const first = BigInt(data.deposited.amount);
const atOnce = BigInt(data.redeem.filled_at_once?.cash ?? "0");
const later = BigInt(data.withdrawn?.amount ?? "0");
data.outcome = {
  lender_deposited: data.deposited.amount,
  lender_paid_at_request: atOnce.toString(),
  lender_withdrew_after_settlement: later.toString(),
  lender_gain_umec: (atOnce + later - first).toString(),
  queued_at_request_shares: data.redeem.filled_at_once?.queued ?? null,
  realised_income_umec: after.pool.income,
  losses_to_lenders_umec: after.pool.losses,
  dispute_loss_from_bond_umec: data.dispute_loss.loss.from_bond,
  holdback_paid_to_service_umec: data.service_paid?.amount ?? "0",
  share_price_points: after.price_points.map((p) => ({ at: p.at, height: p.height, share_price: p.share_price })),
};
record.save();
spawnSync(process.execPath, [join(REPO, "scripts/run-records.mjs")], { cwd: REPO, stdio: "inherit" });
console.log(`\nvault run done: ${JSON.stringify(data.outcome, null, 2)}`);
