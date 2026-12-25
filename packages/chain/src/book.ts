/**
 * The tab-book calls the SDK seams and the services make, typed by the
 * generated contract types and returning `Result`s.
 *
 * Reads go through the generated query client's shapes; writes go through the
 * signing client's pipeline, and their outcome is read from the book's own
 * events (filtered to this book's address), never from another contract's.
 *
 * `u64` fields travel as JSON numbers, so every id, sequence, unit count and
 * nonce sent from here is checked to be at most 2^53 - 1.
 */

import { toBase64, toHex } from "@cosmjs/encoding";
import { isMeAddress, ok, type Result, type TabError } from "@tabai/shared";

import type { MeChainClient } from "./client.js";
import { CHAIN_ERROR, chainFail, invalidInput } from "./errors.js";
import {
  deliveryRecorded,
  deliveryRejected,
  eventsNamed,
  prepaid,
  readTabEvents,
  settled,
  type DeliveryRecorded,
  type DeliveryRejected,
  type Prepaid,
  type Settled,
} from "./events.js";
import type {
  AgentInfo,
  AgentResponse,
  ConfigResponse,
  DelegatesResponse,
  Delivery,
  DueResponse,
  ExecuteMsg,
  HeadroomResponse,
  NonceResponse,
  QueryMsg,
  TabInfo,
  TabResponse,
} from "./generated/TabBookContract.types.js";
import type { MeSigningClient, SendOptions, TxOutcome } from "./tx/signing-client.js";
import { execContractAs } from "./authz.js";
import { readBookCapabilities, type BookCapabilities } from "./version.js";

/**
 * Options for `settle` and `settle_batch`. With `onBehalfOf`, the signing
 * client is a delegate: it sends `MsgExec` under the settlement grant
 * `onBehalfOf` gave it, so the book sees `onBehalfOf` as the payer and the
 * coins leave that address; the delegate pays only the network fee. A
 * delegate always sends `settle_own` (`settle_batch_own`), the only messages
 * a settlement grant lets through, which tab-book refuses for any tab that is
 * not the payer's own. `own` sends them without a delegate.
 */
export interface SettleOptions extends SendOptions {
  readonly onBehalfOf?: string;
  readonly own?: boolean;
}

const SAFE = BigInt(Number.MAX_SAFE_INTEGER);

/**
 * The texts the contracts' queries answer for a record that does not exist:
 * tab-book's (`queries.rs`, reported as `Generic error: ...`), tab-registry's
 * `unknown service ...`, and cosmwasm-std's own `... not found`.
 */
const NOT_FOUND = [
  /^unknown service \S+$/,
  /not found/i,
  /\bis not an agent$/,
  /\bis not a registered owner$/,
  /\bno owner is registered for DID \S+$/,
  /\bno tab for \S+ with \S+ in \S+$/,
  /\bno dispute on delivery \d+$/,
];

/**
 * Whether a query failure is the book or the registry saying "no such record": the contract ran
 * and refused with one of its own not-found texts. Anything else (a wrong
 * address, a node failure, another refusal) stays an error, so it is never
 * read as "none".
 */
export function isNotFound(error: TabError): boolean {
  const message = error.details?.["contractMessage"];
  if (error.code !== CHAIN_ERROR.contractError || typeof message !== "string") return false;
  const text = message.trim();
  return NOT_FOUND.some((pattern) => pattern.test(text));
}

/** A `u64` for a JSON message: refused above 2^53 - 1, where JSON numbers stop being exact. */
export function jsonU64(value: bigint | number, label: string): Result<number> {
  const big = typeof value === "bigint" ? value : Number.isSafeInteger(value) ? BigInt(value) : -1n;
  if (big < 0n || big > SAFE) return invalidInput(`${label} must be a whole number from 0 to 2^53 - 1`);
  return ok(Number(big));
}

type Payable = Pick<Delivery, "state" | "settled" | "amount" | "from_prepaid" | "settle_by">;
/** What of one delivery is still to be paid, in base units. */
const unpaid = (one: Payable): bigint => (one.state === "open" && !one.settled ? BigInt(one.amount) - BigInt(one.from_prepaid) : 0n);

/** What of these deliveries is still to be paid, in base units. */
export const toSettle = (deliveries: readonly Payable[]): bigint => deliveries.reduce((sum, one) => sum + unpaid(one), 0n);

/** When the first of these deliveries that is still to be paid has to be settled by, in Unix seconds; undefined when none is. */
export function settleBy(deliveries: readonly Payable[]): number | undefined {
  return deliveries.filter((one) => unpaid(one) > 0n).reduce<number | undefined>((first, { settle_by }) => (first === undefined || settle_by < first ? settle_by : first), undefined);
}

/** One item of `record_deliveries`, in the SDK's types. */
export interface DeliveryInput {
  readonly agent: string;
  readonly serviceId: string;
  readonly denom: string;
  readonly tool: string;
  readonly units: bigint | number;
  readonly expectedUnitPrice: bigint;
  readonly issuedAt: bigint | number;
  readonly nonce: bigint | number;
  /** 33 bytes, when a delegate signed. */
  readonly delegatePubkey?: Uint8Array;
  /** 64 bytes. */
  readonly signature: Uint8Array;
  /**
   * 32 bytes, when the agent bound the claim to its request (tab-book 0.6.0
   * on). Left out of the message when absent: a book before 0.6.0 refuses
   * the field, so send it only when `bookCapabilities(...).requestHashes`.
   */
  readonly requestHash?: Uint8Array;
}

/** What one `record_deliveries` transaction did. */
export interface RecordOutcome {
  readonly tx: TxOutcome;
  readonly recorded: readonly DeliveryRecorded[];
  readonly rejected: readonly DeliveryRejected[];
}

/** What one `settle` or `settle_batch` transaction did. */
export interface SettleOutcome {
  readonly tx: TxOutcome;
  readonly settlements: readonly Settled[];
}

/** What one `prepay` transaction did. */
export interface PrepayOutcome {
  readonly tx: TxOutcome;
  readonly prepaid: Prepaid;
}

/** The tab-book at one address. */
export class TabBook {
  readonly chain: MeChainClient;
  readonly address: string;

  constructor(chain: MeChainClient, address: string) {
    this.chain = chain;
    this.address = address;
  }

  /** A book at `address`, checked. */
  static at(chain: MeChainClient, address: string): Result<TabBook> {
    if (!isMeAddress(address)) return invalidInput(`${address} is not a me1 contract address`);
    return ok(new TabBook(chain, address));
  }

  #query<T>(msg: QueryMsg): Promise<Result<T>> {
    return this.chain.smartQuery<T>(this.address, msg);
  }

  config(): Promise<Result<ConfigResponse>> {
    return this.#query({ config: {} });
  }

  /** The agent at `agent`, or `null` when the book answers that there is none. */
  async agent(agent: string): Promise<Result<AgentInfo | null>> {
    if (!isMeAddress(agent)) return invalidInput(`${agent} is not a me1 address`);
    const answer = await this.#query<AgentResponse>({ agent: { agent } });
    if (!answer.ok) return isNotFound(answer.error) ? ok(null) : answer;
    return ok(answer.value.agent);
  }

  /** One tab, or `null` when the book answers that there is none. */
  async tab(did: string, serviceId: string, denom: string): Promise<Result<TabInfo | null>> {
    const answer = await this.#query<TabResponse>({ tab: { did, service_id: serviceId, denom } });
    if (!answer.ok) return isNotFound(answer.error) ? ok(null) : answer;
    return ok(answer.value.tab);
  }

  async due(did: string, serviceId: string, denom: string, throughSeq: bigint | number): Promise<Result<DueResponse>> {
    const through = jsonU64(throughSeq, "throughSeq");
    if (!through.ok) return through;
    return this.#query({ due: { did, service_id: serviceId, denom, through_seq: through.value } });
  }

  headroom(did: string, denom: string): Promise<Result<HeadroomResponse>> {
    return this.#query({ headroom: { did, denom } });
  }

  /** The live delegate keys of an agent. */
  delegates(agent: string): Promise<Result<DelegatesResponse>> {
    return this.#query({ delegates: { agent } });
  }

  /** What this book does at its cw2 version (see `bookCapabilities`). */
  capabilities(): Promise<Result<BookCapabilities>> {
    return readBookCapabilities(this.chain, this.address);
  }

  /** The last nonce `agent` used with `serviceId`, 0 if none. */
  async nonce(agent: string, serviceId: string): Promise<Result<bigint>> {
    const answer = await this.#query<NonceResponse>({ nonce: { agent, service_id: serviceId } });
    return answer.ok ? ok(BigInt(answer.value.nonce)) : answer;
  }

  async #execute(signing: MeSigningClient, msg: ExecuteMsg, funds: readonly { denom: string; amount: bigint }[], options: SettleOptions) {
    const { onBehalfOf, ...send } = options;
    if (onBehalfOf === undefined) return signing.executeContract(this.address, msg, funds, send);
    const exec = execContractAs(signing.registry, signing.address, onBehalfOf, this.address, msg, funds);
    if (!exec.ok) return exec;
    return signing.send([exec.value], send);
  }

  #events(tx: TxOutcome) {
    return readTabEvents(tx.events, [this.address]).events;
  }

  /** Sends `record_deliveries` (the operator's key) and reads which items were recorded and which rejected. */
  async recordDeliveries(signing: MeSigningClient, items: readonly DeliveryInput[], options: SendOptions = {}): Promise<Result<RecordOutcome>> {
    if (items.length === 0 || items.length > 50) return invalidInput("record_deliveries takes 1 to 50 items");
    const wire = [];
    for (const [index, item] of items.entries()) {
      const units = jsonU64(item.units, `items[${index}].units`);
      if (!units.ok) return units;
      const issuedAt = jsonU64(item.issuedAt, `items[${index}].issuedAt`);
      if (!issuedAt.ok) return issuedAt;
      const nonce = jsonU64(item.nonce, `items[${index}].nonce`);
      if (!nonce.ok) return nonce;
      if (item.signature.length !== 64) return invalidInput(`items[${index}].signature must be 64 bytes`);
      if (item.delegatePubkey !== undefined && item.delegatePubkey.length !== 33) {
        return invalidInput(`items[${index}].delegatePubkey must be 33 bytes`);
      }
      if (item.requestHash !== undefined && item.requestHash.length !== 32) {
        return invalidInput(`items[${index}].requestHash must be 32 bytes`);
      }
      wire.push({
        agent: item.agent,
        service_id: item.serviceId,
        denom: item.denom,
        tool: item.tool,
        units: units.value,
        expected_unit_price: item.expectedUnitPrice.toString(10),
        issued_at: issuedAt.value,
        nonce: nonce.value,
        delegate_pubkey: item.delegatePubkey === undefined ? null : toBase64(item.delegatePubkey),
        signature: toBase64(item.signature),
        ...(item.requestHash === undefined ? {} : { request_hash: toHex(item.requestHash) }),
      });
    }
    const tx = await this.#execute(signing, { record_deliveries: { items: wire } }, [], options);
    if (!tx.ok) return tx;
    const events = this.#events(tx.value);
    try {
      return ok({
        tx: tx.value,
        recorded: eventsNamed(events, "delivery_recorded").map(deliveryRecorded),
        rejected: eventsNamed(events, "delivery_rejected").map(deliveryRejected),
      });
    } catch (error) {
      return chainFail("CHAIN", CHAIN_ERROR.malformedResponse, `the book's delivery events could not be read: ${String(error)}`, {
        details: { txHash: tx.value.hash },
      });
    }
  }

  /**
   * Pays deliveries through `throughSeq` of one tab with `amount` of `denom`, which must be exactly the due amount (the book refuses any other).
   * With `options.onBehalfOf`, a delegate pays from that address under its settlement grant.
   */
  async settle(
    signing: MeSigningClient,
    tab: { readonly did: string; readonly serviceId: string; readonly denom: string; readonly throughSeq: bigint | number },
    amount: bigint,
    options: SettleOptions = {},
  ): Promise<Result<SettleOutcome>> {
    const through = jsonU64(tab.throughSeq, "throughSeq");
    if (!through.ok) return through;
    if (amount <= 0n) return invalidInput("a settlement amount must be above zero");
    const body = { did: tab.did, service_id: tab.serviceId, denom: tab.denom, through_seq: through.value };
    const tx = await this.#execute(
      signing,
      options.own === true || options.onBehalfOf !== undefined ? { settle_own: body } : { settle: body },
      [{ denom: tab.denom, amount }],
      options,
    );
    return tx.ok ? this.#settlements(tx.value) : tx;
  }

  /** `settle_batch` (`settle_batch_own` for a delegate or with `own`): one coin per denom, each exactly that denom's total due. */
  async settleBatch(
    signing: MeSigningClient,
    items: readonly { readonly did: string; readonly serviceId: string; readonly denom: string; readonly throughSeq: bigint | number }[],
    funds: readonly { readonly denom: string; readonly amount: bigint }[],
    options: SettleOptions = {},
  ): Promise<Result<SettleOutcome>> {
    if (items.length === 0 || items.length > 20) return invalidInput("settle_batch takes 1 to 20 items");
    const wire = [];
    for (const [index, item] of items.entries()) {
      const through = jsonU64(item.throughSeq, `items[${index}].throughSeq`);
      if (!through.ok) return through;
      wire.push({ did: item.did, service_id: item.serviceId, denom: item.denom, through_seq: through.value });
    }
    const msg = options.own === true || options.onBehalfOf !== undefined ? { settle_batch_own: { items: wire } } : { settle_batch: { items: wire } };
    const tx = await this.#execute(signing, msg, funds, options);
    return tx.ok ? this.#settlements(tx.value) : tx;
  }

  #settlements(tx: TxOutcome): Result<SettleOutcome> {
    try {
      return ok({ tx, settlements: eventsNamed(this.#events(tx), "settled").map(settled) });
    } catch (error) {
      return chainFail("CHAIN", CHAIN_ERROR.malformedResponse, `the book's settlement events could not be read: ${String(error)}`, {
        details: { txHash: tx.hash },
      });
    }
  }

  /** Pays one call outside credit: `prepay{service_id, ref}` with exactly one coin. */
  async prepay(
    signing: MeSigningClient,
    serviceId: string,
    ref: string,
    coin: { readonly denom: string; readonly amount: bigint },
    options: SendOptions = {},
  ): Promise<Result<PrepayOutcome>> {
    if (coin.amount <= 0n) return invalidInput("a prepay amount must be above zero");
    const tx = await this.#execute(signing, { prepay: { service_id: serviceId, ref } }, [coin], options);
    if (!tx.ok) return tx;
    let found: Prepaid | undefined;
    try {
      found = eventsNamed(this.#events(tx.value), "prepaid").map(prepaid).find((event) => event.ref === ref);
    } catch (error) {
      return chainFail("CHAIN", CHAIN_ERROR.malformedResponse, `the book's prepaid event could not be read: ${String(error)}`, {
        details: { txHash: tx.value.hash },
      });
    }
    if (found === undefined) {
      return chainFail("CHAIN", CHAIN_ERROR.malformedResponse, `transaction ${tx.value.hash} carries no tab_prepaid event for this ref`, {
        details: { txHash: tx.value.hash },
      });
    }
    return ok({ tx: tx.value, prepaid: found });
  }
}
