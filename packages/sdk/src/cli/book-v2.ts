/**
 * The command-line side of what tab-book 0.6.0 adds: an owner's list of the
 * services an agent may use (`tab agent update --services`), and the cover
 * pool (`tab cover`, `tab cover fund`, `tab cover claim`).
 *
 * Each command reads the book's cw2 version first and says so plainly when
 * the book is older than 0.6.0 (mainnet runs 0.5.0 until its migration
 * applies), rather than sending a message the book would refuse.
 *
 * Keys, never printed, as in `delegate.ts`:
 * - `agent update` and `cover fund` sign as the person: `--key-file <path>`
 *   or `TAB_OWNER_MNEMONIC_FILE` (anyone may fund the pool, so `fund` takes
 *   any key the same way). The agent key is never used for these.
 * - `cover claim` signs as the service's operator or owner: `--key-file` or
 *   `GATEWAY_OPERATOR_MNEMONIC_FILE`, the key a Tab gateway records with.
 * - `--key-style evm` for an EVM-style ME address.
 *
 * `cover fund` and `cover claim` move money, so they are dry runs unless
 * `--broadcast` is given, like `settle`. `agent update` changes no balance and
 * sends unless `--dry-run` is given, like `delegate grant`. None of this is an
 * MCP tool: a model never widens what may bill its person or moves the pool.
 */

import { isNotFound, TabBook, versionAtLeast, type BookCapabilities, type MeChainClient, type TabBookContractTypes, type TabRegistryContractTypes } from "@tabai/chain";
import { isDenom, isMeAddress, isServiceId, ok, type Result } from "@tabai/shared";

import { fail } from "../errors.js";
import { createChainContext, type McpChain } from "../mcp/chain-context.js";
import { createBookVersionReader } from "../me/book-version.js";
import { keyFor, signingFor, type DelegateFlags, type DelegateOptions } from "./delegate.js";

/** `services` meaning any service: what an owner writes to lift a list. */
export const ANY_SERVICE = "*";
/** The most services one agent's list may name (the book's counterparty bound). */
export const MAX_AGENT_SERVICES = 32;

/**
 * Reads `--services`: `*` (any service), or 1 to 32 distinct service ids
 * separated by commas, as `add_agent` and `update_agent` take them.
 */
export function parseServices(text: string): Result<readonly string[]> {
  const parts = text
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);
  if (parts.length === 1 && parts[0] === ANY_SERVICE) return ok([ANY_SERVICE]);
  if (parts.length === 0 || parts.length > MAX_AGENT_SERVICES) {
    return fail("VALIDATION", "SERVICES_INVALID", `--services takes 1 to ${MAX_AGENT_SERVICES} service ids separated by commas, or * for any service`);
  }
  for (const [index, id] of parts.entries()) {
    if (id === ANY_SERVICE || !isServiceId(id)) return fail("VALIDATION", "SERVICES_INVALID", `${id} is not a service id; write * alone for any service`);
    if (parts.indexOf(id) !== index) return fail("VALIDATION", "SERVICES_INVALID", `${id} is listed twice`);
  }
  return ok(parts);
}

/** How a services list reads to a person. */
export const describeServices = (services: readonly string[] | null | undefined): string =>
  services === undefined || services === null || (services.length === 1 && services[0] === ANY_SERVICE) ? "any service" : services.join(", ");

const bigints = (_key: string, value: unknown): unknown => (typeof value === "bigint" ? value.toString(10) : value);

interface Ready {
  readonly chain: McpChain;
  readonly book: string;
  readonly caps: BookCapabilities;
}

/** The chain, the book and what the book does at its version. */
export async function ready(options: DelegateOptions): Promise<Result<Ready>> {
  const ctx = createChainContext({ settings: options.settings, ...(options.chain === undefined ? {} : { chain: options.chain }) });
  const book = ctx.contract("book");
  if (!book.ok) return book;
  const chain = await ctx.chain();
  if (!chain.ok) return chain;
  const caps = await createBookVersionReader({ chain: chain.value as Partial<Pick<MeChainClient, "rawQuery">>, book: book.value }).capabilities();
  if (!caps.ok) return fail(caps.error.category, caps.error.code, `the tab-book's version could not be read: ${caps.error.message}`);
  return ok({ chain: chain.value, book: book.value, caps: caps.value });
}

/** tab-book 0.6.0 brought the cover pool. */
const hasCoverPool = (caps: BookCapabilities): boolean => versionAtLeast(caps.version, [0, 6, 0]);

/** Most unsettled deliveries one `claim_cover` reads, oldest first (tab-book's `MAX_COVER_READS`). */
export const MAX_COVER_READS = 1_000;
/** The page the book's `deliveries` query answers at most. */
const DELIVERIES_PAGE = 100;

// ---------------------------------------------------------------- tab agent update

/**
 * `tab agent update <agent me1..> --services <ids|*>`, signed with the
 * owner's key: sets the services the agent may use. The book then refuses to
 * authorise any other, and records nothing from one the list leaves out.
 */
export async function runAgentUpdate(flags: DelegateFlags, options: DelegateOptions): Promise<number> {
  const { io } = options;
  const json = flags.booleans.has("json");
  const say = (line: string): void => {
    if (!json) io.err(line);
  };
  const stop = (message: string): number => {
    io.err(`tab agent update: ${message}`);
    return 1;
  };
  const agent = flags.positional[2];
  if (agent === undefined || !isMeAddress(agent)) return stop("name the agent's me1 address, for example: tab agent update me1... --services tab.explain,tab.watch");
  const servicesText = flags.values["services"];
  if (servicesText === undefined) return stop("--services is what this command changes: service ids separated by commas, or * for any service");
  const services = parseServices(servicesText);
  if (!services.ok) return stop(services.error.message);
  const set = await ready(options);
  if (!set.ok) return stop(set.error.message);
  const { chain, book, caps } = set.value;
  if (!caps.agentServices) {
    return stop(`tab-book ${book} runs ${caps.version}, which keeps no services list for an agent; the list arrives with tab-book 0.6.0, and until then the agent's authorisations alone decide what may bill it`);
  }
  const key = await keyFor(flags, options.env, "TAB_OWNER");
  if (!key.ok) return stop(key.error.message);
  const tabBook = new TabBook(chain as MeChainClient, book);
  const info = await tabBook.agent(agent);
  if (!info.ok) return stop(`${info.error.code}: ${info.error.message}`);
  if (info.value === null) return stop(`${agent} is not an agent on tab-book ${book}`);
  const owner = await chain.smartQuery<TabBookContractTypes.OwnerResponse>(book, { owner_by_address: { address: key.value.address } });
  if (!owner.ok) {
    return stop(isNotFound(owner.error) ? `${key.value.address} is not a registered owner's address; sign with the main address that added the agent` : `${owner.error.code}: ${owner.error.message}`);
  }
  if (owner.value.owner.did !== info.value.did) return stop(`${agent} belongs to ME ID ${info.value.did}, and this key signs for ME ID ${owner.value.owner.did}`);
  if (info.value.revoked) return stop(`${agent} was revoked; a revoked agent cannot be changed`);
  const registry = createChainContext({ settings: options.settings, chain }).contract("registry");
  const unknown: string[] = [];
  if (registry.ok && services.value[0] !== ANY_SERVICE) {
    for (const id of services.value) {
      const found = await chain.smartQuery<TabRegistryContractTypes.ServiceResponse>(registry.value, { service: { service_id: id } });
      if (!found.ok && isNotFound(found.error)) unknown.push(id);
    }
  }
  const authorised = await chain.smartQuery<TabBookContractTypes.AuthorisationsResponse>(book, { authorisations: { agent, limit: 100 } });
  const dropped =
    authorised.ok && services.value[0] !== ANY_SERVICE ? [...new Set(authorised.value.authorisations.map((a) => a.service_id).filter((id) => !services.value.includes(id)))] : [];

  say("");
  say(`Agent      ${agent}${info.value.label === "" ? "" : ` (${info.value.label})`} of ME ID ${info.value.did}`);
  say(`Now        ${describeServices(info.value.services)}`);
  say(`Becomes    ${describeServices(services.value)}`);
  for (const id of unknown) say(`Note       ${id} is not registered on tab-registry yet; listing it is allowed, and it bills nothing until it registers`);
  if (dropped.length > 0) say(`Note       authorised now but left out, so they bill nothing from here on: ${dropped.join(", ")}`);
  const result = { agent, did: info.value.did, book, bookVersion: caps.version, before: info.value.services ?? null, services: services.value, leftOut: dropped, unregistered: unknown };
  if (flags.booleans.has("dry-run")) {
    say("Dry run. Nothing was signed.");
    if (json) io.out(JSON.stringify({ action: "dry_run", ...result }, bigints, 2));
    return 0;
  }
  const sent = await signingFor(options, key.value, chain).executeContract(book, { update_agent: { agent, services: [...services.value] } });
  if (!sent.ok) return stop(`${sent.error.code}: ${sent.error.message}`);
  say(`Updated. Transaction ${sent.value.hash}`);
  if (json) io.out(JSON.stringify({ action: "updated", ...result, txHash: sent.value.hash }, bigints, 2));
  return 0;
}

// ---------------------------------------------------------------- tab cover

/** `tab cover`, `tab cover fund` and `tab cover claim`. Answers an exit code. */
export async function runCover(flags: DelegateFlags, options: DelegateOptions): Promise<number> {
  const { io } = options;
  const json = flags.booleans.has("json");
  const say = (line: string): void => {
    if (!json) io.err(line);
  };
  const sub = flags.positional[1];
  const stop = (message: string): number => {
    io.err(`tab cover${sub === undefined ? "" : ` ${sub}`}: ${message}`);
    return 1;
  };
  if (sub !== undefined && sub !== "fund" && sub !== "claim") {
    return stop("the subcommands are fund and claim; tab cover alone reads the pool, for example: tab cover --denom umec");
  }
  const denomFlag = flags.values["denom"];
  if (denomFlag !== undefined && !isDenom(denomFlag)) return stop(`${denomFlag} is not a denom`);
  const set = await ready(options);
  if (!set.ok) return stop(set.error.message);
  const { chain, book, caps } = set.value;
  if (!hasCoverPool(caps)) {
    if (sub === undefined && json) {
      io.out(JSON.stringify({ book, bookVersion: caps.version, coverPool: false, pools: [] }, null, 2));
      return 0;
    }
    const line = `tab-book ${book} runs ${caps.version}, which has no cover pool; the pool arrives with tab-book 0.6.0`;
    if (sub === undefined) {
      say(line);
      return 0;
    }
    return stop(line);
  }
  const config = await chain.smartQuery<TabBookContractTypes.ConfigResponse>(book, { config: {} });
  if (!config.ok) return stop(`${config.error.code}: ${config.error.message}`);
  const creditDenoms = config.value.credit.map((entry) => entry.denom);
  const pool = async (denom: string): Promise<Result<bigint>> => {
    const read = await chain.smartQuery<TabBookContractTypes.CoverPoolResponse>(book, { cover_pool: { denom } });
    return read.ok ? ok(BigInt(read.value.amount)) : read;
  };

  if (sub === undefined) {
    const denoms = denomFlag === undefined ? creditDenoms : [denomFlag];
    const pools: { denom: string; amount: bigint; baseline: bigint | null }[] = [];
    for (const denom of denoms) {
      const amount = await pool(denom);
      if (!amount.ok) return stop(`${amount.error.code}: ${amount.error.message}`);
      const terms = config.value.credit.find((entry) => entry.denom === denom);
      pools.push({ denom, amount: amount.value, baseline: terms === undefined ? null : BigInt(terms.tier_two.baseline) });
    }
    const shares = { protocolFeeBps: config.value.protocol_fee_bps, coverShareBps: config.value.cover_share_bps };
    if (json) {
      io.out(JSON.stringify({ book, bookVersion: caps.version, coverPool: true, ...shares, pools }, bigints, 2));
      return 0;
    }
    say("");
    say(`Book       ${book} (tab-book ${caps.version})`);
    say(`Fee        ${shares.protocolFeeBps} bps of each settled service share${shares.coverShareBps === undefined ? "" : `; ${shares.coverShareBps} bps of that fee stays in the pool`}`);
    for (const entry of pools) {
      say(`Pool       ${entry.amount} ${entry.denom}${entry.baseline === null ? " (no credit terms in this denom, so it pays no cover)" : `, at most ${entry.baseline} on one tab at a time`}`);
    }
    say("A curated service's operator or owner claims cover for a delinquent tab with: tab cover claim --did <ME ID> --service <id>");
    return 0;
  }

  const broadcast = flags.booleans.has("broadcast");
  if (broadcast && options.allowBroadcast === false) return stop("broadcasting is disabled in this process");
  const denom = denomFlag ?? options.settings.network.assets[0]?.denom ?? "umec";
  if (!creditDenoms.includes(denom)) return stop(`tab-book has no credit terms in ${denom}, so its pool there would pay nothing; it takes ${creditDenoms.join(", ")}`);

  if (sub === "fund") {
    const amountText = flags.values["amount"];
    if (amountText === undefined || !/^[1-9][0-9]{0,38}$/.test(amountText)) return stop("--amount must be a whole number of base units above zero");
    const amount = BigInt(amountText);
    const key = await keyFor(flags, options.env, "TAB_OWNER");
    if (!key.ok) return stop(key.error.message);
    const before = await pool(denom);
    if (!before.ok) return stop(`${before.error.code}: ${before.error.message}`);
    const balance = await chain.getBalance(key.value.address, denom);
    if (!balance.ok) return stop(`${balance.error.code}: ${balance.error.message}`);
    say("");
    say(`From       ${key.value.address} (holds ${balance.value} ${denom})`);
    say(`Pool       ${before.value} ${denom} now, ${before.value + amount} after`);
    say("Note       nothing leaves the pool but cover a curated service claims for a delinquent tab; a gift to it is not returned");
    if (balance.value < amount) return stop(`${key.value.address} holds ${balance.value} ${denom}, less than ${amount}`);
    const result = { action: broadcast ? "funded" : "dry_run", from: key.value.address, denom, amount, poolBefore: before.value, poolAfter: before.value + amount };
    if (!broadcast) {
      say(`Dry run. Nothing was sent. Add --broadcast to add ${amount} ${denom} to the pool.`);
      if (json) io.out(JSON.stringify(result, bigints, 2));
      return 0;
    }
    const sent = await signingFor(options, key.value, chain).executeContract(book, { fund_cover: {} }, [{ denom, amount: amountText }]);
    if (!sent.ok) return stop(`${sent.error.code}: ${sent.error.message}`);
    say(`Funded. Transaction ${sent.value.hash}`);
    if (json) io.out(JSON.stringify({ ...result, txHash: sent.value.hash }, bigints, 2));
    return 0;
  }

  // claim
  const did = flags.values["did"]?.trim();
  const serviceId = flags.values["service"];
  if (did === undefined || did === "") return stop("--did names the ME ID of the person whose tab is delinquent");
  if (serviceId === undefined || !isServiceId(serviceId)) return stop("--service names the service the tab is with");
  const registry = createChainContext({ settings: options.settings, chain }).contract("registry");
  if (!registry.ok) return stop(registry.error.message);
  const key = await keyFor(flags, options.env, "GATEWAY_OPERATOR");
  if (!key.ok) return stop(key.error.message);
  const estimate = await coverEstimate(chain, { book, registry: registry.value }, config.value, { did, serviceId, denom, signer: key.value.address, nowSeconds: Math.floor((options.now?.() ?? Date.now()) / 1000) });
  if (!estimate.ok) return stop(`${estimate.error.code}: ${estimate.error.message}`);
  const e = estimate.value;
  say("");
  say(`Tab        ME ID ${did} with ${serviceId} in ${denom}, delinquent at delivery ${e.delinquentSeq}`);
  say(
    `Overdue    ${e.overdue} ${denom} in ${e.overdueCount} open deliveries past their settle-by and dispute windows${e.readsCapped ? `, of the ${MAX_COVER_READS} oldest unsettled ones` : ""}`,
  );
  if (e.readsCapped) say(`Reads      the ${MAX_COVER_READS} oldest unsettled deliveries, the most one claim reads; later ones count once a settlement moves that window on`);
  say(`Covered    ${e.covered} ${denom} already; at most ${e.baseline} on this tab at a time`);
  say(`Pool       ${e.pool} ${denom}`);
  say(`Pays       about ${e.amount} ${denom} to the service's collection address`);
  say("Note       the person still owes the whole due and stays delinquent; their settlements repay the pool first");
  const result = { did, serviceId, denom, ...e };
  if (e.amount === 0n) {
    say(`Nothing to claim: ${e.why}.`);
    if (json) io.out(JSON.stringify({ action: "nothing", ...result }, bigints, 2));
    return 1;
  }
  if (!broadcast) {
    say("Dry run. Nothing was sent. Add --broadcast to claim it (the book works out the exact amount at its block time).");
    if (json) io.out(JSON.stringify({ action: "dry_run", ...result }, bigints, 2));
    return 0;
  }
  const sent = await signingFor(options, key.value, chain).executeContract(book, { claim_cover: { did, service_id: serviceId, denom } });
  if (!sent.ok) return stop(`${sent.error.code}: ${sent.error.message}`);
  const paid = sent.value.events.find((event) => event.type === "wasm-tab_cover_paid");
  const amountPaid = paid?.attributes.find((attribute) => attribute.key === "amount")?.value;
  say(`Claimed${amountPaid === undefined ? "" : ` ${amountPaid} ${denom}`}. Transaction ${sent.value.hash}`);
  if (json) io.out(JSON.stringify({ action: "claimed", ...result, paid: amountPaid ?? null, txHash: sent.value.hash }, bigints, 2));
  return 0;
}

/** What `claim_cover` would pay now, worked out as the book does, with the reason when it is nothing. */
export interface CoverEstimate {
  readonly delinquentSeq: number | null;
  /** Overdue among the deliveries one claim reads: the oldest {@link MAX_COVER_READS} unsettled ones. */
  readonly overdue: bigint;
  readonly overdueCount: number;
  /** Whether the tab has more unsettled deliveries than one claim reads, so later ones are not counted yet. */
  readonly readsCapped: boolean;
  readonly covered: bigint;
  readonly baseline: bigint;
  readonly pool: bigint;
  readonly amount: bigint;
  readonly why: string | null;
}

/**
 * Reads the tab, its deliveries, the service and the pool, and answers
 * `min(overdue, baseline) - covered`, at most the pool, as `claim_cover`
 * computes it, where `overdue` counts only the oldest `MAX_COVER_READS`
 * deliveries after the last settled or financed one, as the book reads them;
 * refuses up front what the book would refuse (a tab not marked delinquent, a
 * signer that is neither the service's operator nor its owner, a service that
 * is not curated, a service whose registry owner is the tab's person).
 * `nowSeconds` stands in for block time, so the book's answer can differ by
 * what falls due in between.
 */
export async function coverEstimate(
  chain: Pick<McpChain, "smartQuery">,
  contracts: { readonly book: string; readonly registry: string },
  config: TabBookContractTypes.ConfigResponse,
  target: { readonly did: string; readonly serviceId: string; readonly denom: string; readonly signer: string; readonly nowSeconds: number },
): Promise<Result<CoverEstimate>> {
  const { did, serviceId, denom } = target;
  const { book, registry } = contracts;
  const tab = await chain.smartQuery<TabBookContractTypes.TabResponse>(book, { tab: { did, service_id: serviceId, denom } });
  if (!tab.ok) return isNotFound(tab.error) ? fail("NOT_FOUND", "TAB_UNKNOWN", `ME ID ${did} has no tab with ${serviceId} in ${denom}`) : tab;
  const info = tab.value.tab;
  const service = await chain.smartQuery<TabRegistryContractTypes.ServiceResponse>(registry, { service: { service_id: serviceId } });
  if (!service.ok) return isNotFound(service.error) ? fail("NOT_FOUND", "SERVICE_UNKNOWN", `${serviceId} is not registered`) : service;
  if (target.signer !== service.value.service.operator && target.signer !== service.value.service.owner) {
    return fail("AUTHORISATION", "NOT_SERVICE_OPERATOR", `only ${serviceId}'s operator (${service.value.service.operator}) or owner (${service.value.service.owner}) may claim cover; this key is ${target.signer}`);
  }
  if (service.value.service.tier !== "curated") {
    return fail("AUTHORISATION", "COVER_NOT_CURATED", `${serviceId} is ${service.value.service.tier}; only a curated service may claim cover`);
  }
  // An empty owner ME ID is unknown, and the book does not refuse it.
  const ownerDid = service.value.service.owner_did;
  if (typeof ownerDid === "string" && ownerDid !== "" && ownerDid === did) {
    return fail("AUTHORISATION", "COVER_OWN_SERVICE", `${serviceId} is owned by ME ID ${did}, whose tab this is; a person's own service never draws cover for their tab`);
  }
  const baseline = BigInt(config.credit.find((entry) => entry.denom === denom)?.tier_two.baseline ?? "0");
  // Absent before 0.6.0 and in stand-ins that do not model cover: nothing covered.
  const covered = BigInt(info.covered ?? "0");
  const poolRead = await chain.smartQuery<TabBookContractTypes.CoverPoolResponse>(book, { cover_pool: { denom } });
  if (!poolRead.ok) return poolRead;
  const pool = BigInt(poolRead.value.amount);
  const base = { delinquentSeq: info.delinquent_seq ?? null, covered, baseline, pool };
  if (info.delinquent_seq === undefined || info.delinquent_seq === null) {
    return ok({ ...base, overdue: 0n, overdueCount: 0, readsCapped: false, amount: 0n, why: "the tab is not marked delinquent, and cover pays only for one that is" });
  }
  // The book reads the deliveries after the last settled or financed one, oldest first, whatever
  // their state, and at most MAX_COVER_READS of them. It stops sooner once it has found the most it
  // can pay, which never changes the amount, so all of them are summed here for the figure shown.
  const window: TabBookContractTypes.Delivery[] = [];
  let startAfter = Math.max(info.settled_seq, info.financed_seq);
  while (window.length < MAX_COVER_READS) {
    const read = await chain.smartQuery<TabBookContractTypes.DeliveriesResponse>(book, { deliveries: { did, service_id: serviceId, denom, start_after: startAfter, limit: DELIVERIES_PAGE } });
    if (!read.ok) return read;
    window.push(...read.value.deliveries.slice(0, MAX_COVER_READS - window.length));
    const last = read.value.deliveries.at(-1);
    if (last === undefined || read.value.deliveries.length < DELIVERIES_PAGE) break;
    startAfter = last.seq;
  }
  const readsCapped = window.length === MAX_COVER_READS && (window.at(-1)?.seq ?? info.last_seq) < info.last_seq;
  let overdue = 0n;
  let overdueCount = 0;
  for (const delivery of window) {
    if (delivery.state === "open" && target.nowSeconds > Math.max(delivery.settle_by, delivery.dispute_by)) {
      overdue += BigInt(delivery.amount);
      overdueCount += 1;
    }
  }
  const room = (overdue < baseline ? overdue : baseline) - covered;
  const amount = room <= 0n ? 0n : room < pool ? room : pool;
  const why =
    amount > 0n
      ? null
      : overdue === 0n
        ? readsCapped
          ? `none of the ${MAX_COVER_READS} oldest unsettled deliveries, the most one claim reads, is open and past both its settle-by and its dispute window yet`
          : "no open delivery on the tab is past both its settle-by and its dispute window yet"
        : room <= 0n
          ? "the pool already covers as much of this tab as it may at a time"
          : "the pool is empty";
  return ok({ ...base, overdue, overdueCount, readsCapped, amount, why });
}
