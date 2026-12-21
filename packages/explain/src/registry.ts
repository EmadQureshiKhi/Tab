/**
 * Explainers for every `tab-registry` execute message. Every service change
 * waits behind one timelocked queue, so queueing, applying, cancelling and
 * pruning all describe the same change the same way.
 *
 * A change applies only from its `eta` until `eta` plus 7 days; after that it
 * has expired and anyone may prune it. Applying a change drops every earlier
 * queued change of the same kind on the same target (one contract for
 * `migrate`), except `set_prices`. A change curation queued applies only while
 * its proposer is still curation.
 *
 * tab-registry 0.3.0 adds a timelock floor (`min_timelock_secs`) no
 * `set_timelock` may go below, read from its config, and the
 * `set_book_terms` change, which 0.2.0 does not take and which applies only
 * to a tab-book 0.6.0 (the registry reads that book's settings in 0.6.0's
 * shape when the change is queued and again when it applies).
 */

import { amountOf, durationText, symbolOf, timeText } from "./amounts.js";
import { fromBase64 } from "./bytes.js";
import {
  big,
  checkAddress,
  checkDenom,
  checkPayable,
  checkServiceId,
  checkTool,
  didText,
  gateMeId,
  listText,
  noFunds,
  plural,
} from "./checks.js";
import type { Draft, PersonLine } from "./explanation.js";
import { CHANGES, decodeVariant, type Change, type ChangeTarget, type RegistryMessages } from "./messages.js";
import type { RegistryConfig, ServiceInfo } from "./queries.js";
import { generationOf } from "./versions.js";

type Explainers<M> = { [K in keyof M]: (d: Draft, m: M[K]) => Promise<void> };

/** Most collection addresses per service. */
const MAX_COLLECTIONS = 8;
/** Most price entries in one message. */
const MAX_PRICES_PER_MESSAGE = 64;
/** Most Tab contracts the registry lists. */
const MAX_TAB_CONTRACTS = 16;
/** Longest timelock. */
const MAX_TIMELOCK_SECS = 30 * 86_400;
/** Longest maximum settlement window. */
const SETTLEMENT_WINDOW_CEILING_SECS = 30 * 86_400;
/** How long after its `eta` a change may still apply. */
const APPLY_GRACE_SECS = 7 * 86_400;
/** Largest migrate message, in bytes. */
const MAX_MIGRATE_MSG_BYTES = 1_024;

/** The changes only the service owner queues; every other kind is curation's. */
const OWNER_CHANGES = new Set<Change["kind"]>(["set_prices", "set_collections", "set_windows", "set_operator"]);
const CONFIG_CHANGES = new Set<Change["kind"]>(["set_timelock", "set_max_settlement_window", "set_curation", "set_tab_contracts", "migrate", "renounce_upgrades", "set_book_terms"]);
/** Highest protocol fee tab-book takes (`book_terms::MAX_PROTOCOL_FEE_BPS`). */
const MAX_PROTOCOL_FEE_BPS = 500;
/** Largest `max_open_disputes` (`book_terms::MAX_OPEN_DISPUTES_LIMIT`). */
const MAX_OPEN_DISPUTES_LIMIT = 64;
/** Longest lost-dispute cooldown (`book::MAX_LOST_DISPUTE_COOLDOWN_SECS`). */
const MAX_LOST_DISPUTE_COOLDOWN_SECS = 365 * 86_400;
/** Longest claim age (`book_terms::MAX_CLAIM_MAX_AGE_SECS`): one hour. */
const MAX_CLAIM_MAX_AGE_SECS = 3_600;
/** Most denoms with credit terms (`book_terms::MAX_CREDIT_DENOMS`). */
const MAX_CREDIT_DENOMS = 16;
/** A credit ramp is a whole number of these steps (`tab_limit::RAMP_STEPS`). */
const RAMP_STEPS = 30;

type BookTermsChange = Extract<Change, { kind: "set_book_terms" }>["value"]["terms"];

/** The rule each term of a `set_book_terms` change must meet on its own, as `BookTerms::check` states it. */
function checkBookTerms(d: Draft, terms: BookTermsChange): void {
  const refuse = (code: string, text: string): void => d.warn("refused", code, `${text} The contract will refuse it.`);
  if (terms.protocol_fee_bps != null && terms.protocol_fee_bps > MAX_PROTOCOL_FEE_BPS) {
    refuse("FEE_TOO_HIGH", `The protocol fee may be at most ${MAX_PROTOCOL_FEE_BPS} basis points.`);
  }
  if (terms.cover_share_bps != null && terms.cover_share_bps > 10_000) refuse("BAD_COVER_SHARE", "The cover pool's share of the fee may be at most 10000 basis points.");
  if (terms.dispute_cap_bps != null && terms.dispute_cap_bps > 10_000) refuse("BAD_DISPUTE_CAP", "The dispute cap may be at most 10000 basis points.");
  const cooldown = terms.lost_dispute_cooldown_secs;
  if (cooldown != null && (cooldown === 0 || cooldown > MAX_LOST_DISPUTE_COOLDOWN_SECS)) {
    refuse("BAD_COOLDOWN", `The lost-dispute cooldown must be 1 second to ${durationText(MAX_LOST_DISPUTE_COOLDOWN_SECS)}.`);
  }
  const age = terms.claim_max_age_secs;
  if (age != null && (age === 0 || age > MAX_CLAIM_MAX_AGE_SECS)) {
    refuse("BAD_CLAIM_AGE", `The claim age must be 1 second to ${durationText(MAX_CLAIM_MAX_AGE_SECS)} (${MAX_CLAIM_MAX_AGE_SECS} seconds).`);
  }
  const windows = [terms.response_window_secs, terms.escalation_window_secs, terms.ruling_window_secs, terms.min_settlement_window_secs, terms.min_dispute_window_secs];
  if (windows.some((secs) => secs === 0)) refuse("ZERO_WINDOW", "Every window must be above zero.");
  const open = terms.max_open_disputes;
  if (open != null && (open === 0 || open > MAX_OPEN_DISPUTES_LIMIT)) refuse("BAD_MAX_OPEN", `The most open disputes per tab must be 1 to ${MAX_OPEN_DISPUTES_LIMIT}.`);
  if (terms.growth_factor_bps != null && terms.growth_factor_bps > 10_000) refuse("BAD_GROWTH", "The growth factor may be at most 10000 basis points.");
  if (terms.ramp_secs != null && (terms.ramp_secs === 0 || terms.ramp_secs % RAMP_STEPS !== 0)) refuse("BAD_RAMP", `The credit ramp must be a positive multiple of ${RAMP_STEPS} seconds.`);
  const credit = terms.credit ?? null;
  if (credit !== null) {
    if (credit.length > MAX_CREDIT_DENOMS) refuse("TOO_MANY_DENOMS", `At most ${MAX_CREDIT_DENOMS} denoms may have credit terms.`);
    const seen = new Set<string>();
    for (const entry of credit) {
      checkDenom(d, entry.denom);
      if (seen.has(entry.denom)) refuse("DUPLICATE_DENOM", `${entry.denom} has two credit entries.`);
      seen.add(entry.denom);
      if (big(entry.tier_two.baseline) > big(entry.tier_two.ceiling)) refuse("BASELINE_ABOVE_CEILING", `The baseline of ${entry.denom} is above its ceiling.`);
      if (big(entry.min_bond ?? "0") === 0n) refuse("ZERO_MIN_BOND", `The min_bond of ${entry.denom} must be above zero.`);
    }
  }
}

const PAUSE_EFFECT =
  "A paused service takes no new charges, authorisations or prepaid calls; settling its tabs and withdrawing its Bond still work.";

/** The service a target names, or `null` for the registry config. */
const targetService = (target: ChangeTarget): string | null => ("service" in target ? target.service.service_id : null);

async function service(d: Draft, serviceId: string): Promise<ServiceInfo | null | undefined> {
  const billing = await d.read(`service ${serviceId}`, d.queries.billing(serviceId, "umec"));
  return billing === undefined ? undefined : billing.service;
}

async function collectionParties(
  d: Draft,
  collections: readonly { denom: string; address: string }[],
  role: string,
  config: RegistryConfig | undefined,
): Promise<void> {
  const tabContracts = new Set([d.scope.contractAddress, ...(config?.tab_contracts ?? [])]);
  const denoms = new Set<string>();
  const lines: Promise<PersonLine>[] = [];
  if (collections.length === 0 || collections.length > MAX_COLLECTIONS) {
    d.warn("refused", "COLLECTION_COUNT", `A service needs 1 to ${MAX_COLLECTIONS} collection addresses; this message gives ${collections.length}. The contract will refuse it.`);
  }
  for (const collection of collections) {
    checkDenom(d, collection.denom);
    if (denoms.has(collection.denom)) d.warn("refused", "DUPLICATE_DENOM", `Two collection addresses name ${collection.denom}. The contract will refuse it.`);
    denoms.add(collection.denom);
    if (tabContracts.has(collection.address)) {
      d.warn("refused", "COLLECTION_IS_TAB", `The ${collection.denom} collection address (${collection.address}) is one of Tab's own contracts. The contract will refuse it.`);
      continue;
    }
    if (checkPayable(d, collection.address, `The ${collection.denom} collection address`)) {
      lines.push(d.party(collection.address, `${role} for ${symbolOf(collection.denom)}`, `Receives every settlement and prepayment in ${symbolOf(collection.denom)}.`));
    }
  }
  await d.addParties(lines);
}

/** The migrate message as text when it is UTF-8 JSON, else its size. */
function migrateMsgText(base64: string): string {
  const bytes = fromBase64(base64) ?? new Uint8Array();
  let text = "";
  for (const byte of bytes) text += byte < 0x80 ? String.fromCharCode(byte) : "\uFFFD";
  try {
    return JSON.stringify(JSON.parse(text));
  } catch {
    return `${bytes.length} bytes that are not JSON`;
  }
}

function checkWindows(d: Draft, settlement: number, dispute: number, max: number | undefined): void {
  if (!(dispute > 0 && dispute <= settlement && (max === undefined || settlement <= max))) {
    d.warn(
      "refused",
      "BAD_WINDOWS",
      `Windows must satisfy 0 < dispute window <= settlement window${max === undefined ? "" : ` <= ${durationText(max)}`}. The contract will refuse it.`,
    );
  }
  d.fact("Settlement window", durationText(settlement));
  d.fact("Dispute window", durationText(dispute));
}

/** Records what a change does and returns it as a phrase that completes "... to ...". */
async function describeChange(
  d: Draft,
  serviceId: string | null,
  change: Change,
  current: ServiceInfo | null | undefined,
  config: RegistryConfig | undefined,
  /** Queueing or applying, when the registry checks the change again; not cancelling or pruning. */
  acting: boolean,
): Promise<string> {
  const subject = serviceId ?? "the registry";
  switch (change.kind) {
    case "set_prices": {
      const { prices } = change.value;
      if (prices.length > MAX_PRICES_PER_MESSAGE) d.warn("refused", "TOO_MANY_PRICES", `A change sets at most ${MAX_PRICES_PER_MESSAGE} prices. The contract will refuse it.`);
      const before = await Promise.all(
        prices.map((update) =>
          serviceId === null
            ? Promise.resolve(undefined)
            : d.read(`the current price of ${update.tool}`, d.queries.price(serviceId, update.tool, update.denom)),
        ),
      );
      for (const [index, update] of prices.entries()) {
        checkTool(d, update.tool);
        const old = before[index];
        const was = old === undefined ? "?" : old === null ? "unset" : amountOf(update.denom, old).display;
        const next = update.unit_price ?? null;
        if (next !== null && big(next) === 0n) d.warn("refused", "ZERO_PRICE", `The price of ${update.tool} must be above zero. The contract will refuse it.`);
        d.fact(`${update.tool} in ${symbolOf(update.denom)}`, `${was} -> ${next === null ? "removed" : `${amountOf(update.denom, big(next)).display} per unit`}`);
      }
      d.warn("info", "OLD_CLAIMS", "Once a price changes, claims signed at the old price are refused; recorded deliveries keep their price.");
      return `change ${plural(prices.length, "price", "prices")} of ${subject}`;
    }
    case "set_collections": {
      await collectionParties(d, change.value.collections, "New collection address", config);
      if (current != null) d.fact("Current collection addresses", current.collections.map((item) => `${item.denom}: ${item.address}`).join("; "));
      return `replace the collection addresses of ${subject}`;
    }
    case "set_windows": {
      checkWindows(d, change.value.settlement_window_secs, change.value.dispute_window_secs, config?.max_settlement_window_secs);
      if (current != null) {
        d.fact("Current windows", `settlement ${durationText(current.settlement_window_secs)}, dispute ${durationText(current.dispute_window_secs)}`);
      }
      return `set the settlement window of ${subject} to ${durationText(change.value.settlement_window_secs)} and its dispute window to ${durationText(change.value.dispute_window_secs)}`;
    }
    case "set_operator": {
      if (checkAddress(d, change.value.operator, "The operator")) {
        await d.addParties([d.party(change.value.operator, "New operator", "Records deliveries and answers disputes.")]);
      }
      if (current != null) d.fact("Current operator", current.operator);
      return `make ${change.value.operator} the operator of ${subject}`;
    }
    case "set_tier":
      d.fact("Meant for the service of", didText(change.value.owner_did));
      if (current != null) {
        d.fact("Current tier", current.tier);
        if (current.owner_did !== change.value.owner_did) {
          d.warn("refused", "OWNER_DID_MISMATCH", `${subject} was registered by ${didText(current.owner_did)}, not ${didText(change.value.owner_did)}. The contract will refuse it.`);
        }
      }
      return `make ${subject} ${change.value.tier}`;
    case "set_paused":
      if (current != null) d.fact("Paused now", current.paused ? "yes" : "no");
      d.warn("info", "PAUSE_EFFECT", PAUSE_EFFECT);
      return `${change.value.paused ? "pause" : "resume"} ${subject}`;
    case "set_timelock": {
      if (change.value.timelock_secs < 1 || change.value.timelock_secs > MAX_TIMELOCK_SECS) {
        d.warn("refused", "BAD_TIMELOCK", `The timelock must be 1 second to ${durationText(MAX_TIMELOCK_SECS)}. The contract will refuse it.`);
      }
      // The floor exists from tab-registry 0.3.0, whose config answers it.
      const floor = config?.min_timelock_secs;
      if (floor !== undefined) {
        d.fact("Timelock floor", durationText(floor));
        if (acting && change.value.timelock_secs >= 1 && change.value.timelock_secs < floor) {
          d.warn("refused", "BELOW_FLOOR", `The timelock may never go below its floor of ${durationText(floor)}. The contract will refuse it.`);
        }
      }
      return `set the registry timelock to ${durationText(change.value.timelock_secs)}`;
    }
    case "set_max_settlement_window":
      if (change.value.max_settlement_window_secs < 1 || change.value.max_settlement_window_secs > SETTLEMENT_WINDOW_CEILING_SECS) {
        d.warn("refused", "BAD_MAX_WINDOW", `The longest settlement window must be 1 second to ${durationText(SETTLEMENT_WINDOW_CEILING_SECS)}. The contract will refuse it.`);
      }
      return `set the longest settlement window a service may choose to ${durationText(change.value.max_settlement_window_secs)}`;
    case "set_tab_contracts": {
      const { contracts } = change.value;
      if (contracts.length > MAX_TAB_CONTRACTS) d.warn("refused", "TOO_MANY_CONTRACTS", `The registry lists at most ${MAX_TAB_CONTRACTS} Tab contracts. The contract will refuse it.`);
      if (new Set(contracts).size !== contracts.length) d.warn("refused", "DUPLICATE_CONTRACT", "A contract is listed twice. The contract will refuse it.");
      for (const contract of contracts) {
        checkAddress(d, contract, "A listed contract");
        if (contract === d.scope.contractAddress) d.warn("refused", "LISTS_REGISTRY", "The registry may not list itself. The contract will refuse it.");
      }
      d.fact("New Tab contracts", contracts.length === 0 ? "none" : contracts.join(", "));
      if (config !== undefined) d.fact("Current Tab contracts", config.tab_contracts.length === 0 ? "none" : config.tab_contracts.join(", "));
      d.warn("caution", "MIGRATION_SCOPE", "The listed contracts are the ones the registry may migrate, and no service may collect payments at them.");
      return `set the Tab contracts the registry looks after to ${plural(contracts.length, "contract", "contracts")}`;
    }
    case "migrate": {
      const { contract, new_code_id, msg } = change.value;
      const known = contract === d.scope.contractAddress || (config?.tab_contracts ?? []).includes(contract);
      if (config !== undefined && !known) {
        d.warn("refused", "NOT_A_TAB_CONTRACT", `${contract} is neither the registry nor a listed Tab contract. The contract will refuse it.`);
      }
      if ((fromBase64(msg)?.length ?? 0) > MAX_MIGRATE_MSG_BYTES) d.warn("refused", "MIGRATE_MSG_TOO_LARGE", `The migrate message is larger than ${MAX_MIGRATE_MSG_BYTES} bytes. The contract will refuse it.`);
      if (config?.upgrades_renounced === true) {
        d.warn("refused", "UPGRADES_RENOUNCED", "Upgrades were renounced for good: no Tab contract can be migrated. The contract will refuse it.");
      }
      d.fact("Contract", contract === d.scope.contractAddress ? `${contract} (the registry itself)` : contract);
      d.fact("New code id", String(new_code_id));
      d.fact("Migrate message", migrateMsgText(msg));
      d.warn("danger", "CODE_REPLACED", "This replaces the contract's code; check the new code id against the published build checksums.");
      return `migrate ${contract === d.scope.contractAddress ? "the registry itself" : contract} to code id ${new_code_id}`;
    }
    case "renounce_upgrades":
      if (config?.upgrades_renounced === true) {
        d.warn("refused", "UPGRADES_RENOUNCED", "Upgrades were already renounced. The contract will refuse it.");
      }
      d.fact("Contracts made immutable", config === undefined ? "every listed Tab contract and the registry" : [...config.tab_contracts, `${d.scope.contractAddress} (the registry)`].join(", "));
      d.warn(
        "danger",
        "IMMUTABLE",
        "This clears the wasm admin of every Tab contract and of the registry, for good: no contract can ever be migrated again, to fix a bug or otherwise. Every exit keeps working.",
      );
      return "renounce upgrades of every Tab contract for good";
    case "set_book_terms": {
      const { book, terms } = change.value;
      if (config !== undefined && !config.tab_contracts.includes(book)) {
        d.warn("refused", "NOT_A_TAB_CONTRACT", `${book} is not a listed Tab contract. The contract will refuse it.`);
      }
      if (acting) {
        // Only tab-book 0.6.0 has set_terms; the registry reads the book's settings in that version's shape.
        const generation = await generationOf(d, "tab-book", book);
        if (generation === "older") {
          d.warn("refused", "BOOK_TOO_OLD", `${book} runs tab-book 0.5.0, which has no set_terms, so the registry cannot apply this change. The contract will refuse it.`);
        } else if (generation === "unknown") {
          d.warn("caution", "BOOK_NEEDS_060", "This change applies only to a tab-book 0.6.0; the registry refuses it for 0.5.0.");
        }
      }
      const set = Object.entries(terms).filter(([, value]) => value !== null && value !== undefined);
      if (set.length === 0) d.warn("refused", "NO_TERMS", "The change sets no term. The contract will refuse it.");
      checkBookTerms(d, terms);
      if (terms.treasury != null && checkPayable(d, terms.treasury, "The new treasury")) {
        await d.addParties([d.party(terms.treasury, "New treasury", "Receives the protocol fee from the next payment on.")]);
      }
      d.fact("Book", book);
      d.fact("Terms changed", set.map(([name]) => name).join(", ") || "none");
      if (terms.protocol_fee_bps != null || terms.treasury != null) {
        d.warn("danger", "FEE_CHANGE", "A new fee or treasury applies to every payment from then on, deliveries recorded before included.");
      }
      if (terms.credit != null || terms.growth_factor_bps != null || terms.ramp_secs != null) {
        d.warn("caution", "CREDIT_TERMS", "Every cached credit limit is recomputed under the new credit terms at its next use.");
      }
      d.warn("info", "BOOK_CHECKS", "tab-book checks the whole set of terms again when the change applies, and refuses it there if they do not fit together.");
      return `change ${plural(set.length, "term", "terms")} of tab-book ${book}`;
    }
    case "set_curation":
      if (checkAddress(d, change.value.curation, "The new curation address")) {
        await d.addParties([d.party(change.value.curation, "New curation", "Rules disputes, sets tiers and changes Tab's settings.")]);
      }
      d.warn("danger", "CURATION_HANDOVER", "This hands curation of Tab's registry to another address.");
      return `hand curation of the registry to ${change.value.curation}`;
  }
}

/** Reads a queued change and decodes its target and change; `undefined` after a warning. */
async function queued(
  d: Draft,
  changeId: number,
): Promise<{ serviceId: string | null; change: Change; eta: number; expiresAt: number; proposer: string } | undefined> {
  const pending = await d.read(`queued change ${changeId}`, d.queries.pendingChangeOrNone(changeId));
  if (pending === undefined) return undefined;
  if (pending === null) {
    d.warn(
      "refused",
      "CHANGE_UNKNOWN",
      `There is no queued change ${changeId}: it was never queued, or it was already applied, cancelled or pruned after expiring. The contract will refuse it.`,
    );
    return undefined;
  }
  const decoded = decodeVariant(CHANGES, pending.change, "a change the registry takes");
  const target = pending.target as Record<string, unknown> | null;
  const serviceTarget = target !== null && typeof target === "object" ? (target["service"] as Record<string, unknown> | undefined) : undefined;
  const serviceId = typeof serviceTarget?.["service_id"] === "string" ? serviceTarget["service_id"] : null;
  if (!decoded.ok) {
    d.complete = false;
    d.warn("caution", "UNKNOWN_CHANGE", `Queued change ${changeId} is of a kind Tab cannot describe (${decoded.reason}). Check it before signing.`);
    return undefined;
  }
  d.fact("Queued by", pending.proposer);
  d.fact("Applies from", timeText(pending.eta));
  d.fact("Expires at", timeText(pending.expires_at));
  return {
    serviceId,
    change: { kind: decoded.variant, value: decoded.value } as Change,
    eta: pending.eta,
    expiresAt: pending.expires_at,
    proposer: pending.proposer,
  };
}

/** What applying a change does to earlier queued changes of its kind. */
function supersedeNote(d: Draft, change: Change): void {
  if (change.kind === "set_prices") return;
  d.warn(
    "info",
    "SUPERSEDES",
    change.kind === "migrate"
      ? "When it applies, earlier queued migrations of the same contract are dropped."
      : "When it applies, earlier queued changes of the same kind on the same target are dropped.",
  );
}

/**
 * The owner of a service queues its changes only while their ME ID is still
 * active at tier 1 or 2 and holds the DID recorded at registration.
 */
async function gateOwner(d: Draft, current: ServiceInfo): Promise<void> {
  const [me] = await d.addParties([d.party(d.scope.sender, "You (the service owner)")]);
  if (me?.me_id) {
    gateMeId(d, me.me_id, "this address", "tier");
    if ((me.me_id.status === "active" || me.me_id.status === "inactive") && me.me_id.did !== current.owner_did) {
      d.warn("refused", "OTHER_DID", `${current.service_id} was registered by ${didText(current.owner_did)}, but this address now holds ${didText(me.me_id.did)}. The contract will refuse it.`);
    }
  }
}

export const REGISTRY_EXPLAINERS: Explainers<RegistryMessages> = {
  async register_service(d, m) {
    noFunds(d);
    checkServiceId(d, m.service_id);
    const [me] = await d.addParties([d.party(d.scope.sender, "You (become the service owner)")]);
    if (me?.me_id) gateMeId(d, me.me_id, "this address", "tier");
    const [existing, config] = await Promise.all([service(d, m.service_id), d.read("the registry settings", d.queries.registryConfig())]);
    if (existing != null) d.warn("refused", "SERVICE_EXISTS", `Service ${m.service_id} already exists. The contract will refuse it.`);
    if (checkAddress(d, m.operator, "The operator")) {
      await d.addParties([d.party(m.operator, "Operator", "Records deliveries and answers disputes; may be a separate bot key.")]);
    }
    await collectionParties(d, m.collections, "Collection address", config);
    const accepted = new Set(m.collections.map((collection) => collection.denom));
    if (m.prices.length > MAX_PRICES_PER_MESSAGE) d.warn("refused", "TOO_MANY_PRICES", `A service registers at most ${MAX_PRICES_PER_MESSAGE} prices. The contract will refuse it.`);
    for (const price of m.prices) {
      checkTool(d, price.tool);
      if (!accepted.has(price.denom)) d.warn("refused", "PRICE_DENOM", `The price of ${price.tool} is in ${price.denom}, which has no collection address. The contract will refuse it.`);
      if (big(price.unit_price) === 0n) d.warn("refused", "ZERO_PRICE", `The price of ${price.tool} must be above zero. The contract will refuse it.`);
      d.amount(`${price.tool} per unit`, price.denom, big(price.unit_price));
    }
    checkWindows(d, m.settlement_window_secs, m.dispute_window_secs, config?.max_settlement_window_secs);
    d.sentence = `You register the service ${m.service_id} with ${plural(m.prices.length, "price", "prices")}, paid in ${listText(
      m.collections.map((collection) => symbolOf(collection.denom)),
    )}, and become its owner.`;
  },

  async queue_change(d, m) {
    noFunds(d);
    const serviceId = targetService(m.target);
    if (serviceId !== null) checkServiceId(d, serviceId);
    const [current, config] = await Promise.all([
      serviceId === null ? Promise.resolve(null) : service(d, serviceId),
      d.read("the registry settings", d.queries.registryConfig()),
    ]);
    const forConfig = CONFIG_CHANGES.has(m.change.kind);
    if (forConfig !== (serviceId === null)) {
      d.warn("refused", "WRONG_TARGET", `A ${m.change.kind} change applies to ${forConfig ? "the registry config" : "a service"}, not to ${serviceId === null ? "the config" : serviceId}. The contract will refuse it.`);
    }
    if (serviceId !== null && current === null) d.warn("refused", "UNKNOWN_SERVICE", `There is no service ${serviceId}. The contract will refuse it.`);
    if (!OWNER_CHANGES.has(m.change.kind)) {
      if (config !== undefined && config.curation !== d.scope.sender) d.warn("refused", "NOT_CURATION", "Only curation may queue this change. The contract will refuse it.");
    } else if (current != null) {
      if (current.owner !== d.scope.sender) {
        d.warn("refused", "NOT_SERVICE_OWNER", `Only the owner of ${serviceId ?? ""} (${current.owner}) may queue this change. The contract will refuse it.`);
      } else {
        await gateOwner(d, current);
      }
    }
    if (current?.paused && m.change.kind !== "set_paused") d.warn("info", "SERVICE_PAUSED", `${current.service_id} is paused. ${PAUSE_EFFECT}`);
    // tab-registry 0.2.0 does not know the set_book_terms change and refuses the whole message.
    if (m.change.kind === "set_book_terms") {
      const generation = await generationOf(d, "tab-registry");
      if (generation === "older") d.warn("refused", "REGISTRY_TOO_OLD", "tab-registry 0.2.0 has no set_book_terms change. The contract will refuse it.");
      else if (generation === "unknown") d.warn("caution", "REGISTRY_NEEDS_030", "Only tab-registry 0.3.0 takes the set_book_terms change; 0.2.0 refuses the whole message.");
    }
    const phrase = await describeChange(d, serviceId, m.change, current, config, true);
    supersedeNote(d, m.change);
    // A migration waits the longer of the timelock and the registry's migrate delay.
    const migration = m.change.kind === "migrate";
    const delay = config === undefined ? undefined : migration ? Math.max(config.timelock_secs, config.migrate_delay_secs ?? 0) : config.timelock_secs;
    if (config !== undefined && delay !== undefined) {
      // Informational only: no check depends on it, so a missing block time just leaves the facts out.
      const now = d.scope.now;
      d.fact("Timelock", durationText(config.timelock_secs));
      if (migration && config.migrate_delay_secs !== undefined) d.fact("Migrate delay", durationText(config.migrate_delay_secs));
      if (now !== undefined) {
        d.fact("Applies from", timeText(now + delay));
        d.fact("Expires at", timeText(now + delay + APPLY_GRACE_SECS));
      }
    }
    d.sentence = `You queue a change to ${phrase}; it can be applied after the ${migration ? "migrate delay" : "timelock"}${
      delay === undefined ? "" : ` of ${durationText(delay)}`
    } and expires ${durationText(APPLY_GRACE_SECS)} later.`;
  },

  async apply_change(d, m) {
    noFunds(d);
    const change = await queued(d, m.change_id);
    if (change === undefined) {
      d.sentence = `You apply queued change ${m.change_id}.`;
      return;
    }
    const now = d.now();
    if (now !== undefined && now < change.eta) d.warn("refused", "TIMELOCK", `This change cannot be applied before ${timeText(change.eta)}. The contract will refuse it.`);
    if (now !== undefined && now > change.expiresAt) {
      d.warn("refused", "CHANGE_EXPIRED", `This change expired at ${timeText(change.expiresAt)}; it can only be pruned now. The contract will refuse it.`);
    }
    const [current, config] = await Promise.all([
      change.serviceId === null ? Promise.resolve(null) : service(d, change.serviceId),
      d.read("the registry settings", d.queries.registryConfig()),
    ]);
    if (config !== undefined && !OWNER_CHANGES.has(change.change.kind) && change.proposer !== config.curation) {
      d.warn("refused", "CURATION_CHANGED", "This change was queued by a previous curation, so it can no longer apply. The contract will refuse it.");
    }
    const phrase = await describeChange(d, change.serviceId, change.change, current, config, true);
    supersedeNote(d, change.change);
    d.sentence = `You apply queued change ${m.change_id}, which will ${phrase}.`;
  },

  async cancel_change(d, m) {
    noFunds(d);
    const [change, config] = await Promise.all([queued(d, m.change_id), d.read("the registry settings", d.queries.registryConfig())]);
    if (change === undefined) {
      d.sentence = `You drop queued change ${m.change_id}.`;
      return;
    }
    if (config !== undefined) {
      if (!OWNER_CHANGES.has(change.change.kind)) {
        if (d.scope.sender !== config.curation) d.warn("refused", "NOT_CURATION", "Only the current curation may drop a change curation queued. The contract will refuse it.");
      } else if (d.scope.sender !== change.proposer && d.scope.sender !== config.curation) {
        d.warn("refused", "NOT_PROPOSER", "Only the proposer or the current curation may drop a queued change. The contract will refuse it.");
      }
    }
    const current = change.serviceId === null ? null : await service(d, change.serviceId);
    const phrase = await describeChange(d, change.serviceId, change.change, current, config, false);
    d.sentence = `You drop queued change ${m.change_id}, which would ${phrase}.`;
  },

  async prune_change(d, m) {
    noFunds(d);
    const [change, config] = await Promise.all([queued(d, m.change_id), d.read("the registry settings", d.queries.registryConfig())]);
    if (change === undefined) {
      d.sentence = `You remove expired queued change ${m.change_id}.`;
      return;
    }
    const now = d.now();
    if (now !== undefined && now <= change.expiresAt) {
      d.warn("refused", "NOT_EXPIRED", `This change can still apply until ${timeText(change.expiresAt)}; it can be pruned only after that. The contract will refuse it.`);
    }
    const current = change.serviceId === null ? null : await service(d, change.serviceId);
    const phrase = await describeChange(d, change.serviceId, change.change, current, config, false);
    d.sentence = `You remove expired queued change ${m.change_id}, which would have ${phrase.replace(/^(\w+)/, (verb) => PAST[verb] ?? verb)}.`;
  },
};

/** Past participles for the change phrases, so a pruned change reads "would have changed ...". */
const PAST: Record<string, string> = {
  change: "changed",
  replace: "replaced",
  set: "set",
  make: "made",
  pause: "paused",
  resume: "resumed",
  hand: "handed",
  migrate: "migrated",
  renounce: "renounced",
};
