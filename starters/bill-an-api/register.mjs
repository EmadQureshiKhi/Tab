/**
 *   KEY_FILE=me.mnemonic node register.mjs                      what is left to do; sends nothing
 *   KEY_FILE=me.mnemonic node register.mjs --send               registers the service, funds its operator, posts its Bond
 *   KEY_FILE=me.mnemonic node register.mjs --take-back --send   asks for the Bond back; after the notice, collects it
 *
 * The prices are the ones in tools.mjs. Running it again is safe: it asks the
 * chain what is done already and does only the rest.
 */

import { command, flags, keyIn, open, rehearse, stop } from "./chain.mjs";
import { mec, sellPlan, takeBackPlan, timeOf, umecOf } from "./plan.mjs";
import { prices, tools } from "./tools.mjs";

const [sending, takingBack] = flags("--send", "--take-back");
const { ask, balance, me, send, serviceId } = await open(1, "Only a verified person can register a service.");
const { OPERATOR_MNEMONIC_FILE = "./operator.mnemonic", BOND_MEC = "0.015" } = process.env;

const now = () => Math.floor(Date.now() / 1000);
const positionOf = async () => (await ask("bond", { ledger: { service_id: serviceId } }))?.positions.find(({ denom }) => denom === "umec");
const service = (await ask("registry", { service: { service_id: serviceId } }))?.service ?? null;
if (service !== null && service.owner !== me) stop(`${serviceId} is registered by ${service.owner}, not by you. Choose another SERVICE_ID.`);

let steps;
const first = [];
if (takingBack) {
  let waitUntil;
  ({ steps, waitUntil } = takeBackPlan(await positionOf(), serviceId, now()));
  if (steps.length === 0) {
    console.log(waitUntil === undefined ? `${serviceId} has no Bond posted.` : `The Bond is on its way back. Run this again after ${timeOf(waitUntil)} to collect it.`);
    process.exit(0);
  }
} else {
  const unpriced = Object.keys(tools).find((tool) => !Object.hasOwn(prices, tool));
  if (unpriced !== undefined) stop(`"${unpriced}" has no price: add it to \`prices\` in tools.mjs.`);
  let bond;
  try {
    Object.values(prices).forEach(umecOf);
    bond = umecOf(BOND_MEC);
  } catch (error) {
    stop(error.message);
  }
  const operator = await keyIn(OPERATOR_MNEMONIC_FILE, sending && service === null);
  if (service !== null && operator?.address !== service.operator) stop(`${serviceId} is operated by ${service.operator}, and ${OPERATOR_MNEMONIC_FILE} ${operator === undefined ? "is not there" : `is the key of ${operator.address}`}.`);
  if (operator === undefined) first.push(`Make ${OPERATOR_MNEMONIC_FILE}, the key of your operator, which records calls`);
  const { max_settlement_window_secs: longestWindow } = await ask("registry", { config: {} });
  steps = sellPlan(
    { service, position: await positionOf(), operatorHolds: operator === undefined ? 0n : await balance(operator.address) },
    { me, operator: operator?.address, serviceId, prices, bond, longestWindow },
  );
  if (service !== null) {
    const listed = (await ask("registry", { prices: { service_id: serviceId, limit: 100 } })).prices.filter(({ denom }) => denom === "umec");
    console.log(`${serviceId} is registered. Callers pay ${listed.map(({ tool, unit_price }) => `${mec(unit_price)} for ${tool}`).join(", ")}; change a price on its page in the Tab app.`);
  }
}

if (sending) {
  await send(steps);
  if (takingBack) {
    const { waitUntil } = takeBackPlan(await positionOf(), serviceId, now());
    if (waitUntil !== undefined) console.log(`Run this again after ${timeOf(waitUntil)} to collect it.`);
  } else console.log(`Ready. Start it with: npm start\nThen be its first customer: ${command("first-call", "--send")}`);
} else {
  rehearse([...first, ...steps.map(({ say }) => say)]);
}
