/**
 * Creates a round: checks everything that can be checked first, then takes the
 * pool and seals the split, in two transactions that survive a crash between
 * or inside them.
 *
 * `planRound` moves nothing and writes nothing; it answers the whole plan or
 * the first thing wrong with it. `runRound` carries a saved plan out, and
 * carries on from wherever an earlier run stopped.
 */

import { eventsNamed, executeMessage, normaliseFunds, readTabEvents, type TabRoundsContractTypes as Rounds } from "@tabai/chain";
import { buildMerkleTree, isDenom, isMeAddress, ok, sealTreeMessage, UINT128_MAX, type MerkleTree, type Result, type TreeVersion } from "@tabai/shared";

import { fail, validationError } from "../errors.js";
import { sha256Hex } from "../hash.js";
import { plainLine, quoted } from "../text.js";
import { findLanded, sendOnce, type RoundsSigner } from "./once.js";
import { payoutWords, type PayoutList } from "./payouts.js";
import { readConfig, readRound, readRoundsAfter, type RoundsContext } from "./reads.js";
import { ROUND_RECORD_VERSION, type RoundPayeeRecord, type RoundRecord, type RoundStore } from "./record.js";
import { checkPayees, pooled, skipReasonOf, type PayeeStanding, type PayoutCheck } from "./standing.js";
import { treeFileName, treeFileText, type RoundInfo } from "./tree.js";

/** The contract's own limits, the same in every version of it so far. */
export const ROUND_LIMITS = {
  minApprovers: 2,
  maxApprovers: 9,
  /** Longest from creation to `approveBy`: 21 days. */
  maxApproveSecs: 21 * 86_400,
  /** Shortest from `approveBy` to `payBy`. Give people at least a day outside a demonstration. */
  minPaySecs: 60,
  /** Longest from `approveBy` to `payBy`: 7 days. */
  maxPaySecs: 7 * 86_400,
  maxTitleBytes: 128,
} as const;

/** What to do with people the round would skip today. */
export type SkipPolicy =
  /** Stop, and name them. The default. */
  | "refuse"
  /** Create the round without them. */
  | "leave-out"
  /**
   * Keep those who hold an ME ID that does not qualify yet: the round pays
   * them if it does by the time they are claimed, and skips them if not. An
   * address with no ME ID cannot be kept, because a line names the ME ID it pays.
   */
  | "keep";

export interface NewRound {
  readonly payouts: PayoutList;
  /** Shown on chain; up to 128 bytes. */
  readonly title: string;
  /** What the round pays for. The chain holds its SHA-256. */
  readonly purpose: string;
  /** The region every payee's ME ID must be in: `me_earth` for test ME IDs, `ken` for Kenya on mainnet. */
  readonly region: string;
  /** The KYC level every payee needs, 1 to 5. Default 1. */
  readonly minKyc?: number;
  /** 2 to 9 people with their own ME IDs. */
  readonly approvers: readonly string[];
  /** How many of them must approve, from 2. */
  readonly quorum: number;
  /** Unix seconds; at most 21 days ahead. */
  readonly approveBy: number;
  /** Unix seconds; a minute to 7 days after `approveBy`. */
  readonly payBy: number;
  /** Base units to put in; at least what the split needs, which is the default. Whatever is not paid out returns. */
  readonly pool?: bigint;
  /** Where the creator's share of whatever is not paid out returns. Default: the creator. */
  readonly refundTo?: string;
  readonly skips?: SkipPolicy;
}

export interface RoundPlan {
  readonly record: RoundRecord;
  readonly check: PayoutCheck;
}

const invalid = (message: string): Result<never> => validationError("ROUND_INVALID", message);

/** Fees for the two transactions, kept beside a pool paid in the fee coin. A guard against the obvious shortfall, not an estimate. */
const FEE_ROOM = 50_000n;

function checkShape(input: NewRound, creator: string, contract: string, now: number): Result<void> {
  const { title, purpose, region, approvers, quorum, approveBy, payBy } = input;
  const minKyc = input.minKyc ?? 1;
  if (title.trim() === "" || Buffer.byteLength(title, "utf8") > ROUND_LIMITS.maxTitleBytes || /[\u0000-\u001f\u007f-\u009f]/.test(title)) return invalid(`the title must be 1 to ${ROUND_LIMITS.maxTitleBytes} bytes of printable text`);
  if (purpose.trim() === "") return invalid("say what the round pays for: its purpose");
  if (!/^[a-z0-9_]{1,32}$/.test(region)) return invalid(`"${region}" is not a region id; they look like me_earth, or ken for Kenya on mainnet`);
  if (!Number.isInteger(minKyc) || minKyc < 1 || minKyc > 5) return invalid("the KYC level payees need is 1 to 5");
  if (!isDenom(input.payouts.denom)) return invalid(`${input.payouts.denom} is not a coin a round can pay`);
  if (approvers.length < ROUND_LIMITS.minApprovers || approvers.length > ROUND_LIMITS.maxApprovers) return invalid(`a round needs ${ROUND_LIMITS.minApprovers} to ${ROUND_LIMITS.maxApprovers} approvers, and ${approvers.length} ${approvers.length === 1 ? "is" : "are"} named`);
  for (const [index, address] of approvers.entries()) {
    if (!isMeAddress(address)) return invalid(`the approver "${address}" is not a me1 address`);
    if (approvers.indexOf(address) !== index) return invalid(`${address} is named as an approver twice`);
  }
  if (!Number.isInteger(quorum) || quorum < ROUND_LIMITS.minApprovers || quorum > approvers.length) return invalid(`the quorum must be ${ROUND_LIMITS.minApprovers} to ${approvers.length}, the number of approvers`);
  if (!Number.isSafeInteger(approveBy) || !Number.isSafeInteger(payBy)) return invalid("the deadlines must be whole Unix seconds");
  if (approveBy <= now) return invalid("the approval deadline has already passed");
  if (approveBy > now + ROUND_LIMITS.maxApproveSecs) return invalid("the approval deadline may be at most 21 days away");
  if (payBy < approveBy + ROUND_LIMITS.minPaySecs) return invalid("the payout deadline must be at least a minute after the approval deadline");
  if (payBy > approveBy + ROUND_LIMITS.maxPaySecs) return invalid("the payout deadline may be at most 7 days after the approval deadline");
  const refundTo = input.refundTo ?? creator;
  if (!isMeAddress(refundTo)) return invalid(`the refund address "${refundTo}" is not a me1 address`);
  if (refundTo === contract) return invalid("the refund address cannot be the tab-rounds contract");
  return ok(undefined);
}

const nameLines = (payees: readonly PayeeStanding[], shown = 20): string =>
  payees
    .slice(0, shown)
    .map((payee) => `\n  line ${payee.payout.line}: ${payee.payout.address}: ${plainLine(payee.words)}`)
    .join("") + (payees.length > shown ? `\n  and ${payees.length - shown} more` : "");

/** The creator and every approver need an active ME ID at KYC level 1 or more, and each approver their own. Answers the approvers' regions. */
async function checkPeople(context: RoundsContext, creator: string, approvers: readonly string[]): Promise<Result<readonly string[]>> {
  const people = [creator, ...approvers];
  const regions: string[] = [];
  const reads = await pooled(people, 4, (address) => context.readId(address));
  const holders = new Map<string, string>();
  for (const [index, address] of people.entries()) {
    const role = index === 0 ? "the creator" : "the approver";
    const read = reads[index];
    if (read === undefined || !read.ok) return fail("UPSTREAM", "ME_ID_UNREADABLE", `the ME ID of ${role} ${address} could not be read; try again${read === undefined ? "" : `: ${read.error.message}`}`, { retryable: true });
    if (!read.value.found) return invalid(`${role} ${address} has no ME ID; use their main ME Pass address`);
    const { did, active, kycLevel, regionId } = read.value.id;
    const verdict = skipReasonOf(read.value, { region: regionId, minKyc: 1 });
    if (!active || kycLevel < 1) return invalid(`${role} ${address} cannot take part: ${verdict.words}`);
    if (index === 0) continue;
    const other = holders.get(did);
    if (other !== undefined) return invalid(`the approvers ${other} and ${address} hold the same ME ID ${did}; each must be another person`);
    holders.set(did, address);
    regions.push(regionId);
  }
  return ok(regions);
}

const treeLines = (payees: readonly RoundPayeeRecord[]) => payees.map((payee) => ({ address: payee.address, did: payee.did, amount: payee.amount, note_hash: sha256Hex(payee.note) }));

/** The round's tree, rebuilt from the record: the same record always gives the same tree. */
export const treeOf = (record: RoundRecord, roundId: number, splitVersion: number, version: TreeVersion): Result<MerkleTree> =>
  buildMerkleTree({ roundId: BigInt(roundId), splitVersion: BigInt(splitVersion), lines: treeLines(record.payees), version });

/**
 * Checks a new round from end to end and answers its plan. Moves no money and
 * writes nothing. Reads every payee's, approver's and the creator's live ME ID.
 */
export async function planRound(context: RoundsContext, creator: string, input: NewRound): Promise<Result<RoundPlan>> {
  if (!isMeAddress(creator)) return invalid(`the creator "${creator}" is not a me1 address`);
  const shape = checkShape(input, creator, context.contract, context.now());
  if (!shape.ok) return shape;
  const { payouts } = input;
  const minKyc = input.minKyc ?? 1;
  const people = await checkPeople(context, creator, input.approvers);
  if (!people.ok) return people;
  const checked = await checkPayees(context, payouts, { region: input.region, minKyc }, people.value);
  if (!checked.ok) return checked;
  const check = checked.value;
  const { regionProblem } = check;
  // Whatever is done about the people skipped, a region the network does not have never pays anyone.
  if (regionProblem?.code === "REGION_UNKNOWN") return validationError("REGION_UNKNOWN", regionProblem.message);
  const why = regionProblem === undefined ? "" : ` ${regionProblem.message}.`;

  const policy = input.skips ?? "refuse";
  if (policy === "refuse" && check.skipped.length > 0) {
    return fail("CONFLICT", "PAYEES_WOULD_BE_SKIPPED", `the round would skip ${check.skipped.length} of ${check.payees.length} people:${why}${nameLines(check.skipped)}\nLeave them out, or keep those whose ME ID may qualify by the time they are paid.`, {
      details: { lines: check.skipped.slice(0, 200).map((payee) => payee.payout.line).join(",") },
    });
  }
  const without = check.skipped.filter((payee) => payee.did === undefined);
  if (policy === "keep" && without.length > 0) {
    return fail("CONFLICT", "PAYEES_WITHOUT_ME_ID", `${without.length} ${without.length === 1 ? "person has" : "people have"} no ME ID, so no line can name the one it pays; take them off the list:${nameLines(without)}`, {
      details: { lines: without.slice(0, 200).map((payee) => payee.payout.line).join(",") },
    });
  }
  const kept = policy === "keep" ? check.payees : check.payable;
  if (kept.length === 0) return fail("CONFLICT", "NOBODY_TO_PAY", `nobody on the list would be paid:${why}${nameLines(check.skipped)}`);
  const total = kept.reduce((sum, payee) => sum + payee.payout.amount, 0n);
  const pool = input.pool ?? total;
  if (pool < total) return invalid(`the pool of ${payoutWords(pool, payouts.denom)} is less than the ${payoutWords(total, payouts.denom)} the split pays`);
  if (pool > UINT128_MAX) return invalid("the pool is larger than the chain can hold");

  const record: RoundRecord = {
    v: ROUND_RECORD_VERSION,
    chain_id: context.chain.config.network.chainId,
    contract: context.contract,
    creator,
    created_at: new Date(context.now() * 1000).toISOString(),
    terms: {
      title: input.title,
      purpose: input.purpose.trim(),
      region: input.region,
      min_kyc: minKyc,
      denom: payouts.denom,
      pool: pool.toString(10),
      approvers: [...input.approvers],
      quorum: input.quorum,
      approve_by: input.approveBy,
      pay_by: input.payBy,
      refund_to: input.refundTo ?? creator,
    },
    records_hash: payouts.recordsHash,
    payees: kept.map((payee) => ({ line: payee.payout.line, address: payee.payout.address, did: payee.did ?? "", amount: payee.payout.amount.toString(10), note: payee.payout.note })),
    left_out: policy === "leave-out" ? check.skipped.map((payee) => ({ line: payee.payout.line, address: payee.payout.address, amount: payee.payout.amount.toString(10), reason: payee.skip ?? "no_id" })) : [],
    create: { attempts: [] },
  };
  // The tree is built for real only once the round has a number; whatever would stop it then stops here, before any money moves.
  const trial = treeOf(record, 1, 1, 2);
  if (!trial.ok) return invalid(`the split cannot be sealed: ${trial.error.message}`);

  const balance = await context.chain.getBalance(creator, payouts.denom);
  if (!balance.ok) return balance;
  const feeDenom = context.chain.config.network.feeDenom;
  const needed = pool + (payouts.denom === feeDenom ? FEE_ROOM : 0n);
  if (balance.value < needed) {
    return fail("LIMIT", "BALANCE_TOO_LOW", `${creator} holds ${payoutWords(balance.value, payouts.denom)}, and the round needs a pool of ${payoutWords(pool, payouts.denom)}${payouts.denom === feeDenom ? " and the network fees" : ""}`);
  }
  return ok({ record, check });
}

/** The most differences one refusal spells out. */
const DIFFERENCES_SHOWN = 12;

/** Who a list pays, held against who a record pays: every address, amount and note. */
function listDifferences(record: RoundRecord, { payouts, denom }: PayoutList, leftOut: ReadonlySet<string>): string[] {
  const changed: string[] = [];
  const listed = new Map(payouts.map((payout) => [payout.address, payout]));
  const paid = new Set<string>();
  for (const { address, amount, note } of record.payees) {
    const payout = listed.get(address);
    const recorded = payoutWords(BigInt(amount), record.terms.denom);
    if (payout === undefined || paid.has(address)) changed.push(`the record pays ${address} ${recorded}${payout === undefined ? ", who is not on the list" : " a second time"}`);
    else {
      if (payout.amount !== BigInt(amount)) changed.push(`the list pays ${address} ${payoutWords(payout.amount, denom)}, and the record ${recorded}`);
      if (payout.note !== note) changed.push(`the note for ${address} is ${quoted(payout.note)} on the list, and ${quoted(note)} in the record`);
    }
    paid.add(address);
  }
  for (const { address, amount } of payouts) {
    if (!paid.has(address) && !leftOut.has(address)) changed.push(`the list pays ${address} ${payoutWords(amount, denom)}, and the record does not`);
  }
  return changed;
}

/**
 * Everything in which a record differs from what the request would make now.
 *
 * A request that names its payout list is a whole one, so what it leaves
 * unsaid counts as its default, and the record is held against all of it: a
 * record is a file, and what it says must never outweigh the list beside it. A
 * request without a list is compared in what it does say.
 *
 * Three things stay as recorded, and are shown before anything is sent: the
 * deadlines, which a back end works out afresh each time it starts; the ME ID
 * of each payee, which the chain checks again when it pays; and, when people
 * may be left out, who was.
 */
export function differencesFrom(record: RoundRecord, input: Partial<NewRound>): string[] {
  const { terms } = record;
  const { payouts } = input;
  const changed: string[] = [];
  const compare = (what: string, asked: string | number | undefined, recorded: string | number): void => {
    if (asked !== undefined && asked !== recorded) changed.push(`the ${what} was ${plainLine(String(recorded))} and is now ${plainLine(String(asked))}`);
  };
  let { minKyc, pool, refundTo } = input;
  if (payouts !== undefined) {
    const leftOut = new Set(input.skips === "leave-out" ? record.left_out.map((payee) => payee.address) : []);
    if (payouts.recordsHash !== record.records_hash) changed.push("the payout list has changed");
    changed.push(...listDifferences(record, payouts, leftOut));
    minKyc ??= 1;
    pool ??= payouts.payouts.reduce((sum, payout) => sum + (leftOut.has(payout.address) ? 0n : payout.amount), 0n);
    refundTo ??= record.creator;
  }
  compare("coin", payouts?.denom, terms.denom);
  compare("title", input.title, terms.title);
  compare("purpose", input.purpose?.trim(), terms.purpose);
  compare("region", input.region, terms.region);
  compare("KYC level", minKyc, terms.min_kyc);
  compare("list of approvers", input.approvers?.join(","), terms.approvers.join(","));
  compare("quorum", input.quorum, terms.quorum);
  compare("pool", pool === undefined ? undefined : payoutWords(pool, payouts?.denom ?? terms.denom), payoutWords(BigInt(terms.pool), terms.denom));
  compare("refund address", refundTo, terms.refund_to);
  return changed.length <= DIFFERENCES_SHOWN ? changed : [...changed.slice(0, DIFFERENCES_SHOWN), `and ${changed.length - DIFFERENCES_SHOWN} more`];
}

/** Why a record cannot be carried on here: it is of another chain, contract or creator. */
export function strangeRecord(record: RoundRecord, here: { readonly chainId: string; readonly contract: string; readonly address: string }): Result<void> {
  if (record.chain_id !== here.chainId) return invalid(`this record is for ${record.chain_id}, and the chain here is ${here.chainId}`);
  if (record.contract !== here.contract) return invalid(`this record is for tab-rounds ${record.contract}, and the contract here is ${here.contract}`);
  if (record.creator !== here.address) return invalid(`this record's round is created by ${record.creator}, and the key here signs for ${here.address}`);
  return ok(undefined);
}

export interface RunOptions {
  readonly signer: RoundsSigner;
  readonly store: RoundStore;
  /** Create the round even though this creator already has one like it that has not ended. */
  readonly another?: boolean;
  /** Told the whole record, new or carried on from, once it is known to fit and before anything is sent. */
  readonly onRecord?: (record: RoundRecord) => void;
  /** Told of each transaction once its hash is on disk, before it is broadcast. */
  readonly onHash?: (step: "create" | "seal", hash: string) => void;
}

export interface RoundCreated {
  readonly roundId: number;
  readonly tree: MerkleTree;
  /** Where the store keeps the tree file. */
  readonly treeFile: string;
  readonly record: RoundRecord;
  /** The transactions, when they are known by hash. */
  readonly createTx?: string;
  readonly sealTx?: string;
  /** Whether this run sent anything. */
  readonly sent: boolean;
}

const sameTerms = (round: RoundInfo, record: RoundRecord): boolean =>
  round.creator === record.creator &&
  round.mode === "merkle" &&
  round.title === record.terms.title &&
  round.purpose_hash.toLowerCase() === sha256Hex(record.terms.purpose) &&
  round.region === record.terms.region &&
  round.denom === record.terms.denom;

/** The very round a record asked for: the deadlines to the second make a chance match out of the question. */
const isTheRound = (round: RoundInfo, record: RoundRecord): boolean =>
  sameTerms(round, record) &&
  round.min_kyc === record.terms.min_kyc &&
  round.quorum === record.terms.quorum &&
  round.approve_by === record.terms.approve_by &&
  round.pay_by === record.terms.pay_by &&
  round.refund_to === record.terms.refund_to &&
  round.approvers.map((approver) => approver.address).join() === record.terms.approvers.join() &&
  BigInt(round.pool) >= BigInt(record.terms.pool);

const isOver = (round: Pick<RoundInfo, "status">): boolean => round.status === "closed" || round.status === "cancelled";

const latest = <T extends { readonly outcome?: string; readonly hash: string }>(attempts: readonly T[]): string | undefined => attempts.find((attempt) => attempt.outcome === "landed")?.hash;

/** Carries a saved record out, from wherever it stands. The store must hold `record` already. */
export async function runRound(context: RoundsContext, record: RoundRecord, options: RunOptions): Promise<Result<RoundCreated>> {
  const { signer, store } = options;
  const { terms } = record;
  const fits = strangeRecord(record, { chainId: context.chain.config.network.chainId, contract: context.contract, address: signer.address });
  if (!fits.ok) return fits;
  options.onRecord?.(record);
  const save = (): Promise<Result<void>> => store.save(record);
  let sent = false;
  const heard = (step: "create" | "seal") => (hash: string): void => {
    sent = true;
    options.onHash?.(step, hash);
  };

  // ---------------------------------------------------------- the round and its pool
  let roundId = record.round_id;
  if (roundId === undefined) {
    const funds = normaliseFunds([{ denom: terms.denom, amount: terms.pool }]);
    if (!funds.ok) return funds;
    const message: Rounds.ExecuteMsg = {
      create_round: {
        region: terms.region,
        min_kyc: terms.min_kyc,
        mode: "merkle",
        denom: terms.denom,
        approvers: [...terms.approvers],
        quorum: terms.quorum,
        approve_by: terms.approve_by,
        pay_by: terms.pay_by,
        refund_to: terms.refund_to,
        title: terms.title,
        purpose_hash: sha256Hex(terms.purpose),
      },
    };
    const created = await sendOnce<number>({
      context,
      signer,
      attempts: record.create.attempts,
      save,
      what: "create the round",
      messages: [executeMessage(signer.address, context.contract, message, funds.value)],
      fromTx: (tx) => {
        const event = eventsNamed(readTabEvents(tx.events, [context.contract]).events, "round_created")[0];
        const id = Number(event?.attributes.round_id);
        return Number.isSafeInteger(id) && id >= 0 ? ok(id) : fail("UPSTREAM", "ROUND_ID_UNREAD", `transaction ${tx.hash} landed, but its events name no round`);
      },
      keep: (id) => {
        record.round_id = id;
      },
      fromState: async () => {
        const rounds = await readRoundsAfter(context, record.create.after_round);
        return rounds.ok ? ok(rounds.value.find((round) => isTheRound(round, record))?.id) : rounds;
      },
      beforeSend: async (first) => {
        if (terms.approve_by <= context.now()) {
          return fail("CONFLICT", "ROUND_RECORD_EXPIRED", "the approval deadline in this round's record has passed and the round was never created; start again with a new record");
        }
        if (!first) return ok(undefined);
        const rounds = await readRoundsAfter(context);
        if (!rounds.ok) return rounds;
        const twin = rounds.value.find((round) => sameTerms(round, record) && !isOver(round));
        if (twin !== undefined && options.another !== true) {
          return fail("CONFLICT", "ROUND_LOOKS_LIKE_ANOTHER", `${record.creator} already has round ${twin.id} with this title, purpose, region and coin, and it is ${twin.status}; if this is meant to be another one, say so`, { details: { roundId: twin.id } });
        }
        const lastRound = rounds.value.at(-1)?.id;
        if (lastRound !== undefined) record.create.after_round = lastRound;
        return save();
      },
      onHash: heard("create"),
    });
    if (!created.ok) return created;
    roundId = created.value.value;
  }

  // ---------------------------------------------------------- the split
  const read = await readRound(context, roundId);
  if (!read.ok) return read;
  const { round } = read.value;
  if (!isTheRound(round, record)) return fail("CONFLICT", "ROUND_RECORD_DIFFERS", `round ${roundId} on chain is not the one this record created`);
  const ours = (at: RoundInfo): boolean => record.seal !== undefined && at.split_version === record.seal.split_version && at.root?.toLowerCase() === record.seal.root;
  const ending = `the pool comes back with \`cancel\`, or with \`close\` once the approval deadline has passed`;

  if (record.seal === undefined) {
    if (isOver(round)) return fail("CONFLICT", "ROUND_OVER", `round ${roundId} was ${round.status} before its split was sealed`);
    if (round.split_version !== 0) return fail("CONFLICT", "ROUND_HAS_ANOTHER_SPLIT", `round ${roundId} already holds a split that this record did not make; nothing was changed, and ${ending}`);
    const config = await readConfig(context);
    if (!config.ok) return config;
    const built = treeOf(record, roundId, 1, config.value.treeVersion);
    if (!built.ok) return built;
    const kept = await store.saveTree(treeFileName(built.value), treeFileText(built.value));
    if (!kept.ok) return kept;
    record.seal = { attempts: [], split_version: 1, tree_version: built.value.version, root: built.value.rootHex, tree: kept.value };
    const saved = await save();
    if (!saved.ok) return saved;
  }
  const seal = record.seal;
  const rebuilt = treeOf(record, roundId, seal.split_version, seal.tree_version as TreeVersion);
  if (!rebuilt.ok) return rebuilt;
  const tree = rebuilt.value;
  if (tree.rootHex !== seal.root) return fail("CONFLICT", "ROUND_RECORD_DIFFERS", `the payees in this record no longer give the tree it recorded for round ${roundId}; the record was edited`);
  const text = treeFileText(tree);
  // Written again when it has gone missing: the lines behind a sealed root exist nowhere on chain.
  const kept = await store.saveTree(treeFileName(tree), text);
  if (!kept.ok) return kept;

  if (seal.done !== true && !ours(round)) {
    if (round.split_version >= seal.split_version) return fail("CONFLICT", "ROUND_HAS_ANOTHER_SPLIT", `round ${roundId} was sealed with another split since; ${ending}`);
    if (isOver(round)) return fail("CONFLICT", "ROUND_OVER", `round ${roundId} was ${round.status} before its split was sealed`);
    const propose: Rounds.ExecuteMsg = { propose_split: { round_id: roundId, records_hash: record.records_hash, draft_hash: sha256Hex(text) } };
    const sealing = sealTreeMessage(tree);
    const sealedNow = await sendOnce<true>({
      context,
      signer,
      attempts: seal.attempts,
      save,
      what: "seal the split",
      messages: [propose, sealing].map((message) => executeMessage(signer.address, context.contract, message, [])),
      fromTx: () => ok(true),
      fromState: async () => {
        const now = await readRound(context, roundId);
        return now.ok ? ok(ours(now.value.round) ? true : undefined) : now;
      },
      beforeSend: () =>
        Promise.resolve(
          terms.approve_by <= context.now()
            ? fail("CONFLICT", "APPROVAL_WINDOW_CLOSED", `round ${roundId}'s approval deadline passed before its split was sealed; \`close\` returns its pool`)
            : ok(undefined),
        ),
      onHash: heard("seal"),
    });
    if (!sealedNow.ok) return sealedNow;
  }
  if (seal.done !== true) {
    let after = await readRound(context, roundId);
    // A node one block behind the one that answered may not show the seal yet.
    for (let turn = 0; turn < 3 && after.ok && !ours(after.value.round); turn += 1) {
      await context.wait(2_000);
      after = await readRound(context, roundId);
    }
    if (!after.ok) return after;
    if (!ours(after.value.round)) return fail("CONFLICT", "ROUND_HAS_ANOTHER_SPLIT", `the seal landed, but round ${roundId} does not hold this record's tree; do not have it approved, and ${ending}`);
    seal.done = true;
    const saved = await save();
    if (!saved.ok) return saved;
  }
  const learnt = [await findLanded(context, record.create.attempts), await findLanded(context, seal.attempts)];
  if (learnt.includes(true)) {
    const saved = await save();
    if (!saved.ok) return saved;
  }
  const createTx = latest(record.create.attempts);
  const sealTx = latest(seal.attempts);
  return ok({ roundId, tree, treeFile: kept.value, record, ...(createTx === undefined ? {} : { createTx }), ...(sealTx === undefined ? {} : { sealTx }), sent });
}
