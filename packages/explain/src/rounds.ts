/**
 * Explainers for every `tab-rounds` execute message: community payout
 * rounds. The AI drafts, members confirm, the contract pays; the approve
 * sheet recomputes the split hash from the lines on chain, so an approver
 * sees exactly what the hash commits to, with each payee's live ME ID.
 *
 * The rules mirror `tab_types::rounds`: a window is open while block time is
 * before its deadline; `approve_by` is at most 21 days after creation and
 * `pay_by` 60 seconds to 7 days after `approve_by`; a round has 2 to 9
 * approvers and a quorum of at least 2. `pay` walks pending lines from the
 * cursor and passes over processed ones; `pay_lines` pays named lines,
 * retrying skipped ones and passing over paid ones. A round closes before
 * `pay_by` only once every line is paid with nothing skipped, and
 * `refund_to` then gets back everything not paid (`returned`, of which
 * `skipped` is the skipped lines).
 *
 * Merkle mode (fixed by `create_round`'s `mode`) keeps the lines off chain:
 * the creator seals one root with `seal_tree`, approvers approve the tree
 * split hash, and anyone pays leaves with `claim` and their proofs. For a
 * version 1 tree the contract cannot add up the leaves; a version 2 tree
 * (tab-rounds 0.4.0 on) commits every node to its sum and the root to the
 * total. Either way the seal and approve sheets rebuild the published tree
 * (read through the host's `RoundTreeReader`) in the round's own version and
 * check it against the message and the round on chain; without it they say
 * the lines could not be checked. A claim sheet checks every proof against
 * the sealed root itself, in the round's version.
 */

import {
  checkMerkleLine,
  hexToBytes,
  MAX_CLAIMS_PER_CALL,
  MAX_TREE_LINES,
  merkleRootV2,
  readTreeDocument,
  roundTreeVersion,
  treeSplitHashHex,
  verifyClaimForRound,
  type MerkleTree,
  type TreeVersion,
} from "@tabai/shared";

import { blockedModuleAccount } from "./accounts.js";
import { amountOf, durationText, timeText, type Amount } from "./amounts.js";
import { fromHex, toHex } from "./bytes.js";
import {
  big,
  checkAddress,
  checkDenom,
  checkHash,
  checkPayable,
  gateMeId,
  isRegion,
  isValidText,
  listText,
  noFunds,
  oneCoin,
  plural,
  quoted,
  TITLE_MAX_LEN,
} from "./checks.js";
import type { Draft, MeIdView, PersonLine } from "./explanation.js";
import type { RoundsMessages } from "./messages.js";
import type { LineState, RoundInfo, RoundLine } from "./queries.js";
import { MAX_LINES_PER_APPEND, MAX_LINES_PER_ROUND, splitHash } from "./split.js";
import { generationOf } from "./versions.js";

type Explainers<M> = { [K in keyof M]: (d: Draft, m: M[K]) => Promise<void> };

const MAX_APPROVERS = 9;
/** Smallest quorum, and so the fewest approvers, a round may have. */
const MIN_QUORUM = 2;
const MAX_PAY_PER_CALL = 50;
const DEFAULT_MIN_KYC = 1;
/** Latest `approve_by`, in seconds after creation: 21 days. */
const MAX_APPROVE_WINDOW_SECS = 21 * 86_400;
/** Shortest and longest pay window (`pay_by - approve_by`). */
const MIN_PAY_WINDOW_SECS = 60;
const MAX_PAY_WINDOW_SECS = 7 * 86_400;

/**
 * Why `pay` or `pay_lines` would skip a payee now, or `null` when the payee is
 * eligible; `undefined` when the ME ID could not be read. `did` is the DID the
 * line was appended with: an address that now holds another DID is skipped as
 * `no_id`.
 */
export function skipReason(view: MeIdView, region: string, minKyc: number, did?: string): string | null | undefined {
  switch (view.status) {
    case "unread":
      return undefined;
    case "none":
      return "no ME ID";
    case "inactive":
      if (did !== undefined && view.did !== did) return `this address now holds ME ID ${view.did}, not ${did}`;
      return "ME ID inactive";
    case "active":
      if (did !== undefined && view.did !== did) return `this address now holds ME ID ${view.did}, not ${did}`;
      if (view.region !== region) return `ME ID in region ${view.region || "none"}, not ${region}`;
      if (view.kyc_level < minKyc) return `KYC level ${view.kyc_level}, below ${minKyc}`;
      return null;
  }
}

const roundName = (round: RoundInfo): string => `round ${round.id} ${quoted(round.title)}`;

/** The amount label for the part of the pool a split leaves out. */
const unallocatedLabel = (round: RoundInfo): string =>
  round.return_rule === "pro_rata" ? "Unallocated, returned to the contributors at close" : "Unallocated, returns to the refund address at close";

/** Most contributors a `pro_rata` round holds, the creator included (`MAX_FUNDERS`). */
export const MAX_FUNDERS = 50;

/** Where what a round does not pay goes, in words: its refund address, or its contributors pro rata. */
const returnsTo = (round: RoundInfo): string =>
  round.return_rule === "pro_rata" ? `its contributors in proportion to what each added (the creator's part to ${round.refund_to})` : round.refund_to;

/**
 * What each contributor of a `pro_rata` round gets back of `returned`, as the
 * contract pays it: a funder other than the creator `floor(contribution *
 * returned / pool)`, the creator's part (to `refund_to`) the rest.
 */
function proRataShares(round: RoundInfo, returned: bigint): { funder: string; to: string; amount: bigint }[] | undefined {
  const pool = big(round.pool);
  const contributions = round.contributions;
  if (contributions === undefined || pool === 0n) return undefined;
  const others = contributions
    .filter((c) => c.funder !== round.creator)
    .map((c) => ({ funder: c.funder, to: c.funder, amount: (big(c.amount) * returned) / pool }));
  const rest = returned - others.reduce((total, share) => total + share.amount, 0n);
  return [{ funder: round.creator, to: round.refund_to, amount: rest }, ...others];
}

/** The recipient lines of a `pro_rata` return, or `undefined` when the contributions could not be read. */
async function proRataRecipients(d: Draft, round: RoundInfo, returned: bigint): Promise<boolean> {
  const shares = proRataShares(round, returned);
  if (shares === undefined) {
    d.complete = false;
    d.warn("caution", "CONTRIBUTIONS_UNREAD", "The round returns what it does not pay to its contributors in proportion, but their contributions could not be read, so the shares are not shown.");
    return false;
  }
  await d.addRecipients(
    shares.map((share) =>
      share.funder === round.creator
        ? d.person(share.to, "Refund address", {
            amount: amountOf(round.denom, share.amount),
            payer: null,
            note: "The creator's share of what is not paid out, and every rounding remainder.",
          })
        : d.person(share.to, "Contributor", { amount: amountOf(round.denom, share.amount), payer: null, note: "Its share of what is not paid out, in proportion to what it added." }),
    ),
  );
  return true;
}

async function loadRound(d: Draft, roundId: number): Promise<RoundInfo | undefined> {
  const round = await d.read(`round ${roundId}`, d.queries.round(roundId));
  if (round !== undefined) {
    const mode = round.mode === "merkle" ? ", Merkle mode" : "";
    d.fact("Round", `${round.id} ${quoted(round.title)}, ${round.status}, region ${round.region}, KYC level ${round.min_kyc} or more${mode}`);
    d.amount("Pool so far", round.denom, big(round.pool));
  }
  return round;
}

async function loadLines(d: Draft, roundId: number): Promise<RoundLine[] | undefined> {
  const listed = await d.read(`the lines of round ${roundId}`, d.queries.lines(roundId));
  if (listed?.partial) {
    d.complete = false;
    d.warn("caution", "LINES_PARTIAL", "Only part of the split could be listed. Check it before signing.");
  }
  return listed?.lines;
}

/** A message of one mode sent to a round of the other fails with the contract's own words. */
function requireMode(d: Draft, round: RoundInfo | undefined, mode: RoundInfo["mode"], action: string): void {
  if (round !== undefined && round.mode !== mode) {
    d.warn("refused", "WRONG_MODE", `The round is in ${round.mode} mode, and the contract cannot ${action} a round in ${round.mode} mode. It will refuse it.`);
  }
}

function requireCreator(d: Draft, round: RoundInfo | undefined, action: string): void {
  if (round !== undefined && round.creator !== d.scope.sender) {
    d.warn("refused", "NOT_CREATOR", `Only the round's creator (${round.creator}) may ${action}. The contract will refuse it.`);
  }
}

function requireStatus(d: Draft, round: RoundInfo | undefined, allowed: readonly RoundInfo["status"][], action: string): void {
  if (round !== undefined && !allowed.includes(round.status)) {
    d.warn("refused", "ROUND_STATE", `The round is ${round.status}, so it cannot ${action} now. The contract will refuse it.`);
  }
}

/** Funding, drafting and approving are open while block time is before `approve_by`. */
function requireBeforeApproveBy(d: Draft, round: RoundInfo | undefined, action: string): void {
  if (round === undefined) return;
  const now = d.now();
  if (now !== undefined && now >= round.approve_by) {
    d.warn("refused", "APPROVE_BY_PASSED", `The round stopped taking ${action} at ${timeText(round.approve_by)}. The contract will refuse it.`);
  }
}

/** Paying is open after quorum while block time is before `pay_by`. */
function requirePayWindow(d: Draft, round: RoundInfo | undefined): void {
  requireStatus(d, round, ["approved"], "pay out");
  if (round === undefined) return;
  const now = d.now();
  if (now !== undefined && now >= round.pay_by) {
    d.warn("refused", "PAY_BY_PASSED", `Payouts ended at ${timeText(round.pay_by)}. The contract will refuse it.`);
  }
}

function approverOf(d: Draft, round: RoundInfo | undefined): RoundInfo["approvers"][number] | undefined {
  const approver = round?.approvers.find((item) => item.address === d.scope.sender);
  if (round !== undefined && approver === undefined) {
    d.warn("refused", "NOT_APPROVER", "This address is not an approver of the round. The contract will refuse it.");
  }
  return approver;
}

/** A payee line with its live ME ID and whether a payout would skip it now. */
async function payeeLine(
  d: Draft,
  round: { region: string; min_kyc: number; denom: string },
  address: string,
  amount: Amount,
  label: string,
  did?: string,
): Promise<{ line: PersonLine; skip: string | null | undefined }> {
  const line = await d.person(address, label, { amount, payer: d.scope.contractAddress });
  const skip = line.me_id === null ? (line.holder === "person" ? undefined : "not a payable address") : skipReason(line.me_id, round.region, round.min_kyc, did);
  return { line: skip ? { ...line, note: `Would be skipped at payout now: ${skip}.` } : line, skip };
}

type Payee = Awaited<ReturnType<typeof payeeLine>>;

/** `line 2`, or `lines 1, 2 and 4` (1-based). */
const linesText = (lines: readonly RoundLine[]): string =>
  lines.length === 1 ? `line ${(lines[0]?.index ?? 0) + 1}` : `lines ${listText(lines.map((line) => String(line.index + 1)))}`;

/**
 * Records a payout batch: eligible lines are paid, ineligible ones skipped
 * (their share held for `refund_to`), unread ones left to the contract's own
 * read. Returns the sentence tail after "receive ...".
 */
async function payoutLines(d: Draft, round: RoundInfo, payees: readonly Payee[], merkle = false): Promise<{ eligible: number; paid: Amount; tail: string }> {
  const [one, many, retrier] = merkle ? ["leaf", "leaves", "a later claim"] : ["line", "lines", "a later pay_lines"];
  const sum = (list: readonly Payee[]): bigint => list.reduce((total, { line }) => total + big(line.amount?.base ?? "0"), 0n);
  const eligible = payees.filter(({ skip }) => skip === null);
  const skipped = payees.filter(({ skip }) => typeof skip === "string");
  const unchecked = payees.filter(({ skip }) => skip === undefined);
  // A skipped line is paid nothing now, so it carries no amount and no first-payment fact.
  await d.addRecipients(payees.map(({ line, skip }) => (typeof skip === "string" ? { ...line, amount: null, first_payment: null } : line)));
  const paid = d.amount("Paid now", round.denom, sum(eligible));
  if (skipped.length > 0) {
    d.amount(`Skipped now, held for the refund address unless ${retrier} pays it`, round.denom, sum(skipped));
    d.warn(
      "info",
      "SKIPS_RETRYABLE",
      merkle
        ? `A skipped leaf can be claimed again until the payout deadline (${timeText(round.pay_by)}); at close its share returns to ${returnsTo(round)}.`
        : `A skipped line can still be paid by pay_lines until the round closes; at close its share returns to ${returnsTo(round)}.`,
    );
  }
  if (unchecked.length > 0) d.amount("Not checked: paid or skipped as the contract reads their ME ID", round.denom, sum(unchecked));
  const tail = [
    skipped.length === 0 ? "" : `${plural(skipped.length, `${one} is`, `${many} are`)} skipped`,
    unchecked.length === 0 ? "" : `${plural(unchecked.length, one, many)} could not be checked`,
  ].filter((part) => part !== "");
  return { eligible: eligible.length, paid, tail: tail.length === 0 ? "" : `, and ${listText(tail)}` };
}

/** `65536` as `65,536`. */
const groupedDigits = (value: number): string => String(value).replace(/\B(?=(\d{3})+(?!\d))/g, ",");

/** Most payees of a Merkle tree an approve sheet reads ME IDs for (a lines-mode round has at most 200). */
export const MERKLE_SAMPLE_SIZE = 50;
/** How many of the sample are the largest lines; the rest spread evenly over the tree. */
const LARGEST_IN_SAMPLE = 10;

/**
 * The leaf indices an approve sheet shows for a tree whose lines have
 * `amounts`: every leaf when there are at most `size`, otherwise the
 * {@link LARGEST_IN_SAMPLE} largest (ties to the earlier leaf) and an even
 * spread over the rest, in index order. Deterministic, so every approver's
 * device shows the same people.
 */
export function merkleSample(amounts: readonly bigint[], size: number = MERKLE_SAMPLE_SIZE): number[] {
  const count = amounts.length;
  if (count <= size) return amounts.map((_, index) => index);
  const picked = new Set<number>();
  const largest = amounts
    .map((amount, index) => ({ amount, index }))
    .sort((a, b) => (a.amount === b.amount ? a.index - b.index : a.amount > b.amount ? -1 : 1))
    .slice(0, Math.min(LARGEST_IN_SAMPLE, size));
  for (const { index } of largest) picked.add(index);
  const spread = size - picked.size;
  for (let step = 0; step < spread && picked.size < size; step += 1) picked.add(Math.floor((step * count) / spread));
  for (let index = 0; picked.size < size && index < count; index += 1) picked.add(index);
  return [...picked].sort((a, b) => a - b);
}

/** What a tree must match: from the `seal_tree` message, or from the sealed round. */
interface TreeExpectation {
  readonly version: TreeVersion;
  readonly roundId: number;
  readonly splitVersion: number;
  readonly root: string;
  readonly lineCount: number;
  readonly total: bigint;
  /** The tree split hash the round holds or will hold. */
  readonly splitHash: string;
}

/**
 * Reads the round's published tree through the host, rebuilds it from its
 * lines and checks it against `expect`. Returns the tree only when every
 * check passes; any mismatch is a loud warning, and a missing reader, a
 * missing tree or a failed read leaves the explanation incomplete with
 * `unchecked` saying what that means for this message.
 */
async function checkedTree(
  d: Draft,
  expect: TreeExpectation,
  unchecked: { level: "danger" | "caution"; message: string; refusal: string },
): Promise<MerkleTree | undefined> {
  const notChecked = (why: string): undefined => {
    d.complete = false;
    d.warn(unchecked.level, "TREE_UNCHECKED", `${why} ${unchecked.message}`);
    return undefined;
  };
  const reader = d.scope.trees;
  if (reader === undefined) return notChecked("This device has no source for the round's published tree, so it could not check the lines behind the root.");
  const document = await d.read(`the published tree of round ${expect.roundId}`, reader.tree(expect.roundId));
  if (document === undefined) return notChecked("The round's published tree could not be read, so the lines behind the root were not checked.");
  if (document === null) return notChecked(`No tree is published for round ${expect.roundId}, so the lines behind the root were not checked.`);
  const rebuilt = readTreeDocument(document);
  if (!rebuilt.ok) {
    d.warn("danger", "TREE_INVALID", `The published tree does not rebuild: ${rebuilt.error.message}. ${unchecked.refusal}`);
    return undefined;
  }
  const tree = rebuilt.value;
  const differences = [
    tree.version === expect.version ? "" : `it is a version ${tree.version} tree, not version ${expect.version}`,
    tree.roundId === BigInt(expect.roundId) ? "" : `it is for round ${tree.roundId}, not ${expect.roundId}`,
    tree.splitVersion === BigInt(expect.splitVersion) ? "" : `it is for split version ${tree.splitVersion}, not ${expect.splitVersion}`,
    tree.rootHex === expect.root.toLowerCase() ? "" : `its lines hash to root ${tree.rootHex}, not ${expect.root.toLowerCase()}`,
    tree.lineCount === expect.lineCount ? "" : `it has ${tree.lineCount} lines, not ${expect.lineCount}`,
    tree.total === expect.total ? "" : `its lines add up to ${tree.total} base units, not ${expect.total}`,
    tree.splitHashHex === expect.splitHash.toLowerCase() ? "" : `its split hash is ${tree.splitHashHex}, not ${expect.splitHash.toLowerCase()}`,
  ].filter((text) => text !== "");
  if (differences.length > 0) {
    d.warn("danger", "TREE_MISMATCH", `The published tree does not match: ${listText(differences)}. ${unchecked.refusal}`);
    return undefined;
  }
  const blocked = tree.lines.flatMap((line, index) => (blockedModuleAccount(line.address) === undefined ? [] : [index + 1]));
  if (blocked.length > 0) {
    d.warn(
      "caution",
      "MODULE_ACCOUNT_LEAF",
      `${plural(blocked.length, "leaf pays", "leaves pay")} a module account the bank refuses to pay (leaf ${listText(blocked.slice(0, 10).map(String))}); a claim naming it fails, and its share returns at close.`,
    );
  }
  return tree;
}

/** `leaf 2`, or `leaves 1, 2 and 4` (1-based). */
const leavesText = (indices: readonly number[]): string =>
  indices.length === 1 ? `leaf ${(indices[0] ?? 0) + 1}` : `leaves ${listText(indices.map((index) => String(index + 1)))}`;

/**
 * The Merkle part of an approve sheet: rebuild the published tree, check it
 * against the sealed round and the hash being approved, and show a bounded
 * sample of payees with their live ME IDs. Returns the line count and total
 * the sentence names.
 */
async function approveTree(d: Draft, round: RoundInfo, named: string): Promise<{ count: number; total: bigint; checked: boolean }> {
  const total = big(round.total);
  d.fact("Root", round.root?.toLowerCase() ?? "none");
  d.fact("Lines", String(round.line_count));
  const version = roundTreeVersion(round);
  if (version === undefined) {
    d.warn("danger", "TREE_VERSION_UNKNOWN", `The round sealed a version ${String(round.tree_version)} tree, which this device cannot check. Do not approve.`);
    return { count: round.line_count, total, checked: false };
  }
  d.fact("Tree version", version === 2 ? "2: every node commits to its sum and the root to the total" : "1: the root fixes the lines, not their total");
  const sealedHash =
    round.root !== null && hexToBytes(round.root, 32) !== undefined
      ? treeSplitHashHex(BigInt(round.id), BigInt(round.split_version), round.root, round.line_count, total, version)
      : undefined;
  if (sealedHash !== undefined && round.split_hash !== null && round.split_hash.toLowerCase() !== sealedHash) {
    d.warn("danger", "SPLIT_HASH_MISMATCH", "The round's split hash is not the hash of its root, line count and total. Do not approve.");
  }
  const tree = await checkedTree(
    d,
    { version, roundId: round.id, splitVersion: round.split_version, root: round.root ?? "", lineCount: round.line_count, total, splitHash: named },
    {
      level: "danger",
      message:
        version === 2
          ? "The root fixes the total, but not who is paid: approving now approves payees this device has not seen. Do not approve until the published tree can be checked."
          : "The contract cannot add up the leaves: approving now approves payees this device has not seen. Do not approve until the published tree can be checked.",
      refusal: "Do not approve.",
    },
  );
  if (tree === undefined) return { count: round.line_count, total, checked: false };
  const sample = merkleSample(tree.lines.map((line) => BigInt(line.amount)));
  const payees = await Promise.all(
    sample.map((index) => {
      const line = tree.lines[index];
      return line === undefined ? undefined : payeeLine(d, round, line.address, amountOf(round.denom, BigInt(line.amount)), `Payee ${index + 1}`, line.did);
    }),
  );
  const shown = payees.flatMap((payee) => (payee === undefined ? [] : [payee]));
  await d.addRecipients(shown.map(({ line }) => line));
  d.fact(
    "Payees shown",
    sample.length === tree.lineCount
      ? `all ${tree.lineCount}, with their live ME IDs`
      : `${sample.length} of ${tree.lineCount} with their live ME IDs (the ${LARGEST_IN_SAMPLE} largest lines and an even spread); the published tree you checked holds the rest`,
  );
  const skipped = shown.filter(({ skip }) => skip);
  if (skipped.length > 0) {
    d.warn(
      "caution",
      "WOULD_SKIP",
      `${plural(skipped.length, "payee", "payees")} shown would be skipped if claimed now; their share would return to ${returnsTo(round)} unless they qualify again before the round closes.`,
    );
  }
  return { count: tree.lineCount, total: tree.total, checked: true };
}

export const ROUNDS_EXPLAINERS: Explainers<RoundsMessages> = {
  async create_round(d, m) {
    const pool = oneCoin(d, "Pool", m.denom);
    checkDenom(d, m.denom);
    if (!isRegion(m.region)) d.warn("refused", "BAD_REGION", `"${m.region}" is not a region id (1 to 32 of a-z, 0-9, underscore). The contract will refuse it.`);
    const minKyc = m.min_kyc ?? DEFAULT_MIN_KYC;
    if (minKyc < 1 || minKyc > 5) d.warn("refused", "BAD_MIN_KYC", "The minimum KYC level must be 1 to 5. The contract will refuse it.");
    if (!isValidText(m.title, TITLE_MAX_LEN) || m.title.trim().length === 0) {
      d.warn("refused", "BAD_TITLE", `The title must be 1 to ${TITLE_MAX_LEN} bytes of printable text, not only spaces. The contract will refuse it.`);
    }
    checkHash(d, m.purpose_hash, "The purpose hash");
    const now = d.now();
    if (now !== undefined) {
      if (m.approve_by <= now) {
        d.warn("refused", "TIME_PASSED", `The approval deadline (${timeText(m.approve_by)}) is not in the future. The contract will refuse it.`);
      } else if (m.approve_by > now + MAX_APPROVE_WINDOW_SECS) {
        d.warn("refused", "APPROVE_BY_TOO_LATE", `The approval deadline may be at most ${durationText(MAX_APPROVE_WINDOW_SECS)} from now (${timeText(now + MAX_APPROVE_WINDOW_SECS)}). The contract will refuse it.`);
      }
    }
    const payWindow = m.pay_by - m.approve_by;
    if (payWindow < MIN_PAY_WINDOW_SECS || payWindow > MAX_PAY_WINDOW_SECS) {
      d.warn(
        "refused",
        "BAD_PAY_WINDOW",
        `The payout deadline must be ${durationText(MIN_PAY_WINDOW_SECS)} to ${durationText(MAX_PAY_WINDOW_SECS)} after the approval deadline. The contract will refuse it.`,
      );
    } else if (payWindow < 86_400) {
      d.warn("caution", "SHORT_PAY_WINDOW", `Payees get only ${durationText(payWindow)} between approval and the payout deadline; a real round should allow at least a day.`);
    }
    if (m.approvers.length < MIN_QUORUM || m.approvers.length > MAX_APPROVERS) {
      d.warn("refused", "APPROVER_COUNT", `A round has ${MIN_QUORUM} to ${MAX_APPROVERS} approvers; this one names ${m.approvers.length}. The contract will refuse it.`);
    }
    if (m.quorum < MIN_QUORUM || m.quorum > m.approvers.length) {
      d.warn("refused", "BAD_QUORUM", `The quorum must be at least ${MIN_QUORUM} and at most the number of approvers (${m.approvers.length}). The contract will refuse it.`);
    }
    const [me] = await d.addParties([d.party(d.scope.sender, "You (the creator)")]);
    if (me?.me_id) gateMeId(d, me.me_id, "this address", "tier");
    const approvers = await d.addParties(
      m.approvers.map((address, index) =>
        checkAddress(d, address, `Approver ${index + 1}`) ? d.party(address, `Approver ${index + 1}`, "Fixed for the life of the round, pinned to the ME ID read now.") : d.person(address, `Approver ${index + 1}`),
      ),
    );
    const dids = new Set<string>();
    for (const approver of approvers) {
      const view = approver.me_id;
      if (view !== null) gateMeId(d, view, `approver ${approver.address}`, "tier");
      if (view?.status === "active" || view?.status === "inactive") {
        if (dids.has(view.did)) d.warn("refused", "SAME_PERSON", `Two approvers share ME ID ${view.did}; each person may approve once. The contract will refuse it.`);
        dids.add(view.did);
      }
    }
    // A round created on tab-rounds 0.4.0 returns what it does not pay pro rata: the creator's share to
    // the refund address, each later contributor's to that contributor. On 0.3.0 all of it goes to the refund address.
    const generation = await generationOf(d, "tab-rounds");
    if (generation === "unknown") {
      d.warn("caution", "RETURN_RULE_UNKNOWN", "On tab-rounds 0.4.0 anyone who adds to this round later gets their own share of what is not paid out back; on 0.3.0 all of it goes to the refund address.");
    }
    if (m.refund_to === d.scope.contractAddress) {
      d.warn("refused", "REFUND_TO_CONTRACT", "The refund address may not be the round contract itself. The contract will refuse it.");
    } else if (checkPayable(d, m.refund_to, "The refund address")) {
      await d.addParties([
        d.party(
          m.refund_to,
          "Refund address",
          generation === "newer"
            ? "Gets back the creator's share of anything not paid out; anyone who adds to the pool later gets their own share back."
            : "Gets back everything not paid out.",
        ),
      ]);
    }
    if (m.refund_to !== d.scope.sender) {
      d.warn("caution", "REFUND_ELSEWHERE", `${generation === "newer" ? "Your share of anything" : "Anything"} not paid out goes to ${m.refund_to}, not to you.`);
    }
    if (pool !== undefined) {
      await d.addRecipients([d.tabContract(d.scope.contractAddress, "The round's pool", pool.shown, "Held by tab-rounds until the approved split is paid or the round closes.")]);
    }
    d.fact("Approve by", timeText(m.approve_by));
    d.fact("Pay by", timeText(m.pay_by));
    d.fact("Purpose hash", m.purpose_hash.toLowerCase());
    const merkle = m.mode === "merkle";
    if (merkle) {
      d.fact(
        "Mode",
        `Merkle: the payout lines stay off chain and the round holds one root over up to ${groupedDigits(MAX_TREE_LINES)} lines; anyone pays each line with a claim that proves it against the root`,
      );
      d.warn(
        "info",
        "MERKLE_MODE",
        "In Merkle mode you publish the full list of lines with the tree; approvers' devices rebuild it before approving, and payees or a keeper claim each line with its proof. The mode is fixed for the life of the round.",
      );
    }
    const paid = merkle
      ? `paid by claims once ${m.quorum} of ${m.approvers.length} approvers approve its Merkle tree by ${timeText(m.approve_by)}`
      : `paid once ${m.quorum} of ${m.approvers.length} approvers approve by ${timeText(m.approve_by)}`;
    d.sentence = `You create the payout round ${quoted(m.title)} with a pool of ${pool?.shown.display ?? "nothing"} for people in region ${m.region} with KYC level ${minKyc} or more, ${paid}.`;
  },

  async fund(d, m) {
    const round = await loadRound(d, m.round_id);
    const coin = oneCoin(d, "You add", round?.denom);
    requireStatus(d, round, ["open", "drafting", "sealed"], "take funds");
    requireBeforeApproveBy(d, round, "funds");
    if (round !== undefined && round.return_rule === "pro_rata") {
      const known = round.contributions?.some((c) => c.funder === d.scope.sender) ?? false;
      if (!known && round.contributions !== undefined && round.contributions.length >= MAX_FUNDERS) {
        d.warn("refused", "TOO_MANY_FUNDERS", `This round already has ${MAX_FUNDERS} contributors, the most a round holds; only they can add to it. The contract will refuse it.`);
      } else if (blockedModuleAccount(d.scope.sender) !== undefined) {
        d.warn("refused", "BLOCKED_RECIPIENT", "The sender is a module account the bank refuses to pay, so its share could never come back. The contract will refuse it.");
      } else {
        d.warn("info", "FUNDS_COME_BACK", "Your share of whatever the round does not pay out comes back to you when it closes or is cancelled, in proportion to what you added; on cancel, all of it.");
      }
    } else if (round !== undefined && round.refund_to !== d.scope.sender) {
      d.warn("caution", "REFUND_ELSEWHERE", `Your funds join the pool on the creator's terms: anything not paid out, even on cancel, goes to ${round.refund_to}, not back to you.`);
    }
    if (coin !== undefined) {
      await d.addRecipients([d.tabContract(d.scope.contractAddress, "The round's pool", coin.shown, "Held by tab-rounds until the approved split is paid or the round closes.")]);
    }
    d.sentence = `You add ${coin?.shown.display ?? "a coin"} to the pool of ${round === undefined ? `round ${m.round_id}` : roundName(round)}.`;
  },

  async propose_split(d, m) {
    noFunds(d);
    checkHash(d, m.records_hash, "The records hash");
    checkHash(d, m.draft_hash, "The draft hash");
    const round = await loadRound(d, m.round_id);
    requireCreator(d, round, "propose a split");
    requireStatus(d, round, ["open", "drafting", "sealed"], "take a new split");
    requireBeforeApproveBy(d, round, "new splits");
    if (round !== undefined && (round.line_count > 0 || round.approvals > 0)) {
      d.warn("caution", "CLEARS_SPLIT", `This clears the ${plural(round.line_count, "line", "lines")} and ${plural(round.approvals, "approval", "approvals")} of split version ${round.split_version}.`);
    }
    d.fact("Records hash", m.records_hash.toLowerCase());
    d.fact("Draft hash", m.draft_hash.toLowerCase());
    const version = round === undefined ? "a new split version" : `split version ${round.split_version + 1}`;
    d.sentence = `You open ${version} of ${round === undefined ? `round ${m.round_id}` : roundName(round)}, drafted from task records with the hash shown.`;
  },

  async append_lines(d, m) {
    noFunds(d);
    if (m.lines.length === 0 || m.lines.length > MAX_LINES_PER_APPEND) {
      d.warn("refused", "LINE_COUNT", `One message adds 1 to ${MAX_LINES_PER_APPEND} lines; this one has ${m.lines.length}. The contract will refuse it.`);
    }
    const [round, existing] = await Promise.all([loadRound(d, m.round_id), loadLines(d, m.round_id)]);
    requireCreator(d, round, "add lines");
    requireMode(d, round, "lines", "append lines to");
    requireStatus(d, round, ["drafting"], "take lines");
    requireBeforeApproveBy(d, round, "lines");
    if (existing !== undefined && existing.length + m.lines.length > MAX_LINES_PER_ROUND) {
      d.warn("refused", "TOO_MANY_LINES", `A round holds at most ${MAX_LINES_PER_ROUND} lines. The contract will refuse it.`);
    }
    const denom = round?.denom;
    let total = 0n;
    const seen = new Set<string>(existing?.map((line) => line.address) ?? []);
    for (const line of m.lines) {
      total += big(line.amount);
      if (big(line.amount) === 0n) d.warn("refused", "ZERO_AMOUNT", `The line for ${line.address} has a zero amount. The contract will refuse it.`);
      if (fromHex(line.note_hash)?.length !== 32) d.warn("refused", "BAD_HASH", `The note hash for ${line.address} is not 32 bytes. The contract will refuse it.`);
      if (seen.has(line.address)) d.warn("refused", "DUPLICATE_PAYEE", `${line.address} already has a line in this split. The contract will refuse it.`);
      seen.add(line.address);
      checkPayable(d, line.address, "A payee");
    }
    if (round !== undefined) {
      const payees = await Promise.all(m.lines.map((line, index) => payeeLine(d, round, line.address, amountOf(round.denom, big(line.amount)), `Payee ${(existing?.length ?? 0) + index + 1}`)));
      const known = new Set(existing?.map((line) => line.did) ?? []);
      const dids = new Set<string>();
      for (const { line, skip } of payees) {
        if (skip) d.warn("refused", "PAYEE_NOT_ELIGIBLE", `${line.address}: ${skip}. The contract will refuse the whole message.`);
        const view = line.me_id;
        if (view?.status === "active" || view?.status === "inactive") {
          if (known.has(view.did) || dids.has(view.did)) d.warn("refused", "DUPLICATE_PERSON", `${line.address} is ${view.did}, who already has a line. The contract will refuse it.`);
          dids.add(view.did);
        }
      }
      await d.addRecipients(payees.map(({ line }) => line));
    }
    // Without the round the denom is unknown: the total is shown in bare base units, never guessed as MEC.
    const shown = denom === undefined ? d.amount("These lines (the round could not be read, so the denom is unknown)", "", total) : d.amount("These lines", denom, total);
    d.warn("info", "NOT_PAID_YET", "Nothing is paid now: lines are paid only after the split is sealed, approved by quorum and paid out.");
    d.sentence = `You add ${plural(m.lines.length, "payee line", "payee lines")} totalling ${shown.display} to ${round === undefined ? `round ${m.round_id}` : `split version ${round.split_version} of ${roundName(round)}`}.`;
  },

  async seal_split(d, m) {
    noFunds(d);
    const [round, lines] = await Promise.all([loadRound(d, m.round_id), loadLines(d, m.round_id)]);
    requireCreator(d, round, "seal the split");
    requireMode(d, round, "lines", "seal lines of");
    requireStatus(d, round, ["drafting"], "be sealed");
    requireBeforeApproveBy(d, round, "seals");
    if (round?.mode === "merkle") {
      d.sentence = `You fix the lines of ${roundName(round)}, a Merkle round, whose split is sealed only as a tree.`;
      return;
    }
    if (round === undefined || lines === undefined) {
      d.sentence = `You fix the split of round ${m.round_id} so approvers can approve it.`;
      return;
    }
    const total = lines.reduce((sum, line) => sum + big(line.amount), 0n);
    const shown = d.amount("Split total", round.denom, total);
    if (total > big(round.pool)) d.warn("refused", "ABOVE_POOL", "The split totals more than the pool. The contract will refuse it.");
    else if (total < big(round.pool)) {
      const rest = d.amount(unallocatedLabel(round), round.denom, big(round.pool) - total);
      d.warn("info", "UNALLOCATED", `${rest.display} of the pool is not in the split and returns to ${returnsTo(round)} at close.`);
    }
    d.fact("Split hash", splitHash(round.id, round.split_version, lines));
    d.sentence = `You fix split version ${round.split_version} of ${roundName(round)}: ${plural(lines.length, "line", "lines")} totalling ${shown.display}, which approvers then approve by its hash.`;
  },

  async seal_tree(d, m) {
    noFunds(d);
    checkHash(d, m.root, "The root");
    const root = m.root.toLowerCase();
    const rootOk = hexToBytes(root, 32) !== undefined;
    const countOk = m.line_count >= 1 && m.line_count <= MAX_TREE_LINES;
    if (!countOk) d.warn("refused", "TREE_SIZE", `A tree holds 1 to ${groupedDigits(MAX_TREE_LINES)} lines; this one names ${m.line_count}. The contract will refuse it.`);
    const total = big(m.total);
    if (total === 0n) d.warn("refused", "ZERO_TOTAL", "The total is zero. The contract will refuse it.");
    const round = await loadRound(d, m.round_id);
    requireCreator(d, round, "seal the tree");
    requireMode(d, round, "merkle", "seal a tree for");
    requireStatus(d, round, ["drafting"], "be sealed");
    requireBeforeApproveBy(d, round, "seals");
    d.fact("Root", root);
    d.fact("Lines", String(m.line_count));
    if (round === undefined) {
      d.sentence = `You fix the Merkle tree of round ${m.round_id}: ${plural(m.line_count, "line", "lines")} under the root shown, which approvers then approve by its hash.`;
      return;
    }
    const shown = d.amount("Split total", round.denom, total);
    if (total > big(round.pool)) d.warn("refused", "ABOVE_POOL", "The tree totals more than the pool. The contract will refuse it.");
    else if (total < big(round.pool)) {
      const rest = d.amount(unallocatedLabel(round), round.denom, big(round.pool) - total);
      d.warn("info", "UNALLOCATED", `${rest.display} of the pool is not in the tree and returns to ${returnsTo(round)} at close.`);
    }
    // The version and, for version 2, the top hash the root must commit to with the total.
    const asked = m.tree_version ?? 1;
    const version: TreeVersion | undefined = asked === 1 || asked === 2 ? asked : undefined;
    const top = m.top_hash === null || m.top_hash === undefined ? undefined : m.top_hash.toLowerCase();
    let versionOk = version !== undefined;
    // tab-rounds 0.3.0 seals only version 1 trees and knows neither field, so it refuses a seal naming either.
    if (m.tree_version !== undefined || m.top_hash !== undefined) {
      const generation = await generationOf(d, "tab-rounds");
      if (generation === "older") {
        d.warn("refused", "TREE_FIELDS_UNKNOWN", "tab-rounds 0.3.0 seals only version 1 trees and refuses a seal that names tree_version or top_hash, even as null. The contract will refuse it.");
        versionOk = false;
      } else if (generation === "unknown") {
        d.warn("caution", "TREE_FIELDS_NEED_040", "Only tab-rounds 0.4.0 takes tree_version and top_hash; 0.3.0 refuses the seal.");
      }
    }
    if (version === undefined) d.warn("refused", "TREE_VERSION", `Tree version ${asked} is not known: a seal takes version 1 or 2. The contract will refuse it.`);
    else if (version === 1 && top !== undefined) {
      d.warn("refused", "TOP_HASH", "A version 1 tree takes no top hash. The contract will refuse it.");
      versionOk = false;
    } else if (version === 2) {
      const topBytes = top === undefined ? undefined : hexToBytes(top, 32);
      if (topBytes === undefined) {
        d.warn("refused", "TOP_HASH", "A version 2 tree needs the 32-byte hash of its top. The contract will refuse it.");
        versionOk = false;
      } else if (rootOk && toHex(merkleRootV2(topBytes, total)) !== root) {
        d.warn("refused", "ROOT_NOT_OVER_TOTAL", "The root does not commit to this total. The contract will refuse it.");
        versionOk = false;
      }
    }
    if (version !== undefined) d.fact("Tree version", version === 2 ? "2: every node commits to its sum and the root to the total" : "1: the root fixes the lines, not their total");
    if (rootOk && countOk && versionOk && version !== undefined) {
      const hash = treeSplitHashHex(BigInt(round.id), BigInt(round.split_version), root, m.line_count, total, version);
      d.fact("Split hash approvers will approve", hash);
      const tree = await checkedTree(
        d,
        { version, roundId: round.id, splitVersion: round.split_version, root, lineCount: m.line_count, total, splitHash: hash },
        {
          level: "caution",
          message:
            version === 2
              ? "The root fixes the total, so claims can never pay more than it; approvers will check who is paid against the tree you publish before approving."
              : "The contract cannot add up the leaves; approvers will check the tree you publish against this root before approving.",
          refusal: "Do not seal this root.",
        },
      );
      if (tree !== undefined) d.fact("Lines checked", `the tree rebuilds to this root: ${plural(tree.lineCount, "line", "lines")}, each address and each DID once, totalling ${shown.display}`);
    }
    d.warn("info", "NOT_PAID_YET", "Nothing is paid now: leaves are paid only by claims after approvers approve the tree's hash.");
    d.sentence = `You fix split version ${round.split_version} of ${roundName(round)} as a Merkle tree of ${plural(m.line_count, "line", "lines")} totalling ${shown.display}: the lines stay off chain, approvers approve the tree's hash, and each payee is paid by a claim with a proof.`;
  },

  async approve_split(d, m) {
    noFunds(d);
    const round = await loadRound(d, m.round_id);
    // A Merkle round lists no lines on chain: its sheet reads the published tree instead.
    const merkle = round?.mode === "merkle";
    const lines = merkle ? undefined : await loadLines(d, m.round_id);
    const approver = approverOf(d, round);
    requireStatus(d, round, ["sealed"], "be approved");
    requireBeforeApproveBy(d, round, "approvals");
    const [me] = await d.addParties([d.party(d.scope.sender, "You (an approver)")]);
    if (me?.me_id) gateMeId(d, me.me_id, "this address", "tier");
    const myDid = me?.me_id?.status === "active" || me?.me_id?.status === "inactive" ? me.me_id.did : undefined;
    if (approver !== undefined && myDid !== undefined && myDid !== approver.did) {
      d.warn("refused", "OTHER_DID", `This approver was recorded as ME ID ${approver.did}, but the address now holds ${myDid}. The contract will refuse it.`);
    }
    const named = m.split_hash.toLowerCase();
    d.fact("Split hash you approve", named);
    if (round === undefined || (!merkle && lines === undefined)) {
      d.sentence = `You approve the split of round ${m.round_id} with the hash shown.`;
      return;
    }
    if (round.split_hash !== null && round.split_hash.toLowerCase() !== named) {
      d.warn("refused", "HASH_MISMATCH", "The hash you approve is not the sealed split's hash. The contract will refuse it.");
    }
    let split: { count: number; total: bigint; checked: boolean };
    if (lines === undefined) split = await approveTree(d, round, named);
    else {
      const recomputed = splitHash(round.id, round.split_version, lines);
      if (recomputed !== named) {
        d.warn("danger", "LINES_MISMATCH", "The lines on chain do not hash to the hash you approve. Do not approve.");
      }
      const payees = await Promise.all(lines.map((line) => payeeLine(d, round, line.address, amountOf(round.denom, big(line.amount)), `Payee ${line.index + 1}`, line.did)));
      await d.addRecipients(payees.map(({ line }) => line));
      const skipped = payees.filter(({ skip }) => skip);
      if (skipped.length > 0) {
        d.warn("caution", "WOULD_SKIP", `${plural(skipped.length, "payee", "payees")} would be skipped if paid now; their share would return to ${returnsTo(round)} unless they qualify again before the round closes.`);
      }
      split = { count: lines.length, total: lines.reduce((sum, line) => sum + big(line.amount), 0n), checked: true };
    }
    // The approval that reaches quorum makes the contract re-read every earlier approver and drop stale ones.
    if (round.approvals + 1 >= round.quorum) {
      const earlier = await d.read(`the approvals of round ${round.id}`, d.queries.approvals(round.id));
      const others = (earlier ?? []).filter((item) => item.address !== d.scope.sender);
      const views = await Promise.all(others.map(async (item) => ({ item, view: await d.meIdView(item.address) })));
      let live = 1;
      for (const { item, view } of views) {
        const stale =
          view.status === "none"
            ? "no ME ID"
            : view.status === "inactive"
              ? "an inactive ME ID"
              : view.status === "active" && view.kyc_level === 0
                ? "KYC level 0"
                : view.status === "active" && view.did !== item.did
                  ? `another ME ID than the recorded ${item.did}`
                  : undefined;
        if (stale === undefined) {
          if (view.status !== "unread") live += 1;
          continue;
        }
        d.warn("caution", "APPROVAL_WOULD_DROP", `The earlier approval by ${item.address} would be dropped: that address now has ${stale}.`);
      }
      if (earlier !== undefined && views.every(({ view }) => view.status !== "unread")) {
        d.fact("Approvals", `${live} of ${round.quorum} needed, counting yours`);
        if (live < round.quorum) d.warn("info", "QUORUM_NOT_YET", "After dropping stale approvals the round would still lack quorum; it stays sealed for more approvals.");
      }
    } else {
      d.fact("Approvals", `${round.approvals + 1} of ${round.quorum} needed, counting yours`);
    }
    const shown = d.amount("Split total", round.denom, split.total);
    d.sentence = merkle
      ? `You approve split version ${round.split_version} of ${roundName(round)}: a Merkle tree of ${plural(split.count, "line", "lines")} paying ${shown.display} in total from the pool, ${
          split.checked ? "rebuilt and checked on this device" : "which this device could not check"
        }.`
      : `You approve split version ${round.split_version} of ${roundName(round)}: ${plural(split.count, "person", "people")} receive ${shown.display} in total from the pool.`;
  },

  async revoke_approval(d, m) {
    noFunds(d);
    const round = await loadRound(d, m.round_id);
    approverOf(d, round);
    requireStatus(d, round, ["sealed"], "lose an approval");
    d.sentence = `You withdraw your approval of ${round === undefined ? `round ${m.round_id}` : `split version ${round.split_version} of ${roundName(round)}`}.`;
  },

  async pay(d, m) {
    noFunds(d);
    const limit = m.limit ?? MAX_PAY_PER_CALL;
    if (limit < 1 || limit > MAX_PAY_PER_CALL) d.warn("refused", "BAD_LIMIT", `The limit must be 1 to ${MAX_PAY_PER_CALL}. The contract will refuse it.`);
    const [round, lines] = await Promise.all([loadRound(d, m.round_id), loadLines(d, m.round_id)]);
    requireMode(d, round, "lines", "pay");
    requirePayWindow(d, round);
    if (round?.mode === "merkle") {
      d.sentence = `You pay out ${roundName(round)}, a Merkle round, whose leaves are paid only by claims.`;
      return;
    }
    if (round === undefined || lines === undefined) {
      d.sentence = `You pay out up to ${limit} pending lines of round ${m.round_id}.`;
      return;
    }
    // `pay` walks from the cursor, passing over lines `pay_lines` already paid or skipped, and counts only pending ones.
    const pending = lines.filter((line) => line.index >= round.cursor && line.state === "pending");
    const batch = pending.slice(0, Math.min(Math.max(limit, 1), MAX_PAY_PER_CALL));
    if (batch.length === 0) {
      d.warn("refused", "NOTHING_TO_PAY", "No line is pending: every line is already paid or skipped. The contract will refuse it.");
      d.sentence = `You pay out ${roundName(round)}, but no line is pending.`;
      return;
    }
    const payees = await Promise.all(batch.map((line) => payeeLine(d, round, line.address, amountOf(round.denom, big(line.amount)), `Payee ${line.index + 1}`, line.did)));
    const outcome = await payoutLines(d, round, payees);
    d.sentence = `You pay out ${linesText(batch)} of ${roundName(round)}: ${plural(outcome.eligible, "person receives", "people receive")} ${outcome.paid.display}${outcome.tail}.`;
  },

  async pay_lines(d, m) {
    noFunds(d);
    if (m.indices.length === 0 || m.indices.length > MAX_PAY_PER_CALL) {
      d.warn("refused", "INDEX_COUNT", `Name 1 to ${MAX_PAY_PER_CALL} lines; this message names ${m.indices.length}. The contract will refuse it.`);
    }
    const seen = new Set<number>();
    for (const index of m.indices) {
      if (seen.has(index)) d.warn("refused", "DUPLICATE_INDEX", `Line ${index + 1} is named twice. The contract will refuse it.`);
      seen.add(index);
    }
    const [round, lines] = await Promise.all([loadRound(d, m.round_id), loadLines(d, m.round_id)]);
    requireMode(d, round, "lines", "pay lines of");
    requirePayWindow(d, round);
    if (round?.mode === "merkle") {
      d.sentence = `You pay named lines of ${roundName(round)}, a Merkle round, whose leaves are paid only by claims.`;
      return;
    }
    if (round === undefined || lines === undefined) {
      d.sentence = `You pay out ${plural(m.indices.length, "named line", "named lines")} of round ${m.round_id}.`;
      return;
    }
    const byIndex = new Map(lines.map((line) => [line.index, line]));
    const missing = [...seen].filter((index) => index >= round.line_count || !byIndex.has(index));
    if (missing.length > 0) {
      d.warn("refused", "NO_SUCH_LINE", `The split has no line ${listText(missing.map((index) => String(index + 1)))}. The contract will refuse it.`);
    }
    const named = [...seen].sort((a, b) => a - b).flatMap((index) => byIndex.get(index) ?? []);
    const alreadyPaid = named.filter((line) => line.state === "paid");
    const retried = named.filter((line) => typeof line.state === "object");
    const batch = named.filter((line) => line.state !== "paid");
    if (alreadyPaid.length > 0) {
      d.warn("info", "PASSED_OVER", `${plural(alreadyPaid.length, "named line is", "named lines are")} already paid and will be passed over (line ${listText(alreadyPaid.map((line) => String(line.index + 1)))}).`);
    }
    if (retried.length > 0) d.fact("Retried", `${plural(retried.length, "line skipped before is", "lines skipped before are")} checked again: line ${listText(retried.map((line) => String(line.index + 1)))}`);
    if (named.length === 0) {
      d.sentence = `You name no line of ${roundName(round)} to pay.`;
      return;
    }
    if (batch.length === 0) {
      d.warn("refused", "NOTHING_TO_PAY", "Every named line is already paid. The contract will refuse it.");
      d.sentence = `You pay named lines of ${roundName(round)}, but every one is already paid.`;
      return;
    }
    const payees = await Promise.all(batch.map((line) => payeeLine(d, round, line.address, amountOf(round.denom, big(line.amount)), `Payee ${line.index + 1}`, line.did)));
    const outcome = await payoutLines(d, round, payees);
    d.sentence = `You pay out ${linesText(batch)} of ${roundName(round)}: ${plural(outcome.eligible, "person receives", "people receive")} ${outcome.paid.display}${outcome.tail}.`;
  },

  async claim(d, m) {
    noFunds(d);
    if (m.claims.length === 0 || m.claims.length > MAX_CLAIMS_PER_CALL) {
      d.warn("refused", "CLAIM_COUNT", `One claim pays 1 to ${MAX_CLAIMS_PER_CALL} leaves; this message names ${m.claims.length}. The contract will refuse it.`);
    }
    const seen = new Set<number>();
    const distinct = m.claims.filter((item) => {
      if (seen.has(item.index)) {
        d.warn("refused", "DUPLICATE_INDEX", `Leaf ${item.index + 1} is named twice. The contract will refuse it.`);
        return false;
      }
      seen.add(item.index);
      return true;
    });
    // Reads stay bounded whatever the message holds: only the first 50 leaves are examined.
    const unique = distinct.slice(0, MAX_CLAIMS_PER_CALL);
    if (distinct.length > unique.length) d.fact("Examined", `the first ${unique.length} of ${distinct.length} named leaves`);
    const round = await loadRound(d, m.round_id);
    requireMode(d, round, "merkle", "claim from");
    requirePayWindow(d, round);
    d.warn("info", "PAYS_PAYEES", "Anyone may send a claim: each leaf's amount goes to that leaf's payee, whoever sends it.");
    if (round === undefined || round.mode !== "merkle") {
      d.sentence = `You claim ${plural(m.claims.length, "leaf", "leaves")} of ${round === undefined ? `round ${m.round_id}` : `${roundName(round)}, a lines round,`} for their payees.`;
      return;
    }
    const version = roundTreeVersion(round);
    const root = round.root === null || version === undefined ? undefined : hexToBytes(round.root, 32);
    const missing = unique.filter((item) => item.index >= round.line_count);
    if (missing.length > 0) {
      d.warn("refused", "NO_SUCH_LINE", `The tree has no ${leavesText(missing.map((item) => item.index))}. The contract will refuse it.`);
    }
    const inTree = unique.filter((item) => item.index < round.line_count);
    // Every proof is checked against the sealed root here, as the contract will: one bad proof fails the whole message.
    let proven = 0;
    const unproven = new Set<number>();
    for (const item of inTree) {
      const label = `Leaf ${item.index + 1}`;
      if (blockedModuleAccount(item.address) !== undefined) {
        d.warn("refused", "BLOCKED_RECIPIENT", `${label} pays ${item.address}, a module account the bank refuses to pay. The contract will refuse the whole message.`);
      }
      if (root === undefined) continue;
      const line = { address: item.address, did: item.did, amount: item.amount, note_hash: item.note_hash.toLowerCase() };
      const checked = checkMerkleLine(line, item.index);
      if (!checked.ok) {
        d.warn("refused", "BAD_LEAF", `${label} is malformed (${checked.error.message}). The contract will refuse the whole message.`);
        unproven.add(item.index);
        continue;
      }
      // In the round's own tree version: 32-byte hashes in version 1, 48-byte values adding up to the total in version 2.
      if (!verifyClaimForRound({ index: item.index, ...line, proof: item.proof }, round)) {
        d.warn("refused", "BAD_PROOF", `The proof of ${label.toLowerCase()} does not lead to the sealed root. The contract will refuse the whole message.`);
        unproven.add(item.index);
        continue;
      }
      proven += 1;
    }
    if (root === undefined) {
      if (version === undefined) {
        d.complete = false;
        d.warn("caution", "TREE_VERSION_UNKNOWN", `The round sealed a version ${String(round.tree_version)} tree, which this device cannot check, so the proofs were not checked.`);
      } else if (round.status === "approved") {
        d.complete = false;
        d.warn("caution", "NO_ROOT", "The round shows no sealed root, so the proofs were not checked.");
      }
    } else if (inTree.length > 0) {
      d.fact("Proofs", `${proven} of ${inTree.length} lead to the sealed root ${round.root?.toLowerCase() ?? ""}`);
    }
    const states = await Promise.all(inTree.map((item) => d.read(`the state of leaf ${item.index + 1} of round ${round.id}`, d.queries.claimState(round.id, item.index))));
    const named = inTree.map((item, position) => ({ item, state: states[position] }));
    const alreadyPaid = named.filter(({ state }) => state === "paid");
    const retried = named.filter(({ state }) => typeof state === "object");
    // A leaf whose proof fails is never counted as paid: it is shown with no amount.
    const batch = named.filter(({ item, state }) => state !== "paid" && !unproven.has(item.index));
    const failing = named.filter(({ item, state }) => state !== "paid" && unproven.has(item.index));
    if (alreadyPaid.length > 0) {
      d.warn("info", "PASSED_OVER", `${plural(alreadyPaid.length, "named leaf is", "named leaves are")} already paid and will be passed over (${leavesText(alreadyPaid.map(({ item }) => item.index))}).`);
    }
    if (retried.length > 0) d.fact("Retried", `${plural(retried.length, "leaf skipped before is", "leaves skipped before are")} checked again: ${leavesText(retried.map(({ item }) => item.index))}`);
    if (named.length === 0) {
      d.sentence = `You name no leaf of ${roundName(round)} to claim.`;
      return;
    }
    const notPaid = failing.map(({ item }) =>
      d.person(item.address, `Leaf ${item.index + 1}`, { amount: null, payer: null, note: "Not paid: this leaf does not prove against the sealed root." }),
    );
    if (batch.length === 0 && failing.length === 0) {
      d.warn("refused", "NOTHING_TO_PAY", "Every named leaf is already paid. The contract will refuse it; if every leaf is processed, close the round instead.");
      d.sentence = `You claim leaves of ${roundName(round)}, but every one is already paid.`;
      return;
    }
    // `paid + skipped` grows only by leaves processed for the first time, and never passes the sealed total.
    if (states.every((state) => state !== undefined)) {
      const fresh = batch.filter(({ state }) => state === "pending").reduce((sum, { item }) => sum + big(item.amount), 0n);
      if (big(round.paid) + big(round.skipped) + fresh > big(round.total)) {
        d.warn("refused", "ABOVE_TOTAL", `These claims would take paid and skipped past the sealed total of ${amountOf(round.denom, big(round.total)).display}. The contract will refuse the whole message.`);
      }
    }
    const payees = await Promise.all(batch.map(({ item }) => payeeLine(d, round, item.address, amountOf(round.denom, big(item.amount)), `Leaf ${item.index + 1}`, item.did)));
    const dids = new Map<string, number>();
    batch.forEach(({ item }, position) => {
      if (payees[position]?.skip !== null) return;
      const first = dids.get(item.did);
      if (first !== undefined) {
        d.warn("refused", "DUPLICATE_PERSON", `Leaves ${first + 1} and ${item.index + 1} both pay ME ID ${item.did}; a person is paid once per round. The contract will refuse the whole message.`);
      } else dids.set(item.did, item.index);
    });
    const own = batch.filter(({ item }) => item.address === d.scope.sender);
    if (own.length > 0) d.warn("info", "PAYS_SENDER", `This address is the payee of ${leavesText(own.map(({ item }) => item.index))}, so that share comes to you.`);
    const outcome = await payoutLines(d, round, payees, true);
    await d.addRecipients(notPaid);
    const failed = failing.length === 0 ? "" : `; ${plural(failing.length, "leaf does", "leaves do")} not prove, so the contract refuses the whole message`;
    d.sentence =
      batch.length === 0
        ? `You claim ${leavesText(failing.map(({ item }) => item.index))} of ${roundName(round)}, but no named leaf proves against the sealed root, so the contract refuses the message.`
        : `You claim ${leavesText(batch.map(({ item }) => item.index))} of ${roundName(round)} for their payees: ${plural(outcome.eligible, "person receives", "people receive")} ${outcome.paid.display}${outcome.tail}${failed}.`;
  },

  async close_round(d, m) {
    noFunds(d);
    const round = await loadRound(d, m.round_id);
    if (round === undefined) {
      d.sentence = `You close round ${m.round_id} and return what is left to its refund address.`;
      return;
    }
    requireStatus(d, round, ["open", "drafting", "sealed", "approved"], "close");
    const now = d.now();
    const allPaid = round.processed >= round.line_count && big(round.skipped) === 0n;
    const opensAt = round.status === "approved" ? (allPaid ? undefined : round.pay_by) : round.approve_by;
    if (now !== undefined && opensAt !== undefined && now < opensAt && ["open", "drafting", "sealed", "approved"].includes(round.status)) {
      const why =
        round.status === "approved"
          ? big(round.skipped) > 0n
            ? `skipped payees keep their chance to be paid by ${round.mode === "merkle" ? "a new claim" : "pay_lines"} until the payout deadline`
            : "some lines are still pending"
          : "the round may still reach quorum";
      d.warn("refused", "NOT_CLOSABLE", `This round can close only from ${timeText(opensAt)}: ${why}. The contract will refuse it.`);
    }
    const returned = big(round.pool) - big(round.paid);
    const amount = amountOf(round.denom, returned > 0n ? returned : 0n);
    if (big(round.skipped) > 0n) {
      const skipped = d.amount("Of which skipped lines", round.denom, big(round.skipped));
      d.warn("info", "SKIPS_FINAL", `At close the skips become final: ${skipped.display} of skipped lines goes back to ${returnsTo(round)}.`);
    }
    if (round.return_rule === "pro_rata") {
      d.amount("Returned to the contributors", round.denom, amount.base === "0" ? 0n : BigInt(amount.base));
      if (returned > 0n) await proRataRecipients(d, round, returned);
      d.sentence =
        returned > 0n
          ? `You close ${roundName(round)} and return ${amount.display} to its contributors in proportion to what each added.`
          : `You close ${roundName(round)}; every line is paid, so nothing is left to return.`;
      return;
    }
    d.amount("Returned to the refund address", round.denom, amount.base === "0" ? 0n : BigInt(amount.base));
    if (checkPayable(d, round.refund_to, "The refund address")) {
      await d.addRecipients([d.person(round.refund_to, "Refund address", { amount, payer: null, note: "Gets back everything not paid out: skipped lines, pending lines and anything never allocated." })]);
    }
    d.sentence =
      returned > 0n
        ? `You close ${roundName(round)} and return ${amount.display} to ${round.refund_to}.`
        : `You close ${roundName(round)}; every line is paid, so nothing is left to return.`;
  },

  async cancel_round(d, m) {
    noFunds(d);
    const round = await loadRound(d, m.round_id);
    requireCreator(d, round, "cancel the round");
    requireStatus(d, round, ["open", "drafting", "sealed"], "be cancelled");
    if (round === undefined) {
      d.sentence = `You cancel round ${m.round_id} and return its whole pool.`;
      return;
    }
    const amount = amountOf(round.denom, big(round.pool) - big(round.paid));
    if (round.return_rule === "pro_rata") {
      d.amount("Returned to the contributors", round.denom, BigInt(amount.base));
      await proRataRecipients(d, round, big(round.pool) - big(round.paid));
      d.sentence = `You cancel ${roundName(round)} and return its pool of ${amount.display}: each contributor gets back what it added.`;
      return;
    }
    d.amount("Returned to the refund address", round.denom, BigInt(amount.base));
    if (checkPayable(d, round.refund_to, "The refund address")) {
      await d.addRecipients([d.person(round.refund_to, "Refund address", { amount, payer: null, note: "Gets back the whole pool, the creator's and any funder's." })]);
    }
    d.sentence = `You cancel ${roundName(round)} and return its pool of ${amount.display} to ${round.refund_to}.`;
  },
};
