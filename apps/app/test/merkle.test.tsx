/**
 * Merkle-mode payout rounds in the app: the draft is checked against the tree
 * it carries, a tree is checked against the round on chain before anything is
 * shown or approved, a payee's leaf is proven against the chain's root, the
 * indexer and AI routes carry trees and large drafts within their caps, and
 * every new screen state says what it means in words.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import type { TabRoundsContractTypes as Rounds } from "@tabai/chain";
import { noteHash } from "@trytabai/explain";
import { buildMerkleTree, claimInput, MEC, toBech32, treeDocument, type MerkleTree, type Result } from "@tabai/shared";

import { ClaimPanel, MerkleDraftReview, TreePanel, treeApprovalBlock, type ClaimView, type TreeView } from "../components/app/screens/merkle";
import { publishView } from "../components/app/screens/merkle-state";
import { ApproveView, CreateRoundView, RoundView, checkRoundForm, type MerkleRoundProps } from "../components/app/screens/rounds";
import { forwardDraft, forwardExplain, MAX_DRAFT_BODY_BYTES, sizeWords } from "../src/proxy/ai";
import { handleIndexer, handleIndexerPost, indexerAllowed, MAX_TREE_BYTES } from "../src/proxy/indexer";
import { RateLimiter } from "../src/proxy/mainnet";
import { checkDraft, checkMerkleDraft, merkleSteps, planWords, requestDraft, requestMerkleDraft, type DraftRequestBody, type MerkleDraftAnswer } from "../src/rounds/draft";
import { roundActions } from "../src/rounds/rules";
import {
  checkTreeForRound,
  claimStateWords,
  fetchLeaf,
  fetchTree,
  pageOf,
  parseTreeFile,
  publishTree,
  treeSource,
  publishWithRetry,
  searchLines,
  treeFileName,
  treeIsSealed,
  verifyLeaf,
  type PublishOutcome,
  type TreeFetch,
} from "../src/rounds/tree";

const html = (node: React.ReactElement) => renderToStaticMarkup(node).replace(/<!-- -->/g, "");
const noop = () => undefined;
/** Whether the button with `testId` in `markup` is disabled; it must be there. */
const disabledIn = (markup: string, testId: string): boolean => {
  const tag = new RegExp(`<button[^>]*data-testid="${testId}"[^>]*>`).exec(markup)?.[0];
  assert.ok(tag !== undefined, `no ${testId} button`);
  return / disabled=""/.test(tag);
};
const NOW = 1_800_000_000;
const address = (seed: number) => toBech32("me", new Uint8Array(20).map((_, i) => (i === 0 ? seed >> 8 : i === 1 ? seed & 255 : (seed * 31 + i * 7) % 256)));
const unwrap = <T,>(result: Result<T>): T => {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};

const ROUND_ID = 4;
const VERSION = 1;
const POOL = "100000000";

function lines(count: number) {
  return Array.from({ length: count }, (_, i) => {
    const reason = `Helped on day ${(i % 7) + 1}`;
    return { address: address(i + 1), did: String(3_000_000_000_000 + i), amount: String(10_000 + i), note_hash: noteHash(reason), reason };
  });
}

function treeOf(count: number): MerkleTree {
  return unwrap(buildMerkleTree({ roundId: ROUND_ID, splitVersion: VERSION, lines: lines(count).map(({ reason: _reason, ...line }) => line) }));
}

function merkleAnswer(count: number): MerkleDraftAnswer {
  const tree = treeOf(count);
  const all = lines(count);
  return {
    mode: "merkle",
    round_id: ROUND_ID,
    split_version: VERSION,
    denom: "umec",
    pool: POOL,
    region: "ken",
    min_kyc: 1,
    plan: { address_column: "address", note: { kind: "column", column: "task" }, groups: [{ match: { kind: "equals", column: "role", value: "organiser" }, share_bps: 1000, weight: { kind: "equal" } }, { match: { kind: "all" }, share_bps: 9000, weight: { kind: "column", column: "hours" } }] },
    lines: all.map((line, i) => ({ index: i, leaf: i, row: i + 1, address: line.address, amount: line.amount, reason: line.reason, note_hash: line.note_hash, me_id: { did: line.did, kyc_level: 2, region: "ken" } })),
    flagged: [{ index: count, row: count + 1, address: address(9_999), amount: "5", reason: "x", flag: "wrong_region", message: "This ME ID is in Nigeria (nga), not the round's region ken." }],
    allocated: tree.total.toString(),
    unallocated: (BigInt(POOL) - tree.total).toString(),
    unmatched_records: 0,
    records_hash: "aa".repeat(32),
    draft_hash: "bb".repeat(32),
    split_hash: tree.splitHashHex,
    tree: treeDocument(tree),
    warnings: [],
  };
}

const REQUEST: DraftRequestBody = { csv: "address,task\nme1x,a", rule: "equal", pool: POOL, denom: "umec", region: "ken", min_kyc: 1, round_id: ROUND_ID, split_version: VERSION, mode: "merkle" };

const roundFor = (tree: MerkleTree, patch: Partial<Rounds.RoundInfo> = {}): Rounds.RoundInfo => ({
  id: ROUND_ID,
  title: "Market clean-up, every street",
  processed: 0,
  creator: address(500),
  creator_did: "7",
  region: "ken",
  min_kyc: 1,
  denom: "umec",
  approvers: [{ address: address(500), did: "7" }, { address: address(501), did: "8" }],
  quorum: 2,
  approve_by: NOW + 100,
  pay_by: NOW + 200,
  refund_to: address(500),
  purpose_hash: "",
  created_at: NOW,
  status: "sealed",
  pool: POOL,
  total: tree.total.toString(),
  paid: "0",
  skipped: "0",
  refunded: "0",
  line_count: tree.lineCount,
  cursor: 0,
  approvals: 0,
  split_version: VERSION,
  split_hash: tree.splitHashHex,
  mode: "merkle",
  root: tree.rootHex,
  ...patch,
});

/* ---------------------------------------------------------------- the draft */

test("a Merkle draft is offered only when its tree rebuilds and every reviewed line is its leaf", () => {
  const good = merkleAnswer(40);
  const checked = unwrap(checkMerkleDraft(good, REQUEST));
  assert.equal(checked.tree.lineCount, 40);
  assert.equal(checked.document.root, checked.tree.rootHex);
  const refuse = (answer: unknown, words: RegExp) => {
    const result = checkMerkleDraft(answer, REQUEST);
    assert.ok(!result.ok);
    assert.match(result.error.message, words);
  };
  refuse({ ...good, mode: "lines" }, /lines-mode draft/);
  refuse({ ...good, split_version: 2 }, /another round or version/);
  refuse({ ...good, split_hash: "cd".repeat(32) }, /split hash is not the tree's/);
  refuse({ ...good, allocated: "1" }, /allocated total/);
  refuse({ ...good, unallocated: "1" }, /unallocated amount/);
  refuse({ ...good, plan: undefined }, /which plan/);
  refuse({ ...good, lines: good.lines.map((line, i) => (i === 3 ? { ...line, amount: "1" } : line)) }, /line 4 differs from its leaf/);
  refuse({ ...good, lines: good.lines.map((line, i) => (i === 3 ? { ...line, reason: "Something else" } : line)) }, /note hash does not match its note/);
  refuse({ ...good, lines: good.lines.slice(1) }, /lists 39 lines and its tree holds 40/);
  refuse({ ...good, tree: { ...good.tree, root: "00".repeat(32) } }, /does not rebuild/);
  refuse({ ...good, pool: "1" }, /another pool/);
  // A lines-mode check never takes a Merkle answer.
  const { mode: _mode, ...linesRequest } = REQUEST;
  assert.ok(!checkDraft(good, linesRequest).ok);
});

test("requesting a draft: only a Merkle request names its mode, and each answer is checked for its own mode", async () => {
  const bodies: unknown[] = [];
  const answerWith = (body: unknown): typeof fetch =>
    (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
  const { mode: _mode, ...linesRequest } = REQUEST;
  const merkle = await requestMerkleDraft(linesRequest, answerWith(merkleAnswer(5)));
  assert.ok(merkle.ok);
  assert.equal((bodies[0] as { mode?: string }).mode, "merkle");
  await requestDraft(linesRequest, answerWith({}));
  assert.equal("mode" in (bodies[1] as object), false);
  const refused = await requestMerkleDraft(linesRequest, (async () => new Response(JSON.stringify({ error: { code: "RULE_NOT_EXPRESSIBLE", message: "restate the rule" } }), { status: 400 })) as typeof fetch);
  assert.ok(!refused.ok);
  assert.equal(refused.error.code, "RULE_NOT_EXPRESSIBLE");
});

test("the steps finish where an earlier attempt stopped, and refuse a round that moved on", () => {
  const checked = unwrap(checkMerkleDraft(merkleAnswer(3), REQUEST));
  const kinds = (round: Parameters<typeof merkleSteps>[0]) => {
    const steps = merkleSteps(round, checked);
    return steps.ok ? steps.value.map((step) => step.kind).join(",") : `error: ${steps.error.message}`;
  };
  assert.equal(kinds({ status: "open", split_version: 0 }), "propose,seal");
  assert.equal(kinds({ status: "drafting", split_version: 1, draft_hash: "bb".repeat(32) }), "seal");
  assert.equal(kinds({ status: "sealed", split_version: 1, split_hash: checked.tree.splitHashHex }), "");
  assert.match(kinds({ status: "drafting", split_version: 1, draft_hash: "cc".repeat(32) }), /Draft it again/);
  assert.match(kinds({ status: "approved", split_version: 0 }), /Draft it again/);
  const [propose, seal] = unwrap(merkleSteps({ status: "open", split_version: 0 }, checked));
  assert.deepEqual(propose?.msg, { propose_split: { round_id: ROUND_ID, records_hash: "aa".repeat(32), draft_hash: "bb".repeat(32) } });
  assert.deepEqual(seal?.msg, { seal_tree: { round_id: ROUND_ID, root: checked.tree.rootHex, line_count: 3, total: checked.tree.total.toString() } });
  assert.deepEqual(planWords(merkleAnswer(1).plan), [
    'Group 1: Records whose role is "organiser" share 10% of the pool, in equal shares.',
    "Group 2: Every other record share 90% of the pool, in proportion to hours.",
    "Addresses come from the address column. Each line's note is its task.",
  ]);
});

test("the review of 5,000 lines shows the count, the pool share, the plan, the flagged line and one page of lines", () => {
  const checked = unwrap(checkMerkleDraft(merkleAnswer(5_000), REQUEST));
  const out = html(<MerkleDraftReview draft={checked} proposing={undefined} proposeError={undefined} onPropose={noop} onDownload={noop} />);
  assert.match(out, /5,000/);
  assert.match(out, /Records whose role is &quot;organiser&quot; share 10%/);
  assert.match(out, /Left out \(1\)/);
  assert.match(out, /Record 5,001\. This ME ID is in Nigeria/);
  assert.match(out, /1 to 25 of 5,000/);
  assert.equal(out.match(/data-testid="merkle-draft-lines-line"/g)?.length, 25);
  assert.match(out, /Download tree JSON/);
  assert.match(out, /Propose and seal this tree/);
  const stuck = html(<MerkleDraftReview draft={checked} proposing={{ step: 2, of: 2, title: "Seal the tree" }} proposeError="The round moved on. Draft it again." onPropose={noop} onDownload={noop} />);
  assert.match(stuck, /Step 2 of 2: Seal the tree/);
  assert.match(stuck, /Draft it again/);
});

/* ---------------------------------------------------------------- the tree against the chain */

test("a tree is trusted only when it rebuilds to the round's root, count, total, version and split hash", () => {
  const tree = treeOf(12);
  const round = roundFor(tree);
  const document = treeDocument(tree);
  assert.ok(checkTreeForRound(document, round).ok);
  assert.ok(treeIsSealed(tree, round));
  const mismatch = (doc: unknown, r: Rounds.RoundInfo, words: RegExp) => {
    const result = checkTreeForRound(doc, r);
    assert.ok(!result.ok);
    assert.match(result.error.message, words);
  };
  const other = treeOf(11);
  mismatch(treeDocument(other), round, /it has 11 lines, and the round sealed 12/);
  mismatch(treeDocument(other), round, /its lines hash to root/);
  mismatch(document, roundFor(tree, { split_version: 2 }), /split version 1, and the round is at split version 2/);
  mismatch(document, roundFor(tree, { id: 9 }), /it is for round 4, not round 9/);
  mismatch(document, roundFor(tree, { split_hash: "ab".repeat(32) }), /split hash is not the hash of its own root/);
  mismatch({ ...document, lines: document.lines.map((line, i) => (i === 0 ? { ...line, amount: "1" } : line)) }, round, /does not rebuild/);
  mismatch(document, roundFor(tree, { mode: "lines" }), /no tree/);
  mismatch(document, roundFor(tree, { root: null }), /no sealed tree yet/);
  assert.ok(!parseTreeFile("{nope").ok);
  assert.equal(treeFileName(document), `tab-round-4-split-1-tree-${tree.rootHex.slice(0, 8)}.json`);
});

test("lines are found by address, ME ID or line number, a page at a time", () => {
  const tree = treeOf(60);
  assert.equal(searchLines(tree.lines, "").length, 60);
  assert.deepEqual(searchLines(tree.lines, "#7"), [6]);
  assert.deepEqual(searchLines(tree.lines, "3000000000059"), [59]);
  assert.deepEqual(searchLines(tree.lines, tree.lines[20]?.address.slice(10, 30) ?? ""), [20]);
  const last = pageOf(searchLines(tree.lines, ""), 99);
  assert.equal(last.page, 2);
  assert.equal(last.from, 51);
  assert.equal(last.to, 60);
  assert.equal(pageOf([], 0).from, 0);
});

test("a payee's leaf is proven against the chain's root, never the answer's", () => {
  const tree = treeOf(9);
  const round = roundFor(tree, { status: "approved" });
  const me = tree.lines[5]?.address ?? "";
  const claim = claimInput(tree, 5);
  const good = verifyLeaf({ index: 5, split_version: 1, claim }, round, me);
  assert.ok(good.ok);
  assert.equal(good.value.claim.proof.length, 4);
  const refuse = (answer: unknown, r: Rounds.RoundInfo, who: string, words: RegExp) => {
    const result = verifyLeaf(answer, r, who);
    assert.ok(!result.ok);
    assert.match(result.error.message, words);
  };
  refuse({ claim }, round, address(9_000), /another address/);
  refuse({ claim: { ...claim, amount: "1" } }, round, me, /does not lead from this leaf to the root sealed on chain/);
  refuse({ claim }, roundFor(treeOf(10), { status: "approved" }), me, /does not lead|not a line/);
  refuse({ split_version: 2, claim }, round, me, /split version 2/);
  refuse({ claim: { ...claim, index: 50 } }, round, me, /not a line of this round/);
  refuse({ claim: { ...claim, proof: ["zz"] } }, round, me, /32 bytes/);
  assert.equal(claimStateWords("pending").title, "Not claimed yet");
  assert.equal(claimStateWords("paid").tone, "settled");
  assert.match(claimStateWords({ skipped: { reason: "region" } }).detail, /outside the round's region/);
  assert.match(claimStateWords({ skipped: { reason: "no_id" } }).detail, /held no ME ID/);
});

/* ---------------------------------------------------------------- version 2 trees (tab-rounds 0.4.0) */

function treeV2Of(count: number): MerkleTree {
  return unwrap(buildMerkleTree({ roundId: ROUND_ID, splitVersion: VERSION, lines: lines(count).map(({ reason: _reason, ...line }) => line), version: 2 }));
}

test("a version 2 tree is trusted only on a round that sealed version 2, and a round's version is its own", () => {
  const two = treeV2Of(12);
  const one = treeOf(12);
  const round = roundFor(two, { tree_version: 2 });
  assert.ok(checkTreeForRound(treeDocument(two), round).ok);
  assert.ok(treeIsSealed(two, round));
  const refuse = (doc: unknown, r: Rounds.RoundInfo, words: RegExp) => {
    const result = checkTreeForRound(doc, r);
    assert.ok(!result.ok);
    assert.match(result.error.message, words);
  };
  refuse(treeDocument(one), round, /version 1 tree, and the round sealed a version 2 tree/);
  // A round sealed before 0.4.0 has no tree_version: version 1.
  const { tree_version: _unused, ...before } = roundFor(one);
  assert.ok(checkTreeForRound(treeDocument(one), before).ok);
  refuse(treeDocument(two), roundFor(two), /version 2 tree, and the round sealed a version 1 tree/);
  refuse(treeDocument(two), roundFor(two, { tree_version: 3 }), /version 3, which this app cannot check/);
  // The version 1 hash of a version 2 root is not the round's split hash.
  refuse(treeDocument(two), roundFor(two, { tree_version: 2, split_hash: one.splitHashHex }), /split hash is not the hash of its own root/);
});

test("a payee's version 2 leaf is proven with its sums, and a version 1 proof never passes on it", () => {
  const two = treeV2Of(9);
  const round = roundFor(two, { status: "approved", tree_version: 2 });
  const me = two.lines[5]?.address ?? "";
  const claim = claimInput(two, 5);
  const good = verifyLeaf({ index: 5, split_version: 1, claim }, round, me);
  assert.ok(good.ok);
  assert.equal(good.value.claim.proof[0]?.length, 96, "48-byte values");
  const refuse = (answer: unknown, r: Rounds.RoundInfo, words: RegExp) => {
    const result = verifyLeaf(answer, r, me);
    assert.ok(!result.ok);
    assert.match(result.error.message, words);
  };
  refuse({ claim: claimInput(treeOf(9), 5) }, round, /48 bytes/);
  refuse({ claim: { ...claim, amount: String(BigInt(claim?.amount ?? "0") + 1n) } }, round, /does not lead from this leaf/);
  refuse({ claim }, roundFor(two, { status: "approved", tree_version: 2, total: "1" }), /does not lead from this leaf/);
  refuse({ claim }, roundFor(two, { status: "approved" }), /32 bytes/);
});

test("a version 2 draft is offered only where the request asked for it, and seals with its version and top hash", () => {
  const two = treeV2Of(4);
  const answer = { ...merkleAnswer(4), tree: treeDocument(two), split_hash: two.splitHashHex };
  const asked: DraftRequestBody = { ...REQUEST, tree_version: 2 };
  const checked = unwrap(checkMerkleDraft(answer, asked));
  assert.equal(checked.tree.version, 2);
  const refused = checkMerkleDraft(answer, REQUEST);
  assert.ok(!refused.ok);
  assert.match(refused.error.message, /version 2, and the round's contract seals version 1 here/);
  assert.ok(!checkMerkleDraft(merkleAnswer(4), asked).ok, "a version 1 tree where version 2 was asked for");
  const [, seal] = unwrap(merkleSteps({ status: "open", split_version: 0 }, checked));
  assert.deepEqual(seal?.msg, {
    seal_tree: { round_id: ROUND_ID, root: two.rootHex, line_count: 4, total: two.total.toString(), tree_version: 2, top_hash: two.topHex },
  });
});

test("a Merkle draft request names tree_version only for version 2, and the app's AI route forwards it untouched", async () => {
  const bodies: Record<string, unknown>[] = [];
  const answerWith = (body: unknown): typeof fetch =>
    (async (_url: string | URL | Request, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify(body), { status: 200 });
    }) as typeof fetch;
  const two = treeV2Of(4);
  const v2Answer = { ...merkleAnswer(4), tree: treeDocument(two), split_hash: two.splitHashHex };
  assert.ok((await requestMerkleDraft({ ...REQUEST, tree_version: 2 }, answerWith(v2Answer))).ok);
  assert.ok((await requestMerkleDraft(REQUEST, answerWith(merkleAnswer(4)))).ok);
  assert.equal(bodies[0]?.["tree_version"], 2);
  assert.equal("tree_version" in (bodies[1] ?? {}), false, "a version 1 request is what it always was");
  // The proxy passes the body through as it came.
  let forwarded = "";
  const response = await forwardDraft(new Request("http://app/api/ai/draft", { method: "POST", body: JSON.stringify(bodies[0]) }), {
    aiUrl: "http://ai",
    token: "t".repeat(40),
    origin: undefined,
    limiter: new RateLimiter(10, 60_000),
    now: () => 0,
    fetch: (async (_url: string | URL | Request, init?: RequestInit) => {
      forwarded = String(init?.body);
      return new Response(JSON.stringify(v2Answer), { status: 200 });
    }) as typeof fetch,
  });
  assert.equal(response.status, 200);
  assert.equal((JSON.parse(forwarded) as Record<string, unknown>)["tree_version"], 2);
});

/* ---------------------------------------------------------------- the indexer, through the app */

const respond = (status: number, body: unknown): Awaited<ReturnType<TreeFetch>> => ({ status, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) });

test("reading a tree and a leaf: a 404 says which thing is missing, anything else is a failed read", async () => {
  const tree = treeOf(3);
  assert.deepEqual(await fetchTree("/i", 4, async () => respond(200, treeDocument(tree))), { ok: true, value: JSON.parse(JSON.stringify(treeDocument(tree))) });
  assert.deepEqual(await fetchTree("/i", 4, async () => respond(404, { error: { code: "TREE_NOT_FOUND" } })), { ok: true, value: null });
  const down = await fetchTree("/i", 4, async () => respond(502, { error: { code: "INDEXER_UNREACHABLE", message: "the indexer did not answer" } }));
  assert.ok(!down.ok);
  assert.match(down.error.message, /did not answer/);
  const seen: string[] = [];
  const leaf = async (status: number, body: unknown) => fetchLeaf("/i", 4, "me1abc", async (url) => (seen.push(url), respond(status, body)));
  assert.deepEqual(await leaf(404, { error: { code: "LEAF_NOT_FOUND" } }), { ok: true, value: { kind: "no-leaf" } });
  assert.deepEqual(await leaf(404, { error: { code: "TREE_NOT_FOUND" } }), { ok: true, value: { kind: "no-tree" } });
  assert.equal(seen[0], "/i/rounds/4/claims/me1abc");
  assert.ok(!(await leaf(500, { error: { code: "X", message: "boom" } })).ok);
});

test("publishing: stored, already stored, waiting for the seal (retried), refused, and failed", async () => {
  const tree = treeOf(4);
  let body = "";
  const outcome = (status: number, answer: unknown) => publishTree("/i", tree, async (_url, init) => ((body = init?.body ?? ""), respond(status, answer)));
  assert.deepEqual(await outcome(201, { stored: true }), { kind: "stored" });
  assert.deepEqual(JSON.parse(body), JSON.parse(JSON.stringify(treeDocument(tree))));
  assert.deepEqual(await outcome(200, { stored: false }), { kind: "already" });
  assert.equal((await outcome(409, { error: { code: "ROUND_NOT_SEALED", message: "not yet" } })).kind, "waiting");
  assert.equal((await outcome(409, { error: { code: "TREE_MISMATCH", message: "the tree's root is x" } })).kind, "refused");
  // No indexer on this network: nothing to retry, the creator shares the tree file instead.
  assert.deepEqual(await outcome(503, { error: { code: "INDEXER_NOT_CONFIGURED" } }), { kind: "no-indexer" });
  assert.equal((await outcome(500, "oops")).kind, "failed");
  const answers: PublishOutcome[] = [{ kind: "waiting", message: "w" }, { kind: "failed", message: "f" }, { kind: "stored" }];
  const attempts: number[] = [];
  const waits: number[] = [];
  const done = await publishWithRetry(async () => answers.shift() ?? { kind: "stored" }, async (ms) => void waits.push(ms), (attempt) => void attempts.push(attempt));
  assert.deepEqual(done, { kind: "stored" });
  assert.deepEqual(attempts, [1, 2, 3]);
  assert.equal(waits.length, 2);
  const never = await publishWithRetry(async () => ({ kind: "waiting", message: "w" }), async () => undefined);
  assert.equal(never.kind, "waiting");
  assert.equal(publishView(never).state, "failed");
  assert.deepEqual(publishView({ kind: "already" }), { state: "stored", already: true });
  const refused = await publishWithRetry(async () => ({ kind: "refused", message: "no" }), async () => assert.fail("a refusal is not retried"));
  assert.equal(refused.kind, "refused");
});

test("the indexer route reads trees and leaves within their caps, and forwards only a tree as a write", async () => {
  const A = address(1);
  assert.ok(indexerAllowed("/rounds/4/tree", new URLSearchParams()));
  assert.ok(indexerAllowed(`/rounds/4/claims/${A}`, new URLSearchParams()));
  assert.ok(!indexerAllowed("/rounds/4/claims/not-an-address", new URLSearchParams()));
  assert.ok(!indexerAllowed("/rounds/4/tree", new URLSearchParams("x=1")));
  const calls: { url: string; method: string; body?: string }[] = [];
  const deps = (answer: () => Response, limit = 100) => ({
    upstream: "http://ix:44020",
    fetch: async (url: string, init: { method: string; body?: string }) => {
      calls.push({ url, method: init.method, ...(init.body === undefined ? {} : { body: init.body }) });
      return answer();
    },
    limiter: new RateLimiter(limit, 60_000),
    now: () => 0,
  });
  const get = (path: string) => new Request(`http://app.test/api/indexer/testnet/${path}`);
  // A tree larger than a list's 2 MB cap passes; one past 25 MB does not.
  const big = "x".repeat(3 * 1024 * 1024);
  assert.equal((await (await handleIndexer(get("rounds/4/tree"), ["rounds", "4", "tree"], deps(() => new Response(big, { status: 200 })))).text()).length, big.length);
  assert.equal((await handleIndexer(get("rounds/4/payouts"), ["rounds", "4", "payouts"], deps(() => new Response(big, { status: 200 })))).status, 502);
  assert.equal((await handleIndexer(get("rounds/4/tree"), ["rounds", "4", "tree"], deps(() => new Response("x".repeat(MAX_TREE_BYTES + 1), { status: 200 })))).status, 502);
  assert.equal((await handleIndexer(get(`rounds/4/claims/${A}`), ["rounds", "4", "claims", A], deps(() => new Response('{"error":{"code":"LEAF_NOT_FOUND"}}', { status: 404 })))).status, 404);

  const document = JSON.stringify(treeDocument(treeOf(5)));
  const post = (path: string, body: string, headers: Record<string, string> = {}) => new Request(`http://app.test/api/indexer/testnet/${path}`, { method: "POST", body, headers });
  calls.length = 0;
  const stored = await handleIndexerPost(post("rounds/4/tree", document), ["rounds", "4", "tree"], deps(() => new Response('{"stored":true}', { status: 201 })));
  assert.equal(stored.status, 201);
  assert.deepEqual(calls, [{ url: "http://ix:44020/rounds/4/tree", method: "POST", body: document }]);
  const conflict = await handleIndexerPost(post("rounds/4/tree", document), ["rounds", "4", "tree"], deps(() => new Response('{"error":{"code":"ROUND_NOT_SEALED"}}', { status: 409 })));
  assert.equal(conflict.status, 409);
  assert.match(await conflict.text(), /ROUND_NOT_SEALED/);
  assert.equal((await handleIndexerPost(post("disputes", document), ["disputes"], deps(() => new Response("")))).status, 405);
  assert.equal((await handleIndexerPost(post("rounds/4/payouts", document), ["rounds", "4", "payouts"], deps(() => new Response("")))).status, 405);
  assert.equal((await handleIndexerPost(post("rounds/4/tree", "{nope"), ["rounds", "4", "tree"], deps(() => new Response("")))).status, 400);
  assert.equal((await handleIndexerPost(post("rounds/4/tree", "{}", { "content-length": String(MAX_TREE_BYTES + 1) }), ["rounds", "4", "tree"], deps(() => new Response("")))).status, 413);
  assert.equal((await handleIndexerPost(post("rounds/4/tree", `"${"x".repeat(MAX_TREE_BYTES)}"`), ["rounds", "4", "tree"], deps(() => new Response("")))).status, 413);
  const unset = await handleIndexerPost(post("rounds/4/tree", document), ["rounds", "4", "tree"], { ...deps(() => new Response("")), upstream: undefined });
  assert.equal(unset.status, 503);
  const once = deps(() => new Response('{"stored":true}', { status: 201 }), 1);
  assert.equal((await handleIndexerPost(post("rounds/4/tree", document), ["rounds", "4", "tree"], once)).status, 201);
  assert.equal((await handleIndexerPost(post("rounds/4/tree", document), ["rounds", "4", "tree"], once)).status, 429);
  const down = await handleIndexerPost(post("rounds/4/tree", document), ["rounds", "4", "tree"], { ...deps(() => new Response("")), fetch: async () => Promise.reject(new Error("refused")) });
  assert.equal(down.status, 502);
});

test("the AI route carries a 5,000-row Merkle draft both ways, and keeps the explanation's tighter caps", async () => {
  const request = (body: string, path = "draft") => new Request(`http://app.test/api/ai/${path}`, { method: "POST", body, headers: { "x-forwarded-for": "9.9.9.9" } });
  const answer = JSON.stringify({ tree: "x".repeat(Math.floor(3.5 * 1024 * 1024)) });
  let forwarded = 0;
  const deps = (reply: () => Response): Parameters<typeof forwardDraft>[1] => ({
    aiUrl: "http://ai:44040",
    token: "t",
    origin: undefined,
    limiter: new RateLimiter(100, 60_000),
    now: () => 0,
    fetch: async (_url, init) => {
      forwarded = init.body.length;
      return reply();
    },
  });
  const csv = JSON.stringify({ csv: "a".repeat(450 * 1024), mode: "merkle" });
  const ok = await forwardDraft(request(csv), deps(() => new Response(answer, { status: 200 })));
  assert.equal(ok.status, 200);
  assert.equal(forwarded, csv.length);
  assert.equal((await ok.text()).length, answer.length);
  const tooLarge = await forwardDraft(request("a".repeat(MAX_DRAFT_BODY_BYTES + 1)), deps(() => new Response("{}")));
  assert.equal(tooLarge.status, 413);
  assert.match(await tooLarge.text(), /larger than 3 MB\./);
  const huge = await forwardDraft(request("{}"), deps(() => new Response("x".repeat(9 * 1024 * 1024))));
  assert.equal(huge.status, 502);
  assert.match(await huge.text(), /ANSWER_TOO_LARGE.*larger than the 8 MB this app forwards/);
  assert.deepEqual([sizeWords(3 * 1024 * 1024), sizeWords(512 * 1024), sizeWords(1024 * 1024), sizeWords(1000)], ["3 MB", "512 KB", "1 MB", "1000 bytes"]);
  const refused = await forwardDraft(request("{}"), deps(() => new Response("{}", { status: 401 })));
  assert.equal(refused.status, 503);
  assert.doesNotMatch(await refused.text(), /AI_API_TOKEN/);
  assert.equal((await forwardExplain(request("a".repeat(600 * 1024), "explain"), deps(() => new Response("{}")))).status, 413);
});

/* ---------------------------------------------------------------- the screens */

const MERKLE_PROPS: MerkleRoundProps = {
  draft: { state: "idle" },
  proposeError: undefined,
  tree: { state: "idle" },
  publish: { state: "idle" },
  claim: { state: "idle" },
  onFetchTree: noop,
  onLoadTreeFile: noop,
  onPublish: noop,
  onDownloadTree: noop,
  onDownloadDraft: noop,
  onClaim: noop,
  onRetryClaim: noop,
};

const VIEW = {
  networkName: "T",
  explorerUrl: "x",
  nowSeconds: NOW,
  aiConfigured: true,
  csv: "",
  rule: "",
  draft: { state: "idle" as const },
  proposing: undefined,
  onCsv: noop,
  onRule: noop,
  onDraft: noop,
  onPropose: noop,
  onApprove: noop,
  onPay: noop,
  onPayLines: noop,
  onClose: noop,
  onCancel: noop,
  onRetry: noop,
};

test("create: the two sizes in words, and only a large round's message names its mode", () => {
  const base = { title: "Every street", purpose: "", region: "ken", minKyc: "1", pool: "1", denom: "umec", approvers: `${address(1)}\n${address(2)}`, quorum: "2", approveBy: "2027-01-02T00:00", payBy: "2027-01-03T00:00", refundTo: address(1) };
  const now = Date.parse("2027-01-01T00:00:00Z") / 1000;
  const standard = checkRoundForm(base, [MEC], now);
  assert.equal("mode" in ((standard.msg as { create_round: object } | undefined)?.create_round ?? {}), false);
  const large = checkRoundForm({ ...base, mode: "merkle" }, [MEC], now);
  assert.equal((large.msg as { create_round: { mode?: string } } | undefined)?.create_round.mode, "merkle");
  assert.equal((checkRoundForm({ ...base, mode: "lines" }, [MEC], now).msg as { create_round: object } | undefined)?.create_round !== undefined, true);
  const out = html(<CreateRoundView networkName="T" assets={[MEC]} form={{ ...base, mode: "merkle" }} errors={{}} showErrors={false} deployed connected onChange={noop} onSubmit={noop} />);
  assert.match(out, /Standard \(up to 200 payees, lines on chain\)/);
  assert.match(out, /Large \(Merkle tree, up to 65,536 payees, payees claim\)/);
  assert.match(out, /checked="" value="merkle"/);
});

test("a sealed Merkle round: approval only for a tree that matches, with the reason in words otherwise", () => {
  const tree = treeOf(30);
  const round = roundFor(tree);
  const me = round.approvers[1]?.address;
  const view = (treeView: TreeView) =>
    html(<RoundView {...VIEW} me={me} data={{ state: "ready", value: { round, lines: [], approvals: [] } }} merkle={{ ...MERKLE_PROPS, tree: treeView }} />);
  const ready = view({ state: "ready", source: "indexer", tree });
  assert.match(ready, /The tree matches the round on chain/);
  // On a network with no indexer, the tree published with the app is checked the same way and needs no publishing.
  const released = view({ state: "ready", source: "release", tree });
  assert.match(released, /The tree matches the round on chain/);
  assert.match(released, /the tree published with Tab/);
  assert.doesNotMatch(released, /Not published|Share the tree file/);
  assert.equal(disabledIn(released, "approve-split"), false);
  assert.equal(disabledIn(ready, "approve-split"), false);
  assert.match(ready, /1 to 25 of 30/);
  const tampered = view({ state: "mismatch", source: "indexer", message: "The tree does not match this round: its lines hash to root 0a." });
  assert.match(tampered, /This tree does not match the round/);
  assert.match(tampered, /its lines hash to root 0a/);
  assert.equal(disabledIn(tampered, "approve-split"), true);
  assert.match(tampered, /Do not approve\./);
  assert.match(tampered, /Load a tree file/);
  const missing = view({ state: "missing" });
  assert.match(missing, /No tree published yet/);
  assert.match(missing, /Load the tree file the creator shared/);
  assert.match(missing, /Check again/);
  assert.match(tampered, /Read the published tree again/);
  assert.equal(treeApprovalBlock({ state: "error", message: "the indexer did not answer" })?.includes("the indexer did not answer"), true);
  // The root and split hash are shortened with the whole value one copy away.
  assert.match(ready, new RegExp(`title="${tree.rootHex}"`));
  assert.match(ready, /Copy root/);
  const phone = html(<ApproveView data={{ state: "ready", value: { round, lines: [], approvals: [] } }} me={me} tree={{ state: "mismatch", source: "file", message: "it has 29 lines, and the round sealed 30" }} onApprove={noop} onRetry={noop} />);
  assert.match(phone, /From the tree file you loaded: it has 29 lines/);
  assert.equal(disabledIn(phone, "approve-phone"), true);
  const phoneReady = html(<ApproveView data={{ state: "ready", value: { round, lines: [], approvals: [] } }} me={me} tree={{ state: "ready", source: "indexer", tree }} onApprove={noop} onRetry={noop} />);
  assert.equal(disabledIn(phoneReady, "approve-phone"), false);
  const phoneFile = html(<ApproveView data={{ state: "ready", value: { round, lines: [], approvals: [] } }} me={me} tree={{ state: "ready", source: "file", tree }} publish={{ state: "idle" }} onPublish={noop} onDownloadTree={noop} onApprove={noop} onRetry={noop} />);
  assert.match(phoneFile, /Publish the tree/);
  assert.match(phoneFile, /Download tree JSON/);
});

test("publishing in words: waiting for the seal, published, refused, and a retry after a failure", () => {
  const tree = treeOf(3);
  const round = roundFor(tree);
  const panel = (publish: Parameters<typeof TreePanel>[0]["publish"], source: "draft" | "indexer" = "draft") =>
    html(<TreePanel round={round} tree={{ state: "ready", source, tree }} publish={publish} onFetch={noop} onLoadFile={noop} onPublish={noop} onDownload={noop} />);
  assert.match(panel({ state: "idle" }), /Publish the tree/);
  assert.match(panel({ state: "publishing", attempt: 2, waiting: "The indexer has not read the seal from the chain yet." }), /attempt 2.*has not read the seal.*Trying again/s);
  assert.match(panel({ state: "stored", already: false }), /The indexer stored this tree/);
  assert.match(panel({ state: "refused", message: "The indexer refused the tree: no." }), /Not published.*refused the tree/s);
  assert.match(panel({ state: "failed", message: "The indexer did not store the tree." }), /Try again/);
  assert.doesNotMatch(panel({ state: "idle" }, "indexer"), /Publish the tree/);
  assert.match(panel({ state: "idle" }), /Download tree JSON/);
  assert.match(html(<TreePanel round={roundFor(tree, { status: "approved" })} tree={{ state: "idle" }} publish={{ state: "idle" }} onFetch={noop} onLoadFile={noop} onPublish={noop} onDownload={noop} />), /Show the tree/);
});

test("the payee's line: pending with a Claim button, paid, skipped in words, no line, no tree, and an unproven leaf", () => {
  const tree = treeOf(9);
  const round = roundFor(tree, { status: "approved", approvals: 2 });
  const me = tree.lines[2]?.address ?? "";
  const leaf = unwrap(verifyLeaf({ claim: claimInput(tree, 2) }, round, me));
  const panel = (claim: ClaimView, r = round) => html(<ClaimPanel round={r} me={me} claim={claim} nowSeconds={NOW} onClaim={noop} onRetry={noop} />);
  const pending = panel({ state: "ready", leaf, status: { state: "ready", value: "pending" } });
  assert.match(pending, /#3 of 9/);
  assert.match(pending, /Not claimed yet/);
  assert.match(pending, /Proof hashes \(4\)/);
  assert.equal(disabledIn(pending, "claim-submit"), false);
  assert.match(pending, />Claim</);
  const paid = panel({ state: "ready", leaf, status: { state: "ready", value: "paid" } });
  assert.match(paid, /Paid/);
  assert.doesNotMatch(paid, /claim-submit/);
  const skipped = panel({ state: "ready", leaf, status: { state: "ready", value: { skipped: { reason: "kyc" } } } });
  assert.match(skipped, /KYC level of this address was below the round/);
  assert.match(skipped, /Claim again/);
  const late = panel({ state: "ready", leaf, status: { state: "ready", value: "pending" } }, roundFor(tree, { status: "approved", pay_by: NOW - 1 }));
  assert.match(late, /pay-by deadline has passed/);
  assert.equal(disabledIn(late, "claim-submit"), true);
  assert.match(panel({ state: "no-leaf" }), /has no line for your address/);
  assert.match(panel({ state: "no-tree" }), /not published yet/);
  assert.match(panel({ state: "unproven", message: "The proof does not lead from this leaf to the root sealed on chain." }), /could not be proven.*not offered for claiming/s);
  assert.match(html(<ClaimPanel round={round} me={undefined} claim={{ state: "idle" }} nowSeconds={NOW} onClaim={noop} onRetry={noop} />), /Connect your wallet/);
  const approved = html(<RoundView {...VIEW} me={me} data={{ state: "ready", value: { round, lines: [], approvals: [] } }} merkle={{ ...MERKLE_PROPS, claim: { state: "no-leaf" } }} />);
  assert.match(approved, /Your line/);
  assert.match(approved, /Each line is paid by a claim with its proof/);
  assert.doesNotMatch(approved, /Pay the next 50/);
});

test("closing a Merkle round follows its leaves: every one paid, or the deadlines", () => {
  const tree = treeOf(3);
  const paying = roundFor(tree, { status: "approved", processed: 2, paid: "20001" });
  assert.equal(roundActions(paying, [], NOW).pay, false);
  assert.equal(roundActions(paying, [], NOW).close.allowed, false);
  assert.equal(roundActions(roundFor(tree, { status: "approved", processed: 3, paid: tree.total.toString() }), [], NOW).close.allowed, true);
  assert.equal(roundActions(roundFor(tree, { status: "approved", processed: 3, paid: "10000", skipped: "20003" }), [], NOW).close.allowed, false);
  assert.equal(roundActions(paying, [], NOW + 500).close.allowed, true);
});

test("trees are read from the network's indexer, or without one from the trees published with the app", () => {
  assert.deepEqual(treeSource("testnet", true), { base: "/api/indexer/testnet", source: "indexer" });
  assert.deepEqual(treeSource("mainnet", false), { base: "/trees/mainnet", source: "release" });
});
