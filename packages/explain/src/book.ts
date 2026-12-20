/**
 * Explainers for every `tab-book` execute message.
 *
 * Settlement amounts come from the contract's own `due` query. The protocol
 * fee is shown as the configured rate of the service's part, never as a
 * computed amount: the exact split is the contract's to make and appears in
 * the transaction's `SettleResult`.
 */

import { amountOf, durationText, percentOfBps, symbolOf, timeText, type Amount } from "./amounts.js";
import { keyAddress } from "./accounts.js";
import { fromBase64 } from "./bytes.js";
import { verifyAddAgentConsent } from "./consent.js";
import {
  big,
  checkAddress,
  checkDenom,
  checkFuture,
  checkHash,
  checkPayable,
  checkServiceId,
  checkTool,
  compressedKey,
  didText,
  gateMeId,
  isRef,
  isValidText,
  keyLine,
  LABEL_MAX_LEN,
  listText,
  noFunds,
  oneCoin,
  plural,
  quoted,
} from "./checks.js";
import type { Draft, PersonLine } from "./explanation.js";
import type { BookMessages } from "./messages.js";
import { countsTowardLimit, type Billing, type BookConfig, type Delivery, type DisputeInfo, type Owner } from "./queries.js";

type Explainers<M> = { [K in keyof M]: (d: Draft, m: M[K]) => Promise<void> };

/** Most items in one `record_deliveries`. */
const MAX_DELIVERIES_PER_BATCH = 50;
/** Most items in one `settle_batch`. */
const MAX_SETTLE_BATCH = 20;
/** Most caps per agent. */
const MAX_AGENT_CAPS = 8;

const you = "this address";

/** What a curation pause means for the people a service bills. */
const PAUSED =
  "A paused service takes no new charges, authorisations or prepaid calls (service_paused, reject code 23); settling its tabs, disputes and withdrawing its Bond still work.";

/**
 * Tab's own contracts, which the book never pays as a service: settlement
 * and dispute releases then pay the service owner instead, and prepay is refused.
 */
async function tabContracts(d: Draft, config: BookConfig | undefined): Promise<Set<string>> {
  const registry = await d.read("the registry settings", d.queries.registryConfig());
  const out = new Set<string>([d.scope.contractAddress, ...(registry?.tab_contracts ?? [])]);
  if (config !== undefined) {
    out.add(config.registry);
    out.add(config.bond);
    if (config.vault !== null) out.add(config.vault);
  }
  return out;
}

/** An agent's label in quotes, or its address when the record could not be read. */
const agentName = (agent: { label: string } | undefined, address: string): string => (agent === undefined ? address : quoted(agent.label));

/** The sender's owner record; when there is none, a refusal says so. */
async function senderOwner(d: Draft): Promise<Owner | undefined> {
  const owner = await d.read("your owner record", d.queries.ownerByAddressOrNone(d.scope.sender));
  if (owner === null) {
    d.warn("refused", "NOT_AN_OWNER", "This address is not a registered owner's main address. The contract will refuse it.");
    return undefined;
  }
  return owner;
}

/** Warns unless the sender is the owner main address of `did`. */
function requireOwnerMain(d: Draft, owner: Owner | undefined, action: string): void {
  if (owner !== undefined && owner.main !== d.scope.sender) {
    d.warn("refused", "NOT_OWNER", `Only the owner's main address (${owner.main}) may ${action}. The contract will refuse it.`);
  }
}

/** The sender's own ME ID as a party line, gated as the contract reads it. */
async function senderMeId(d: Draft, need: "active" | "tier"): Promise<PersonLine> {
  const [line] = await d.addParties([d.party(d.scope.sender, "You (the signer)")]);
  if (line?.me_id) gateMeId(d, line.me_id, you, need);
  return line as PersonLine;
}

/** One sentence part for agent caps: `2 MEC and 5 USDT`. */
function capsText(caps: readonly { denom: string; max_spend: string }[]): string {
  return listText(caps.map((cap) => amountOf(cap.denom, big(cap.max_spend)).display));
}

function checkCaps(d: Draft, caps: readonly { denom: string; max_spend: string }[]): void {
  if (caps.length > MAX_AGENT_CAPS) d.warn("refused", "TOO_MANY_CAPS", `An agent takes at most ${MAX_AGENT_CAPS} caps, and this message sets ${caps.length}. The contract will refuse it.`);
  const denoms = new Set<string>();
  for (const cap of caps) {
    checkDenom(d, cap.denom);
    if (denoms.has(cap.denom)) d.warn("refused", "DUPLICATE_CAP", `Two caps name ${cap.denom}. The contract will refuse it.`);
    denoms.add(cap.denom);
    d.amount(`Cap in ${symbolOf(cap.denom)}`, cap.denom, big(cap.max_spend));
  }
}

function checkLabel(d: Draft, label: string): void {
  if (!isValidText(label, LABEL_MAX_LEN)) d.warn("refused", "BAD_LABEL", `The label must be at most ${LABEL_MAX_LEN} bytes of text without control characters. The contract will refuse it.`);
}

/** The treasury line: receives the protocol fee, at the configured rate of the service's part. */
function treasuryLine(d: Draft, config: BookConfig): PersonLine {
  return d.configured(
    config.treasury,
    "Tab's fee address",
    null,
    `Receives the protocol fee: ${percentOfBps(config.protocol_fee_bps)} of the service's part, paid by the service.`,
  );
}

/** Reads the set of Tab's own contracts at most once, and only when a line needs it. */
function tabContractsOnce(d: Draft, config: BookConfig | undefined): () => Promise<Set<string>> {
  let pending: Promise<Set<string>> | undefined;
  return () => (pending ??= tabContracts(d, config));
}

/**
 * The service's line for `share` of a settlement: its collection address in
 * `denom`, or its owner when that address is one of Tab's own contracts,
 * which the book never pays. Warns and returns nothing when the service or
 * the denom is unknown. `settle` and `settle_batch` show the same payment
 * through this one function, so their sheets never disagree.
 */
async function serviceShareLine(
  d: Draft,
  serviceId: string,
  denom: string,
  billing: Billing | undefined,
  config: BookConfig | undefined,
  tabSet: () => Promise<Set<string>>,
  share: Amount,
): Promise<PersonLine | undefined> {
  if (billing?.collection == null) {
    if (billing !== undefined) {
      d.warn("refused", billing.service == null ? "UNKNOWN_SERVICE" : "DENOM_NOT_ACCEPTED", `${serviceId} has no collection address in ${symbolOf(denom)}. The contract will refuse it.`);
    }
    return undefined;
  }
  const toOwner = billing.service != null && (await tabSet()).has(billing.collection);
  if (toOwner) d.warn("info", "PAYS_OWNER", `${serviceId} collects at one of Tab's own contracts, which the book never pays, so its share goes to the service owner.`);
  const payee = toOwner && billing.service != null ? billing.service.owner : billing.collection;
  return d.person(payee, toOwner ? `Owner of ${serviceId}` : `Collection address of ${serviceId}`, {
    amount: share,
    payer: d.scope.sender,
    note: config === undefined ? null : `Receives this minus the ${percentOfBps(config.protocol_fee_bps)} protocol fee, which the service pays.`,
  });
}

/** Tab Vault's line when part of a settlement repays deliveries it financed. */
function vaultRepaymentLine(d: Draft, config: BookConfig, denom: string, financed: bigint): PersonLine | undefined {
  if (financed === 0n || config.vault === null) return undefined;
  return d.tabContract(config.vault, "Tab Vault", amountOf(denom, financed), "Repaid for the deliveries it financed.");
}

/** Groups deliveries by tool and unit price for one fact line. */
function deliveriesText(denom: string, deliveries: readonly Delivery[]): string {
  const groups = new Map<string, { tool: string; price: bigint; units: bigint; count: number }>();
  for (const delivery of deliveries) {
    const key = `${delivery.tool}\n${delivery.unit_price}`;
    const group = groups.get(key) ?? { tool: delivery.tool, price: big(delivery.unit_price), units: 0n, count: 0 };
    group.units += BigInt(delivery.units);
    group.count += 1;
    groups.set(key, group);
  }
  return [...groups.values()]
    .map((group) => `${group.tool}: ${plural(group.count, "call", "calls")}, ${plural(Number(group.units), "unit", "units")} at ${amountOf(denom, group.price).display} each`)
    .join("; ");
}

async function deliveryAt(d: Draft, did: string, serviceId: string, denom: string, seq: number): Promise<Delivery | undefined> {
  const found = await d.read(`delivery ${seq}`, d.queries.deliveries(did, serviceId, denom, seq, seq));
  const delivery = found?.deliveries.find((item) => item.seq === seq);
  if (found !== undefined && delivery === undefined) {
    d.warn("refused", "NO_SUCH_DELIVERY", `The tab of ${didText(did)} with ${serviceId} in ${denom} has no delivery ${seq}. The contract will refuse it.`);
  }
  return delivery;
}

function deliveryFact(d: Draft, denom: string, delivery: Delivery): void {
  d.fact(
    `Delivery ${delivery.seq}`,
    `${delivery.tool}, ${plural(delivery.units, "unit", "units")} at ${amountOf(denom, big(delivery.unit_price)).display} each, recorded ${timeText(delivery.at)}, state ${delivery.state}`,
  );
}

/** Where a released dispute escrow goes: the vault for a financed delivery, else the service's collection address. */
async function releaseLine(d: Draft, dispute: DisputeInfo, amount: Amount): Promise<PersonLine | undefined> {
  if (dispute.financed) {
    const config = await d.read("tab-book's settings", d.queries.bookConfig());
    if (config?.vault == null) return undefined;
    return d.tabContract(config.vault, "Tab Vault (this delivery was financed)", amount, "Receives the whole released escrow through on_dispute_release, with no protocol fee.");
  }
  const [billing, config] = await Promise.all([
    d.read(`service ${dispute.service_id}`, d.queries.billing(dispute.service_id, dispute.denom)),
    d.read("tab-book's settings", d.queries.bookConfig()),
  ]);
  if (billing?.collection == null) return undefined;
  const fee = config === undefined ? "" : ` minus the ${percentOfBps(config.protocol_fee_bps)} protocol fee`;
  if (billing.service != null && (await tabContracts(d, config)).has(billing.collection)) {
    return d.person(billing.service.owner, `Owner of ${dispute.service_id}`, {
      amount,
      payer: null,
      note: `Receives the released escrow${fee}: the service's collection address is one of Tab's own contracts, which the book never pays.`,
    });
  }
  return d.person(billing.collection, `Collection address of ${dispute.service_id}`, {
    amount,
    payer: null,
    note: `Receives the released escrow${fee}.`,
  });
}

async function refundLine(d: Draft, did: string, amount: Amount, note = "Gets the escrow back."): Promise<PersonLine | undefined> {
  const owner = await d.read(`the owner record of ${didText(did)}`, d.queries.owner(did));
  if (owner === undefined) return undefined;
  return d.person(owner.main, "The owner's main address", { amount, payer: null, note });
}

async function loadDispute(d: Draft, m: { did: string; service_id: string; denom: string; seq: number }): Promise<DisputeInfo | undefined> {
  const dispute = await d.read(`the dispute on delivery ${m.seq}`, d.queries.dispute(m.did, m.service_id, m.denom, m.seq));
  if (dispute !== undefined) {
    d.fact("Dispute", `${dispute.status}, ${amountOf(dispute.denom, big(dispute.amount)).display} in escrow, current deadline ${timeText(dispute.deadline)}`);
  }
  return dispute;
}

function requireStatus(d: Draft, dispute: DisputeInfo | undefined, allowed: readonly DisputeInfo["status"][], action: string): void {
  if (dispute !== undefined && !allowed.includes(dispute.status)) {
    d.warn("refused", "DISPUTE_STATE", `The dispute is ${dispute.status}, so it cannot be ${action} now. The contract will refuse it.`);
  }
}

function requireBeforeDeadline(d: Draft, dispute: DisputeInfo | undefined, action: string): void {
  const now = d.now();
  if (dispute !== undefined && now !== undefined && now > dispute.deadline) {
    d.warn("refused", "DEADLINE_PASSED", `The window to ${action} ended at ${timeText(dispute.deadline)}. The contract will refuse it.`);
  }
}

/** Most service ids an agent's list names (tab-book 0.6.0). */
const MAX_AGENT_SERVICES = 32;

/** An agent's services as `add_agent` and `update_agent` take them: absent or `["*"]` is any. */
function servicesText(services: readonly string[] | null): string {
  if (services === null || (services.length === 1 && services[0] === "*")) return "any service";
  return listText(services.map((id) => id));
}

/** The rules tab-book 0.6.0 holds an agent's service list to. */
function checkServices(d: Draft, services: readonly string[] | null): void {
  if (services === null || (services.length === 1 && services[0] === "*")) return;
  if (services.length === 0 || services.length > MAX_AGENT_SERVICES || new Set(services).size !== services.length || services.includes("*")) {
    d.warn("refused", "BAD_SERVICES", `An agent's services are 1 to ${MAX_AGENT_SERVICES} distinct service ids, or ["*"] for any. The contract will refuse it.`);
  }
  for (const id of services) if (id !== "*") checkServiceId(d, id);
  d.warn("info", "SERVICES_ONLY", "The agent may authorise, and be billed by, only the services listed; a book before tab-book 0.6.0 refuses the field.");
}

/** Warns unless the sender is the service's operator or owner. */
async function requireServiceSide(d: Draft, serviceId: string, denom: string, action: string): Promise<void> {
  const billing = await d.read(`service ${serviceId}`, d.queries.billing(serviceId, denom));
  const service = billing?.service;
  if (billing !== undefined && service == null) {
    d.warn("refused", "UNKNOWN_SERVICE", `There is no service ${serviceId}. The contract will refuse it.`);
  } else if (service != null && d.scope.sender !== service.operator && d.scope.sender !== service.owner) {
    d.warn("refused", "NOT_SERVICE", `Only the operator or owner of ${serviceId} may ${action}. The contract will refuse it.`);
  }
}

/** `delivery 4`, or `deliveries 2 to 4`. */
const spanText = (from: number, through: number, capital = false): string => {
  const word = from === through ? `delivery ${through}` : `deliveries ${from} to ${through}`;
  return capital ? word.charAt(0).toUpperCase() + word.slice(1) : word;
};

/** `settle`, or `settle_own` when `own`: the same payment, refused for anyone else's tab. */
async function settleTab(d: Draft, m: BookMessages["settle"], own: boolean): Promise<void> {
  checkServiceId(d, m.service_id);
  const coin = oneCoin(d, "You pay", m.denom);
  const [due, billing, config, tab, owner] = await Promise.all([
    d.read("the amount due", d.queries.due(m.did, m.service_id, m.denom, m.through_seq)),
    d.read(`service ${m.service_id}`, d.queries.billing(m.service_id, m.denom)),
    d.read("tab-book's settings", d.queries.bookConfig()),
    d.read("the tab", d.queries.tab(m.did, m.service_id, m.denom)),
    d.read(`the owner record of ${didText(m.did)}`, d.queries.owner(m.did)),
  ]);
  if (tab !== undefined) {
    if (m.through_seq <= tab.settled_seq) d.warn("refused", "ALREADY_SETTLED", `This tab is already settled through delivery ${tab.settled_seq}. The contract will refuse it.`);
    if (m.through_seq > tab.last_seq) d.warn("refused", "BEYOND_LAST", `The tab's last delivery is ${tab.last_seq}, before ${m.through_seq}. The contract will refuse it.`);
    if (tab.delinquent_seq !== null && m.through_seq >= tab.delinquent_seq) {
      d.warn("info", "CLEARS_DELINQUENCY", `This clears the delinquency mark on delivery ${tab.delinquent_seq}.`);
    }
    const from = tab.settled_seq + 1;
    if (m.through_seq >= from) {
      const listed = await d.read("the deliveries", d.queries.deliveries(m.did, m.service_id, m.denom, from, m.through_seq));
      if (listed !== undefined) {
        d.fact(spanText(from, m.through_seq, true), deliveriesText(m.denom, listed.deliveries) + (listed.partial ? " (first part only)" : ""));
      }
    }
  }
  if (billing?.paused) d.warn("info", "SERVICE_PAUSED", `Curation has paused ${m.service_id}; settling its tab still works.`);
  if (owner !== undefined && owner.main !== d.scope.sender) {
    if (own) {
      d.warn(
        "refused",
        "NOT_OWN_TAB",
        `settle_own pays only your own tabs, and the tab of ${didText(m.did)} belongs to ${owner.main}. The contract will refuse it.`,
      );
    } else {
      d.warn("info", "PAYING_FOR_ANOTHER", `You are paying the tab of ${didText(m.did)}, whose main address is ${owner.main}. Anyone may settle a tab.`);
    }
  }
  if (due !== undefined) {
    const dueAmount = d.amount("Due now", m.denom, big(due.due));
    if (big(due.disputed) > 0n) d.amount("In dispute (not due, escrowed separately)", m.denom, big(due.disputed));
    if (big(due.prepaid) > 0n) d.amount("Already paid from prepaid credit", m.denom, big(due.prepaid));
    const financed = big(due.financed);
    if (coin !== undefined && coin.denom === m.denom && coin.amount !== big(due.due)) {
      d.warn(
        "refused",
        "FUNDS_NOT_DUE",
        `You attach ${coin.shown.display} but exactly ${dueAmount.display} is due, and the contract takes exactly the due. The contract will refuse it.`,
      );
    }
    const lines: PersonLine[] = [];
    const share = await serviceShareLine(d, m.service_id, m.denom, billing, config, tabContractsOnce(d, config), amountOf(m.denom, big(due.due) - financed));
    if (share !== undefined) lines.push(share);
    if (config !== undefined) {
      lines.push(treasuryLine(d, config));
      const vault = vaultRepaymentLine(d, config, m.denom, financed);
      if (vault !== undefined) lines.push(vault);
    }
    await d.addRecipients(lines);
    d.sentence =
      due.from_seq <= m.through_seq
        ? `You pay ${coin?.shown.display ?? "nothing"} to settle ${spanText(due.from_seq, m.through_seq)} of the tab of ${didText(m.did)} with ${m.service_id}; ${dueAmount.display} is due.`
        : `You pay ${coin?.shown.display ?? "nothing"} into the tab of ${didText(m.did)} with ${m.service_id}; nothing is due through delivery ${m.through_seq}.`;
    return;
  }
  d.sentence = `You pay ${coin?.shown.display ?? "nothing"} toward the tab of ${didText(m.did)} with ${m.service_id}, through delivery ${m.through_seq}.`;
}

/** `settle_batch`, or `settle_batch_own` when `own`: the same batch, refused if any tab is not the sender's. */
async function settleBatch(d: Draft, m: BookMessages["settle_batch"], own: boolean): Promise<void> {
  if (m.items.length === 0) d.warn("refused", "EMPTY_BATCH", "The batch has no items. The contract will refuse it.");
  if (m.items.length > MAX_SETTLE_BATCH) {
    d.warn("refused", "TOO_MANY_ITEMS", `One batch settles at most ${MAX_SETTLE_BATCH} tabs; this one has ${m.items.length}. The contract will refuse it.`);
  }
  const config = await d.read("tab-book's settings", d.queries.bookConfig());
  const tabSet = tabContractsOnce(d, config);
  if (own) {
    const dids = [...new Set(m.items.map((item) => item.did))].sort();
    const owners = await Promise.all(dids.map((did) => d.read(`the owner record of ${didText(did)}`, d.queries.owner(did))));
    for (const [index, did] of dids.entries()) {
      const owner = owners[index];
      if (owner !== undefined && owner.main !== d.scope.sender) {
        d.warn(
          "refused",
          "NOT_OWN_TAB",
          `settle_batch_own pays only your own tabs, and the tab of ${didText(did)} belongs to ${owner.main}. The contract will refuse it.`,
        );
      }
    }
  }
  const dues = await Promise.all(
    m.items.map((item) =>
      Promise.all([
        d.read(`the amount due on ${item.service_id} for ${didText(item.did)}`, d.queries.due(item.did, item.service_id, item.denom, item.through_seq)),
        d.read(`service ${item.service_id}`, d.queries.billing(item.service_id, item.denom)),
      ]),
    ),
  );
  const totals = new Map<string, bigint>();
  const lines: PersonLine[] = [];
  const vaultLines: PersonLine[] = [];
  let known = true;
  for (const [index, item] of m.items.entries()) {
    const [due, billing] = dues[index] ?? [];
    if (due === undefined) {
      known = false;
      continue;
    }
    totals.set(item.denom, (totals.get(item.denom) ?? 0n) + big(due.due));
    d.fact(`${item.service_id}, ${didText(item.did)}`, `${spanText(due.from_seq, item.through_seq)}: ${amountOf(item.denom, big(due.due)).display} due`);
    const financed = big(due.financed);
    const share = await serviceShareLine(d, item.service_id, item.denom, billing, config, tabSet, amountOf(item.denom, big(due.due) - financed));
    if (share !== undefined) lines.push(share);
    if (config !== undefined) {
      const vault = vaultRepaymentLine(d, config, item.denom, financed);
      if (vault !== undefined) vaultLines.push(vault);
    }
  }
  await d.addRecipients(lines);
  if (config !== undefined) await d.addRecipients([treasuryLine(d, config), ...vaultLines]);
  const funds = new Map(d.scope.funds.map((coin) => [coin.denom, big(coin.amount)]));
  for (const coin of d.scope.funds) d.amount("You pay", coin.denom, big(coin.amount));
  for (const [denom, total] of [...totals].sort(([a], [b]) => (a < b ? -1 : 1))) {
    const due = d.amount(`Due in ${symbolOf(denom)}`, denom, total);
    const paid = funds.get(denom);
    if (known && paid !== total) {
      d.warn("refused", "FUNDS_NOT_EXACT", `A batch must attach exactly what is due in each denom: ${due.display}, but ${paid === undefined ? "nothing" : amountOf(denom, paid).display} is attached. The contract will refuse it.`);
    }
  }
  for (const denom of funds.keys()) {
    if (!totals.has(denom) && known) d.warn("refused", "FUNDS_NOT_EXACT", `The batch owes nothing in ${denom}, yet ${denom} is attached. The contract will refuse it.`);
  }
  const paid = listText(d.scope.funds.map((coin) => amountOf(coin.denom, big(coin.amount)).display)) || "nothing";
  d.sentence = `You pay ${paid} to settle ${plural(m.items.length, "tab", "tabs")} in one message.`;
}

export const BOOK_EXPLAINERS: Explainers<BookMessages> = {
  async register_owner(d, m) {
    noFunds(d);
    const [me, asOwner, asAgent] = await Promise.all([
      senderMeId(d, "tier"),
      d.read("this address's owner record", d.queries.ownerByAddressOrNone(d.scope.sender)),
      d.read("this address's agent record", d.queries.agentOrNone(d.scope.sender)),
    ]);
    if (asOwner != null) {
      d.warn("refused", "ADDRESS_IN_USE", `This address is already the owner of ${didText(asOwner.did)}. The contract will refuse it.`);
    }
    if (asAgent != null) {
      d.warn("refused", "ADDRESS_IN_USE", `This address is already an agent of ${didText(asAgent.did)} and cannot also be an owner. The contract will refuse it.`);
    }
    if ((me.me_id?.status === "active" || me.me_id?.status === "inactive") && asOwner?.did !== me.me_id.did) {
      const existing = await d.read(`the owner record of ${didText(me.me_id.did)}`, d.queries.ownerOrNone(me.me_id.did));
      if (existing != null) {
        d.warn("refused", "OWNER_EXISTS", `${didText(me.me_id.did)} already has an owner (${existing.main}); one owner per person. The contract will refuse it.`);
      }
    }
    const guardian = m.guardian ?? null;
    if (guardian !== null && checkAddress(d, guardian, "The guardian")) {
      await d.addParties([d.party(guardian, "Guardian", "May freeze your agents, nothing else.")]);
    }
    if (me.me_id?.status === "active" && me.me_id.tier === 1) {
      d.warn("info", "TIER_ONE", "KYC level 1 means prepaid calls only; Advanced Verification unlocks credit.");
    }
    const who = me.me_id?.status === "active" || me.me_id?.status === "inactive" ? `the owner of ${didText(me.me_id.did)}` : "an owner";
    d.sentence = `You register this address as ${who} on Tab${guardian === null ? "" : `, with ${guardian} as guardian`}.`;
  },

  async set_guardian(d, m) {
    noFunds(d);
    const owner = await senderOwner(d);
    requireOwnerMain(d, owner, "set a guardian");
    const guardian = m.guardian ?? null;
    if (guardian === null) {
      if (owner?.guardian != null) d.fact("Current guardian", owner.guardian);
      d.sentence = "You remove your guardian; nobody but you can freeze your agents any more.";
      return;
    }
    if (checkAddress(d, guardian, "The guardian")) {
      await d.addParties([d.party(guardian, "New guardian", "May freeze your agents, nothing else.")]);
    }
    d.sentence = `You make ${guardian} your guardian, who may freeze your agents and nothing else.`;
  },

  async add_agent(d, m) {
    noFunds(d);
    const [owner, me] = await Promise.all([senderOwner(d), senderMeId(d, "tier")]);
    requireOwnerMain(d, owner, "add an agent");
    checkAddress(d, m.agent, "The agent");
    const key = compressedKey(d, m.pubkey, "The agent's public key");
    if (key !== undefined && keyAddress(key) !== m.agent) {
      d.warn("refused", "KEY_MISMATCH", `The public key belongs to ${keyAddress(key)}, not to the agent ${m.agent}. The contract will refuse it.`);
    }
    // The agent key's consent names the owner's DID, so it is checked against the owner record (or, before one exists, the live ME ID).
    const did = owner?.did ?? (me.me_id?.status === "active" || me.me_id?.status === "inactive" ? me.me_id.did : undefined);
    const signature = fromBase64(m.signature);
    if (key !== undefined) {
      if (did === undefined) {
        d.complete = false;
        d.warn("caution", "CONSENT_UNCHECKED", "Your DID could not be read, so the agent key's consent was not checked. Check it before signing.");
      } else if (signature !== undefined && verifyAddAgentConsent(d.scope.chainId, d.scope.contractAddress, did, key, signature)) {
        d.fact("Agent's consent", `This agent key agreed to work for ${didText(did)}.`);
      } else {
        d.warn(
          "refused",
          "NO_CONSENT",
          `The agent key's signature does not show that it agreed to work for ${didText(did)} on this Tab deployment. The contract will refuse it.`,
        );
      }
    }
    checkCaps(d, m.caps);
    checkLabel(d, m.label);
    checkFuture(d, m.expiry, "The expiry");
    checkServices(d, m.services ?? null);
    d.parties.push(keyLine(m.agent, `Agent ${quoted(m.label)}`, "Signs metering claims; never holds your money or main key."));
    d.fact("Expiry", timeText(m.expiry));
    d.fact("May authorise", servicesText(m.services ?? null));
    d.sentence =
      m.caps.length === 0
        ? `You add the agent ${quoted(m.label)} (${m.agent}) with no spending cap, so it cannot be charged until you set one; it expires ${timeText(m.expiry)}.`
        : `You add the agent ${quoted(m.label)} (${m.agent}), which may be charged up to ${capsText(m.caps)} in total until ${timeText(m.expiry)}.`;
  },

  async update_agent(d, m) {
    noFunds(d);
    const [owner, agent] = await Promise.all([
      senderOwner(d),
      d.read(`agent ${m.agent}`, d.queries.agent(m.agent)),
      senderMeId(d, "tier"),
    ]);
    requireOwnerMain(d, owner, "change an agent");
    if (owner !== undefined && agent !== undefined && agent.did !== owner.did) {
      d.warn("refused", "NOT_YOUR_AGENT", `Agent ${m.agent} belongs to ${didText(agent.did)}, not to you. The contract will refuse it.`);
    }
    if (agent?.revoked) d.warn("refused", "AGENT_REVOKED", "This agent is revoked, and revocation is final. The contract will refuse it.");
    const changes: string[] = [];
    const caps = m.caps ?? null;
    const expiry = m.expiry ?? null;
    const label = m.label ?? null;
    if (caps !== null) {
      checkCaps(d, caps);
      d.fact("Caps", `${agent === undefined ? "?" : capsText(agent.caps) || "none"} -> ${capsText(caps) || "none"}`);
      for (const cap of caps) {
        const spent = agent?.caps.find((item) => item.denom === cap.denom)?.spent;
        if (spent !== undefined && big(spent) >= big(cap.max_spend)) {
          d.warn("caution", "CAP_BELOW_SPENT", `The new ${symbolOf(cap.denom)} cap is at or below the ${amountOf(cap.denom, big(spent)).display} already spent, so the agent stops spending in it.`);
        }
      }
      changes.push(`caps to ${capsText(caps) || "none"}`);
    }
    if (expiry !== null) {
      checkFuture(d, expiry, "The new expiry");
      d.fact("Expiry", `${agent === undefined ? "?" : timeText(agent.expiry)} -> ${timeText(expiry)}`);
      changes.push(`expiry to ${timeText(expiry)}`);
    }
    if (label !== null) {
      checkLabel(d, label);
      d.fact("Label", `${agent?.label ?? "?"} -> ${label}`);
      changes.push(`label to ${quoted(label)}`);
    }
    const services = m.services ?? null;
    if (services !== null) {
      checkServices(d, services);
      d.fact("May authorise", servicesText(services));
      changes.push(`the services it may authorise to ${servicesText(services)}`);
    }
    d.parties.push(keyLine(m.agent, `Agent ${agentName(agent, m.agent)}`));
    d.sentence =
      changes.length === 0
        ? `You resubmit agent ${m.agent} unchanged.`
        : `You change agent ${agentName(agent, m.agent)}: ${listText(changes)}.`;
  },

  async revoke_agent(d, m) {
    noFunds(d);
    const [owner, agent] = await Promise.all([senderOwner(d), d.read(`agent ${m.agent}`, d.queries.agent(m.agent))]);
    requireOwnerMain(d, owner, "revoke an agent");
    if (owner !== undefined && agent !== undefined && agent.did !== owner.did) {
      d.warn("refused", "NOT_YOUR_AGENT", `Agent ${m.agent} belongs to ${didText(agent.did)}, not to you. The contract will refuse it.`);
    }
    if (agent?.revoked) d.warn("info", "ALREADY_REVOKED", "This agent is already revoked.");
    d.parties.push(keyLine(m.agent, `Agent ${agentName(agent, m.agent)}`));
    d.warn("danger", "FINAL", "Revocation is final: this key can never be an agent again; a new key is a new agent.");
    d.sentence = `You revoke the agent ${agentName(agent, m.agent)} (${m.agent}) now and for good; it can no longer be charged, and charges already recorded stay payable.`;
  },

  async freeze(d, m) {
    noFunds(d);
    const did = m.did ?? null;
    if (did === null) {
      const owner = await senderOwner(d);
      requireOwnerMain(d, owner, "freeze");
      if (owner?.frozen) d.warn("refused", "ALREADY_FROZEN", "Your agents are already frozen. The contract will refuse it.");
      d.sentence = `You freeze every agent of ${owner === undefined ? "your ME ID" : didText(owner.did)}: none of them can be charged until you unfreeze.`;
      return;
    }
    const owner = await d.read(`the owner record of ${didText(did)}`, d.queries.ownerOrNone(did));
    if (owner === null) {
      d.warn("refused", "OWNER_UNKNOWN", `No owner is registered for ${didText(did)}. The contract will refuse it.`);
      d.sentence = `You freeze every agent of ${didText(did)}.`;
      return;
    }
    const asOwner = owner !== undefined && owner.main === d.scope.sender;
    if (owner !== undefined && !asOwner && owner.guardian !== d.scope.sender) {
      d.warn("refused", "NOT_GUARDIAN", `This address is neither the owner nor the guardian of ${didText(did)}. The contract will refuse it.`);
    }
    if (owner?.frozen) d.warn("refused", "ALREADY_FROZEN", `${didText(did)} is already frozen. The contract will refuse it.`);
    if (owner !== undefined && !asOwner) await d.addParties([d.party(owner.main, `Owner of ${didText(did)}`)]);
    d.sentence = asOwner
      ? `You freeze every agent of ${didText(did)}: none of them can be charged until you unfreeze.`
      : `As guardian, you freeze every agent of ${didText(did)}: none of them can be charged until the owner unfreezes.`;
  },

  async unfreeze(d) {
    noFunds(d);
    const [owner] = await Promise.all([senderOwner(d), senderMeId(d, "tier")]);
    requireOwnerMain(d, owner, "unfreeze");
    if (owner !== undefined && !owner.frozen) d.warn("refused", "NOT_FROZEN", "Your agents are not frozen, so there is nothing to lift. The contract will refuse it.");
    d.sentence = "You lift the freeze on your agents, so they can be charged again within their caps.";
  },

  async authorise(d, m) {
    noFunds(d);
    checkServiceId(d, m.service_id);
    checkDenom(d, m.denom);
    checkFuture(d, m.expiry, "The expiry");
    const [agent, billing] = await Promise.all([
      d.read("this agent", d.queries.agent(d.scope.sender)),
      d.read(`service ${m.service_id}`, d.queries.billing(m.service_id, m.denom)),
    ]);
    const owner = agent === undefined ? undefined : await d.read(`the owner record of ${didText(agent.did)}`, d.queries.owner(agent.did));
    if (owner !== undefined) {
      const [ownerLine] = await d.addParties([d.party(owner.main, `Owner of this agent (${didText(owner.did)})`)]);
      if (ownerLine?.me_id) gateMeId(d, ownerLine.me_id, "the owner of this agent", "tier");
      if (owner.frozen) d.warn("refused", "OWNER_FROZEN", "The owner has frozen their agents. The contract will refuse it.");
    }
    if (agent?.revoked) d.warn("refused", "AGENT_REVOKED", "This agent is revoked. The contract will refuse it.");
    if (billing !== undefined) {
      if (billing.service == null) d.warn("refused", "UNKNOWN_SERVICE", `There is no service ${m.service_id}. The contract will refuse it.`);
      else if (billing.collection == null) d.warn("refused", "DENOM_NOT_ACCEPTED", `${m.service_id} does not accept ${m.denom}. The contract will refuse it.`);
      else await d.addParties([d.party(billing.collection, `Collection address of ${m.service_id}`, `Where settlements of this tab in ${symbolOf(m.denom)} are paid.`)]);
      if (billing.service != null) {
        d.fact("Service tier", billing.service.tier);
        const config = await d.read("tab-book's settings", d.queries.bookConfig());
        if (config !== undefined) {
          const settle = Math.max(billing.service.settlement_window_secs, config.min_settlement_window_secs);
          const dispute = Math.max(billing.service.dispute_window_secs, config.min_dispute_window_secs);
          d.fact("Each charge", `must be settled within ${durationText(settle)} and may be disputed within ${durationText(dispute)}`);
        }
      }
      if (billing.paused) d.warn("refused", "SERVICE_PAUSED", `Curation has paused ${m.service_id}. ${PAUSED} The contract will refuse it.`);
    }
    const max = d.amount("Most the service may bill this agent", m.denom, big(m.max));
    d.fact("Expiry", timeText(m.expiry));
    d.sentence = `This agent lets ${m.service_id} bill it up to ${max.display} in total until ${timeText(m.expiry)}, on credit settled later.`;
  },

  async revoke_authorisation(d, m) {
    noFunds(d);
    checkServiceId(d, m.service_id);
    d.sentence = `This agent stops ${m.service_id} from billing it in ${symbolOf(m.denom)}; charges already recorded stay payable.`;
  },

  async set_delegate(d, m) {
    noFunds(d);
    checkFuture(d, m.expiry, "The expiry");
    const key = compressedKey(d, m.pubkey, "The delegate key");
    const address = key === undefined ? null : keyAddress(key);
    if (address !== null) d.parties.push(keyLine(address, "Delegate key", "May sign metering claims for this agent."));
    d.fact("Expiry", timeText(m.expiry));
    d.sentence = `This agent lets the key ${address ?? "(invalid)"} sign metering claims for it until ${timeText(m.expiry)}; those charges count against this agent's caps.`;
  },

  async revoke_delegate(d, m) {
    noFunds(d);
    const key = compressedKey(d, m.pubkey, "The delegate key");
    const address = key === undefined ? null : keyAddress(key);
    if (address !== null) d.parties.push(keyLine(address, "Delegate key"));
    d.sentence = `This agent stops the key ${address ?? "(invalid)"} from signing metering claims for it.`;
  },

  async record_deliveries(d, m) {
    noFunds(d);
    d.warn("info", "OPERATOR_MESSAGE", "This message is normally sent by a service's metering gateway, not signed by a person.");
    d.warn(
      "info",
      "COUNTERPARTIES_ONLY",
      "An item for a service that is not among the person's counterparties in its denom (never authorised, or removed since) is rejected as authorisation_missing (code 17).",
    );
    if (m.items.length > MAX_DELIVERIES_PER_BATCH) {
      d.warn("refused", "TOO_MANY_ITEMS", `One message records at most ${MAX_DELIVERIES_PER_BATCH} deliveries; this one has ${m.items.length}. The contract will refuse it.`);
    }
    const totals = new Map<string, bigint>();
    const services = new Set<string>();
    const agents = new Set<string>();
    const priced = new Map<string, Promise<bigint | null | undefined>>();
    for (const item of m.items) {
      services.add(item.service_id);
      agents.add(item.agent);
      totals.set(item.denom, (totals.get(item.denom) ?? 0n) + BigInt(item.units) * big(item.expected_unit_price));
      checkTool(d, item.tool);
      if (item.units === 0) d.warn("caution", "ZERO_UNITS", `An item for ${item.agent} has zero units and will be rejected.`);
      const key = `${item.service_id}\n${item.tool}\n${item.denom}`;
      if (!priced.has(key)) priced.set(key, d.read(`the price of ${item.tool} at ${item.service_id}`, d.queries.price(item.service_id, item.tool, item.denom)));
    }
    const paused = await Promise.all(
      [...services].sort().map(async (serviceId) => {
        const billing = await d.read(`service ${serviceId}`, d.queries.billing(serviceId, "umec"));
        return billing?.paused ? serviceId : null;
      }),
    );
    for (const serviceId of paused) {
      if (serviceId !== null) d.warn("caution", "SERVICE_PAUSED", `Curation has paused ${serviceId}: its items will be rejected. ${PAUSED}`);
    }
    for (const [index, item] of m.items.entries()) {
      const price = await priced.get(`${item.service_id}\n${item.tool}\n${item.denom}`);
      if (price !== undefined && price !== big(item.expected_unit_price)) {
        d.warn("caution", "PRICE_DIFFERS", `Item ${index} was signed at ${amountOf(item.denom, big(item.expected_unit_price)).display} but the registry price is ${price === null ? "unset" : amountOf(item.denom, price).display}; it will be rejected.`);
      }
    }
    for (const [denom, total] of [...totals].sort(([a], [b]) => (a < b ? -1 : 1))) d.amount(`Charged in ${symbolOf(denom)}`, denom, total);
    for (const agent of [...agents].sort()) d.parties.push(keyLine(agent, "Agent charged"));
    d.sentence = `You record ${plural(m.items.length, "delivery", "deliveries")} for ${listText([...services].sort())}, charging ${listText(d.amounts.map((line) => line.amount.display))} on credit.`;
  },

  async settle(d, m) {
    await settleTab(d, m, false);
  },

  async settle_batch(d, m) {
    await settleBatch(d, m, false);
  },

  async settle_own(d, m) {
    await settleTab(d, m, true);
    d.sentence = `${d.sentence} Only your own tab: tab-book refuses settle_own for anyone else's.`;
  },

  async settle_batch_own(d, m) {
    await settleBatch(d, m, true);
    d.sentence = `${d.sentence} Only your own tabs: tab-book refuses settle_batch_own if any is someone else's.`;
  },

  async prepay(d, m) {
    checkServiceId(d, m.service_id);
    if (!isRef(m.ref)) d.warn("refused", "BAD_REF", "The reference must be 1 to 64 of A-Z, a-z, 0-9, dot, underscore, colon or dash. The contract will refuse it.");
    const coin = oneCoin(d, "You pay");
    if (coin === undefined) {
      d.sentence = `You prepay ${m.service_id} for one call outside credit (reference ${m.ref}).`;
      return;
    }
    const [billing, config] = await Promise.all([
      d.read(`service ${m.service_id}`, d.queries.billing(m.service_id, coin.denom)),
      d.read("tab-book's settings", d.queries.bookConfig()),
    ]);
    const lines: (PersonLine | Promise<PersonLine>)[] = [];
    if (billing?.collection != null) {
      lines.push(
        d.person(billing.collection, `Collection address of ${m.service_id}`, {
          amount: coin.shown,
          payer: d.scope.sender,
          note: config === undefined ? null : `Receives this minus the ${percentOfBps(config.protocol_fee_bps)} protocol fee.`,
        }),
      );
    } else if (billing !== undefined) {
      d.warn("refused", billing.service == null ? "UNKNOWN_SERVICE" : "DENOM_NOT_ACCEPTED", `${m.service_id} does not take ${coin.denom}. The contract will refuse it.`);
    }
    if (config !== undefined) lines.push(treasuryLine(d, config));
    await d.addRecipients(lines);
    d.fact("Reference", m.ref);
    if (billing?.paused) d.warn("refused", "SERVICE_PAUSED", `Curation has paused ${m.service_id}. ${PAUSED} The contract will refuse it.`);
    if (billing?.collection != null && (await tabContracts(d, config)).has(billing.collection)) {
      d.warn("refused", "COLLECTION_IS_TAB", `${m.service_id} collects at one of Tab's own contracts, which the book never pays. The contract will refuse it.`);
    }
    d.warn("info", "OUTSIDE_CREDIT", "A prepayment is final and stays outside your credit history.");
    d.sentence = `You prepay ${coin.shown.display} to ${m.service_id} for a call outside credit (reference ${m.ref}).`;
  },

  async mark_delinquent(d, m) {
    noFunds(d);
    const delivery = await deliveryAt(d, m.did, m.service_id, m.denom, m.seq);
    if (delivery !== undefined) {
      deliveryFact(d, m.denom, delivery);
      d.amount("Unpaid delivery", m.denom, big(delivery.amount));
      if (delivery.settled) d.warn("refused", "SETTLED", "This delivery is already settled. The contract will refuse it.");
      if (delivery.state !== "open") d.warn("refused", "NOT_OPEN", `This delivery is ${delivery.state}, not open. The contract will refuse it.`);
      const now = d.now();
      if (now !== undefined && now <= delivery.settle_by) {
        d.warn("refused", "NOT_OVERDUE", `This delivery may be settled until ${timeText(delivery.settle_by)}. The contract will refuse it.`);
      }
      d.fact("Settle by", timeText(delivery.settle_by));
    }
    d.warn("danger", "CREDIT_ZERO", `${didText(m.did)} loses all credit in every denom for every agent until this delivery is settled.`);
    d.sentence = `You mark ${didText(m.did)} delinquent because delivery ${m.seq} to ${m.service_id} is unpaid past its settlement deadline.`;
  },

  async refresh_limit(d, m) {
    noFunds(d);
    d.sentence = `You recompute the cached credit limit of ${didText(m.did)} in ${symbolOf(m.denom)} from a live ME ID read; nothing is paid.`;
  },

  async open_dispute(d, m) {
    checkHash(d, m.reason_hash, "The reason hash");
    const [delivery, owner, config] = await Promise.all([
      deliveryAt(d, m.did, m.service_id, m.denom, m.seq),
      d.read(`the owner record of ${didText(m.did)}`, d.queries.owner(m.did)),
      d.read("tab-book's settings", d.queries.bookConfig()),
    ]);
    requireOwnerMain(d, owner, "open a dispute");
    // Only the part not paid from prepaid credit is escrowed; with none, no coin is attached.
    const credit = delivery === undefined ? 0n : big(delivery.from_prepaid);
    const cash = delivery === undefined ? undefined : big(delivery.amount) - credit;
    const coin = cash === 0n ? undefined : oneCoin(d, "You place in escrow", m.denom);
    if (cash === 0n) noFunds(d);
    if (delivery !== undefined) {
      deliveryFact(d, m.denom, delivery);
      if (coin !== undefined && cash !== undefined && coin.amount !== cash) {
        d.warn(
          "refused",
          "ESCROW_NOT_EXACT",
          `The escrow must equal the part of the delivery not paid from prepaid credit, ${amountOf(m.denom, cash).display}. The contract will refuse it.`,
        );
      }
      if (delivery.state !== "open" || delivery.settled) d.warn("refused", "NOT_DISPUTABLE", "Only an open, unsettled delivery can be disputed. The contract will refuse it.");
      if (credit > 0n) {
        const part = d.amount("Paid from prepaid credit (not escrowed)", m.denom, credit);
        d.warn("info", "CREDIT_PART", `${part.display} of this delivery was paid from prepaid credit: a refund gives it back as credit on the tab, a release leaves it spent.`);
      }
      const now = d.now();
      if (now !== undefined && now > delivery.dispute_by) d.warn("refused", "WINDOW_CLOSED", `The dispute window closed at ${timeText(delivery.dispute_by)}. The contract will refuse it.`);
      d.fact("Dispute by", timeText(delivery.dispute_by));
    }
    if (coin !== undefined) {
      await d.addRecipients([d.tabContract(d.scope.contractAddress, "Tab's dispute escrow", coin.shown, "Held until the service accepts, contests or a deadline passes.")]);
    }
    if (config !== undefined) d.fact("The service must answer within", durationText(config.response_window_secs));
    const disputes = await d.read(`the disputes of ${didText(m.did)}`, d.queries.disputes(m.did));
    if (disputes !== undefined) {
      const open = disputes.disputes.filter(
        (item) => item.service_id === m.service_id && item.denom === m.denom && ["open", "contested", "escalated"].includes(item.status),
      );
      if (open.length === 0) {
        d.warn("info", "FIRST_DISPUTE", "This tab has no open dispute, so this one is allowed whatever the dispute cap.");
      } else {
        if (config !== undefined && open.length >= config.max_open_disputes) {
          d.warn("refused", "TOO_MANY_DISPUTES", `This tab already has ${open.length} open disputes, the most allowed. The contract will refuse it.`);
        }
        if (config !== undefined) {
          d.warn(
            "caution",
            "DISPUTE_CAP",
            `This tab already has ${plural(open.length, "open dispute", "open disputes")}: disputed value may be at most ${percentOfBps(config.dispute_cap_bps)} of your unsettled charges in ${symbolOf(m.denom)} across all your tabs, or the contract refuses it.`,
          );
        }
      }
    }
    if (cash === 0n) {
      d.warn("info", "SILENCE_FAVOURS_PAYER", "If the service stays silent past its window, the credit comes back to your tab.");
      d.sentence = `You dispute delivery ${m.seq} from ${m.service_id}, which prepaid credit paid in full, so nothing goes into escrow; a refund gives the credit back.`;
      return;
    }
    d.warn("info", "SILENCE_FAVOURS_PAYER", "If the service stays silent past its window, the escrow comes back to you.");
    d.sentence = `You dispute delivery ${m.seq} from ${m.service_id} and place ${coin?.shown.display ?? "its amount"} in escrow until it is resolved.`;
  },

  async accept_dispute(d, m) {
    noFunds(d);
    const dispute = await loadDispute(d, m);
    await requireServiceSide(d, m.service_id, m.denom, "accept a dispute");
    requireStatus(d, dispute, ["open"], "accepted");
    requireBeforeDeadline(d, dispute, "accept");
    if (dispute !== undefined) {
      const refund = await refundLine(d, m.did, amountOf(m.denom, big(dispute.amount)));
      if (refund !== undefined) await d.addRecipients([refund]);
    }
    d.warn("info", "LOST_DISPUTE", "Accepting counts as a lost dispute for the service.");
    d.sentence = `You accept the dispute on delivery ${m.seq}: the escrow goes back to the owner of ${didText(m.did)}.`;
  },

  async contest_dispute(d, m) {
    noFunds(d);
    checkHash(d, m.reason_hash, "The reason hash");
    const [dispute, config] = await Promise.all([loadDispute(d, m), d.read("tab-book's settings", d.queries.bookConfig())]);
    await requireServiceSide(d, m.service_id, m.denom, "contest a dispute");
    requireStatus(d, dispute, ["open"], "contested");
    requireBeforeDeadline(d, dispute, "contest");
    if (config !== undefined) d.fact("The owner may escalate within", durationText(config.escalation_window_secs));
    d.sentence = `You contest the dispute on delivery ${m.seq}; if the owner does not escalate in time, the escrow is released to ${m.service_id}.`;
  },

  async escalate_dispute(d, m) {
    noFunds(d);
    const [dispute, owner, config] = await Promise.all([
      loadDispute(d, m),
      d.read(`the owner record of ${didText(m.did)}`, d.queries.owner(m.did)),
      d.read("tab-book's settings", d.queries.bookConfig()),
    ]);
    requireOwnerMain(d, owner, "escalate a dispute");
    requireStatus(d, dispute, ["contested"], "escalated");
    requireBeforeDeadline(d, dispute, "escalate");
    if (config !== undefined) d.fact("Curation must rule within", durationText(config.ruling_window_secs));
    d.sentence = `You escalate the dispute on delivery ${m.seq} to curation; if curation does not rule in time, the escrow comes back to you.`;
  },

  async rule_dispute(d, m) {
    noFunds(d);
    const [dispute, config] = await Promise.all([loadDispute(d, m), d.read("tab-book's settings", d.queries.bookConfig())]);
    if (config !== undefined && config.curation !== d.scope.sender) {
      d.warn("refused", "NOT_CURATION", "Only the curation multisig may rule on a dispute. The contract will refuse it.");
    }
    requireStatus(d, dispute, ["escalated"], "ruled on");
    requireBeforeDeadline(d, dispute, "rule");
    if (dispute !== undefined) {
      const amount = amountOf(m.denom, big(dispute.amount));
      const line = m.for_owner ? await refundLine(d, m.did, amount) : await releaseLine(d, dispute, amount);
      if (line !== undefined) await d.addRecipients([line]);
    }
    d.sentence = m.for_owner
      ? `Curation rules for the owner of ${didText(m.did)}: the escrow for delivery ${m.seq} goes back to them.`
      : `Curation rules for ${m.service_id}: the escrow for delivery ${m.seq} is released to the service.`;
  },

  async resolve_expired(d, m) {
    noFunds(d);
    const dispute = await loadDispute(d, m);
    if (dispute === undefined) {
      d.sentence = `You apply the passed deadline of the dispute on delivery ${m.seq}.`;
      return;
    }
    const now = d.now();
    if (now !== undefined && now <= dispute.deadline) {
      d.warn("refused", "NOT_EXPIRED", `The current deadline is ${timeText(dispute.deadline)}. The contract will refuse it.`);
    }
    requireStatus(d, dispute, ["open", "contested", "escalated"], "resolved");
    const amount = amountOf(m.denom, big(dispute.amount));
    const toService = dispute.status === "contested";
    const line = toService ? await releaseLine(d, dispute, amount) : await refundLine(d, m.did, amount);
    if (line !== undefined) await d.addRecipients([line]);
    d.sentence = toService
      ? `You apply the passed deadline: the owner did not escalate, so the escrow for delivery ${m.seq} is released to ${m.service_id}.`
      : `You apply the passed deadline: ${dispute.status === "open" ? "the service" : "curation"} stayed silent, so the escrow for delivery ${m.seq} goes back to the owner.`;
  },

  async set_financed(d, m) {
    const [config, billing, due] = await Promise.all([
      d.read("tab-book's settings", d.queries.bookConfig()),
      d.read(`service ${m.service_id}`, d.queries.billing(m.service_id, m.denom)),
      d.read("what the deliveries are worth", d.queries.due(m.did, m.service_id, m.denom, m.through_seq)),
    ]);
    if (config !== undefined && config.vault !== d.scope.sender) {
      d.warn("refused", "NOT_VAULT", "Only Tab Vault may mark deliveries financed. The contract will refuse it.");
    }
    d.warn("info", "VAULT_MESSAGE", "This message is sent by Tab Vault, not signed by a person.");
    const coin = oneCoin(d, "Paid to the service", m.denom);
    if (due !== undefined) {
      const face = big(due.due) - big(due.financed);
      d.amount("Face value financed", m.denom, face);
      const min = (face * 5_000n) / 10_000n;
      if (coin !== undefined && coin.amount < (min > 0n ? min : 1n)) {
        d.warn("refused", "UNDERPAID", `The vault must pay the service at least half of the face value it finances. The contract will refuse it.`);
      }
    }
    const to = billing?.collection ?? billing?.service?.owner ?? null;
    if (coin !== undefined && to !== null) {
      await d.addRecipients([d.person(to, m.service_id, { amount: coin.shown, payer: null, note: "Paid in the same message that marks its deliveries financed." })]);
    }
    d.sentence = `Tab Vault pays ${m.service_id} for deliveries up to ${m.through_seq} of the tab of ${didText(m.did)} and marks them financed, so their settlement repays the vault.`;
  },

  async fund_cover(d) {
    const coin = oneCoin(d, "You add");
    const config = await d.read("tab-book's settings", d.queries.bookConfig());
    if (coin !== undefined && config?.credit !== undefined && !config.credit.some((entry) => entry.denom === coin.denom)) {
      d.warn("refused", "NO_CREDIT_DENOM", `tab-book gives no credit in ${coin.denom}, so it keeps no cover pool in it. The contract will refuse it.`);
    }
    if (coin !== undefined) {
      await d.addRecipients([d.tabContract(d.scope.contractAddress, "tab-book's cover pool", coin.shown, "Pays curated services for tabs their people left unpaid; nothing else takes it out.")]);
    }
    d.warn("caution", "NOT_RETURNED", "Money added to the cover pool is never paid back to you.");
    d.sentence = `You add ${coin?.shown.display ?? "a coin"} to tab-book's cover pool, which pays a curated service for a tab its person left unpaid.`;
  },

  async claim_cover(d, m) {
    noFunds(d);
    checkServiceId(d, m.service_id);
    await requireServiceSide(d, m.service_id, m.denom, "claim cover");
    const [billing, tab, config] = await Promise.all([
      d.read(`service ${m.service_id}`, d.queries.billing(m.service_id, m.denom)),
      d.read("the tab", d.queries.tab(m.did, m.service_id, m.denom)),
      d.read("tab-book's settings", d.queries.bookConfig()),
    ]);
    if (billing?.service != null && billing.service.tier !== "curated") {
      d.warn("refused", "NOT_CURATED", `${m.service_id} is not curated, and only a curated service may claim cover. The contract will refuse it.`);
    }
    if (tab !== undefined) {
      if (tab.delinquent_seq == null) d.warn("refused", "NOT_DELINQUENT", "This tab is not marked delinquent. The contract will refuse it.");
      d.amount("Covered on this tab so far", m.denom, big(tab.covered ?? "0"));
    }
    const baseline = config?.credit?.find((entry) => entry.denom === m.denom)?.tier_two.baseline;
    if (baseline !== undefined) d.amount("Most covered on one tab", m.denom, big(baseline));
    const to = billing?.collection ?? billing?.service?.owner ?? null;
    if (to !== null) await d.addParties([d.party(to, `Collection address of ${m.service_id}`, "Receives the cover.")]);
    d.warn("info", "STILL_OWED", `${didText(m.did)} still owes the whole tab and stays delinquent; their settlements pay the pool back first.`);
    d.sentence = `You claim from tab-book's cover pool what ${didText(m.did)} owes ${m.service_id} on their delinquent tab: the overdue deliveries nobody financed, up to the tier-two baseline per tab and what the pool holds.`;
  },

  async set_terms(d, m) {
    noFunds(d);
    const config = await d.read("tab-book's settings", d.queries.bookConfig());
    if (config !== undefined && d.scope.sender !== config.registry) {
      d.warn("refused", "NOT_REGISTRY", "Only the registry sends set_terms, when curation's set_book_terms change applies. The contract will refuse it.");
    }
    const t = m.terms;
    d.fact("Treasury", t.treasury);
    d.fact("Protocol fee", percentOfBps(t.protocol_fee_bps));
    d.fact("Cover pool share of the fee", percentOfBps(t.cover_share_bps));
    d.fact("Dispute windows", `respond ${durationText(t.response_window_secs)}, escalate ${durationText(t.escalation_window_secs)}, rule ${durationText(t.ruling_window_secs)}`);
    d.fact("Lost-dispute cooldown", durationText(t.lost_dispute_cooldown_secs));
    d.sentence = "The registry sets every term of tab-book at once, as curation's timelocked set_book_terms change says.";
  },

  async retry_vault_hook(d, m) {
    noFunds(d);
    const [config, held] = await Promise.all([
      d.read("tab-book's settings", d.queries.bookConfig()),
      d.read(`held vault payment ${m.id}`, d.queries.heldHook(m.id)),
    ]);
    if (held === null) d.warn("refused", "NOTHING_HELD", `No money is held for vault payment ${m.id}. The contract will refuse it.`);
    if (held != null && config !== undefined) {
      const amount = d.amount("Delivered to the vault", held.denom, big(held.amount));
      if (config.vault != null) {
        await d.addRecipients([d.tabContract(config.vault, "Tab Vault", amount, "The vault in force now; if it refuses again, nothing changes.")]);
      }
      d.fact("From", held.source === "settlement" ? `the settlement up to ${held.seq}` : `the release of delivery ${held.seq}`);
    }
    d.sentence = `You deliver to Tab Vault the money tab-book held for it after vault payment ${m.id} failed.`;
  },

  async set_vault(d, m) {
    noFunds(d);
    const [config, registry] = await Promise.all([
      d.read("tab-book's settings", d.queries.bookConfig()),
      d.read("the registry settings", d.queries.registryConfig()),
    ]);
    if (config !== undefined && config.curation !== d.scope.sender) {
      d.warn("refused", "NOT_CURATION", "Only the registry's current curation may propose the vault. The contract will refuse it.");
    }
    if (config?.vault === m.vault) d.warn("refused", "VAULT_SET", "This is already the vault. The contract will refuse it.");
    else if (config?.vault != null) d.warn("danger", "REPLACES_VAULT", `This replaces the vault ${config.vault}: once accepted, settlements of deliveries it financed pay the new vault.`);
    if (config?.pending_vault != null) d.warn("caution", "REPLACES_PROPOSAL", `This replaces the proposal of ${config.pending_vault.vault}.`);
    checkPayable(d, m.vault, "The vault");
    const bond = await d.read("tab-bond's settings", d.queries.bondConfig());
    if (registry !== undefined && bond !== undefined) {
      const wait = Math.max(registry.timelock_secs, 2 * bond.notice_secs + 1);
      d.fact("Can be accepted after", durationText(wait));
      // Informational only: a missing block time just leaves the fact out.
      if (d.scope.now !== undefined) d.fact("Can be accepted from", timeText(d.scope.now + wait));
    }
    d.warn("danger", "VAULT_POWER", "Once accepted, settlements of deliveries the vault financed repay it, and so do dispute releases of them; curation can replace it the same way.");
    d.sentence = `Curation proposes ${m.vault} as Tab Vault for tab-book; anyone may accept it after the bond's wait, twice its withdrawal notice.`;
  },

  async accept_vault(d) {
    noFunds(d);
    const config = await d.read("tab-book's settings", d.queries.bookConfig());
    const pending = config?.pending_vault ?? null;
    if (config !== undefined && pending === null) d.warn("refused", "NO_PROPOSAL", "No vault is proposed. The contract will refuse it.");
    if (pending !== null) {
      d.fact("Can be accepted from", timeText(pending.eta));
      const now = d.now();
      if (now !== undefined && now < pending.eta) {
        d.warn("refused", "VAULT_NOT_READY", `The proposal can be accepted only from ${timeText(pending.eta)}. The contract will refuse it.`);
      }
      if (config?.vault != null) d.warn("danger", "REPLACES_VAULT", `This replaces the vault ${config.vault}; settlements of deliveries it financed pay the new vault.`);
      d.warn("danger", "VAULT_POWER", "Settlements of deliveries the vault financed repay it, and so do dispute releases of them.");
    }
    d.sentence = pending === null ? "You accept the proposed Tab Vault for tab-book." : `You make ${pending.vault} Tab Vault for tab-book.`;
  },

  async cancel_vault(d) {
    noFunds(d);
    const config = await d.read("tab-book's settings", d.queries.bookConfig());
    if (config !== undefined && config.curation !== d.scope.sender) {
      d.warn("refused", "NOT_CURATION", "Only the registry's current curation may cancel a vault proposal. The contract will refuse it.");
    }
    const pending = config?.pending_vault ?? null;
    if (config !== undefined && pending === null) d.warn("refused", "NO_PROPOSAL", "No vault is proposed. The contract will refuse it.");
    d.sentence = pending === null ? "Curation cancels the vault proposal." : `Curation cancels the proposal of ${pending.vault} as Tab Vault for tab-book.`;
  },

  async remove_counterparty(d, m) {
    noFunds(d);
    checkServiceId(d, m.service_id);
    const owner = await senderOwner(d);
    requireOwnerMain(d, owner, "remove a counterparty");
    if (owner === undefined) {
      d.sentence = `You remove ${m.service_id} from your counterparties in ${symbolOf(m.denom)}.`;
      return;
    }
    const [tabs, disputes, history, agents] = await Promise.all([
      d.read(`the tabs of ${didText(owner.did)}`, d.queries.tabs(owner.did)),
      d.read(`the disputes of ${didText(owner.did)}`, d.queries.disputes(owner.did)),
      d.read(`the settlement history of ${didText(owner.did)}`, d.queries.history(owner.did, m.denom)),
      d.read(`the agents of ${didText(owner.did)}`, d.queries.agents(owner.did)),
    ]);
    const tab = tabs?.tabs.find((item) => item.service_id === m.service_id && item.denom === m.denom);
    if (tab !== undefined && tab.settled_seq < tab.last_seq) {
      d.warn("refused", "UNSETTLED", `Your tab with ${m.service_id} has unsettled deliveries ${tab.settled_seq + 1} to ${tab.last_seq}. The contract will refuse it.`);
    }
    const open = disputes?.disputes.filter(
      (item) => item.service_id === m.service_id && item.denom === m.denom && ["open", "contested", "escalated"].includes(item.status),
    );
    if (open !== undefined && open.length > 0) {
      d.warn("refused", "OPEN_DISPUTES", `Your tab with ${m.service_id} has ${plural(open.length, "open dispute", "open disputes")}. The contract will refuse it.`);
    }
    // A live agent (not revoked, not expired) holding an unexpired authorisation can still bill it.
    const now = d.now();
    const live = now === undefined ? (agents?.agents.filter((agent) => !agent.revoked) ?? []) : (agents?.agents.filter((agent) => !agent.revoked && now < agent.expiry) ?? []);
    const authorisations = await Promise.all(live.map((agent) => d.read(`the authorisations of agent ${agent.address}`, d.queries.authorisations(agent.address))));
    const holders = live.filter((agent, index) =>
      (authorisations[index]?.authorisations ?? []).some(
        (item) => item.service_id === m.service_id && item.denom === m.denom && (now === undefined || now < item.expiry),
      ),
    );
    if (holders.length > 0) {
      d.warn(
        "refused",
        "STILL_AUTHORISED",
        `${listText(holders.map((agent) => `${quoted(agent.label)} (${agent.address})`))} still ${holders.length === 1 ? "holds" : "hold"} an unexpired authorisation for ${m.service_id} in ${symbolOf(m.denom)}; revoke it first. The contract will refuse it.`,
      );
    }
    // Only a settlement that can count toward the limit keeps the service; one that cannot never blocks removal.
    const counting = history?.records.filter((record) => record.service_id === m.service_id && countsTowardLimit(record)) ?? [];
    const notCounting = history?.records.filter((record) => record.service_id === m.service_id && !countsTowardLimit(record)) ?? [];
    if (counting.length > 0) {
      d.warn(
        "refused",
        "IN_HISTORY",
        `Your settlement history in ${symbolOf(m.denom)} still holds ${plural(counting.length, "settlement", "settlements")} with ${m.service_id} that ${counting.length === 1 ? "counts" : "count"} toward your credit limit. The contract will refuse it.`,
      );
    } else if (notCounting.length > 0) {
      d.warn("info", "HISTORY_NOT_COUNTING", `Your history holds ${plural(notCounting.length, "settlement", "settlements")} with ${m.service_id} that never ${notCounting.length === 1 ? "counts" : "count"} toward the limit, so ${notCounting.length === 1 ? "it does" : "they do"} not block removal.`);
    }
    if (tabs?.partial || disputes?.partial || history?.partial || agents?.partial || authorisations.some((item) => item?.partial)) {
      d.complete = false;
      d.warn("caution", "LIST_PARTIAL", "Only part of your tabs, disputes, history, agents or authorisations could be listed. Check them before signing.");
    }
    d.warn(
      "info",
      "RE_ADDED",
      `Afterwards, deliveries from ${m.service_id} in ${symbolOf(m.denom)} are rejected as authorisation_missing (code 17) until an agent authorises it again, which adds it back.`,
    );
    d.sentence = `You remove ${m.service_id} from your counterparties in ${symbolOf(m.denom)}, freeing one of your 32 slots.`;
  },
};
