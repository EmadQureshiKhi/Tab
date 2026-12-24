/**
 * Payout rounds for a project's back end, over a tab-rounds contract.
 *
 * ```ts
 * const list = readPayoutCsv(csvText);
 * const rounds = createRoundsClient({ chain, signing });
 * const created = await rounds.create(
 *   { payouts: list.value, title, purpose, region: "me_earth", approvers, quorum: 2, approveBy, payBy },
 *   { store: fileRoundStore("march.round.json") },
 * );
 * ```
 *
 * Every call reads the chain before it acts and answers a `Result`. Every one
 * can be made again: what is already done is reported, not repeated. What the
 * contract can do is read from its own configuration, so the same code drives
 * the versions that run on the two networks today.
 */

import { readMeId, type SendOptions, type TabRoundsContractTypes as Rounds } from "@tabai/chain";
import { isMeAddress, isMeChainId, ok, TAB_DEPLOYMENTS, type MerkleTree, type Result } from "@tabai/shared";

import { fail, validationError } from "../errors.js";
import { planClaim, sendClaims, type ClaimPlan, type ClaimResult, type RoundsSender } from "./claim.js";
import { differencesFrom, planRound, runRound, type NewRound, type RoundCreated, type RoundPlan, type RunOptions } from "./create.js";
import { checkNotes, type TreeNotes } from "./notes.js";
import type { RoundsSigner } from "./once.js";
import type { PayoutList } from "./payouts.js";
import { readApprovals, readConfig, readRound, type RoundsChain, type RoundsConfig, type RoundsContext } from "./reads.js";
import type { RoundStore } from "./record.js";
import { checkPayees, type MeIdReader, type PayeeRules, type PayoutCheck } from "./standing.js";
import { readStatus, type RoundStatusReport } from "./status.js";
import { checkTree, fetchTree, publishTree, type RoundInfo, type TreeFetch } from "./tree.js";

/** Signs for one person or service: a `MeSigningClient`, or a stand-in. */
export type RoundsSigning = RoundsSigner & RoundsSender;

export interface RoundsClientOptions {
  /** A connected `MeChainClient`. */
  readonly chain: RoundsChain;
  /** The tab-rounds contract. Default: Tab's own on the chain's network. No environment variable is read here. */
  readonly contract?: string;
  /** Needed only by the calls that send. Each acts as this key's address. */
  readonly signing?: RoundsSigning;
  /** Who pays the network fee of what this client sends, when that is not the signer. */
  readonly feeGranter?: string;
  /** Reads live ME IDs; the chain's REST endpoint by default. */
  readonly readId?: MeIdReader;
  /** Unix seconds; injected in tests. */
  readonly now?: () => number;
  readonly wait?: (ms: number) => Promise<void>;
  /** The fetch trees are published and read with. */
  readonly fetchImpl?: TreeFetch;
}

export interface CreateOptions extends Omit<RunOptions, "signer"> {
  readonly store: RoundStore;
  /** An indexer that takes trees; the tree is always kept by the store as well. */
  readonly indexer?: string;
}

export interface CreateResult extends RoundCreated {
  /** What the indexer did with the tree, when one was named. */
  readonly published?: "stored" | "present";
  /** Why the tree was not published. The round stands; share the tree file, or publish again. */
  readonly publishProblem?: string;
}

/** What one message came to: sent now, or found already done. */
export interface RoundAction {
  readonly round: RoundInfo;
  /** Absent when there was nothing to send. */
  readonly txHash?: string;
}

/** The list a tree was made from, as its creator hands it over: `readPayoutCsv` or `payoutsFrom` reads one. */
export interface ReviewOptions {
  readonly list?: Pick<PayoutList, "payouts" | "denom">;
}

export interface RoundReview {
  readonly round: RoundInfo;
  readonly tree: MerkleTree;
  /** What each line is for, when a list was given and every address, amount and note on it is the one sealed. */
  readonly notes?: TreeNotes;
}

export interface RoundsClient {
  /** The tab-rounds contract every call reads and sends to. */
  readonly contract: string;
  /** What the contract itself says it can do. */
  config(): Promise<Result<RoundsConfig>>;
  round(roundId: number): Promise<Result<RoundInfo>>;
  /** Who on a list would be paid, and who would be skipped and why, by their live ME IDs. Moves nothing. */
  check(payouts: Pick<PayoutList, "payouts" | "denom">, rules: PayeeRules): Promise<Result<PayoutCheck>>;
  /** Everything `create` would do, checked, with nothing sent and nothing written. */
  plan(round: NewRound, creator?: string): Promise<Result<RoundPlan>>;
  /**
   * Creates and funds a round and seals its split. With the same `round`
   * again it carries on from the store's record, once that record pays exactly
   * what the round asks for; with none, it carries out the record as it stands.
   */
  create(round: NewRound | undefined, options: CreateOptions): Promise<Result<CreateResult>>;
  status(roundId: number, tree?: unknown): Promise<Result<RoundStatusReport>>;
  /**
   * Rebuilds a tree from its lines and checks it against the round on chain.
   * What an approver does before signing. The tree holds only the hash of each
   * note: with `list`, the notes are read from it, once all of it agrees with
   * the tree.
   */
  review(roundId: number, tree: unknown, options?: ReviewOptions): Promise<Result<RoundReview>>;
  /** Reviews the tree, and the list when one is given, and approves exactly that tree, or refuses to sign. */
  approve(roundId: number, tree: unknown, options?: ReviewOptions): Promise<Result<RoundAction>>;
  /** Who can be paid now. Moves nothing. */
  planClaim(roundId: number, tree: unknown, options?: { readonly payee?: string }): Promise<Result<ClaimPlan>>;
  /** Pays one person, or everyone who can be paid, in batches. Anyone may send it. */
  claim(roundId: number, tree: unknown, options?: { readonly payee?: string; readonly batch?: number; readonly onBatch?: (done: { readonly hash: string; readonly lines: number }) => void }): Promise<Result<ClaimResult>>;
  /** Ends a round that is paid out, or whose deadline has passed, and returns what is left. Anyone may send it. */
  close(roundId: number): Promise<Result<RoundAction>>;
  /** Ends the creator's own round before it is approved, and returns its pool. */
  cancel(roundId: number): Promise<Result<RoundAction>>;
  /** Publishes a checked tree to an indexer. */
  publish(roundId: number, tree: unknown, indexer: string): Promise<Result<"stored" | "present">>;
  /** A published tree from an indexer, `undefined` when it has none. Not checked: every call that takes a tree checks it. */
  fetchTree(roundId: number, indexer: string): Promise<Result<unknown>>;
}

const seconds = (at: number): string => new Date(at * 1000).toISOString().replace(".000Z", "Z");

export function createRoundsClient(options: RoundsClientOptions): Result<RoundsClient> {
  const { chain, signing } = options;
  const { chainId } = chain.config.network;
  const contract = options.contract ?? (isMeChainId(chainId) ? TAB_DEPLOYMENTS[chainId].rounds : undefined);
  if (contract === undefined || !isMeAddress(contract)) return validationError("CONTRACT_INVALID", `${contract ?? "nothing"} is not a tab-rounds address; name the contract on ${chainId}`);
  const context: RoundsContext = {
    chain,
    contract,
    readId: options.readId ?? ((address) => readMeId(chain.config, address)),
    now: options.now ?? (() => Math.floor(Date.now() / 1000)),
    wait: options.wait ?? ((ms) => new Promise<void>((done) => setTimeout(done, ms))),
  };
  const fees: Pick<SendOptions, "feeGranter"> = options.feeGranter === undefined ? {} : { feeGranter: options.feeGranter };
  const fetching = options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl };
  const signer = (): Result<RoundsSigning> =>
    signing === undefined ? validationError("SIGNER_MISSING", "this call sends a transaction; create the client with `signing`") : ok(signing);

  const send = async (roundId: number, message: Rounds.ExecuteMsg): Promise<Result<RoundAction>> => {
    const by = signer();
    if (!by.ok) return by;
    const sent = await by.value.executeContract(contract, message, [], fees);
    if (!sent.ok) return sent;
    const after = await readRound(context, roundId);
    return after.ok ? ok({ round: after.value.round, txHash: sent.value.hash }) : after;
  };

  const review: RoundsClient["review"] = async (roundId, document, { list } = {}) => {
    const read = await readRound(context, roundId);
    if (!read.ok) return read;
    const { round } = read.value;
    const tree = checkTree(document, round);
    if (!tree.ok || list === undefined) return tree.ok ? ok({ round, tree: tree.value }) : tree;
    const notes = checkNotes(tree.value, round.denom, list);
    return notes.ok ? ok({ round, tree: tree.value, notes: notes.value }) : notes;
  };

  return ok({
    contract,
    config: () => readConfig(context),
    async round(roundId) {
      const read = await readRound(context, roundId);
      return read.ok ? ok(read.value.round) : read;
    },
    check: (payouts, rules) => checkPayees(context, payouts, rules),
    async plan(round, creator) {
      const by = creator ?? signing?.address;
      if (by === undefined) return validationError("SIGNER_MISSING", "name the creator, or create the client with `signing`");
      return planRound(context, by, round);
    },

    async create(input, create) {
      const by = signer();
      if (!by.ok) return by;
      const { store } = create;
      const unlock = await store.lock();
      if (!unlock.ok) return unlock;
      try {
        const loaded = await store.load();
        if (!loaded.ok) return loaded;
        let record = loaded.value;
        if (record === undefined) {
          if (input === undefined) return fail("NOT_FOUND", "ROUND_RECORD_MISSING", "there is no record of a round to carry on with; say what round to create");
          const plan = await planRound(context, by.value.address, input);
          if (!plan.ok) return plan;
          record = plan.value.record;
          // On disk before anything is sent: a restart must ask for this very round.
          const saved = await store.save(record);
          if (!saved.ok) return saved;
        } else if (input !== undefined) {
          const changed = differencesFrom(record, input);
          if (changed.length > 0) {
            return fail("CONFLICT", "ROUND_RECORD_DIFFERS", `the record is of ${record.round_id === undefined ? "a round not created yet" : `round ${record.round_id}`}, and what is asked for now differs: ${changed.join("; ")}. Keep a new round in a new record`);
          }
        }
        const { onRecord, onHash, another } = create;
        const done = await runRound(context, record, {
          signer: withFees(by.value, fees),
          store,
          ...(onRecord === undefined ? {} : { onRecord }),
          ...(onHash === undefined ? {} : { onHash }),
          ...(another === undefined ? {} : { another }),
        });
        if (!done.ok || create.indexer === undefined) return done;
        const published = await publishTree(create.indexer, done.value.tree, { ...fetching, wait: context.wait });
        return ok({ ...done.value, ...(published.ok ? { published: published.value } : { publishProblem: published.error.message }) });
      } finally {
        await unlock.value();
      }
    },

    status: (roundId, document) => readStatus(context, roundId, document),
    review,

    async approve(roundId, document, options) {
      const by = signer();
      if (!by.ok) return by;
      const reviewed = await review(roundId, document, options);
      if (!reviewed.ok) return reviewed;
      const { round, tree } = reviewed.value;
      const { address } = by.value;
      if (!round.approvers.some((approver) => approver.address === address)) {
        return fail("AUTHORISATION", "NOT_AN_APPROVER", `${address} is not an approver of round ${roundId}; they are ${round.approvers.map((approver) => approver.address).join(", ")}`);
      }
      const approvals = await readApprovals(context, roundId);
      if (!approvals.ok) return approvals;
      if (approvals.value.some((approval) => approval.address === address)) return ok({ round });
      if (round.status !== "sealed") return fail("CONFLICT", "ROUND_NOT_SEALED", `round ${roundId} is ${round.status}, so there is nothing to approve`);
      if (context.now() >= round.approve_by) return fail("CONFLICT", "APPROVAL_WINDOW_CLOSED", `round ${roundId}'s approval deadline passed at ${seconds(round.approve_by)}`);
      // The hash of the tree rebuilt here. The contract refuses it if the split has changed since it was read.
      return send(roundId, { approve_split: { round_id: roundId, split_hash: tree.splitHashHex } });
    },

    planClaim: (roundId, document, claim) => planClaim(context, roundId, document, claim),
    async claim(roundId, document, claim = {}) {
      const by = signer();
      if (!by.ok) return by;
      const plan = await planClaim(context, roundId, document, claim.payee === undefined ? {} : { payee: claim.payee });
      if (!plan.ok) return plan;
      return sendClaims(context, by.value, plan.value, { send: fees, ...(claim.batch === undefined ? {} : { batch: claim.batch }), ...(claim.onBatch === undefined ? {} : { onBatch: claim.onBatch }) });
    },

    async close(roundId) {
      const status = await readStatus(context, roundId);
      if (!status.ok) return status;
      const read = await readRound(context, roundId);
      if (!read.ok) return read;
      const { round } = read.value;
      if (status.value.next === "done") return ok({ round });
      if (status.value.next !== "close") {
        const from = round.status === "approved" ? round.pay_by : round.approve_by;
        const { waitingLines, skippedLines } = status.value;
        const held = [
          ...(waitingLines > 0 ? [`${waitingLines === 1 ? "1 person has" : `${waitingLines} people have`} not been paid yet`] : []),
          ...(skippedLines.length > 0 ? [`${skippedLines.length === 1 ? "1 person was" : `${skippedLines.length} people were`} skipped and may still come to qualify`] : []),
        ];
        const why = round.status === "approved" ? held.join(", and ") : "its approvers still have time";
        return fail("CONFLICT", "ROUND_CANNOT_CLOSE_YET", `round ${roundId} cannot close before ${seconds(from)}: ${why}`);
      }
      return send(roundId, { close_round: { round_id: roundId } });
    },

    async cancel(roundId) {
      const by = signer();
      if (!by.ok) return by;
      const read = await readRound(context, roundId);
      if (!read.ok) return read;
      const { round } = read.value;
      if (round.creator !== by.value.address) return fail("AUTHORISATION", "NOT_THE_CREATOR", `only ${round.creator}, who created round ${roundId}, can cancel it`);
      if (round.status === "cancelled") return ok({ round });
      if (round.status === "approved" || round.status === "closed") return fail("CONFLICT", "ROUND_CANNOT_BE_CANCELLED", `round ${roundId} is ${round.status}; a round is cancelled only before it is approved`);
      return send(roundId, { cancel_round: { round_id: roundId } });
    },

    async publish(roundId, document, indexer) {
      const reviewed = await review(roundId, document);
      return reviewed.ok ? publishTree(indexer, reviewed.value.tree, { ...fetching, wait: context.wait }) : reviewed;
    },
    fetchTree: (roundId, indexer) => fetchTree(indexer, roundId, fetching),
  });
}

/** The same signer with this client's fee granter on every send. */
const withFees = (signing: RoundsSigning, fees: Pick<SendOptions, "feeGranter">): RoundsSigner => ({
  address: signing.address,
  send: (messages, options) => signing.send(messages, { ...fees, ...options }),
});
