/**
 * The AI service's draft, as the round screen reviews it.
 *
 * A Merkle-mode draft (`requestMerkleDraft`) carries a tree document instead
 * of lines to append: the tree is rebuilt here from its own lines, and every
 * reviewed line must be its leaf, before the propose and seal steps are
 * offered.
 *
 * The app asks its own `/api/ai/draft`, which forwards to the AI service. The
 * answer is read defensively: every line is re-checked here before the review
 * shows it, the split hash is recomputed from the lines with `@trytabai/explain`
 * and compared with the service's, and the totals must add up to the pool. A
 * draft that fails any of these is not offered for signing.
 */

import { MAX_LINES_PER_APPEND, noteHash, splitHash } from "@trytabai/explain";
import { isMeAddress, ok, err, readTreeDocument, sealTreeMessage, treeDocument, type MerkleTree, type Result, type TreeDocument, type TreeVersion } from "@tabai/shared";

export interface DraftLine {
  readonly index: number;
  readonly address: string;
  readonly amount: string;
  readonly reason: string;
  readonly note_hash: string;
  readonly me_id?: { readonly did: string; readonly kyc_level: number; readonly region: string };
}

export interface FlaggedDraftLine {
  readonly index: number;
  readonly address: string;
  readonly amount: string;
  readonly reason: string;
  readonly flag: string;
  readonly message?: string;
}

export interface DraftAnswer {
  readonly round_id: number;
  readonly split_version: number;
  readonly denom: string;
  readonly pool: string;
  readonly region: string;
  readonly min_kyc: number;
  readonly records_hash: string;
  readonly draft_hash: string;
  readonly split_hash: string;
  readonly lines: readonly DraftLine[];
  readonly flagged: readonly FlaggedDraftLine[];
  readonly allocated: string;
  readonly unallocated: string;
  readonly warnings: readonly string[];
  readonly model?: { readonly requested: string; readonly served_by: string; readonly fallback: boolean };
}

export interface DraftRequestBody {
  readonly csv: string;
  readonly rule: string;
  readonly pool: string;
  readonly denom: string;
  readonly region: string;
  readonly min_kyc: number;
  readonly round_id: number;
  readonly split_version: number;
  /** Absent for a lines-mode round, so its request is byte for byte what it always was. */
  readonly mode?: "merkle";
  /**
   * Merkle mode: 2 where the rounds contract's `config.tree_versions` lists
   * it; absent for version 1, so a request to a rounds contract or an AI
   * service from before tab-rounds 0.4.0 is byte for byte what it was.
   */
  readonly tree_version?: TreeVersion;
  /** The network the round is on; the AI service refuses a draft for another network. */
  readonly chain_id?: string;
}

/** Flags in words for the review. */
export const FLAG_WORDS: Readonly<Record<string, string>> = {
  malformed: "The line could not be read",
  bad_amount: "The amount is not a whole number of base units",
  zero_amount: "The amount is zero",
  bad_address: "Not a valid ME address",
  module_account: "A module account the bank refuses to pay",
  not_in_records: "Not in the task records",
  duplicate_address: "The same address twice",
  no_me_id: "No ME ID",
  inactive: "ME ID inactive",
  wrong_region: "Outside the round's region",
  kyc_too_low: "KYC level too low",
  duplicate_person: "The same person twice",
};

const HEX64 = /^[0-9a-f]{64}$/;
const UINT = /^(0|[1-9][0-9]*)$/;

const bad = (message: string): Result<never> => err({ category: "UPSTREAM", code: "DRAFT_UNREADABLE", message, retryable: true });

/** Checks a draft answer for the request it answers. */
export function checkDraft(answer: unknown, request: DraftRequestBody): Result<DraftAnswer> {
  if (typeof answer !== "object" || answer === null) return bad("the AI service answered with something that is not a draft");
  const mode = (answer as { mode?: unknown }).mode;
  if (mode !== undefined && mode !== "lines") return bad("the AI service answered with a draft for another mode");
  const draft = answer as DraftAnswer;
  if (draft.round_id !== request.round_id || draft.split_version !== request.split_version) return bad("the draft is for another round or version");
  if (draft.pool !== request.pool || draft.denom !== request.denom) return bad("the draft is for another pool");
  if (!Array.isArray(draft.lines) || !Array.isArray(draft.flagged)) return bad("the draft has no lines");
  if (!HEX64.test(String(draft.records_hash)) || !HEX64.test(String(draft.draft_hash)) || !HEX64.test(String(draft.split_hash))) return bad("the draft's hashes are not SHA-256 values");
  let total = 0n;
  const seen = new Set<string>();
  for (const line of draft.lines) {
    if (!isMeAddress(line.address)) return bad(`line ${line.index} pays an invalid address`);
    if (!UINT.test(line.amount) || line.amount === "0") return bad(`line ${line.index} has an invalid amount`);
    if (seen.has(line.address)) return bad(`line ${line.index} pays an address twice`);
    if (line.note_hash !== noteHash(line.reason)) return bad(`line ${line.index}'s note hash does not match its reason`);
    seen.add(line.address);
    total += BigInt(line.amount);
  }
  if (total.toString() !== draft.allocated) return bad("the lines do not add up to the allocated total");
  if (total > BigInt(request.pool)) return bad("the lines pay more than the pool");
  if ((BigInt(request.pool) - total).toString() !== draft.unallocated) return bad("the unallocated amount does not match the pool");
  const recomputed = splitHash(
    request.round_id,
    request.split_version,
    draft.lines.map((line) => ({ address: line.address, amount: line.amount, note_hash: line.note_hash })),
  );
  if (recomputed !== draft.split_hash) return bad("the split hash does not match the lines; the draft was not offered for signing");
  return ok(draft);
}

/** The messages the creator signs, in order: propose, the lines in chunks of 50, seal. */
export function draftMessages(draft: DraftAnswer): { title: string; msg: object }[] {
  const lines = draft.lines.map((line) => ({ address: line.address, amount: line.amount, note_hash: line.note_hash }));
  const chunks: { title: string; msg: object }[] = [];
  for (let start = 0; start < lines.length; start += MAX_LINES_PER_APPEND) {
    const part = lines.slice(start, start + MAX_LINES_PER_APPEND);
    chunks.push({ title: `Add lines ${start + 1} to ${start + part.length}`, msg: { append_lines: { round_id: draft.round_id, lines: part } } });
  }
  return [
    { title: "Open the split", msg: { propose_split: { round_id: draft.round_id, records_hash: draft.records_hash, draft_hash: draft.draft_hash } } },
    ...chunks,
    { title: "Seal the split", msg: { seal_split: { round_id: draft.round_id } } },
  ];
}

/** Asks the app's draft route; the answer is checked before it is returned. */
export async function requestDraft(body: DraftRequestBody, fetchImpl: typeof fetch = fetch): Promise<Result<DraftAnswer>> {
  const answer = await postDraft(body, fetchImpl);
  return answer.ok ? checkDraft(answer.value, body) : answer;
}

/* ------------------------------------------------------------------ Merkle mode */

/** A line of a Merkle draft: leaf `leaf` of the tree, with the live ME ID the service read. */
export interface MerkleDraftLine {
  /** Position among the plan's payees. */
  readonly index: number;
  /** The leaf index in the tree. */
  readonly leaf: number;
  /** The 1-based record number of the payee's first record. */
  readonly row: number;
  readonly address: string;
  readonly amount: string;
  readonly reason: string;
  readonly note_hash: string;
  readonly me_id: { readonly did: string; readonly kyc_level: number; readonly region: string };
}

export interface MerkleFlaggedLine extends FlaggedDraftLine {
  readonly row?: number;
}

/** The allocation plan the model wrote and code applied, as the review shows it. */
export interface MerklePlan {
  readonly address_column: string;
  readonly note: { readonly kind: "column"; readonly column: string } | { readonly kind: "fixed"; readonly text: string };
  readonly groups: readonly {
    readonly match: { readonly kind: "all" } | { readonly kind: "equals"; readonly column: string; readonly value: string };
    readonly share_bps: number;
    readonly weight: { readonly kind: "equal" } | { readonly kind: "column"; readonly column: string };
  }[];
}

export interface MerkleDraftAnswer {
  readonly mode: "merkle";
  readonly round_id: number;
  readonly split_version: number;
  readonly denom: string;
  readonly pool: string;
  readonly region: string;
  readonly min_kyc: number;
  readonly plan: MerklePlan;
  readonly lines: readonly MerkleDraftLine[];
  readonly flagged: readonly MerkleFlaggedLine[];
  readonly allocated: string;
  readonly unallocated: string;
  readonly unmatched_records: number;
  readonly records_hash: string;
  readonly draft_hash: string;
  readonly split_hash: string;
  readonly tree: TreeDocument;
  readonly warnings: readonly string[];
  readonly model?: { readonly requested: string; readonly served_by: string; readonly fallback: boolean };
}

/** A Merkle draft that passed every check, with the tree rebuilt here from its lines. */
export interface CheckedMerkleDraft {
  readonly answer: MerkleDraftAnswer;
  readonly tree: MerkleTree;
  /** The tree as it is published: rebuilt here, so the bytes are this app's, not the service's. */
  readonly document: TreeDocument;
}

const isPlan = (plan: unknown): plan is MerklePlan =>
  typeof plan === "object" && plan !== null && typeof (plan as MerklePlan).address_column === "string" && Array.isArray((plan as MerklePlan).groups);

/**
 * Checks a Merkle-mode draft for the request it answers: the tree rebuilds
 * from its own lines and is for this round and split version, every reviewed
 * line is exactly its leaf (address, DID, amount, and a note hash that is the
 * hash of the note shown), the totals add up to the pool, and the split hash
 * is the tree's. Only then is it offered for signing.
 */
export function checkMerkleDraft(answer: unknown, request: DraftRequestBody): Result<CheckedMerkleDraft> {
  if (typeof answer !== "object" || answer === null) return bad("the AI service answered with something that is not a draft");
  const draft = answer as MerkleDraftAnswer;
  if (draft.mode !== "merkle") return bad("the AI service answered with a lines-mode draft for a Merkle round");
  if (draft.round_id !== request.round_id || draft.split_version !== request.split_version) return bad("the draft is for another round or version");
  if (draft.pool !== request.pool || draft.denom !== request.denom) return bad("the draft is for another pool");
  if (!Array.isArray(draft.lines) || !Array.isArray(draft.flagged) || !Array.isArray(draft.warnings)) return bad("the draft has no lines");
  if (!HEX64.test(String(draft.records_hash)) || !HEX64.test(String(draft.draft_hash)) || !HEX64.test(String(draft.split_hash))) return bad("the draft's hashes are not SHA-256 values");
  if (!isPlan(draft.plan)) return bad("the draft does not say which plan it applied");
  const rebuilt = readTreeDocument(draft.tree);
  if (!rebuilt.ok) return bad(`the draft's tree does not rebuild (${rebuilt.error.message})`);
  const tree = rebuilt.value;
  if (tree.roundId !== BigInt(request.round_id) || tree.splitVersion !== BigInt(request.split_version)) return bad("the draft's tree is for another round or version");
  const wanted = request.tree_version ?? 1;
  if (tree.version !== wanted) return bad(`the draft's tree is version ${tree.version}, and the round's contract seals version ${wanted} here`);
  if (tree.lineCount !== draft.lines.length) return bad(`the draft lists ${draft.lines.length} lines and its tree holds ${tree.lineCount}`);
  for (const [position, line] of draft.lines.entries()) {
    const leaf = tree.lines[position];
    if (line.leaf !== position || leaf === undefined) return bad(`line ${position + 1} is not leaf ${position + 1} of the tree`);
    if (leaf.address !== line.address || leaf.amount !== line.amount || leaf.note_hash !== line.note_hash || leaf.did !== line.me_id?.did) {
      return bad(`line ${position + 1} differs from its leaf in the tree`);
    }
    if (line.note_hash !== noteHash(line.reason)) return bad(`line ${position + 1}'s note hash does not match its note`);
  }
  if (tree.total.toString() !== draft.allocated) return bad("the tree does not add up to the allocated total");
  if (tree.total > BigInt(request.pool)) return bad("the tree pays more than the pool");
  if ((BigInt(request.pool) - tree.total).toString() !== draft.unallocated) return bad("the unallocated amount does not match the pool");
  if (tree.splitHashHex !== draft.split_hash) return bad("the split hash is not the tree's; the draft was not offered for signing");
  return ok({ answer: draft, tree, document: treeDocument(tree) });
}

/** Asks the app's draft route for a Merkle-mode draft; the answer is checked before it is returned. */
export async function requestMerkleDraft(body: DraftRequestBody, fetchImpl: typeof fetch = fetch): Promise<Result<CheckedMerkleDraft>> {
  const request: DraftRequestBody = { ...body, mode: "merkle" };
  const answer = await postDraft(request, fetchImpl);
  return answer.ok ? checkMerkleDraft(answer.value, request) : answer;
}

/** The plan in sentences, one per group, then where each address and note came from. */
export function planWords(plan: MerklePlan): string[] {
  const percent = (bps: number) => `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}%`;
  const groups = plan.groups.map((group, position) => {
    const who = group.match.kind === "all" ? (plan.groups.length === 1 ? "Every record" : "Every other record") : `Records whose ${group.match.column} is "${group.match.value}"`;
    const how = group.weight.kind === "equal" ? "in equal shares" : `in proportion to ${group.weight.column}`;
    return `Group ${position + 1}: ${who} share ${percent(group.share_bps)} of the pool, ${how}.`;
  });
  const note = plan.note.kind === "column" ? `Each line's note is its ${plan.note.column}.` : `Every line's note is "${plan.note.text}".`;
  return [...groups, `Addresses come from the ${plan.address_column} column. ${note}`];
}

/** One step the creator signs for a Merkle draft. */
export interface MerkleStep {
  readonly kind: "propose" | "seal";
  readonly title: string;
  readonly msg: object;
}

/** The round as the steps need it. */
export interface RoundNow {
  readonly status: string;
  readonly split_version: number;
  readonly draft_hash?: string | null | undefined;
  readonly split_hash?: string | null | undefined;
}

/**
 * The steps still to sign for `draft` on the round as it stands, so a seal
 * abandoned after its proposal landed is finished rather than proposed again
 * (which would move the split version past the tree's). `[]` means the round
 * already holds this tree; an error means the round has moved on and the
 * records must be drafted again.
 */
export function merkleSteps(round: RoundNow, draft: CheckedMerkleDraft): Result<MerkleStep[]> {
  const { answer, tree } = draft;
  const propose: MerkleStep = {
    kind: "propose",
    title: "Open the split",
    msg: { propose_split: { round_id: answer.round_id, records_hash: answer.records_hash, draft_hash: answer.draft_hash } },
  };
  const seal: MerkleStep = {
    kind: "seal",
    title: "Seal the tree",
    // Version 1 sends exactly what tab-rounds 0.3.0 takes; version 2 adds its version and top hash.
    msg: sealTreeMessage(tree),
  };
  const open = round.status === "open" || round.status === "drafting" || round.status === "sealed";
  if (open && round.split_version + 1 === answer.split_version) return ok([propose, seal]);
  if (round.split_version === answer.split_version) {
    if (round.status === "drafting" && round.draft_hash === answer.draft_hash) return ok([seal]);
    if (round.status === "sealed" && round.split_hash === answer.split_hash) return ok([]);
  }
  return err({
    category: "CONFLICT",
    code: "ROUND_MOVED_ON",
    message: `The round is at split version ${round.split_version} (${round.status}) and this draft was made for split version ${answer.split_version}, so it can no longer be sealed. Draft it again.`,
    retryable: false,
  });
}

/** Asks the app's draft route; the answer is read but not yet checked. */
async function postDraft(body: DraftRequestBody, fetchImpl: typeof fetch): Promise<Result<unknown>> {
  let response: Response;
  try {
    response = await fetchImpl("/api/ai/draft", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  } catch (error) {
    return err({ category: "UNAVAILABLE", code: "AI_UNREACHABLE", message: `The draft could not be requested: ${error instanceof Error ? error.message : String(error)}`, retryable: true });
  }
  let parsed: unknown;
  try {
    parsed = await response.json();
  } catch {
    return bad(`the draft service answered HTTP ${response.status} without JSON`);
  }
  if (!response.ok) {
    const message = (parsed as { error?: { message?: string; code?: string } }).error?.message ?? `HTTP ${response.status}`;
    return err({ category: "UPSTREAM", code: (parsed as { error?: { code?: string } }).error?.code ?? "DRAFT_FAILED", message, retryable: response.status >= 500 });
  }
  return ok(parsed);
}

/** One CSV line's cells; a quoted cell may hold commas and doubled quotes. */
function cellsOf(line: string): string[] {
  const cells: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const char = line[i] as string;
    if (quoted && char === '"' && line[i + 1] === '"') {
      cell += '"';
      i += 1;
    } else if (char === '"') quoted = !quoted;
    else if (char === "," && !quoted) {
      cells.push(cell);
      cell = "";
    } else cell += char;
  }
  return [...cells, cell].map((value) => value.trim());
}

/**
 * The pasted records that name `address`, each as its other cells in words:
 * what a person compares the AI's amount with before signing it. At most
 * three, each cut at 160 characters.
 */
export function recordsNaming(csv: string, address: string): string[] {
  return csv
    .split(/\r?\n/)
    .map(cellsOf)
    .filter((cells) => cells.includes(address))
    .slice(0, 3)
    .map((cells) => cells.filter((cell) => cell !== "" && cell !== address).join(", "))
    .filter((text) => text !== "")
    .map((text) => (text.length > 160 ? `${text.slice(0, 159)}…` : text));
}
