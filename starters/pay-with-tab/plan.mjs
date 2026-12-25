/**
 * What is left to do, worked out from what the chain says now.
 *
 * Nothing here reads the chain or sends anything. A step is a sentence for you,
 * and either a message for one of Tab's contracts or a transfer; `umec` is what
 * goes with it, and `by` who signs it when that is not you.
 */

import { formatBaseUnits, parseDisplayAmount } from "@trytabai/sdk";

const DAY = 86_400;
/** What the operator is topped up to. It pays the network fee of every charge, and of each customer's first steps. */
const FLOAT = 2_000_000n;
const LOW = 500_000n;

export const mec = (umec) => `${formatBaseUnits(BigInt(umec), 8)} MEC`;

/** `"0.001"` MEC in umec, the unit every message counts in. */
export function umecOf(amount) {
  const umec = parseDisplayAmount(String(amount), 8);
  if (umec === undefined || umec === 0n) throw new Error(`${JSON.stringify(amount)} is not an amount of MEC`);
  return umec;
}

/** One of the scripts as a line to paste, with the key file this run was given. */
export function commandLine(keyFile, script, ...flags) {
  const file = /^[\w@%+=:,./-]+$/.test(keyFile) ? keyFile : `'${keyFile.replaceAll("'", "'\\''")}'`;
  return [`KEY_FILE=${file} npm run ${script}`, ...(flags.length === 0 ? [] : ["--", ...flags])].join(" ");
}

/** Puts the shop on chain. `service` is the registry's record of it, or `null`; `position` is its Bond in MEC, or `undefined`. */
export function sellPlan({ service, position, operatorHolds }, { me, operator, serviceId, prices, bond, longestWindow }) {
  const steps = [];
  if (service === null) {
    // How long a customer has to pay for a charge, and to dispute it. Two days, or the most the network allows.
    const window = Math.min(2 * DAY, longestWindow);
    steps.push({
      say: `Register ${serviceId}, paid to your address: ${Object.entries(prices).map(([tool, price]) => `${tool} at ${mec(umecOf(price))}`).join(", ")}`,
      contract: "registry",
      msg: {
        register_service: {
          service_id: serviceId,
          operator,
          collections: [{ denom: "umec", address: me }],
          prices: Object.entries(prices).map(([tool, price]) => ({ tool, denom: "umec", unit_price: umecOf(price).toString() })),
          settlement_window_secs: window,
          dispute_window_secs: window,
        },
      },
    });
  }
  if (operatorHolds < LOW) steps.push({ say: `Send the operator ${mec(FLOAT - operatorHolds)} for network fees`, to: operator, umec: FLOAT - operatorHolds });
  const posted = BigInt(position?.free ?? 0) + BigInt(position?.pending ?? 0);
  if (posted < bond) steps.push({ say: `Post ${mec(bond - posted)} as the Bond`, contract: "bond", msg: { deposit: { service_id: serviceId } }, umec: bond - posted });
  return steps;
}

/** Takes the whole Bond back: asks for it, and once the notice has run, collects it. `waitUntil` is when that is, in Unix seconds. */
export function takeBackPlan(position, serviceId, now) {
  const free = BigInt(position?.free ?? 0);
  const pending = BigInt(position?.pending ?? 0);
  // One at a time: asking for more starts the notice of all of it again.
  if (pending > 0n) {
    if (position.notice_ends > now) return { steps: [], waitUntil: position.notice_ends };
    return { steps: [{ say: `Collect ${mec(pending)} of the Bond`, contract: "bond", msg: { withdraw: { service_id: serviceId, denom: "umec" } } }] };
  }
  if (free === 0n) return { steps: [] };
  return { steps: [{ say: `Ask for the whole Bond back, ${mec(free)}`, contract: "bond", msg: { request_withdraw: { service_id: serviceId, denom: "umec", amount: free.toString() } } }] };
}

export const timeOf = (seconds) => new Date(seconds * 1000).toISOString().slice(0, 19).replace("T", " ") + " UTC";
