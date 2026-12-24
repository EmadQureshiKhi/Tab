/**
 * What is left to do, worked out from what the chain says now.
 *
 * Nothing here reads the chain or sends anything. A step is a sentence for you,
 * and either a message for one of Tab's contracts or a transfer; `umec` is what
 * goes with it, and `by` who signs it when that is not you.
 */

import { formatBaseUnits, parseDisplayAmount } from "@trytabai/sdk";

const DAY = 86_400;
/** What the two keys these scripts make are topped up to, for network fees: 0.0001 MEC or a little more for each transaction. */
const FLOAT = 500_000n;
const LOW = 100_000n;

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

const topUp = (holds, address, who) => (holds >= LOW ? [] : [{ say: `Send ${who} ${mec(FLOAT - holds)} for network fees`, to: address, umec: FLOAT - holds }]);

/** Puts the service on sale. `service` is the registry's record of it, or `null`; `position` is its Bond in MEC, or `undefined`. */
export function sellPlan({ service, position, operatorHolds }, { me, operator, serviceId, prices, bond, longestWindow }) {
  const steps = [];
  if (service === null) {
    // How long a caller has to pay for a call, and to dispute it. Two days, or the most the network allows.
    const window = Math.min(2 * DAY, longestWindow);
    steps.push({
      say: `Register ${serviceId}, paid to your address: ${Object.entries(prices).map(([tool, price]) => `${tool} at ${mec(umecOf(price))} a call`).join(", ")}`,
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
  steps.push(...topUp(operatorHolds, operator, "the operator"));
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

/** Why `agent.mnemonic` cannot buy for this person any more, or `undefined`. */
export function agentSpent(record, did, now) {
  if (record === null) return undefined;
  if (record.did !== did) return "is somebody else's agent";
  if (record.revoked) return "was revoked, which is final";
  if (record.expiry <= now) return "has run out";
  return undefined;
}

/** Makes a person ready to buy. `owner`, `agentRecord` and `authorisation` are the book's records, or `null`. */
export function buyPlan({ owner, agentRecord, agentHolds, authorisation }, { serviceId, agent, consent, cap, expiry, now }) {
  const steps = [];
  if (owner === null) steps.push({ say: "Register you as an owner: the person who answers for what your agents buy", contract: "book", msg: { register_owner: {} } });
  if (agentRecord === null) {
    steps.push({
      say: `Add the agent, which may spend ${mec(cap)} in all, until ${timeOf(expiry)}`,
      contract: "book",
      msg: { add_agent: { agent: agent.address, pubkey: agent.pubkey, label: "first-call", caps: [{ denom: "umec", max_spend: cap.toString() }], expiry, signature: consent } },
    });
  }
  steps.push(...topUp(agentHolds, agent.address, "the agent"));
  if (authorisation === null || authorisation.expiry <= now) {
    steps.push({
      say: `Let ${serviceId} bill the agent up to ${mec(cap)}`,
      by: "agent",
      contract: "book",
      msg: { authorise: { service_id: serviceId, denom: "umec", max: cap.toString(), expiry: agentRecord?.expiry ?? expiry } },
    });
  }
  return steps;
}

export const timeOf = (seconds) => new Date(seconds * 1000).toISOString().slice(0, 19).replace("T", " ") + " UTC";
