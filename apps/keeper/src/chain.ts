/**
 * The keeper's chain seams: what it reads (always the latest state, because a
 * decision to send must be judged against what the contract will see) and how
 * it sends (simulate first, one key, one transaction at a time).
 */

import {
  blockTimes,
  errorOfThrown,
  execContractAs,
  executeMessage,
  isNotFound,
  latestBlock,
  planDelegatedSettlement,
  queryContractExecutionGrants,
  restGet,
  TabBondContractQueryClient,
  TabBookContractQueryClient,
  TabRoundsContractQueryClient,
  TabVaultContractQueryClient,
  type BlockStamp,
  type ContractExecutionGrant,
  type DelegatedSettlePlan,
  type MeChainClient,
  type MeSigningClient,
  type TabBookContractTypes,
  type TabRoundsContractTypes,
  type TabVaultContractTypes,
} from "@tabai/chain/node";
import { ok, type Result, type TabError } from "@tabai/shared";

export interface TabRef {
  readonly did: string;
  readonly serviceId: string;
  readonly denom: string;
}

export interface KeeperChain {
  head(): Promise<Result<BlockStamp>>;
  blockTime(height: number): Promise<Result<number>>;
  tab(ref: TabRef): Promise<Result<TabBookContractTypes.TabInfo | null>>;
  deliveries(ref: TabRef, startAfter: number, limit: number): Promise<Result<readonly TabBookContractTypes.Delivery[]>>;
  dispute(ref: TabRef, seq: number): Promise<Result<TabBookContractTypes.DisputeInfo | null>>;
  round(roundId: number): Promise<Result<TabRoundsContractTypes.RoundInfo | null>>;
  /** Lines of the round's current split after `startAfter`, in index order. */
  lines(roundId: number, startAfter: number | undefined, limit: number): Promise<Result<readonly TabRoundsContractTypes.Line[]>>;
  /** A Merkle round's processed leaves (paid or skipped) after `startAfter`, in index order; an unlisted leaf is pending. */
  claims(roundId: number, startAfter: number | undefined, limit: number): Promise<Result<TabRoundsContractTypes.ClaimsResponse>>;
  /** One leaf's state in a Merkle round. */
  claimState(roundId: number, index: number): Promise<Result<TabRoundsContractTypes.LineState>>;
  creditLimit(did: string, denom: string): Promise<Result<TabBookContractTypes.CreditLimitResponse>>;
  /** The person's limit as `record_deliveries` sees it, and their open total in the denom. */
  headroom(did: string, denom: string): Promise<Result<TabBookContractTypes.HeadroomResponse>>;
  /** The upgrade plan the chain is waiting for, if any (`/cosmos/upgrade/v1beta1/current_plan`). */
  upgradePlan(): Promise<Result<{ readonly name: string; readonly height: number } | null>>;

  // Tab Vault (phase two).
  /** Money tab-book holds after failed vault hooks, oldest first (the first 100). */
  heldVaultHooks(): Promise<Result<readonly TabBookContractTypes.VaultHookInfo[]>>;
  vaultPool(vault: string): Promise<Result<TabVaultContractTypes.PoolResponse>>;
  vaultConfig(vault: string): Promise<Result<TabVaultContractTypes.ConfigResponse>>;
  vaultService(vault: string, serviceId: string): Promise<Result<TabVaultContractTypes.ServiceExposureResponse>>;
  vaultPositions(vault: string, startAfter: TabVaultContractTypes.PositionKey | undefined, limit: number): Promise<Result<readonly TabVaultContractTypes.PositionInfo[]>>;
  /** The bond's vault in force and the replaced vaults it still holds services to. */
  bondVaults(bond: string): Promise<Result<{ readonly vault: string | null; readonly retiring: readonly string[] }>>;
  /** The contract execution authorizations `grantee` holds (delegated settlement). */
  settlementGrants(grantee: string): Promise<Result<readonly ContractExecutionGrant[]>>;
  /** What `grantee` may settle now for `owner` in `denom` under its grant (`@tabai/chain`'s plan). */
  planDelegated(owner: string, grantee: string, denom: string, now: number): Promise<Result<DelegatedSettlePlan>>;
}

/** A message sent on another address's behalf under its grant: `MsgExec` with that address as sender and payer. */
export interface OnBehalf {
  readonly owner: string;
  readonly funds: readonly { readonly denom: string; readonly amount: string }[];
}

/** A transaction that landed. */
export interface Sent {
  readonly hash: string;
  readonly height: number;
  readonly gasUsed: string;
}

/** The send side. A failed `send` with code `TX_TIMEOUT` carries the hash in `details.txHash`. */
export interface TxPort {
  readonly address: string | null;
  simulate(contract: string, msg: unknown, on?: OnBehalf): Promise<Result<bigint>>;
  send(contract: string, msg: unknown, on?: OnBehalf): Promise<Result<Sent>>;
  /** The transaction by hash: `null` while it is not in a block; `code` 0 on success. */
  lookup(hash: string): Promise<Result<{ readonly height: number; readonly code: number } | null>>;
  /** The signer's account sequence on chain. */
  sequence(): Promise<Result<number>>;
}

/** tab-rounds' own "no such round" (`RoundNotFound`), which `isNotFound`'s book and registry texts do not cover. */
const ROUNDS_NOT_FOUND = /\bround \d+ does not exist$/;

/** Whether a failed query is a contract saying "no such record": the book's and registry's texts, or tab-rounds'. */
export const isNotFoundAnswer = (error: TabError): boolean =>
  isNotFound(error) || (error.code === "CONTRACT_ERROR" && ROUNDS_NOT_FOUND.test(String(error.details?.["contractMessage"] ?? "").trim()));

/** The contract's own "no such record" is `null`; any other refusal or failure stays an error, so it is never read as "nothing there". */
const orNull = <T>(answer: Result<T>): Result<T | null> => (!answer.ok && isNotFoundAnswer(answer.error) ? ok(null) : answer);

async function call<T>(read: () => Promise<T>): Promise<Result<T>> {
  try {
    return ok(await read());
  } catch (error) {
    return errorOfThrown(error);
  }
}

export class MeKeeperChain implements KeeperChain {
  readonly #client: MeChainClient;
  readonly #book: TabBookContractQueryClient;
  readonly #rounds: TabRoundsContractQueryClient | undefined;
  readonly #bookAddress: string;

  constructor(client: MeChainClient, book: string, rounds: string | undefined) {
    this.#client = client;
    this.#bookAddress = book;
    this.#book = new TabBookContractQueryClient(client, book);
    this.#rounds = rounds === undefined ? undefined : new TabRoundsContractQueryClient(client, rounds);
  }

  head(): Promise<Result<BlockStamp>> {
    return latestBlock(this.#client.comet);
  }

  async blockTime(height: number): Promise<Result<number>> {
    const times = await blockTimes(this.#client.comet, height, height);
    if (!times.ok) return times;
    const time = times.value.get(height);
    return time === undefined ? { ok: false, error: { category: "UPSTREAM", code: "HEIGHT_UNAVAILABLE", message: `no block ${height}`, retryable: true } } : ok(time);
  }

  async tab(ref: TabRef) {
    return orNull(await call(async () => (await this.#book.tab({ did: ref.did, serviceId: ref.serviceId, denom: ref.denom })).tab));
  }

  async deliveries(ref: TabRef, startAfter: number, limit: number) {
    return call(async () => (await this.#book.deliveries({ did: ref.did, serviceId: ref.serviceId, denom: ref.denom, startAfter, limit })).deliveries);
  }

  async dispute(ref: TabRef, seq: number) {
    return orNull(await call(async () => (await this.#book.dispute({ did: ref.did, serviceId: ref.serviceId, denom: ref.denom, seq })).dispute));
  }

  async round(roundId: number) {
    const rounds = this.#rounds;
    if (rounds === undefined) return ok(null);
    return orNull(await call(async () => (await rounds.round({ roundId })).round));
  }

  async lines(roundId: number, startAfter: number | undefined, limit: number) {
    const rounds = this.#rounds;
    if (rounds === undefined) return ok([]);
    return call(async () => (await rounds.lines({ roundId, limit, ...(startAfter === undefined ? {} : { startAfter }) })).lines);
  }

  async claims(roundId: number, startAfter: number | undefined, limit: number): Promise<Result<TabRoundsContractTypes.ClaimsResponse>> {
    const rounds = this.#rounds;
    if (rounds === undefined) return ok({ round_id: roundId, split_version: 0, claims: [] });
    return call(() => rounds.claims({ roundId, limit, ...(startAfter === undefined ? {} : { startAfter }) }));
  }

  async claimState(roundId: number, index: number): Promise<Result<TabRoundsContractTypes.LineState>> {
    const rounds = this.#rounds;
    if (rounds === undefined) return ok("pending");
    return call(async () => (await rounds.claimState({ roundId, index })).state);
  }

  creditLimit(did: string, denom: string) {
    return call(() => this.#book.creditLimit({ did, denom }));
  }

  headroom(did: string, denom: string) {
    return call(() => this.#book.headroom({ did, denom }));
  }

  heldVaultHooks() {
    return call(async () => (await this.#book.vaultHooks({ limit: 100 })).hooks);
  }

  vaultPool(vault: string) {
    return call(() => new TabVaultContractQueryClient(this.#client, vault).pool());
  }

  vaultConfig(vault: string) {
    return call(() => new TabVaultContractQueryClient(this.#client, vault).config());
  }

  vaultService(vault: string, serviceId: string) {
    return call(() => new TabVaultContractQueryClient(this.#client, vault).service({ serviceId }));
  }

  vaultPositions(vault: string, startAfter: TabVaultContractTypes.PositionKey | undefined, limit: number) {
    return call(async () => (await new TabVaultContractQueryClient(this.#client, vault).positions({ limit, ...(startAfter === undefined ? {} : { startAfter }) })).positions);
  }

  bondVaults(bond: string) {
    return call(async () => {
      const config = await new TabBondContractQueryClient(this.#client, bond).config();
      return { vault: config.vault ?? null, retiring: config.retiring };
    });
  }

  settlementGrants(grantee: string) {
    return queryContractExecutionGrants(this.#client, { grantee });
  }

  planDelegated(owner: string, grantee: string, denom: string, now: number) {
    return planDelegatedSettlement({ chain: this.#client, book: this.#bookAddress }, owner, grantee, denom, { nowSeconds: now });
  }

  async upgradePlan(): Promise<Result<{ name: string; height: number } | null>> {
    try {
      const answer = await restGet(this.#client.config, "/cosmos/upgrade/v1beta1/current_plan", {});
      const plan = (answer.body as { plan?: { name?: unknown; height?: unknown } | null } | null)?.plan;
      if (answer.status !== 200) return { ok: false, error: { category: "UPSTREAM", code: "READ_FAILED", message: `current_plan answered ${answer.status}`, retryable: true } };
      if (plan === null || plan === undefined || typeof plan.name !== "string") return ok(null);
      return ok({ name: plan.name, height: Number(plan.height ?? 0) });
    } catch (error) {
      return errorOfThrown(error);
    }
  }
}

/** The send side over `MeSigningClient`: one key, simulation first, broadcast once. */
export class SigningPort implements TxPort {
  readonly #signing: MeSigningClient;

  constructor(signing: MeSigningClient) {
    this.#signing = signing;
  }

  get address(): string {
    return this.#signing.address;
  }

  simulate(contract: string, msg: unknown, on?: OnBehalf): Promise<Result<bigint>> {
    if (on === undefined) return this.#signing.simulate([executeMessage(this.#signing.address, contract, msg, [])]);
    const exec = execContractAs(this.#signing.registry, this.#signing.address, on.owner, contract, msg, on.funds);
    return exec.ok ? this.#signing.simulate([exec.value]) : Promise.resolve(exec);
  }

  async send(contract: string, msg: unknown, on?: OnBehalf): Promise<Result<Sent>> {
    let outcome;
    if (on === undefined) outcome = await this.#signing.executeContract(contract, msg, []);
    else {
      const exec = execContractAs(this.#signing.registry, this.#signing.address, on.owner, contract, msg, on.funds);
      if (!exec.ok) return exec;
      outcome = await this.#signing.send([exec.value]);
    }
    if (!outcome.ok) return outcome;
    return ok({ hash: outcome.value.hash, height: outcome.value.height, gasUsed: outcome.value.gasUsed.toString() });
  }

  async lookup(hash: string) {
    const found = await this.#signing.chain.getTx(hash);
    if (!found.ok) return found;
    return ok(found.value === null ? null : { height: found.value.height, code: found.value.code });
  }

  async sequence(): Promise<Result<number>> {
    const account = await this.#signing.chain.getAccount(this.#signing.address);
    if (!account.ok) return account;
    return ok(account.value?.sequence ?? 0);
  }
}
