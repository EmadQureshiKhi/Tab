/**
 * A stand-in for ME Network and Tab's registry, bond and book contracts, for
 * tests and in-process drivers. Nothing here touches a network.
 *
 * It works at the contracts' JSON interface: smart queries and execute
 * messages shaped exactly as `contracts/schema` and the generated types say,
 * and `wasm-tab_*` events with every attribute of `contracts/EVENTS.md`, in
 * order, `_contract_address` first and `none` for an empty value. So the real
 * clients (`TabBook`, `registryPrice`, the event readers, the SDK seams) run
 * over it unchanged.
 *
 * The book's `record_deliveries` applies the INTERFACES reject codes in their
 * order, verifies each claim with the real `verifyClaim`, and requires the
 * sender to be the operator of every known service named, or the whole message
 * fails. Credit is simplified: a person's limit per denom is set by the test
 * (`setLimit`), is zero below tier 2 and while delinquent, and headroom is the
 * limit minus the open total across services.
 *
 * Block time moves only when a test calls `advance`.
 *
 * `bookVersion` (default `0.5.0`, the mainnet book) decides what the book
 * does where 0.6.0 differs: from 0.6.0 an item may carry `request_hash` (the
 * claim is then verified as v2 and `tab_delivery_request` follows), and an
 * owner whose ME ID read fails gets reject code 24 for their items instead of
 * failing the whole message; before 0.6.0 an item with `request_hash` fails
 * the whole message, as the real book's strict parser does. The cw2 record is
 * served through `rawQuery`.
 *
 * `register_owner`, `add_agent`, `update_agent`, `revoke_agent`, `authorise` and
 * `revoke_authorisation` refuse what the book refuses, in its order and words.
 * The seeding methods of the same names (`registerOwner`, `addAgent`, ...) check
 * nothing: they set a test's stage. A transaction that names a fee granter needs
 * its grant, sent as a message or put there with `grantFees`.
 */

import { fromBase64, fromHex, fromUtf8, toBase64, toHex, toUtf8 } from "@cosmjs/encoding";
import { sha256 } from "@cosmjs/crypto";
import { ME_TESTNET, err, ok, toBech32, type MeNetwork, type Result, type TabError } from "@tabai/shared";

import type { ChainTx, RawEvent } from "../client.js";
import { CLAIM_MAX_AGE_SECS, CLAIM_MAX_FUTURE_SECS, claimHashHex, verifyClaim, agentAddressFromPubkey } from "../claims.js";
import { verifyAddAgentConsent } from "../consent.js";
import { CHAIN_ERROR, chainTabError } from "../errors.js";
import { TAB_EVENTS, type TabEventName } from "../generated/events.js";
import { REJECT_CODES } from "../generated/reject-codes.js";
import type { MeChainConfig } from "../networks.js";
import type { CoinInput } from "../tx/raw.js";
import { meRegistry, type SendOptions, type TxOutcome } from "../tx/signing-client.js";
import type { EncodeObject, Registry } from "@cosmjs/proto-signing";
import type { MsgExec, MsgGrant, MsgRevoke } from "cosmjs-types/cosmos/authz/v1beta1/tx";
import { AllowedMsgAllowance, BasicAllowance } from "cosmjs-types/cosmos/feegrant/v1beta1/feegrant";
import type { MsgGrantAllowance, MsgRevokeAllowance } from "cosmjs-types/cosmos/feegrant/v1beta1/tx";
import { AcceptedMessageKeysFilter, CombinedLimit, ContractExecutionAuthorization, MaxFundsLimit } from "cosmjs-types/cosmwasm/wasm/v1/authz";
import { MsgExecuteContract } from "cosmjs-types/cosmwasm/wasm/v1/tx";

/** A person's ME ID as the fake chain answers it, or `"fail"` for a read that errors. */
export type FakeMeId = { readonly did: string; readonly active: boolean; readonly kycLevel: number; readonly regionId: string } | "fail";

interface FakeSettleGrant {
  readonly granter: string;
  readonly grantee: string;
  readonly contract: string;
  readonly amounts: Map<string, bigint>;
  callsRemaining: bigint | null;
  readonly keys: readonly string[];
  /** Unix seconds, or `null` for none. */
  readonly expiration: number | null;
}

interface FakeService {
  serviceId: string;
  owner: string;
  ownerDid: string;
  operator: string;
  collections: Map<string, string>;
  settlementWindowSecs: number;
  disputeWindowSecs: number;
  tier: "permissionless" | "curated";
  registeredAt: number;
  /** Set by a test to model the registry's pause; reported only while true. */
  paused?: boolean;
}

interface FakeOwner {
  did: string;
  main: string;
  guardian: string | null;
  frozen: boolean;
  frozenAt: number | null;
  registeredAt: number;
}

/** What is left of one fee allowance. */
interface FakeFeeGrant {
  left: bigint;
  /** Unix seconds. */
  readonly expiration: number;
}

interface FakeAgent {
  address: string;
  did: string;
  pubkey: Uint8Array;
  label: string;
  caps: Map<string, { max: bigint; spent: bigint }>;
  expiry: number;
  revoked: boolean;
  revokedAt: number | null;
  addedAt: number;
  /** The services it may authorise (0.6.0); absent: any. */
  services?: readonly string[];
}

interface FakeAuth {
  max: bigint;
  spent: bigint;
  expiry: number;
}

interface FakeDelivery {
  seq: number;
  agent: string;
  tool: string;
  units: number;
  unitPrice: bigint;
  amount: bigint;
  fromPrepaid: bigint;
  at: number;
  claimHash: string;
  requestHash: string | null;
  state: "open" | "disputed" | "contested" | "escalated" | "refunded" | "upheld";
  settleBy: number;
  disputeBy: number;
  disputedAt?: number;
  resolvedAt?: number;
}

interface FakeTab {
  did: string;
  serviceId: string;
  denom: string;
  lastSeq: number;
  settledSeq: number;
  prepaid: bigint;
  firstDeliveryAt: number | null;
  delinquentSeq: number | null;
  deliveries: FakeDelivery[];
}

interface HistoryRecord {
  serviceId: string;
  denom: string;
  amount: bigint;
  settledAt: number;
  firstDeliveryAt: number;
  onTime: boolean;
}

/** One live ME ID read inside an execute, or `null` for "no ME ID". */
type PersonRead = { readonly did: string; readonly tier: 0 | 1 | 2; readonly active: boolean; readonly kycLevel: number; readonly regionId: string } | null;

/** What the fake's execute handlers answer: events, or a refusal of the whole message. */
type ExecuteAnswer = { readonly events: RawEvent[] } | { readonly refused: TabError };

const MAX_LIVE_AGENTS = 64;
const MAX_COUNTERPARTIES = 32;
const LABEL_MAX_BYTES = 64;
const PROTOCOL_FEE_BPS = 50n;
const FEE_FLOOR = 10_000n;

/**
 * A query refusal with the contract's own text, as the node reports it: tab-book
 * answers a missing record with `StdError::generic_err` (so `Generic error: ...`),
 * tab-registry with its own error (`unknown service ...`). Checked live on testnet.
 */
const refusedQuery = (contractMessage: string): Result<never> =>
  err(
    chainTabError("CHAIN", CHAIN_ERROR.contractError, `the contract refused the query: ${contractMessage}`, {
      details: { contractMessage },
    }),
  );
const bookSays = (text: string): Result<never> => refusedQuery(`Generic error: ${text}`);
const noTab = (did: string, serviceId: string, denom: string): Result<never> => bookSays(`no tab for ${did} with ${serviceId} in ${denom}`);

const contractRefusal = (message: string): TabError =>
  chainTabError("CHAIN", CHAIN_ERROR.contractError, `the contract refused the message: ${message}`, {
    details: { contractMessage: message, stage: "deliver" },
  });

const rejectReason = (code: number): string => REJECT_CODES.find((row) => row.code === code)?.reason ?? "unknown";

/** The options a fake chain starts with. */
export interface FakeMeChainOptions {
  readonly network?: MeNetwork;
  /** Block time in seconds at the start. */
  readonly time?: number;
  readonly height?: number;
  /** The tab-book version the fake behaves as; `0.5.0` unless set. */
  readonly bookVersion?: string;
  /** Where its contracts stand, for a test beside something that has its own addresses. */
  readonly contracts?: { readonly book: string; readonly registry: string; readonly bond: string };
}

/**
 * The fake network and its three contracts. Its read surface matches the
 * `MeChainClient` methods Tab uses (`smartQuery`, `smartQueryAt`, `getTx`, `searchTxs`,
 * `getBalance`, `getAccount`, `getHeight`, `comet.status`), and {@link signer}
 * gives a `MeSigningClient`-shaped client for one address.
 */
export class FakeMeChain {
  readonly config: MeChainConfig;
  readonly book: string;
  readonly registry: string;
  readonly bond: string;
  readonly treasury: string;
  time: number;
  height: number;
  /** The tab-book version the fake behaves as (see the module comment). */
  bookVersion: string;

  readonly services = new Map<string, FakeService>();
  readonly prices = new Map<string, bigint>();
  readonly bonds = new Map<string, bigint>();
  readonly owners = new Map<string, FakeOwner>();
  readonly agents = new Map<string, FakeAgent>();
  readonly auths = new Map<string, FakeAuth>();
  readonly delegates = new Map<string, Map<string, number>>();
  readonly nonces = new Map<string, number>();
  readonly tabs = new Map<string, FakeTab>();
  readonly limits = new Map<string, bigint>();
  /** The limits the book worked out earlier, where they are lower than what it would work out now. */
  readonly savedLimits = new Map<string, bigint>();
  readonly history = new Map<string, HistoryRecord[]>();
  readonly meIds = new Map<string, FakeMeId>();
  readonly balances = new Map<string, bigint>();
  readonly accounts = new Map<string, { accountNumber: number; sequence: number }>();
  readonly txs: ChainTx[] = [];
  /** Every execute message the fake accepted or refused, in order: `{sender, contract, msg}`. */
  readonly executed: { sender: string; contract: string; msg: unknown; ok: boolean }[] = [];

  /** Settlement grants (authz contract execution authorizations), one per granter and grantee. */
  readonly authzGrants = new Map<string, FakeSettleGrant>();
  /** Fee allowances for contract calls, by granter and grantee. */
  readonly feeGrants = new Map<string, FakeFeeGrant>();
  /** The services each person's agents ever authorised, by person and denom. */
  readonly counterparties = new Map<string, Set<string>>();

  /** The next execute fails with this error before anything happens (a node outage, a timeout). */
  failNextExecute: TabError | undefined;
  /** Every smart query fails with this error while set. */
  failQueries: TabError | undefined;

  readonly comet: { status(): Promise<{ syncInfo: { latestBlockHeight: number; latestBlockTime: Date }; nodeInfo: { network: string } }> };

  constructor(options: FakeMeChainOptions = {}) {
    const network = options.network ?? ME_TESTNET;
    this.time = options.time ?? 1_797_120_000;
    this.height = options.height ?? 5_000_000;
    this.bookVersion = options.bookVersion ?? "0.5.0";
    this.book = options.contracts?.book ?? contractAddress(1);
    this.registry = options.contracts?.registry ?? contractAddress(2);
    this.bond = options.contracts?.bond ?? contractAddress(3);
    this.treasury = contractAddress(4);
    this.config = {
      network,
      rpcUrl: "http://fake-rpc.invalid",
      restUrl: "http://fake-rest.invalid",
      fetch: async (input: string) => this.#rest(input),
    };
    this.comet = {
      status: async () => ({
        syncInfo: { latestBlockHeight: this.height, latestBlockTime: new Date(this.time * 1000) },
        nodeInfo: { network: network.chainId },
      }),
    };
  }

  // ------------------------------------------------------------- seeding

  /** Moves block time forward and produces a block. */
  advance(seconds: number): void {
    this.time += seconds;
    this.height += Math.max(1, Math.round(seconds / 5));
  }

  setMeId(address: string, meId: FakeMeId | undefined): void {
    if (meId === undefined) this.meIds.delete(address);
    else this.meIds.set(address, meId);
  }

  fund(address: string, denom: string, amount: bigint): void {
    this.balances.set(`${address} ${denom}`, this.balance(address, denom) + amount);
    if (!this.accounts.has(address)) this.accounts.set(address, { accountNumber: this.accounts.size + 100, sequence: 0 });
  }

  /** Gives `grantee` an account and lets `granter` pay `limit` of its fees until `expiration`. */
  grantFees(granter: string, grantee: string, limit: bigint, expiration = this.time + 86_400): void {
    this.feeGrants.set(`${granter} ${grantee}`, { left: limit, expiration });
    this.fund(grantee, this.config.network.feeDenom, 0n);
  }

  /** Puts a settlement grant in force from `granter` to `grantee`, replacing any (as authz keeps one per pair). */
  grantSettlement(
    granter: string,
    grantee: string,
    terms: { contract?: string; amounts: Readonly<Record<string, bigint>>; callsRemaining?: bigint; keys?: readonly string[]; expiration?: number | null },
  ): void {
    this.authzGrants.set(`${granter} ${grantee}`, {
      granter,
      grantee,
      contract: terms.contract ?? this.book,
      amounts: new Map(Object.entries(terms.amounts)),
      callsRemaining: terms.callsRemaining ?? null,
      keys: [...(terms.keys ?? ["settle_own", "settle_batch_own"])],
      expiration: terms.expiration === undefined ? this.time + 86_400 : terms.expiration,
    });
  }

  /**
   * Runs `msg` on `contract` as `granter` under the grant `grantee` holds, judged
   * the way wasmd 0.43 judges a ContractExecutionAuthorization: no grant (or an
   * expired one) is "authorization not found"; another contract, a key the
   * filter refuses, funds above the budget left or no calls left are
   * "unauthorized". An accepted call reduces the budget and the calls, and a
   * grant whose budget or calls reach zero is deleted. The grantee pays the fee.
   */
  execAs(grantee: string, granter: string, contract: string, msg: unknown, funds: readonly CoinInput[]): Result<ChainTx> {
    const key = `${granter} ${grantee}`;
    const grant = this.authzGrants.get(key);
    const refuse = (code: string, codespace: string, log: string) => {
      this.executed.push({ sender: granter, contract, msg, ok: false });
      return err(
        chainTabError("CHAIN", code, `the transaction failed in a block: ${log}`, { details: { stage: "deliver", codespace, log } }),
      );
    };
    if (grant === undefined || (grant.expiration !== null && grant.expiration <= this.time)) {
      if (grant !== undefined) this.authzGrants.delete(key);
      return refuse(CHAIN_ERROR.authzNotFound, "authz", "failed to execute message; message index: 0: authorization not found");
    }
    const name = typeof msg === "object" && msg !== null ? Object.keys(msg)[0] : undefined;
    const fits = funds.every((coin) => (grant.amounts.get(coin.denom) ?? -1n) >= BigInt(coin.amount));
    if (grant.contract !== contract || name === undefined || !grant.keys.includes(name) || !fits || grant.callsRemaining === 0n) {
      return refuse(CHAIN_ERROR.authzRefused, "sdk", "failed to execute message; message index: 0: unauthorized");
    }
    const tx = this.execute(granter, contract, msg, funds, undefined, grantee);
    if (!tx.ok) return tx;
    for (const coin of funds) grant.amounts.set(coin.denom, (grant.amounts.get(coin.denom) ?? 0n) - BigInt(coin.amount));
    if (grant.callsRemaining !== null) grant.callsRemaining -= 1n;
    if ([...grant.amounts.values()].every((amount) => amount === 0n) || grant.callsRemaining === 0n) this.authzGrants.delete(key);
    return tx;
  }

  /** A transaction that is not a contract call (a grant, a revoke): the signer pays the fee floor and its sequence moves. */
  plainTx(signer: string, what: string): Result<ChainTx> {
    const account = this.accounts.get(signer);
    if (account === undefined) return err(chainTabError("NOT_FOUND", CHAIN_ERROR.accountNotFound, `${signer} has no account on the fake chain`));
    const feeKey = `${signer} ${this.config.network.feeDenom}`;
    if ((this.balances.get(feeKey) ?? 0n) < FEE_FLOOR) {
      return err(chainTabError("CHAIN", CHAIN_ERROR.insufficientFunds, `insufficient funds: ${signer} cannot pay the fee`, { details: { stage: "check" } }));
    }
    this.balances.set(feeKey, (this.balances.get(feeKey) ?? 0n) - FEE_FLOOR);
    account.sequence += 1;
    this.height += 1;
    const bytes = toUtf8(`${signer}|${this.height}|${this.txs.length}|${what}`);
    const tx: ChainTx = { hash: toHex(sha256(bytes)).toUpperCase(), height: this.height, code: 0, codespace: "", log: "", gasWanted: 200_000n, gasUsed: 120_000n, events: [], tx: bytes };
    this.txs.push(tx);
    return ok(tx);
  }

  balance(address: string, denom: string): bigint {
    return this.balances.get(`${address} ${denom}`) ?? 0n;
  }

  registerService(input: {
    serviceId: string;
    owner: string;
    ownerDid: string;
    operator: string;
    collections: Readonly<Record<string, string>>;
    prices: readonly { tool: string; denom: string; unitPrice: bigint }[];
    settlementWindowSecs?: number;
    disputeWindowSecs?: number;
    tier?: "permissionless" | "curated";
  }): void {
    this.services.set(input.serviceId, {
      serviceId: input.serviceId,
      owner: input.owner,
      ownerDid: input.ownerDid,
      operator: input.operator,
      collections: new Map(Object.entries(input.collections)),
      settlementWindowSecs: input.settlementWindowSecs ?? 300,
      disputeWindowSecs: input.disputeWindowSecs ?? 240,
      tier: input.tier ?? "permissionless",
      registeredAt: this.time,
    });
    for (const price of input.prices) this.setPrice(input.serviceId, price.tool, price.denom, price.unitPrice);
  }

  /** Sets (or with `undefined`, removes) a price, as an applied `set_prices` change would. */
  setPrice(serviceId: string, tool: string, denom: string, unitPrice: bigint | undefined): void {
    const key = `${serviceId} ${tool} ${denom}`;
    if (unitPrice === undefined) this.prices.delete(key);
    else this.prices.set(key, unitPrice);
  }

  setOperator(serviceId: string, operator: string): void {
    const service = this.services.get(serviceId);
    if (service !== undefined) service.operator = operator;
  }

  setBond(serviceId: string, denom: string, free: bigint): void {
    this.bonds.set(`${serviceId} ${denom}`, free);
  }

  registerOwner(input: { did: string; main: string; guardian?: string; frozen?: boolean }): void {
    this.owners.set(input.did, {
      did: input.did,
      main: input.main,
      guardian: input.guardian ?? null,
      frozen: input.frozen ?? false,
      frozenAt: input.frozen === true ? this.time : null,
      registeredAt: this.time,
    });
  }

  addAgent(input: { did: string; pubkey: Uint8Array; label?: string; caps: Readonly<Record<string, bigint>>; expiry?: number; services?: readonly string[] }): string {
    const address = agentAddressFromPubkey(input.pubkey);
    if (!address.ok) throw new Error(address.error.message);
    this.agents.set(address.value, {
      address: address.value,
      did: input.did,
      pubkey: input.pubkey,
      label: input.label ?? "",
      caps: new Map(Object.entries(input.caps).map(([denom, max]) => [denom, { max, spent: 0n }])),
      expiry: input.expiry ?? this.time + 30 * 86_400,
      revoked: false,
      revokedAt: null,
      addedAt: this.time,
      ...(input.services === undefined ? {} : { services: input.services }),
    });
    return address.value;
  }

  revokeAgent(agent: string): void {
    const found = this.agents.get(agent);
    if (found === undefined) return;
    found.revoked = true;
    found.revokedAt = this.time;
  }

  freeze(did: string, frozen = true): void {
    const owner = this.owners.get(did);
    if (owner === undefined) return;
    owner.frozen = frozen;
    owner.frozenAt = frozen ? this.time : null;
  }

  authorise(agent: string, serviceId: string, denom: string, max: bigint, expiry?: number): void {
    const key = `${agent} ${serviceId} ${denom}`;
    const existing = this.auths.get(key);
    this.auths.set(key, { max, spent: existing?.spent ?? 0n, expiry: expiry ?? this.time + 30 * 86_400 });
  }

  setDelegate(agent: string, pubkey: Uint8Array, expiry: number): void {
    const map = this.delegates.get(agent) ?? new Map<string, number>();
    map.set(toBase64(pubkey), expiry);
    this.delegates.set(agent, map);
  }

  /** `saved` is a lower limit the book worked out earlier: it stays in force until `refresh_limit`. */
  setLimit(did: string, denom: string, limit: bigint, saved?: bigint): void {
    this.limits.set(`${did} ${denom}`, limit);
    if (saved === undefined) this.savedLimits.delete(`${did} ${denom}`);
    else this.savedLimits.set(`${did} ${denom}`, saved);
  }

  /** Marks the tab's oldest unsettled delivery delinquent, as `mark_delinquent` would. */
  markDelinquent(did: string, serviceId: string, denom: string): void {
    const tab = this.tabs.get(`${did} ${serviceId} ${denom}`);
    if (tab !== undefined) tab.delinquentSeq = tab.settledSeq + 1;
  }

  /** Puts a delivery in dispute, as `open_dispute` would (no escrow is moved). */
  openDispute(did: string, serviceId: string, denom: string, seq: number): void {
    const delivery = this.tabs.get(`${did} ${serviceId} ${denom}`)?.deliveries.find((d) => d.seq === seq);
    if (delivery !== undefined) Object.assign(delivery, { state: "disputed", disputedAt: this.time });
  }

  /** Ends a dispute for the customer, as `accept_dispute` would: the agent may spend the amount again (no escrow is moved). */
  refund(did: string, serviceId: string, denom: string, seq: number): void {
    const delivery = this.tabs.get(`${did} ${serviceId} ${denom}`)?.deliveries.find((d) => d.seq === seq);
    if (delivery === undefined) return;
    Object.assign(delivery, { state: "refunded", resolvedAt: this.time });
    const cap = this.agents.get(delivery.agent)?.caps.get(denom);
    if (cap !== undefined) cap.spent = cap.spent > delivery.amount ? cap.spent - delivery.amount : 0n;
  }

  /** A signing client for `address`, shaped like `MeSigningClient`. */
  signer(address: string, options: { readonly feeGranter?: string } = {}): FakeSigningClient {
    return new FakeSigningClient(this, address, options.feeGranter);
  }

  // ------------------------------------------------------------- derived state

  #meIdOf(address: string): Result<PersonRead> {
    const entry = this.meIds.get(address);
    if (entry === undefined) return ok(null);
    if (entry === "fail") return err(chainTabError("UPSTREAM", CHAIN_ERROR.meIdReadFailed, "the ME ID read failed"));
    const tier = !entry.active || entry.kycLevel === 0 ? 0 : entry.kycLevel === 1 ? 1 : 2;
    return ok({ ...entry, tier });
  }

  #delinquent(did: string): boolean {
    for (const tab of this.tabs.values()) if (tab.did === did && tab.delinquentSeq !== null) return true;
    return false;
  }

  #open(tab: FakeTab): bigint {
    return tab.deliveries
      .filter((d) => d.seq > tab.settledSeq && (d.state === "open" || d.state === "upheld"))
      .reduce((sum, d) => sum + d.amount - d.fromPrepaid, 0n);
  }

  #openTotal(did: string, denom: string): bigint {
    let total = 0n;
    for (const tab of this.tabs.values()) if (tab.did === did && tab.denom === denom) total += this.#open(tab);
    return total;
  }

  /** The limit in force: zero below tier 2 and while delinquent. */
  #limit(did: string, denom: string): { limit: bigint; tier: "refused" | "verified" | "credit" } {
    const owner = this.owners.get(did);
    const meId = owner === undefined ? undefined : this.meIds.get(owner.main);
    const tier = meId === undefined || meId === "fail" || !meId.active || meId.kycLevel === 0 ? "refused" : meId.kycLevel === 1 ? "verified" : "credit";
    if (tier !== "credit" || this.#delinquent(did)) return { limit: 0n, tier };
    return { limit: this.limits.get(`${did} ${denom}`) ?? 0n, tier };
  }

  #headroom(did: string, denom: string): { limit: bigint; open: bigint; headroom: bigint; delinquent: boolean } {
    const { limit: now } = this.#limit(did, denom);
    const saved = this.savedLimits.get(`${did} ${denom}`) ?? now;
    const limit = saved < now ? saved : now;
    const open = this.#openTotal(did, denom);
    return { limit, open, headroom: limit > open ? limit - open : 0n, delinquent: this.#delinquent(did) };
  }

  #tab(did: string, serviceId: string, denom: string): FakeTab {
    const key = `${did} ${serviceId} ${denom}`;
    let tab = this.tabs.get(key);
    if (tab === undefined) {
      tab = { did, serviceId, denom, lastSeq: 0, settledSeq: 0, prepaid: 0n, firstDeliveryAt: null, delinquentSeq: null, deliveries: [] };
      this.tabs.set(key, tab);
    }
    return tab;
  }

  #tabInfo(tab: FakeTab) {
    return {
      did: tab.did,
      service_id: tab.serviceId,
      denom: tab.denom,
      last_seq: tab.lastSeq,
      settled_seq: tab.settledSeq,
      open: this.#open(tab).toString(),
      prepaid: tab.prepaid.toString(),
      first_delivery_at: tab.firstDeliveryAt,
      delinquent_seq: tab.delinquentSeq,
      financed_seq: 0,
    };
  }

  #agentInfo(agent: FakeAgent) {
    return {
      address: agent.address,
      did: agent.did,
      pubkey: toBase64(agent.pubkey),
      label: agent.label,
      caps: [...agent.caps].map(([denom, cap]) => ({ denom, max_spend: cap.max.toString(), spent: cap.spent.toString() })),
      expiry: agent.expiry,
      revoked: agent.revoked,
      added_at: agent.addedAt,
      // From 0.6.0 the book answers the list (`null` for any); before, no field.
      ...(this.#v060 ? { revoked_at: agent.revokedAt, services: agent.services === undefined ? null : [...agent.services] } : {}),
    };
  }

  #serviceInfo(service: FakeService) {
    return {
      service_id: service.serviceId,
      owner: service.owner,
      owner_did: service.ownerDid,
      operator: service.operator,
      collections: [...service.collections].map(([denom, address]) => ({ denom, address })),
      settlement_window_secs: service.settlementWindowSecs,
      dispute_window_secs: service.disputeWindowSecs,
      tier: service.tier,
      registered_at: service.registeredAt,
      ...(service.paused === true ? { paused: true } : {}),
    };
  }

  #due(tab: FakeTab, throughSeq: number) {
    const range = tab.deliveries.filter((d) => d.seq > tab.settledSeq && d.seq <= throughSeq);
    const total = range.reduce((sum, d) => sum + d.amount, 0n);
    const prepaid = range.reduce((sum, d) => sum + d.fromPrepaid, 0n);
    const disputed = range.filter((d) => d.state !== "open" && d.state !== "upheld").reduce((sum, d) => sum + d.amount - d.fromPrepaid, 0n);
    return { total, prepaid, disputed, due: total - prepaid - disputed, range };
  }

  // ------------------------------------------------------------- reads

  async smartQuery<T>(contract: string, query: unknown): Promise<Result<T>> {
    if (this.failQueries !== undefined) return err(this.failQueries);
    const [name, args] = Object.entries(query as Record<string, Record<string, unknown>>)[0] ?? [];
    if (name === undefined || args === undefined) return err(contractRefusal("unknown query"));
    let answer: Result<unknown>;
    if (contract === this.book) answer = this.#bookQuery(name, args);
    else if (contract === this.registry) answer = this.#registryQuery(name, args);
    else if (contract === this.bond) answer = this.#bondQuery(name, args);
    else return err(chainTabError("NOT_FOUND", CHAIN_ERROR.contractNotFound, `there is no contract at ${contract}`));
    return answer as Result<T>;
  }

  /** Always the newest state: this chain has one node, which keeps no older ones. */
  smartQueryAt<T>(contract: string, query: unknown): Promise<Result<T>> {
    return this.smartQuery<T>(contract, query);
  }

  #bookQuery(name: string, a: Record<string, unknown>): Result<unknown> {
    const s = (key: string): string => String(a[key] ?? "");
    switch (name) {
      case "config":
        return ok({
          bond: this.bond,
          registry: this.registry,
          treasury: this.treasury,
          curation: contractAddress(5),
          claim_max_age_secs: Number(CLAIM_MAX_AGE_SECS),
          credit: [{ denom: "umec", tier_two: { baseline: "20000000", ceiling: "200000000" } }],
          dispute_cap_bps: 2000,
          escalation_window_secs: 120,
          growth_factor_bps: 5000,
          max_open_disputes: 16,
          protocol_fee_bps: Number(PROTOCOL_FEE_BPS),
          ramp_secs: 1800,
          response_window_secs: 120,
          ruling_window_secs: 300,
          vault: null,
        });
      case "owner": {
        const owner = this.owners.get(s("did"));
        return owner === undefined ? bookSays(`no owner is registered for DID ${s("did")}`) : ok({ owner: this.#ownerInfo(owner) });
      }
      case "owner_by_address": {
        const owner = [...this.owners.values()].find((o) => o.main === s("address"));
        return owner === undefined ? bookSays(`${s("address")} is not a registered owner`) : ok({ owner: this.#ownerInfo(owner) });
      }
      case "agents":
        return ok({ agents: [...this.agents.values()].filter((agent) => agent.did === s("did")).map((agent) => this.#agentInfo(agent)) });
      case "agent": {
        const agent = this.agents.get(s("agent"));
        return agent === undefined ? bookSays(`${s("agent")} is not an agent`) : ok({ agent: this.#agentInfo(agent) });
      }
      case "authorisations": {
        const authorisations = [...this.auths]
          .filter(([key]) => key.startsWith(`${s("agent")} `))
          .map(([key, auth]) => {
            const [agent, serviceId, denom] = key.split(" ");
            return { agent, service_id: serviceId, denom, max: auth.max.toString(), spent: auth.spent.toString(), expiry: auth.expiry };
          });
        return ok({ authorisations });
      }
      case "delegates": {
        const map = this.delegates.get(s("agent")) ?? new Map<string, number>();
        return ok({ agent: s("agent"), delegates: [...map].filter(([, expiry]) => expiry > this.time).map(([pubkey, expiry]) => ({ pubkey, expiry })) });
      }
      case "nonce":
        return ok({ agent: s("agent"), service_id: s("service_id"), nonce: this.nonces.get(`${s("agent")} ${s("service_id")}`) ?? 0 });
      case "tab": {
        const tab = this.tabs.get(`${s("did")} ${s("service_id")} ${s("denom")}`);
        return tab === undefined ? noTab(s("did"), s("service_id"), s("denom")) : ok({ tab: this.#tabInfo(tab) });
      }
      case "tabs":
        return ok({ tabs: [...this.tabs.values()].filter((tab) => tab.did === s("did")).map((tab) => this.#tabInfo(tab)) });
      case "deliveries": {
        const tab = this.tabs.get(`${s("did")} ${s("service_id")} ${s("denom")}`);
        const after = typeof a["start_after"] === "number" ? a["start_after"] : 0;
        const limit = typeof a["limit"] === "number" ? a["limit"] : 30;
        const deliveries = (tab?.deliveries ?? [])
          .filter((d) => d.seq > after)
          .slice(0, limit)
          .map((d) => ({
            seq: d.seq,
            agent: d.agent,
            tool: d.tool,
            units: d.units,
            unit_price: d.unitPrice.toString(),
            amount: d.amount.toString(),
            from_prepaid: d.fromPrepaid.toString(),
            at: d.at,
            claim_hash: d.claimHash,
            ...(this.#v060 ? { request_hash: d.requestHash } : {}),
            cum_total: "0",
            cum_prepaid: "0",
            settle_by: d.settleBy,
            dispute_by: d.disputeBy,
            settled: tab !== undefined && d.seq <= tab.settledSeq,
            state: d.state,
          }));
        return ok({ deliveries });
      }
      case "due": {
        const tab = this.tabs.get(`${s("did")} ${s("service_id")} ${s("denom")}`);
        if (tab === undefined) return noTab(s("did"), s("service_id"), s("denom"));
        const through = Number(a["through_seq"]);
        if (through > tab.lastSeq || through <= tab.settledSeq) {
          return bookSays(`through_seq ${through} must be in ${tab.settledSeq + 1}..=${tab.lastSeq}`);
        }
        const due = this.#due(tab, through);
        return ok({
          did: tab.did,
          service_id: tab.serviceId,
          denom: tab.denom,
          from_seq: tab.settledSeq + 1,
          through_seq: through,
          total: due.total.toString(),
          prepaid: due.prepaid.toString(),
          disputed: due.disputed.toString(),
          financed: "0",
          due: due.due.toString(),
        });
      }
      case "headroom": {
        const h = this.#headroom(s("did"), s("denom"));
        return ok({ did: s("did"), denom: s("denom"), limit: h.limit.toString(), open: h.open.toString(), headroom: h.headroom.toString(), delinquent: h.delinquent });
      }
      case "credit_limit": {
        const { limit, tier } = this.#limit(s("did"), s("denom"));
        return ok({
          did: s("did"),
          denom: s("denom"),
          tier,
          computed: limit.toString(),
          effective: limit.toString(),
          delinquent: this.#delinquent(s("did")),
          cached: { value: (this.savedLimits.get(`${s("did")} ${s("denom")}`) ?? limit).toString(), tier, computed_at: this.time },
        });
      }
      case "history": {
        const records = (this.history.get(`${s("did")} ${s("denom")}`) ?? []).map((record, index) => ({
          index,
          record: {
            service_id: record.serviceId,
            denom: record.denom,
            amount: record.amount.toString(),
            settled_at: record.settledAt,
            first_delivery_at: record.firstDeliveryAt,
            on_time: record.onTime,
            curated: false,
            bonded: true,
          },
        }));
        return ok({ records });
      }
      case "disputes": {
        const disputes = [];
        // In the order of the book's keys: a shorter name comes before a longer one.
        const before = (a: string, b: string): number => a.length - b.length || (a < b ? -1 : a > b ? 1 : 0);
        const after = a["start_after"] as { service_id: string; denom: string; seq: number } | null | undefined;
        const past = (tab: FakeTab, seq: number): boolean => after === null || after === undefined || (before(tab.serviceId, after.service_id) || before(tab.denom, after.denom) || seq - after.seq) > 0;
        for (const tab of [...this.tabs.values()].sort((a, b) => before(a.serviceId, b.serviceId) || before(a.denom, b.denom))) {
          if (tab.did !== s("did")) continue;
          for (const d of tab.deliveries) {
            if (d.state === "open" || !past(tab, d.seq)) continue;
            disputes.push({
              did: tab.did,
              service_id: tab.serviceId,
              denom: tab.denom,
              seq: d.seq,
              amount: (d.amount - d.fromPrepaid).toString(),
              credit: d.fromPrepaid.toString(),
              status: d.state === "disputed" ? "open" : d.state,
              opened_at: d.disputedAt ?? d.at,
              deadline: (d.disputedAt ?? d.at) + 120,
              reason_hash: "00".repeat(32),
              financed: false,
              contest_hash: null,
              resolved_at: d.resolvedAt ?? null,
              resolved_by: d.resolvedAt === undefined ? null : "service",
            });
          }
        }
        return ok({ disputes: disputes.slice(0, Number(a["limit"] ?? 30)) });
      }
      case "service_stats":
        return ok({ service_id: s("service_id"), open_disputes: 0, lost_disputes: 0, upheld_disputes: 0 });
      default:
        return err(contractRefusal(`unknown book query ${name}`));
    }
  }

  #ownerInfo(owner: FakeOwner) {
    let delinquentTabs = 0;
    for (const tab of this.tabs.values()) if (tab.did === owner.did && tab.delinquentSeq !== null) delinquentTabs += 1;
    return { did: owner.did, main: owner.main, guardian: owner.guardian, frozen: owner.frozen, registered_at: owner.registeredAt, delinquent_tabs: delinquentTabs };
  }

  #registryQuery(name: string, a: Record<string, unknown>): Result<unknown> {
    const s = (key: string): string => String(a[key] ?? "");
    switch (name) {
      case "config":
        return ok({ curation: contractAddress(5), timelock_secs: 120, max_settlement_window_secs: 86_400, tab_contracts: [], migrate_delay_secs: 1_800, upgrades_renounced: false });
      case "service": {
        const service = this.services.get(s("service_id"));
        return service === undefined ? refusedQuery(`unknown service ${s("service_id")}`) : ok({ service: this.#serviceInfo(service) });
      }
      case "services": {
        const after = typeof a["start_after"] === "string" ? a["start_after"] : "";
        const limit = typeof a["limit"] === "number" ? a["limit"] : 30;
        const services = [...this.services.values()]
          .sort((x, y) => (x.serviceId < y.serviceId ? -1 : 1))
          .filter((service) => service.serviceId > after)
          .slice(0, limit)
          .map((service) => this.#serviceInfo(service));
        return ok({ services });
      }
      case "price": {
        const price = this.prices.get(`${s("service_id")} ${s("tool")} ${s("denom")}`);
        return ok({ service_id: s("service_id"), tool: s("tool"), denom: s("denom"), unit_price: price === undefined ? null : price.toString() });
      }
      case "prices": {
        const prices = [...this.prices]
          .filter(([key]) => key.startsWith(`${s("service_id")} `))
          .map(([key, price]) => {
            const [, tool, denom] = key.split(" ");
            return { tool, denom, unit_price: price.toString() };
          });
        return ok({ service_id: s("service_id"), prices });
      }
      case "billing": {
        const service = this.services.get(s("service_id"));
        const tools = Array.isArray(a["tools"]) ? (a["tools"] as string[]) : [];
        return ok({
          service: service === undefined ? null : this.#serviceInfo(service),
          collection: service?.collections.get(s("denom")) ?? null,
          prices: tools.map((tool) => {
            const price = this.prices.get(`${s("service_id")} ${tool} ${s("denom")}`);
            return { tool, unit_price: price === undefined ? null : price.toString() };
          }),
        });
      }
      case "pending_changes":
        return ok({ changes: [] });
      default:
        return err(contractRefusal(`unknown registry query ${name}`));
    }
  }

  #bondQuery(name: string, a: Record<string, unknown>): Result<unknown> {
    const s = (key: string): string => String(a[key] ?? "");
    switch (name) {
      case "config":
        return ok({ registry: this.registry, curation: contractAddress(5), notice_secs: 900, vault: null });
      case "free":
        return ok({ service_id: s("service_id"), denom: s("denom"), free: (this.bonds.get(`${s("service_id")} ${s("denom")}`) ?? 0n).toString() });
      case "free_sum": {
        const ids = Array.isArray(a["service_ids"]) ? (a["service_ids"] as string[]) : [];
        const entries = ids.map((id) => ({ service_id: id, free: (this.bonds.get(`${id} ${s("denom")}`) ?? 0n).toString() }));
        return ok({ denom: s("denom"), entries, total: entries.reduce((sum, e) => sum + BigInt(e.free), 0n).toString() });
      }
      case "ledger": {
        const positions = [...this.bonds]
          .filter(([key]) => key.startsWith(`${s("service_id")} `))
          .map(([key, free]) => ({
            denom: key.split(" ")[1],
            staked: free.toString(),
            free: free.toString(),
            pending: "0",
            withdrawn: "0",
            taken: "0",
            notice_ends: null,
          }));
        return ok({ service_id: s("service_id"), positions });
      }
      default:
        return err(contractRefusal(`unknown bond query ${name}`));
    }
  }

  /** Raw reads: only the cw2 `contract_info` of the book and the registry. */
  async rawQuery(contract: string, key: Uint8Array): Promise<Result<Uint8Array | null>> {
    if (fromUtf8(key) !== "contract_info") return ok(null);
    if (contract === this.book) return ok(toUtf8(JSON.stringify({ contract: "tab-book", version: this.bookVersion })));
    if (contract === this.registry) return ok(toUtf8(JSON.stringify({ contract: "tab-registry", version: "0.2.0" })));
    return ok(null);
  }

  /** Whether the book behaves as tab-book 0.6.0 or later. */
  get #v060(): boolean {
    const [major = 0, minor = 0] = this.bookVersion.split(".").map(Number);
    return major > 0 || minor >= 6;
  }

  async getTx(hash: string): Promise<Result<ChainTx | null>> {
    return ok(this.txs.find((tx) => tx.hash === hash.toUpperCase()) ?? null);
  }

  /** Supports exact attribute queries, `<event type>.<key>='<value>'`. */
  async searchTxs(query: string): Promise<Result<readonly ChainTx[]>> {
    const match = /^([\w-]+)\.(\w+)='([^']*)'$/.exec(query.trim());
    if (match === null) return ok([]);
    const [, type, key, value] = match;
    return ok(this.txs.filter((tx) => tx.events.some((e) => e.type === type && e.attributes.some((at) => at.key === key && at.value === value))));
  }

  async getBalance(address: string, denom: string): Promise<Result<bigint>> {
    return ok(this.balance(address, denom));
  }

  async getAccount(address: string): Promise<Result<{ address: string; accountNumber: number; sequence: number; pubkey: null } | null>> {
    const account = this.accounts.get(address);
    return ok(account === undefined ? null : { address, pubkey: null, ...account });
  }

  async getHeight(): Promise<Result<number>> {
    return ok(this.height);
  }

  disconnect(): void {}

  // ------------------------------------------------------------- the REST ME ID read

  async #rest(input: string): Promise<{ status: number; text(): Promise<string> }> {
    const url = new URL(input);
    const reply = (status: number, body: unknown) => ({ status, text: async () => JSON.stringify(body) });
    if (url.pathname === "/metaearth/did/did") {
      const address = url.searchParams.get("address") ?? "";
      const entry = this.meIds.get(address);
      if (entry === "fail") return reply(400, { code: 3, message: "rpc error: code = Unknown desc = broken" });
      if (entry === undefined) return reply(500, { code: 2, message: "codespace did code 111: DID not found", details: [] });
      return reply(200, {
        info: {
          did: entry.did,
          address,
          pubkey: "",
          status: entry.active ? "DID_STATUS_ACTIVE" : "DID_STATUS_INACTIVE",
          regionId: entry.regionId,
          kycLevel: ["KYC_LEVEL_NONE", "KYC_LEVEL_ONE", "KYC_LEVEL_TWO", "KYC_LEVEL_THREE", "KYC_LEVEL_FOUR", "KYC_LEVEL_FIVE"][entry.kycLevel],
          sub_account: "",
        },
      });
    }
    const authz = /^\/cosmos\/authz\/v1beta1\/grants(?:\/(granter|grantee)\/(me1[0-9a-z]+))?$/.exec(url.pathname);
    if (authz !== null) {
      const by = authz[1];
      const granter = by === "granter" ? authz[2] : by === undefined ? url.searchParams.get("granter") : null;
      const grantee = by === "grantee" ? authz[2] : by === undefined ? url.searchParams.get("grantee") : null;
      const list = [...this.authzGrants.values()].filter(
        (grant) => (granter === null || grant.granter === granter) && (grantee === null || grant.grantee === grantee) && (grant.expiration === null || grant.expiration > this.time),
      );
      // The pair endpoint answers a missing grant with an error, as ME does; the others with an empty list.
      if (by === undefined && list.length === 0) return reply(404, { code: 5, message: "authorization not found for /cosmwasm.wasm.v1.MsgExecuteContract type" });
      return reply(200, {
        grants: list.map((grant) => ({
          ...(by === undefined ? {} : { granter: grant.granter, grantee: grant.grantee }),
          authorization: {
            "@type": "/cosmwasm.wasm.v1.ContractExecutionAuthorization",
            grants: [
              {
                contract: grant.contract,
                limit:
                  grant.callsRemaining === null
                    ? { "@type": "/cosmwasm.wasm.v1.MaxFundsLimit", amounts: [...grant.amounts].map(([denom, amount]) => ({ denom, amount: amount.toString() })) }
                    : {
                        "@type": "/cosmwasm.wasm.v1.CombinedLimit",
                        calls_remaining: grant.callsRemaining.toString(),
                        amounts: [...grant.amounts].map(([denom, amount]) => ({ denom, amount: amount.toString() })),
                      },
                filter: { "@type": "/cosmwasm.wasm.v1.AcceptedMessageKeysFilter", keys: grant.keys },
              },
            ],
          },
          expiration: grant.expiration === null ? null : new Date(grant.expiration * 1000).toISOString(),
        })),
        pagination: { next_key: null, total: String(list.length) },
      });
    }
    const allowance = /^\/cosmos\/feegrant\/v1beta1\/allowance\/(me1[0-9a-z]+)\/(me1[0-9a-z]+)$/.exec(url.pathname);
    if (allowance !== null) {
      const [, granter, grantee] = allowance;
      const grant = this.feeGrants.get(`${granter} ${grantee}`);
      if (grant === undefined) return reply(500, { code: 13, message: "fee-grant not found" });
      const basic = { "@type": "/cosmos.feegrant.v1beta1.BasicAllowance", spend_limit: [{ denom: this.config.network.feeDenom, amount: grant.left.toString() }], expiration: new Date(grant.expiration * 1000).toISOString() };
      return reply(200, { allowance: { granter, grantee, allowance: { "@type": "/cosmos.feegrant.v1beta1.AllowedMsgAllowance", allowance: basic, allowed_messages: ["/cosmwasm.wasm.v1.MsgExecuteContract"] } } });
    }
    if (url.pathname === "/cosmos/base/tendermint/v1beta1/node_info") {
      return reply(200, { default_node_info: { network: this.config.network.chainId }, application_version: { version: "v2.0.20" } });
    }
    return reply(404, { code: 5, message: "Not Implemented" });
  }

  // ------------------------------------------------------------- writes

  /** Runs one execute message from `sender`; the whole message either applies or is refused. */
  execute(sender: string, contract: string, msg: unknown, funds: readonly CoinInput[], feeGranter: string | undefined, signer: string = sender): Result<ChainTx> {
    if (this.failNextExecute !== undefined) {
      const failure = this.failNextExecute;
      this.failNextExecute = undefined;
      this.executed.push({ sender, contract, msg, ok: false });
      return err(failure);
    }
    const account = this.accounts.get(signer);
    if (account === undefined) {
      return err(chainTabError("NOT_FOUND", CHAIN_ERROR.accountNotFound, `${signer} has no account on the fake chain`));
    }
    const coins = funds.map((coin) => ({ denom: coin.denom, amount: BigInt(coin.amount) }));
    const feePayer = feeGranter ?? signer;
    const allowance = feeGranter === undefined ? undefined : this.feeGrants.get(`${feeGranter} ${signer}`);
    if (feeGranter !== undefined && (allowance === undefined || allowance.expiration <= this.time || allowance.left < FEE_FLOOR)) {
      this.executed.push({ sender, contract, msg, ok: false });
      const short = allowance !== undefined && allowance.expiration > this.time;
      return err(
        chainTabError("CHAIN", short ? CHAIN_ERROR.feeGrantExhausted : CHAIN_ERROR.feeGrantUnavailable, `${feeGranter} does not pay this fee for ${signer}`, { retryable: true, details: { stage: "check" } }),
      );
    }
    const feeDenom = this.config.network.feeDenom;
    const spend = new Map<string, bigint>();
    for (const coin of coins) spend.set(`${sender} ${coin.denom}`, (spend.get(`${sender} ${coin.denom}`) ?? 0n) + coin.amount);
    spend.set(`${feePayer} ${feeDenom}`, (spend.get(`${feePayer} ${feeDenom}`) ?? 0n) + FEE_FLOOR);
    for (const [key, amount] of spend) {
      if ((this.balances.get(key) ?? 0n) < amount) {
        this.executed.push({ sender, contract, msg, ok: false });
        return err(chainTabError("CHAIN", CHAIN_ERROR.insufficientFunds, `insufficient funds: ${key.split(" ")[0]} cannot pay ${amount} ${key.split(" ")[1]}`, { details: { stage: "check" } }));
      }
    }
    const [name, args] = Object.entries(msg as Record<string, Record<string, unknown>>)[0] ?? [];
    let answer: ExecuteAnswer;
    if (name === undefined || args === undefined) answer = { refused: contractRefusal("empty message") };
    else if (contract === this.book) answer = this.#bookExecute(sender, name, args, coins);
    else answer = { refused: contractRefusal(`the fake does not execute ${name} on ${contract}`) };
    if ("refused" in answer) {
      this.executed.push({ sender, contract, msg, ok: false });
      return err(answer.refused);
    }
    for (const [key, amount] of spend) this.balances.set(key, (this.balances.get(key) ?? 0n) - amount);
    if (allowance !== undefined) {
      allowance.left -= FEE_FLOOR;
      if (allowance.left === 0n) this.feeGrants.delete(`${feeGranter} ${signer}`);
    }
    account.sequence += 1;
    this.height += 1;
    const bytes = toUtf8(`${sender}|${this.height}|${this.txs.length}|${JSON.stringify(msg)}`);
    const hash = toHex(sha256(bytes)).toUpperCase();
    const tx: ChainTx = {
      hash,
      height: this.height,
      code: 0,
      codespace: "",
      log: "",
      gasWanted: 300_000n,
      gasUsed: 200_000n,
      events: [{ type: "execute", attributes: [{ key: "_contract_address", value: contract }] }, ...answer.events],
      tx: bytes,
    };
    this.txs.push(tx);
    this.executed.push({ sender, contract, msg, ok: true });
    return ok(tx);
  }

  #event(name: TabEventName, values: Readonly<Record<string, string | number | bigint | boolean | null>>): RawEvent {
    const attributes = [{ key: "_contract_address", value: this.book }];
    for (const key of TAB_EVENTS[name].attributes) {
      const value = values[key];
      attributes.push({ key, value: value === null || value === undefined || value === "" ? "none" : String(value) });
    }
    return { type: `wasm-tab_${name}`, attributes };
  }

  #bookExecute(sender: string, name: string, a: Record<string, unknown>, coins: readonly { denom: string; amount: bigint }[]): ExecuteAnswer {
    switch (name) {
      case "record_deliveries":
        return this.#recordDeliveries(sender, (a["items"] as Record<string, unknown>[]) ?? []);
      case "register_owner":
        return this.#registerOwner(sender, a);
      case "add_agent":
        return this.#addAgent(sender, a);
      case "update_agent":
        return this.#updateAgent(sender, a);
      case "authorise":
        return this.#authorise(sender, a);
      case "revoke_authorisation": {
        const agent = this.agents.get(sender);
        if (agent === undefined) return { refused: contractRefusal(`${sender} is not an agent`) };
        const [serviceId, denom] = [String(a["service_id"]), String(a["denom"])];
        if (!this.auths.delete(`${sender} ${serviceId} ${denom}`)) return { refused: contractRefusal(`no authorisation for ${serviceId} in ${denom}`) };
        return { events: [this.#event("authorisation_revoked", { did: agent.did, agent: sender, service_id: serviceId, denom })] };
      }
      case "revoke_agent": {
        const owned = this.#ownedAgent(sender, String(a["agent"]));
        if ("refused" in owned) return owned;
        this.revokeAgent(owned.agent.address);
        return { events: [this.#event("agent_revoked", { did: owned.agent.did, agent: owned.agent.address })] };
      }
      case "refresh_limit": {
        const [did, denom] = [String(a["did"]), String(a["denom"])];
        this.savedLimits.delete(`${did} ${denom}`);
        const { limit, tier } = this.#limit(did, denom);
        return { events: [this.#event("limit_refreshed", { did, denom, tier, limit: limit.toString() })] };
      }
      case "settle":
        return this.#settle(sender, a, coins);
      case "settle_own":
        return this.#ownTabsOnly(sender, [a]) ?? this.#settle(sender, a, coins);
      case "settle_batch":
      case "settle_batch_own": {
        // One coin per denom, each exactly that denom's total due; checked whole before anything moves.
        const items = (a["items"] as Record<string, unknown>[] | undefined) ?? [];
        if (name === "settle_batch_own") {
          const refused = this.#ownTabsOnly(sender, items);
          if (refused !== null) return refused;
        }
        if (items.length === 0 || items.length > 20) return { refused: contractRefusal("settle_batch takes 1 to 20 items") };
        const totals = new Map<string, bigint>();
        const dues: bigint[] = [];
        for (const item of items) {
          const tab = this.tabs.get(`${String(item["did"])} ${String(item["service_id"])} ${String(item["denom"])}`);
          const through = Number(item["through_seq"]);
          if (tab === undefined || through > tab.lastSeq || through <= tab.settledSeq) return { refused: contractRefusal("through_seq is out of range") };
          const due = this.#due(tab, through).due;
          dues.push(due);
          totals.set(String(item["denom"]), (totals.get(String(item["denom"])) ?? 0n) + due);
        }
        if (coins.length !== totals.size || coins.some((coin) => totals.get(coin.denom) !== coin.amount)) {
          return { refused: contractRefusal("funds must be exactly each denom's total due") };
        }
        const events: RawEvent[] = [];
        for (const [index, item] of items.entries()) {
          const answer = this.#settle(sender, item, [{ denom: String(item["denom"]), amount: dues[index]! }]);
          if ("refused" in answer) return answer;
          events.push(...answer.events);
        }
        return { events };
      }
      case "prepay": {
        const serviceId = String(a["service_id"]);
        const ref = String(a["ref"]);
        const service = this.services.get(serviceId);
        if (service === undefined) return { refused: contractRefusal("service not found") };
        if (coins.length !== 1) return { refused: contractRefusal("send exactly one coin") };
        const coin = coins[0]!;
        const collection = service.collections.get(coin.denom);
        if (collection === undefined) return { refused: contractRefusal(`denom ${coin.denom} not accepted`) };
        const fee = (coin.amount * PROTOCOL_FEE_BPS) / 10_000n;
        this.balances.set(`${collection} ${coin.denom}`, this.balance(collection, coin.denom) + coin.amount - fee);
        this.balances.set(`${this.treasury} ${coin.denom}`, this.balance(this.treasury, coin.denom) + fee);
        return { events: [this.#event("prepaid", { ref, payer: sender, service_id: serviceId, denom: coin.denom, amount: coin.amount, fee })] };
      }
      default:
        return { refused: contractRefusal(`the fake book does not execute ${name}`) };
    }
  }

  /** The sender's own owner record, or the book's refusal. */
  #senderOwner(sender: string): { readonly owner: FakeOwner } | { readonly refused: TabError } {
    const owner = [...this.owners.values()].find((entry) => entry.main === sender);
    return owner === undefined ? { refused: contractRefusal(`${sender} is not a registered owner`) } : { owner };
  }

  /** The refusal of a person whose ME ID does not let them act now. */
  #notEligible(main: string): TabError | null {
    const read = this.#meIdOf(main);
    if (!read.ok) return read.error;
    if (read.value === null) return contractRefusal(`${main} has no ME ID as a main address`);
    return read.value.tier === 0 ? contractRefusal(`the ME ID of ${main} is inactive or at KYC level 0`) : null;
  }

  #ownedAgent(sender: string, address: string): { readonly agent: FakeAgent } | { readonly refused: TabError } {
    const found = this.#senderOwner(sender);
    if ("refused" in found) return found;
    const agent = this.agents.get(address);
    if (agent === undefined) return { refused: contractRefusal(`${address} is not an agent`) };
    if (agent.did !== found.owner.did) return { refused: contractRefusal(`agent ${address} belongs to another owner`) };
    if (agent.revoked) return { refused: contractRefusal(`agent ${address} is revoked`) };
    return { agent };
  }

  #registerOwner(sender: string, a: Record<string, unknown>): ExecuteAnswer {
    const wrong = this.#notEligible(sender);
    if (wrong !== null) return { refused: wrong };
    const { did } = this.meIds.get(sender) as Exclude<FakeMeId, "fail">;
    if (this.owners.has(did)) return { refused: contractRefusal(`DID ${did} already has an owner`) };
    if (this.agents.has(sender)) return { refused: contractRefusal(`${sender} is already an owner or an agent and cannot take another role`) };
    const guardian = typeof a["guardian"] === "string" ? a["guardian"] : undefined;
    this.registerOwner({ did, main: sender, ...(guardian === undefined ? {} : { guardian }) });
    return { events: [this.#event("owner_registered", { did, owner: sender, guardian: guardian ?? null })] };
  }

  /** What `caps`, `expiry`, `label` and `services` may not be, in the book's order and words; `null` when they are fine. */
  #agentTerms(a: Record<string, unknown>): TabError | null {
    const expiry = a["expiry"];
    if (typeof expiry === "number" && expiry <= this.time) return contractRefusal(`expiry ${expiry} must be after the block time ${this.time}`);
    const caps = a["caps"] as readonly { denom: string }[] | null | undefined;
    if (caps !== null && caps !== undefined && new Set(caps.map((cap) => cap.denom)).size !== caps.length) return contractRefusal("a denom appears twice in the caps");
    const label = a["label"];
    if (typeof label === "string" && (toUtf8(label).length > LABEL_MAX_BYTES || /\p{Cc}/u.test(label))) return contractRefusal(`invalid label: at most ${LABEL_MAX_BYTES} bytes of text without control characters`);
    const services = a["services"] as readonly string[] | null | undefined;
    if (services !== null && services !== undefined) {
      // Before 0.6.0 the book's parser refuses a field it does not know.
      if (!this.#v060) return contractRefusal("Error parsing into type tab_types::book::ExecuteMsg: unknown field `services`");
      if (services.length === 0 || services.length > MAX_COUNTERPARTIES || new Set(services).size !== services.length) {
        return contractRefusal(`an agent's services are 1 to ${MAX_COUNTERPARTIES} distinct service ids, or ["*"] for any`);
      }
    }
    return null;
  }

  #capsText = (agent: FakeAgent): string => [...agent.caps].map(([denom, cap]) => `${denom}:${cap.max}`).join(",");

  /** `tab_agent_services`, when the message named them. */
  #servicesEvent(agent: FakeAgent, services: unknown): RawEvent[] {
    return Array.isArray(services) ? [this.#event("agent_services", { did: agent.did, agent: agent.address, services: agent.services?.join(",") ?? "*" })] : [];
  }

  #addAgent(sender: string, a: Record<string, unknown>): ExecuteAnswer {
    const found = this.#senderOwner(sender);
    if ("refused" in found) return found;
    const { did } = found.owner;
    const wrong = this.#notEligible(sender);
    if (wrong !== null) return { refused: wrong };
    const address = String(a["agent"]);
    const pubkey = fromBase64(String(a["pubkey"]));
    const derived = agentAddressFromPubkey(pubkey);
    if (!derived.ok) return { refused: contractRefusal(`invalid public key: ${derived.error.message}`) };
    if (derived.value !== address) return { refused: contractRefusal(`the public key belongs to ${derived.value}, not ${address}`) };
    const consent = verifyAddAgentConsent({ chainId: this.config.network.chainId, book: this.book, ownerDid: did }, pubkey, fromBase64(String(a["signature"])));
    if (!consent.ok || !consent.value) return { refused: contractRefusal("the agent key did not sign its consent to be added for this person") };
    // Once an agent, always taken: a revoked one too.
    if (this.agents.has(address)) return { refused: contractRefusal(`${address} is already an agent`) };
    if ([...this.owners.values()].some((owner) => owner.main === address)) return { refused: contractRefusal(`${address} is already an owner or an agent and cannot take another role`) };
    const terms = this.#agentTerms(a);
    if (terms !== null) return { refused: terms };
    if ([...this.agents.values()].filter((agent) => agent.did === did && !agent.revoked).length >= MAX_LIVE_AGENTS) {
      return { refused: contractRefusal(`at most ${MAX_LIVE_AGENTS} unrevoked agents per person: revoke one first`) };
    }
    const services = a["services"] as readonly string[] | null | undefined;
    this.addAgent({
      did,
      pubkey,
      label: String(a["label"]),
      caps: Object.fromEntries((a["caps"] as { denom: string; max_spend: string }[]).map((cap) => [cap.denom, BigInt(cap.max_spend)])),
      expiry: Number(a["expiry"]),
      ...(services === null || services === undefined || services[0] === "*" ? {} : { services }),
    });
    const agent = this.agents.get(address) as FakeAgent;
    return { events: [this.#event("agent_added", { did, agent: address, label: agent.label, expiry: agent.expiry, caps: this.#capsText(agent) }), ...this.#servicesEvent(agent, services)] };
  }

  #updateAgent(sender: string, a: Record<string, unknown>): ExecuteAnswer {
    const wrong = this.#notEligible(sender);
    const found = this.#senderOwner(sender);
    if ("refused" in found) return found;
    if (wrong !== null) return { refused: wrong };
    const owned = this.#ownedAgent(sender, String(a["agent"]));
    if ("refused" in owned) return owned;
    const terms = this.#agentTerms(a);
    if (terms !== null) return { refused: terms };
    const { agent } = owned;
    const caps = a["caps"] as { denom: string; max_spend: string }[] | null | undefined;
    // What was spent stays: only the cap moves.
    if (caps !== null && caps !== undefined) agent.caps = new Map(caps.map((cap) => [cap.denom, { max: BigInt(cap.max_spend), spent: agent.caps.get(cap.denom)?.spent ?? 0n }]));
    if (typeof a["expiry"] === "number") agent.expiry = a["expiry"];
    if (typeof a["label"] === "string") agent.label = a["label"];
    const services = a["services"] as readonly string[] | null | undefined;
    if (services !== null && services !== undefined) {
      if (services[0] === "*") delete agent.services;
      else agent.services = [...services];
    }
    return { events: [this.#event("agent_updated", { did: agent.did, agent: agent.address, label: agent.label, expiry: agent.expiry, caps: this.#capsText(agent) }), ...this.#servicesEvent(agent, services)] };
  }

  #authorise(sender: string, a: Record<string, unknown>): ExecuteAnswer {
    const agent = this.agents.get(sender);
    if (agent === undefined) return { refused: contractRefusal(`${sender} is not an agent`) };
    if (agent.revoked) return { refused: contractRefusal(`agent ${sender} is revoked`) };
    if (agent.expiry <= this.time) return { refused: contractRefusal(`agent ${sender} has expired`) };
    const owner = this.owners.get(agent.did);
    if (owner?.frozen === true) return { refused: contractRefusal("the owner is frozen") };
    const wrong = owner === undefined ? null : this.#notEligible(owner.main);
    if (wrong !== null) return { refused: wrong };
    const serviceId = String(a["service_id"]);
    const denom = String(a["denom"]);
    if (agent.services !== undefined && !agent.services.includes(serviceId)) return { refused: contractRefusal(`this agent may not authorise ${serviceId}: its owner listed the services it may`) };
    const max = BigInt(String(a["max"]));
    const expiry = Number(a["expiry"]);
    if (expiry <= this.time) return { refused: contractRefusal(`expiry ${expiry} must be after the block time ${this.time}`) };
    const service = this.services.get(serviceId);
    if (service === undefined) return { refused: contractRefusal(`no service ${serviceId}`) };
    if (!service.collections.has(denom)) return { refused: contractRefusal(`service ${serviceId} does not accept ${denom}`) };
    if (service.paused === true) return { refused: contractRefusal(`service ${serviceId} is paused`) };
    const known = this.counterparties.get(`${agent.did} ${denom}`) ?? new Set<string>();
    if (!known.has(serviceId) && known.size >= MAX_COUNTERPARTIES) return { refused: contractRefusal(`at most ${MAX_COUNTERPARTIES} counterparties per person and denom`) };
    this.counterparties.set(`${agent.did} ${denom}`, known.add(serviceId));
    this.authorise(sender, serviceId, denom, max, expiry);
    return { events: [this.#event("authorised", { did: agent.did, agent: sender, service_id: serviceId, denom, max, expiry })] };
  }

  /** The guard of `settle_own` and `settle_batch_own`: every DID must be the one `sender` registered as its owner. */
  #ownTabsOnly(sender: string, items: readonly Record<string, unknown>[]): ExecuteAnswer | null {
    const own = [...this.owners.entries()].find(([, owner]) => owner.main === sender)?.[0];
    if (own === undefined) return { refused: contractRefusal(`${sender} is not a registered owner`) };
    const other = items.find((item) => String(item["did"]) !== own);
    if (other === undefined) return null;
    return { refused: contractRefusal(`${String(other["did"])} is not the sender's own ME ID: settle_own and settle_batch_own pay only the sender's own tabs`) };
  }

  #settle(sender: string, a: Record<string, unknown>, coins: readonly { denom: string; amount: bigint }[]): ExecuteAnswer {
    const did = String(a["did"]);
    const serviceId = String(a["service_id"]);
    const denom = String(a["denom"]);
    const through = Number(a["through_seq"]);
    const tab = this.tabs.get(`${did} ${serviceId} ${denom}`);
    const service = this.services.get(serviceId);
    if (tab === undefined || service === undefined) return { refused: contractRefusal("tab not found") };
    if (through > tab.lastSeq || through <= tab.settledSeq) return { refused: contractRefusal("through_seq is out of range") };
    const coin = coins.length === 1 && coins[0]!.denom === denom ? coins[0]! : undefined;
    const due = this.#due(tab, through);
    // Exactly the due, as tab-book takes it.
    const paid = coin?.amount ?? 0n;
    if ((coin === undefined && coins.length > 0) || paid !== due.due) {
      return { refused: contractRefusal(`funds in ${denom}: expected ${due.due}, got ${paid}`) };
    }
    const fee = (due.due * PROTOCOL_FEE_BPS) / 10_000n;
    const collection = service.collections.get(denom) ?? service.owner;
    this.balances.set(`${collection} ${denom}`, this.balance(collection, denom) + due.due - fee);
    this.balances.set(`${this.treasury} ${denom}`, this.balance(this.treasury, denom) + fee);
    const oldest = due.range[0];
    const onTime = oldest === undefined || oldest.settleBy >= this.time;
    const fromSeq = tab.settledSeq + 1;
    tab.settledSeq = through;
    if (tab.delinquentSeq !== null && through >= tab.delinquentSeq) tab.delinquentSeq = null;
    const historyKey = `${did} ${denom}`;
    const records = this.history.get(historyKey) ?? [];
    records.push({ serviceId, denom, amount: due.due, settledAt: this.time, firstDeliveryAt: oldest?.at ?? this.time, onTime });
    this.history.set(historyKey, records);
    return {
      events: [
        this.#event("settled", {
          did,
          service_id: serviceId,
          denom,
          from_seq: fromSeq,
          through_seq: through,
          due: due.due,
          to_service: due.due - fee,
          fee,
          to_vault: 0n,
          to_prepaid: 0n,
          on_time: onTime,
          payer: sender,
        }),
      ],
    };
  }

  #recordDeliveries(sender: string, items: readonly Record<string, unknown>[]): ExecuteAnswer {
    if (items.length === 0 || items.length > 50) return { refused: contractRefusal("record_deliveries takes 1 to 50 items") };
    for (const item of items) {
      const service = this.services.get(String(item["service_id"]));
      if (service !== undefined && service.operator !== sender) return { refused: contractRefusal(`unauthorized: ${sender} is not the operator of ${service.serviceId}`) };
    }
    // Before 0.6.0 the book's parser refuses a field it does not know.
    if (!this.#v060 && items.some((item) => "request_hash" in item)) {
      return { refused: contractRefusal("Error parsing into type tab_types::book::ExecuteMsg: unknown field `request_hash`") };
    }
    // ME ID reads happen before anything is written; before 0.6.0 a failed
    // read aborts the whole message, from 0.6.0 it refuses that person's items.
    const people = new Map<string, PersonRead | "unreadable">();
    for (const item of items) {
      const agent = this.agents.get(String(item["agent"]));
      const owner = agent === undefined ? undefined : this.owners.get(agent.did);
      if (owner === undefined || people.has(owner.main)) continue;
      const read = this.#meIdOf(owner.main);
      if (!read.ok && !this.#v060) return { refused: read.error };
      people.set(owner.main, read.ok ? read.value : "unreadable");
    }
    const events: RawEvent[] = [];
    items.forEach((item, index) => {
      const code = this.#recordOne(item, index, people, events);
      if (code !== 0) {
        events.push(
          this.#event("delivery_rejected", {
            index,
            code,
            reason: rejectReason(code),
            agent: String(item["agent"] ?? ""),
            service_id: String(item["service_id"] ?? ""),
          }),
        );
      }
    });
    return { events };
  }

  /** Applies one item, or answers its reject code. */
  #recordOne(item: Record<string, unknown>, index: number, people: Map<string, PersonRead | "unreadable">, events: RawEvent[]): number {
    const agentAddress = String(item["agent"] ?? "");
    const serviceId = String(item["service_id"] ?? "");
    const denom = String(item["denom"] ?? "");
    const tool = String(item["tool"] ?? "");
    const units = Number(item["units"] ?? 0);
    const unitPrice = BigInt(String(item["expected_unit_price"] ?? "0"));
    const issuedAt = Number(item["issued_at"] ?? 0);
    const nonce = Number(item["nonce"] ?? 0);

    const agent = this.agents.get(agentAddress);
    if (agent === undefined) return 1;
    // From 0.6.0 a claim signed before the stop is still taken while it is fresh.
    const before = (at: number | null): boolean => this.#v060 && at !== null && issuedAt < at;
    if (agent.revoked && !before(agent.revokedAt)) return 2;
    if (agent.expiry <= this.time) return 3;
    const owner = this.owners.get(agent.did);
    if (owner === undefined || (owner.frozen && !before(owner.frozenAt))) return 4;
    const meId = people.get(owner.main) ?? null;
    if (meId === "unreadable") return 24;
    if (meId === null) return 5;
    if (!meId.active || meId.kycLevel === 0) return 6;
    if (this.#delinquent(agent.did)) return 7;
    const service = this.services.get(serviceId);
    if (service === undefined) return 8;
    const price = this.prices.get(`${serviceId} ${tool} ${denom}`);
    if (price === undefined) return 9;
    if (price !== unitPrice) return 10;
    if (issuedAt + Number(CLAIM_MAX_AGE_SECS) < this.time) return 11;
    if (issuedAt > this.time + Number(CLAIM_MAX_FUTURE_SECS)) return 12;
    const nonceKey = `${agentAddress} ${serviceId}`;
    if (nonce <= (this.nonces.get(nonceKey) ?? 0)) return 13;
    let pubkey = agent.pubkey;
    const delegate = item["delegate_pubkey"];
    if (typeof delegate === "string" && delegate !== "") {
      const expiry = this.delegates.get(agentAddress)?.get(delegate);
      if (expiry === undefined || expiry <= this.time) return 14;
      pubkey = fromBase64(delegate);
    }
    const bound = item["request_hash"];
    let requestHash: Uint8Array | undefined;
    if (typeof bound === "string") {
      if (!/^[0-9a-f]{64}$/.test(bound)) return 15;
      requestHash = fromHex(bound);
    }
    const claim = {
      chainId: this.config.network.chainId,
      book: this.book,
      serviceId,
      agent: agentAddress,
      denom,
      tool,
      units: BigInt(units),
      unitPrice,
      issuedAt: BigInt(issuedAt),
      nonce: BigInt(nonce),
      ...(requestHash === undefined ? {} : { requestHash }),
    };
    let signature: Uint8Array;
    try {
      signature = fromBase64(String(item["signature"] ?? ""));
    } catch {
      return 15;
    }
    const verified = signature.length === 64 ? verifyClaim(claim, pubkey, signature) : ok(false);
    if (!verified.ok || !verified.value) return 15;
    const amount = BigInt(units) * unitPrice;
    const cap = agent.caps.get(denom);
    if (cap === undefined || cap.spent + amount > cap.max) return 16;
    const auth = this.auths.get(`${agentAddress} ${serviceId} ${denom}`);
    if (auth === undefined || (this.#v060 && agent.services !== undefined && !agent.services.includes(serviceId))) return 17;
    if (auth.expiry <= this.time) return 18;
    if (auth.spent + amount > auth.max) return 19;
    const tab = this.#tab(agent.did, serviceId, denom);
    const fromPrepaid = tab.prepaid < amount ? tab.prepaid : amount;
    const shortfall = amount - fromPrepaid;
    if (shortfall > 0n && shortfall > this.#headroom(agent.did, denom).headroom) return 20;
    if (units === 0) return 21;
    if (!service.collections.has(denom)) return 22;
    if (service.paused === true) return 23;

    tab.prepaid -= fromPrepaid;
    tab.lastSeq += 1;
    tab.firstDeliveryAt ??= this.time;
    const claimHash = claimHashHex(claim);
    const delivery: FakeDelivery = {
      seq: tab.lastSeq,
      agent: agentAddress,
      tool,
      units,
      unitPrice,
      amount,
      fromPrepaid,
      at: this.time,
      claimHash: claimHash.ok ? claimHash.value : "none",
      requestHash: requestHash === undefined ? null : toHex(requestHash),
      state: "open",
      settleBy: this.time + service.settlementWindowSecs,
      disputeBy: this.time + service.disputeWindowSecs,
    };
    tab.deliveries.push(delivery);
    cap.spent += amount;
    auth.spent += amount;
    this.nonces.set(nonceKey, nonce);
    events.push(
      this.#event("delivery_recorded", {
        index,
        did: agent.did,
        agent: agentAddress,
        service_id: serviceId,
        denom,
        seq: delivery.seq,
        tool,
        units,
        unit_price: unitPrice,
        amount,
        from_prepaid: fromPrepaid,
        nonce,
        claim_hash: delivery.claimHash,
      }),
    );
    if (requestHash !== undefined) {
      events.push(this.#event("delivery_request", { did: agent.did, service_id: serviceId, denom, seq: delivery.seq, request_hash: toHex(requestHash) }));
    }
    return 0;
  }
}

/** A `MeSigningClient`-shaped client for one address on a {@link FakeMeChain}. */
export class FakeSigningClient {
  readonly chain: FakeMeChain;
  readonly address: string;
  readonly feeGranter: string | undefined;

  constructor(chain: FakeMeChain, address: string, feeGranter?: string) {
    this.chain = chain;
    this.address = address;
    this.feeGranter = feeGranter;
  }

  async executeContract(contract: string, msg: unknown, funds: readonly CoinInput[] = [], options: SendOptions = {}): Promise<Result<TxOutcome>> {
    const granter = options.feeGranter === null ? undefined : (options.feeGranter ?? this.feeGranter);
    const elsewhere = this.#notAtSequence(options);
    if (elsewhere !== undefined) return elsewhere;
    const tx = this.chain.execute(this.address, contract, msg, funds, granter);
    if (!tx.ok) return tx;
    await options.onHash?.(tx.value.hash, this.#sequence() - 1);
    const feeDenom = this.chain.config.network.feeDenom;
    return ok({
      ...tx.value,
      code: 0,
      signer: this.address,
      fee: {
        gasLimit: 300_000n,
        amount: FEE_FLOOR,
        denom: feeDenom,
        ...(granter === undefined ? {} : { granter }),
        std: { amount: [{ denom: feeDenom, amount: FEE_FLOOR.toString() }], gas: "300000", ...(granter === undefined ? {} : { granter }) },
      },
    });
  }

  get registry(): Registry {
    return meRegistry();
  }

  #sequence(): number {
    return this.chain.accounts.get(this.address)?.sequence ?? 0;
  }

  /** The refusal `MeSigningClient` gives when `atSequence` is not the account's sequence. */
  #notAtSequence(options: SendOptions): Result<never> | undefined {
    if (options.atSequence === undefined || options.atSequence === this.#sequence()) return undefined;
    return err(
      chainTabError("CHAIN", CHAIN_ERROR.sequenceMismatch, `nothing was sent: ${this.address} is at sequence ${this.#sequence()}, not ${options.atSequence}`, {
        details: { stage: "sign", expected: options.atSequence, sequence: this.#sequence() },
      }),
    );
  }

  /**
   * One message, as `MeSigningClient.send` takes it: a contract call, or the
   * three authz messages of delegated settlement (`MsgGrant` of a contract
   * execution authorization, `MsgRevoke`, `MsgExec` of one contract call). A
   * fee allowance may be taken back and given again in one transaction.
   */
  async send(messages: readonly EncodeObject[], options: SendOptions = {}): Promise<Result<TxOutcome>> {
    if (messages.length === 2 && messages[0]?.typeUrl === "/cosmos.feegrant.v1beta1.MsgRevokeAllowance" && messages[1]?.typeUrl === "/cosmos.feegrant.v1beta1.MsgGrantAllowance") {
      this.chain.feeGrants.delete(`${this.address} ${(messages[0].value as MsgRevokeAllowance).grantee}`);
      return this.send([messages[1]], options);
    }
    if (messages.length !== 1) return err(chainTabError("VALIDATION", CHAIN_ERROR.invalidInput, "the fake sends one message per transaction"));
    const elsewhere = this.#notAtSequence(options);
    if (elsewhere !== undefined) return elsewhere;
    const [message] = messages as [EncodeObject];
    const value = message.value as Record<string, unknown>;
    let tx: Result<ChainTx>;
    switch (message.typeUrl) {
      case "/cosmwasm.wasm.v1.MsgExecuteContract": {
        const inner = value as unknown as MsgExecuteContract;
        if (inner.sender !== this.address) return err(chainTabError("VALIDATION", CHAIN_ERROR.invalidInput, "the sender is not this client's address"));
        return this.executeContract(inner.contract, JSON.parse(fromUtf8(inner.msg)), inner.funds, options);
      }
      case "/cosmos.authz.v1beta1.MsgExec": {
        const exec = value as unknown as MsgExec;
        const any = exec.msgs[0];
        if (exec.grantee !== this.address || exec.msgs.length !== 1 || any?.typeUrl !== "/cosmwasm.wasm.v1.MsgExecuteContract") {
          return err(chainTabError("VALIDATION", CHAIN_ERROR.invalidInput, "the fake runs MsgExec of one contract call from this client's address"));
        }
        const inner = MsgExecuteContract.decode(any.value);
        tx = this.chain.execAs(this.address, inner.sender, inner.contract, JSON.parse(fromUtf8(inner.msg)), inner.funds);
        break;
      }
      case "/cosmos.authz.v1beta1.MsgGrant": {
        const grant = value as unknown as MsgGrant;
        const authorization = ContractExecutionAuthorization.decode(grant.grant?.authorization?.value ?? new Uint8Array());
        const entry = authorization.grants[0];
        if (entry?.limit === undefined || entry.filter === undefined) return err(chainTabError("VALIDATION", CHAIN_ERROR.invalidInput, "the fake grants contract executions only"));
        const limit =
          entry.limit.typeUrl === "/cosmwasm.wasm.v1.CombinedLimit" ? CombinedLimit.decode(entry.limit.value) : { ...MaxFundsLimit.decode(entry.limit.value), callsRemaining: undefined };
        const keys = AcceptedMessageKeysFilter.decode(entry.filter.value).keys;
        tx = this.chain.plainTx(this.address, `grant ${grant.grantee}`);
        if (tx.ok) {
          this.chain.grantSettlement(this.address, grant.grantee, {
            contract: entry.contract,
            amounts: Object.fromEntries(limit.amounts.map((coin) => [coin.denom, BigInt(coin.amount)])),
            ...(limit.callsRemaining === undefined ? {} : { callsRemaining: limit.callsRemaining }),
            keys,
            expiration: grant.grant?.expiration === undefined ? null : Number(grant.grant.expiration.seconds),
          });
        }
        break;
      }
      case "/cosmos.authz.v1beta1.MsgRevoke": {
        const revoke = value as unknown as MsgRevoke;
        if (!this.chain.authzGrants.delete(`${this.address} ${revoke.grantee}`)) {
          return err(chainTabError("CHAIN", CHAIN_ERROR.authzNotFound, "the transaction failed in a block: authorization not found", { details: { stage: "deliver", codespace: "authz" } }));
        }
        tx = this.chain.plainTx(this.address, `revoke ${revoke.grantee}`);
        break;
      }
      case "/cosmos.feegrant.v1beta1.MsgGrantAllowance": {
        const { grantee, allowance } = value as unknown as MsgGrantAllowance;
        if (this.chain.feeGrants.has(`${this.address} ${grantee}`)) {
          return err(chainTabError("CHAIN", CHAIN_ERROR.txRefused, "the transaction failed in a block: fee allowance already exists", { details: { stage: "deliver", codespace: "sdk" } }));
        }
        const basic = BasicAllowance.decode(AllowedMsgAllowance.decode(allowance?.value ?? new Uint8Array()).allowance?.value ?? new Uint8Array());
        tx = this.chain.plainTx(this.address, `grant fees ${grantee}`);
        if (tx.ok) this.chain.grantFees(this.address, grantee, BigInt(basic.spendLimit[0]?.amount ?? "0"), basic.expiration === undefined ? Number.MAX_SAFE_INTEGER : Number(basic.expiration.seconds));
        break;
      }
      case "/cosmos.feegrant.v1beta1.MsgRevokeAllowance": {
        this.chain.feeGrants.delete(`${this.address} ${(value as unknown as MsgRevokeAllowance).grantee}`);
        tx = this.chain.plainTx(this.address, "revoke fees");
        break;
      }
      default:
        return err(chainTabError("VALIDATION", CHAIN_ERROR.invalidInput, `the fake does not send ${message.typeUrl}`));
    }
    if (!tx.ok) return tx;
    await options.onHash?.(tx.value.hash, this.#sequence() - 1);
    const feeDenom = this.chain.config.network.feeDenom;
    return ok({
      ...tx.value,
      code: 0,
      signer: this.address,
      fee: { gasLimit: 300_000n, amount: FEE_FLOOR, denom: feeDenom, std: { amount: [{ denom: feeDenom, amount: FEE_FLOOR.toString() }], gas: "300000" } },
    });
  }

  async queryContractSmart(contract: string, query: unknown): Promise<unknown> {
    const answer = await this.chain.smartQuery(contract, query);
    if (!answer.ok) throw new Error(answer.error.message);
    return answer.value;
  }
}

/** A deterministic 32-byte `me1` contract address for the fake's contracts. */
function contractAddress(seed: number): string {
  const bytes = Uint8Array.from({ length: 32 }, (_, index) => (seed * 53 + index * 11 + 7) & 0xff);
  return toBech32("me", bytes);
}
