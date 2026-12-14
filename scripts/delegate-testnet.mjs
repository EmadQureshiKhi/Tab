#!/usr/bin/env node
// Delegated settlement on testnet, end to end, through @tabai/chain.
//
//   node scripts/delegate-testnet.mjs
//
// owner-a lets a fresh delegate key settle its tabs on tab-book through the
// authz module (wasm's ContractExecutionAuthorization: only tab-book, only the
// `settle_own` and `settle_batch_own` keys, a small budget, a one-day expiry).
// Those keys need tab-book 0.5.0; the recorded run (against 0.4.0) granted
// `settle` and `settle_batch`, as its record says. Then:
//
//   1. the services key records one delivery for owner-a's agent a1, so a tab
//      is due;
//   2. the delegate settles it with MsgExec: tab-book sees owner-a as the
//      payer, the coins leave owner-a, the delegate pays only the fee;
//   3. a second delivery makes more due than the budget has left, and the
//      delegate's settle of it is refused on chain (intended refusal);
//   4. the delegate's MsgExec of a message that is not a settlement
//      (`refresh_limit`) is refused on chain by the key filter (intended);
//   5. owner-a revokes; the delegate's settle after that is refused on chain
//      (intended); owner-a settles the second delivery itself.
//
// The delegate key is EVM-style (ethsecp256k1) and owner-a's standard, so one
// run signs authz messages with both ME key styles. The refusals are sent
// with a fixed fee (no simulation) so that they reach a block and stay on
// chain as evidence. Every transaction goes to
// deploy/records/testnet-delegated-settlement.json (resumable: a label already
// recorded is never sent again). Needs `pnpm build`. Keys come from keys/ and
// are never printed; the delegate key is created at
// keys/testnet/delegate-1.mnemonic (mode 600).

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const { NETWORKS, RECORDS_DIR } = await import(join(REPO, "deploy", "lib", "networks.mjs"));
const chainLib = await import(join(REPO, "packages", "chain", "dist", "node.js"));

const network = NETWORKS.testnet;
const DENOM = "umec";
const SERVICE = "tab.demo.a";
const BUDGET_SPARE = 100_000n; // what the budget keeps after the first settlement: less than one delivery
const REFUSAL_FEE = { amount: [{ denom: DENOM, amount: "40000" }], gas: "1500000" };
const RECORD = join(RECORDS_DIR, "testnet-delegated-settlement.json");

const die = (message) => {
  console.error(`\ndelegated settlement FAILED: ${message}`);
  process.exit(1);
};
const must = (result, what) => {
  if (!result.ok) die(`${what}: ${result.error.code}: ${result.error.message}`);
  return result.value;
};

// ---------------------------------------------------------------- record

const record = existsSync(RECORD)
  ? JSON.parse(readFileSync(RECORD, "utf8"))
  : { network: "testnet", chain_id: network.chainId, txs: {}, pending: {} };
const save = () => {
  record.updated_at = new Date().toISOString();
  mkdirSync(dirname(RECORD), { recursive: true });
  writeFileSync(RECORD, `${JSON.stringify(record, null, 2)}\n`);
};
const link = (hash) => `${network.explorer}/en-US/transactions/${hash}`;
const done = (label) => Boolean(record.txs[label]?.hash);

/** Sends once under `label` and records it; `expectFailure` sends with a fixed fee and wants a failed transaction in a block. */
async function send(label, signing, messages, { expectFailure = false, extra = {} } = {}) {
  if (done(label)) {
    console.log(`${label}: already recorded (${record.txs[label].hash})`);
    return null;
  }
  const pending = record.pending[label];
  let outcome;
  if (pending) {
    console.log(`${label}: looking up ${pending}`);
    for (let i = 0; i < 40; i += 1) {
      const found = must(await signing.chain.getTx(pending), "lookup");
      if (found !== null) {
        outcome = found.code === 0 ? { ok: true, value: found } : { ok: false, error: chainLib.failedTxError(found) };
        break;
      }
      await new Promise((r) => setTimeout(r, 3000));
    }
    if (outcome === undefined) die(`${label}: ${pending} is still not in a block`);
  } else {
    outcome = await signing.send(messages, {
      ...(expectFailure ? { fee: REFUSAL_FEE } : {}),
      onHash: (hash) => {
        record.pending[label] = hash;
        save();
      },
    });
  }
  let tx;
  if (outcome.ok) {
    if (expectFailure) die(`${label} was meant to be refused but landed: ${outcome.value.hash}`);
    tx = outcome.value;
  } else {
    const hash = outcome.error.details?.txHash;
    if (!expectFailure || outcome.error.details?.stage !== "deliver" || typeof hash !== "string") {
      die(`${label}: ${outcome.error.code}: ${outcome.error.message}`);
    }
    tx = must(await signing.chain.getTx(hash), "lookup");
  }
  record.txs[label] = {
    hash: tx.hash,
    height: tx.height,
    signer: signing.address,
    code: tx.code,
    ...(tx.code === 0 ? {} : { codespace: tx.codespace ?? null, log: tx.log, expect_failure: true, classified_as: outcome.error.code }),
    gas_wanted: Number(tx.gasWanted),
    gas_used: Number(tx.gasUsed),
    link: link(tx.hash),
    at: new Date().toISOString(),
    ...extra,
  };
  delete record.pending[label];
  save();
  console.log(`${label.padEnd(52)} code ${String(tx.code).padStart(2)}  gas ${String(tx.gasUsed).padStart(9)}  ${link(tx.hash)}`);
  return tx;
}

// ---------------------------------------------------------------- keys and chain

const config = must(chainLib.chainConfig("testnet"), "config");
const chain = must(await chainLib.MeChainClient.connect(config), "connect");
const deployment = JSON.parse(readFileSync(join(RECORDS_DIR, "testnet-contracts.json"), "utf8"));
const BOOK = deployment.contracts["tab-book"].address;
const book = must(chainLib.TabBook.at(chain, BOOK), "book");
const query = async (msg) => must(await chain.smartQuery(BOOK, msg), JSON.stringify(msg));

const key = async (file, kind) => must(await chainLib.loadKey({ mnemonicFile: file }, kind === undefined ? {} : { kind }), file);
const owner = await key(join(network.keysDir, "owner-a.mnemonic"));
const operator = await key(join(network.keysDir, "services.mnemonic"));
const agentFile = join(network.keysDir, "e2e", "agent-a1.mnemonic");
if (!existsSync(agentFile)) die("agent a1's key is missing; run scripts/e2e-testnet.mjs first");
const agent = await key(agentFile);
const delegateFile = join(network.keysDir, "delegate-1.mnemonic");
if (!existsSync(delegateFile)) must(await chainLib.createMnemonicFile(delegateFile, { kind: "ethsecp256k1" }), "create the delegate key");
const delegate = await key(delegateFile, "ethsecp256k1");

const signingOf = (k) => new chainLib.MeSigningClient(chain, chainLib.keySigner(k));
const ownerSigning = signingOf(owner);
const operatorSigning = signingOf(operator);
const delegateSigning = signingOf(delegate);

const did = (await query({ owner_by_address: { address: owner.address } })).owner.did;
record.roles = {
  owner: { role: "owner-a", address: owner.address, did, key_style: owner.kind },
  delegate: { role: "delegate-1", address: delegate.address, key_style: delegate.kind },
  agent: { role: "agent a1", address: agent.address },
  operator: { role: "services key (operator of the demo services)", address: operator.address },
  book: BOOK,
  service: SERVICE,
};
save();

const balance = async (address) => must(await chain.getBalance(address, DENOM), "balance");
const tabNow = async () => (await query({ tab: { did, service_id: SERVICE, denom: DENOM } })).tab;
const dueNow = async () => {
  const tab = await tabNow();
  if (tab.last_seq <= tab.settled_seq) return { tab, due: 0n };
  return { tab, due: BigInt((await query({ due: { did, service_id: SERVICE, denom: DENOM, through_seq: tab.last_seq } })).due) };
};
const grantsNow = async () => must(await chainLib.queryContractExecutionGrants(chain, { granter: owner.address, grantee: delegate.address }), "grants");
const grantView = (grants) =>
  grants.map((g) => ({
    expiration: g.expiration?.toISOString() ?? null,
    grants: g.grants.map((entry) => ({
      contract: entry.contract,
      limit: JSON.parse(JSON.stringify(entry.limit, (_k, v) => (typeof v === "bigint" ? v.toString() : v))),
      filter: entry.filter,
    })),
  }));

// ---------------------------------------------------------------- preflight

const agentInfo = await query({ agent: { agent: agent.address } });
if (agentInfo.agent.did !== did || agentInfo.agent.revoked) die("agent a1 is not a live agent of owner-a");
const auths = (await query({ authorisations: { agent: agent.address, limit: 100 } })).authorisations;
const auth = auths.find((a) => a.service_id === SERVICE && a.denom === DENOM);
if (auth === undefined) die(`agent a1 has no authorisation for ${SERVICE}`);
const service = JSON.parse(readFileSync(join(REPO, "apps/services/services.json"), "utf8")).services.find((s) => s.serviceId === SERVICE);
const tool = service.tools[0];
const unitPrice = BigInt(tool.unitPrice);
console.log(`owner-a ${owner.address} (${did}), delegate ${delegate.address} (${delegate.kind}), book ${BOOK}`);
console.log(`agent a1 authorisation on ${SERVICE}: max ${auth.max}, spent ${auth.spent}; one delivery costs ${unitPrice} ${DENOM}`);

async function recordDelivery(label) {
  if (done(label)) return;
  const headroom = await query({ headroom: { did, denom: DENOM } });
  if (headroom.delinquent || BigInt(headroom.headroom) < unitPrice) die(`owner-a has no room for a delivery: ${JSON.stringify(headroom)}`);
  const now = BigInt(Math.floor(Date.now() / 1000));
  const nonce = BigInt((await query({ nonce: { agent: agent.address, service_id: SERVICE } })).nonce) + 1n;
  const claim = { chainId: network.chainId, book: BOOK, serviceId: SERVICE, agent: agent.address, denom: DENOM, tool: tool.tool, units: 1n, unitPrice, issuedAt: now, nonce };
  const signature = must(chainLib.signClaim(claim, agent), "claim");
  const item = {
    agent: agent.address,
    service_id: SERVICE,
    denom: DENOM,
    tool: tool.tool,
    units: 1,
    expected_unit_price: unitPrice.toString(),
    issued_at: Number(now),
    nonce: Number(nonce),
    delegate_pubkey: null,
    signature: Buffer.from(signature).toString("base64"),
  };
  const tx = await send(label, operatorSigning, [chainLib.executeMessage(operator.address, BOOK, { record_deliveries: { items: [item] } }, [])]);
  const recorded = chainLib.readTabEvents(tx.events, [BOOK]).events.filter((e) => e.name === "delivery_recorded").length;
  if (recorded !== 1) die(`${label}: the delivery was not recorded: ${tx.log.slice(0, 400)}`);
}

// ---------------------------------------------------------------- 0. the delegate gets gas money

if (!done("owner-a funds the delegate's gas")) {
  if ((await balance(delegate.address)) < 200_000n) {
    await send("owner-a funds the delegate's gas", ownerSigning, [
      { typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: { fromAddress: owner.address, toAddress: delegate.address, amount: [{ denom: DENOM, amount: "1000000" }] } },
    ]);
  }
}

// The settlements below come out of owner-a's balance: two deliveries' worth plus fees.
const OWNER_FLOAT = unitPrice * 3n;
if (!done("deployer tops up owner-a") && !done("owner-a settles delivery 2 itself") && (await balance(owner.address)) < OWNER_FLOAT) {
  const deployer = await key(network.mnemonicFile);
  await send("deployer tops up owner-a", signingOf(deployer), [
    { typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: { fromAddress: deployer.address, toAddress: owner.address, amount: [{ denom: DENOM, amount: OWNER_FLOAT.toString() }] } },
  ]);
}

// ---------------------------------------------------------------- 1. a due tab

await recordDelivery("delivery 1 for agent a1 (services key)");
const first = await dueNow();
if (!done("delegate settles owner-a's tab (MsgExec)") && first.due === 0n) die("nothing is due after delivery 1 (someone else settled it?); run again");

// ---------------------------------------------------------------- 2. the grant

if (!done("owner-a grants the delegate settlement")) {
  const budget = first.due + BUDGET_SPARE;
  const expiration = new Date(Date.now() + 86_400_000);
  const message = must(
    chainLib.settleGrantMessage(ownerSigning.registry, owner.address, delegate.address, { book: BOOK, maxFunds: [{ denom: DENOM, amount: budget }], expiration }),
    "grant message",
  );
  await send("owner-a grants the delegate settlement", ownerSigning, [message], {
    extra: { budget_umec: budget.toString(), expiration: expiration.toISOString(), keys: [...chainLib.SETTLE_MESSAGE_KEYS], contract: BOOK },
  });
  record.grant_read_back = grantView(await grantsNow());
  save();
}

// ---------------------------------------------------------------- 3. the delegate settles

if (!done("delegate settles owner-a's tab (MsgExec)")) {
  const { tab, due } = await dueNow();
  if (due === 0n) die("nothing is due; run again to record a fresh delivery");
  const before = { owner: await balance(owner.address), delegate: await balance(delegate.address) };
  const allowance = chainLib.settleAllowance((await grantsNow())[0], BOOK, DENOM);
  if (!allowance.covered || allowance.remaining < due) die(`the grant does not cover ${due}: ${JSON.stringify(allowance, (_k, v) => (typeof v === "bigint" ? v.toString() : v))}`);
  const settled = must(
    await book.settle(delegateSigning, { did, serviceId: SERVICE, denom: DENOM, throughSeq: tab.last_seq }, due, { onBehalfOf: owner.address }),
    "delegated settle",
  );
  const tx = settled.tx;
  const after = { owner: await balance(owner.address), delegate: await balance(delegate.address) };
  record.txs["delegate settles owner-a's tab (MsgExec)"] = {
    hash: tx.hash,
    height: tx.height,
    signer: delegate.address,
    code: 0,
    gas_wanted: Number(tx.gasWanted),
    gas_used: Number(tx.gasUsed),
    fee_umec: tx.fee.amount.toString(),
    settled_umec: due.toString(),
    through_seq: tab.last_seq,
    settlements: settled.settlements.length,
    owner_balance_change_umec: (after.owner - before.owner).toString(),
    delegate_balance_change_umec: (after.delegate - before.delegate).toString(),
    link: link(tx.hash),
    at: new Date().toISOString(),
  };
  record.grant_after_settle = grantView(await grantsNow());
  save();
  console.log(`delegate settled ${due} umec for owner-a: owner ${after.owner - before.owner}, delegate ${after.delegate - before.delegate} (fee); ${link(tx.hash)}`);
  if (settled.settlements.length !== 1) die("expected one tab_settled event");
  if (after.owner - before.owner !== -due) die("the settlement did not come out of owner-a's balance");
}

// ---------------------------------------------------------------- 4. above the budget

await recordDelivery("delivery 2 for agent a1 (services key)");
const settleMsg = (tab) => ({ settle_own: { did, service_id: SERVICE, denom: DENOM, through_seq: tab.last_seq } });
if (!done("delegate settle above the budget (refused)")) {
  const { tab, due } = await dueNow();
  const allowance = chainLib.settleAllowance((await grantsNow())[0], BOOK, DENOM);
  if (!(due > allowance.remaining)) die(`expected the due ${due} to be above the budget left ${allowance.remaining}`);
  const exec = must(chainLib.execContractAs(delegateSigning.registry, delegate.address, owner.address, BOOK, settleMsg(tab), [{ denom: DENOM, amount: due }]), "exec");
  await send("delegate settle above the budget (refused)", delegateSigning, [exec], {
    expectFailure: true,
    extra: { due_umec: due.toString(), budget_left_umec: allowance.remaining.toString() },
  });
}

// ---------------------------------------------------------------- 5. not a settlement

if (!done("delegate sends a message that is not a settlement (refused)")) {
  const exec = must(chainLib.execContractAs(delegateSigning.registry, delegate.address, owner.address, BOOK, { refresh_limit: { did, denom: DENOM } }, []), "exec");
  await send("delegate sends a message that is not a settlement (refused)", delegateSigning, [exec], { expectFailure: true, extra: { inner_message: "refresh_limit" } });
}

// ---------------------------------------------------------------- 6. revoke, and after

if (!done("owner-a revokes the delegate")) {
  const revoke = must(chainLib.revokeSettleGrantMessage(owner.address, delegate.address), "revoke message");
  await send("owner-a revokes the delegate", ownerSigning, [revoke]);
  record.grants_after_revoke = grantView(await grantsNow());
  save();
  if (record.grants_after_revoke.length !== 0) die("the grant is still there after the revoke");
}
if (!done("delegate settle after the revoke (refused)")) {
  const { tab, due } = await dueNow();
  if (due === 0n) die("nothing is due for the after-revoke attempt; run again");
  const exec = must(chainLib.execContractAs(delegateSigning.registry, delegate.address, owner.address, BOOK, settleMsg(tab), [{ denom: DENOM, amount: due }]), "exec");
  await send("delegate settle after the revoke (refused)", delegateSigning, [exec], { expectFailure: true, extra: { due_umec: due.toString() } });
}
if (!done("owner-a settles delivery 2 itself")) {
  const { tab, due } = await dueNow();
  if (due > 0n) {
    await send("owner-a settles delivery 2 itself", ownerSigning, [
      chainLib.executeMessage(owner.address, BOOK, settleMsg(tab), [{ denom: DENOM, amount: due.toString() }]),
    ], { extra: { settled_umec: due.toString() } });
  }
}

// The refusals as @tabai/chain classifies them now, and their logs printable (the authz
// store key in "authorization not found" is raw bytes, shown as "?").
for (const tx of Object.values(record.txs)) {
  if (tx.code === 0 || typeof tx.log !== "string") continue;
  tx.log = tx.log.replace(/[^\x20-\x7e]/g, "?");
  tx.classified_as = chainLib.classifyTxFailure({ code: tx.code, codespace: tx.codespace ?? undefined, log: tx.log, stage: "deliver" }).code;
}
const expected = {
  "delegate settle above the budget (refused)": "AUTHZ_REFUSED",
  "delegate sends a message that is not a settlement (refused)": "AUTHZ_REFUSED",
  "delegate settle after the revoke (refused)": "AUTHZ_NOT_FOUND",
};
for (const [label, code] of Object.entries(expected)) {
  if (record.txs[label]?.classified_as !== code) die(`${label} classified as ${record.txs[label]?.classified_as}, expected ${code}`);
}

// The keys the recorded grant let through, as sent (settle and settle_batch before tab-book 0.5.0).
const grantedKeys = (record.txs["owner-a grants the delegate settlement"]?.keys ?? [...chainLib.SETTLE_MESSAGE_KEYS]).join(" and ");
record.outcome = {
  ok: true,
  summary: `owner-a granted a fresh EVM-style delegate a ContractExecutionAuthorization on tab-book (${grantedKeys} only, a budget of the first due plus 100,000 umec, one day); the delegate settled owner-a's due tab with MsgExec from owner-a's balance; a settle above the budget left, a non-settlement message and a settle after the revoke were each refused on chain`,
};
save();
chain.disconnect();
console.log("\ndelegated settlement: done");
