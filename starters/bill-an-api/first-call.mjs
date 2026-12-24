/**
 *   KEY_FILE=me.mnemonic node first-call.mjs                    what it would do; sends nothing
 *   KEY_FILE=me.mnemonic node first-call.mjs --send             makes one paid call to your running server, and pays for it
 *   KEY_FILE=me.mnemonic node first-call.mjs --revoke --send    ends the agent and sends what its key holds back to you
 *
 * You are the customer here: a person whose agent buys. The first run sets that
 * up; every run with `--send` makes one call and settles it.
 */

import { createTabToolset, ok, resolveTabMcpSettings, signAddAgentConsent, txLink } from "@trytabai/sdk";

import { command, FEE, flags, keyIn, must, open, rehearse, stop } from "./chain.mjs";
import { agentSpent, buyPlan, mec, umecOf } from "./plan.mjs";

/** The call to make, and what the agent may spend on your behalf before it needs you again. */
const CALL = { tool: "forecast", body: { city: "Nairobi" } };
const CAP = umecOf("0.01");
const DAYS = 30;
const AGENT_FILE = "./agent.mnemonic";

const [sending, revoking] = flags("--send", "--revoke");
const { ask, balance, chain, contracts, did, me, network, send, serviceId, signAs } = await open(2, "A person buys on credit, and credit starts at KYC level 2.");
const server = `http://127.0.0.1:${process.env.PORT ?? "8080"}`;

if (revoking) {
  const agentKey = await keyIn(AGENT_FILE, false);
  if (agentKey === undefined) stop(`There is no ${AGENT_FILE}, so no agent of these scripts to revoke.`);
  signAs("agent", agentKey);
  const record = (await ask("book", { agent: { agent: agentKey.address } }))?.agent;
  const left = (await balance(agentKey.address)) - FEE;
  const steps = [
    ...(record === undefined || record.revoked ? [] : [{ say: `Revoke ${agentKey.address}, for good`, contract: "book", msg: { revoke_agent: { agent: agentKey.address } } }]),
    ...(left > 0n ? [{ say: `Send you the ${mec(left)} its key holds`, by: "agent", to: me, umec: left }] : []),
  ];
  if (steps.length === 0) console.log(`${agentKey.address} is revoked and holds nothing.`);
  else if (sending) await send(steps);
  else rehearse(steps.map(({ say }) => say));
  process.exit(0);
}

if ((await ask("registry", { service: { service_id: serviceId } })) === null) stop(`${serviceId} is not registered yet. First run: ${command("register", "--send")}`);
if (sending && !(await fetch(`${server}/health`).then(({ ok }) => ok, () => false))) stop(`Nothing answers at ${server}: start your API with \`npm start\` first.`);

// ---- what is missing before you can buy
const now = Math.floor(Date.now() / 1000);
const agentKey = await keyIn(AGENT_FILE, sending);
const agent = agentKey && { address: agentKey.address, pubkey: Buffer.from(agentKey.pubkey).toString("base64") };
const agentRecord = agent === undefined ? null : ((await ask("book", { agent: { agent: agent.address } }))?.agent ?? null);
const spent = agentSpent(agentRecord, did, now);
if (spent !== undefined) stop(`The agent in ${AGENT_FILE} ${spent}. Move the file away and run this again: it makes a new one.`);
const authorisations = agentRecord === null ? [] : (await ask("book", { authorisations: { agent: agent.address, limit: 100 } })).authorisations;
const steps = buyPlan(
  {
    owner: await ask("book", { owner_by_address: { address: me } }),
    agentRecord,
    agentHolds: agent === undefined ? 0n : await balance(agent.address),
    authorisation: authorisations.find(({ service_id, denom }) => service_id === serviceId && denom === "umec") ?? null,
  },
  {
    serviceId,
    agent: agent ?? {},
    // The agent's own signature that it works for you, which is what stops anyone adding a key they do not hold.
    consent: agentKey && Buffer.from(must(signAddAgentConsent({ chainId: network.chainId, book: contracts.book, ownerDid: did }, agentKey))).toString("base64"),
    cap: CAP,
    expiry: now + DAYS * 86_400,
    now,
  },
);

if (!sending) {
  rehearse([
    ...(agent === undefined ? [`Make ${AGENT_FILE}, the agent's key`] : []),
    ...steps.map(({ say }) => say),
    `Ask ${server} for ${CALL.tool} with ${JSON.stringify(CALL.body)}, on your tab`,
    `Pay ${serviceId} what you owe it`,
  ]);
  process.exit(0);
}
signAs("agent", agentKey);
await send(steps);

// ---- one call, the way an agent makes it
const { value: before } = await chain.getHeight();
const settings = await resolveTabMcpSettings({ config: false, env: {}, chainId: network.chainId, contracts, agentKey: async () => ok(agentKey), services: [{ serviceId, endpoint: server }] });
const answer = await createTabToolset({ settings, chain }).call({ serviceId, tool: CALL.tool, arguments: CALL.body, timeoutMs: 120_000 });
if (!answer.ok) stop([`The call was refused: ${answer.error.code}: ${answer.error.message}`, answer.error.fix].filter(Boolean).join("\n"));
console.log(`The answer: ${JSON.stringify(answer.result)}`);

// ---- the charge, once it is in a block
const charge = `wasm-tab_delivery_recorded.agent='${agent.address}' AND tx.height>${before ?? 0}`;
let recorded = [];
for (let tries = 0; recorded.length === 0 && tries < 20; tries += 1) {
  if (tries > 0) await new Promise((wait) => setTimeout(wait, 3_000));
  recorded = must(await chain.searchTxs(charge));
}
if (recorded.length === 0) stop("The charge is not on chain yet. Run this again later: it settles whatever is due.");
console.log(`Charged ${mec(answer.charge.amountBaseUnits)} to your tab\n  ${txLink(network, recorded.at(-1).hash)}`);

// ---- paying for it: exactly what is due, up to the last call
const { tab } = await ask("book", { tab: { did, service_id: serviceId, denom: "umec" } });
const { due } = await ask("book", { due: { did, service_id: serviceId, denom: "umec", through_seq: tab.last_seq } });
console.log(`You owe ${serviceId} ${mec(due)}.`);
if (BigInt(due) > 0n) await send([{ say: `Pay ${serviceId} ${mec(due)}`, contract: "book", msg: { settle: { did, service_id: serviceId, denom: "umec", through_seq: tab.last_seq } }, umec: BigInt(due) }]);
console.log(`The agent is ${agent.address}. To end it: ${command("first-call", "--revoke", "--send")}`);
