"use client";

/**
 * Merkle-mode payout rounds: the pieces the round screens add when a round
 * keeps its lines off chain.
 *
 * - The draft review for thousands of lines: count, total against the pool,
 *   the flagged lines with reasons, the plan the model proposed, and a
 *   searchable, paged list, so the page stays fast at 5,000 lines.
 * - The tree panel: where the tree on screen came from, whether it matches the
 *   round on chain (and why not, in plain words), publishing it to the
 *   indexer with a retry, loading a tree file, and downloading it.
 * - The payee's own line: amount, leaf, state and proof, proven on this
 *   device against the chain round's root, with a Claim button.
 *
 * Every view here is a pure function of its props (the line list keeps only
 * its search text and page), so the unit suite renders each state.
 */

import { useMemo, useState } from "react";
import type { TabRoundsContractTypes as Rounds } from "@tabai/chain";
import type { MerkleTree } from "@tabai/shared";

import { FLAG_WORDS, planWords, type CheckedMerkleDraft } from "../../../src/rounds/draft";
import { claimStateWords, LINES_PER_PAGE, pageOf, searchLines, type TreeSource, type VerifiedLeaf } from "../../../src/rounds/tree";
import { regionName } from "../../../src/sheet/model";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import type { Loadable } from "../app-state";
import { ActionButton, Address, Amount, EmptyLine, FactRow, HashLine, Notice, StateBadge } from "../kit";

/* ------------------------------------------------------------------ states */

export type TreeView =
  | { readonly state: "idle" }
  | { readonly state: "loading"; readonly source: TreeSource }
  /** The indexer has none published for the round's current split. */
  | { readonly state: "missing" }
  | { readonly state: "error"; readonly message: string }
  | { readonly state: "mismatch"; readonly source: TreeSource; readonly message: string }
  | { readonly state: "ready"; readonly source: TreeSource; readonly tree: MerkleTree };

export type PublishView =
  | { readonly state: "idle" }
  | { readonly state: "publishing"; readonly attempt: number; readonly waiting: string | undefined }
  | { readonly state: "stored"; readonly already: boolean }
  | { readonly state: "refused"; readonly message: string }
  | { readonly state: "failed"; readonly message: string }
  | { readonly state: "no-indexer" };

export type ClaimView =
  | { readonly state: "idle" }
  | { readonly state: "loading" }
  | { readonly state: "no-tree" }
  | { readonly state: "no-leaf" }
  | { readonly state: "error"; readonly message: string }
  | { readonly state: "unproven"; readonly message: string }
  | { readonly state: "ready"; readonly leaf: VerifiedLeaf; readonly status: Loadable<Rounds.LineState> };

const SOURCE_WORDS: Record<TreeSource, string> = {
  indexer: "the tree the indexer publishes",
  release: "the tree published with Tab",
  file: "the tree file you loaded",
  draft: "the tree you drafted on this device",
};

/** Why a Merkle round cannot be approved from this screen yet, or `undefined` when its tree checked out. */
export function treeApprovalBlock(tree: TreeView): string | undefined {
  switch (tree.state) {
    case "ready":
      return undefined;
    case "idle":
    case "loading":
      return "Checking the lines behind the root first.";
    case "missing":
      return "No tree is published for this round yet, so the lines behind its root cannot be checked. Load the tree file the creator shared.";
    case "error":
      return `The tree could not be read (${tree.message}), so the lines behind the root cannot be checked. Try again, or load the tree file the creator shared.`;
    case "mismatch":
      return "The tree does not match this round, so approving would approve lines nobody has checked. Do not approve.";
  }
}

const groupDigits = (n: number) => n.toLocaleString("en-US");

/* ------------------------------------------------------------------ the line list */

export interface ListLine {
  readonly address: string;
  readonly did: string;
  readonly amount: string;
  /** The note, when this device knows it (a draft); a published tree has only its hash. */
  readonly note?: string;
}

/**
 * A searchable, paged list of lines: only one page is ever in the page, so a
 * tree of 65,536 lines renders as fast as one of ten.
 */
export function LineList({ lines, denom, testId, label }: { lines: readonly ListLine[]; denom: string; testId: string; label: string }) {
  const [query, setQuery] = useState("");
  const [page, setPage] = useState(0);
  const found = useMemo(() => searchLines(lines, query), [lines, query]);
  const shown = pageOf(found, page, LINES_PER_PAGE);
  const searchId = `${testId}-search`;
  return (
    <div className="flex flex-col gap-3" data-testid={testId}>
      <div className="flex flex-col gap-1.5">
        <label htmlFor={searchId} className="text-sm font-medium text-foreground">
          {label}
        </label>
        <Input
          id={searchId}
          type="search"
          variant="mono"
          value={query}
          onChange={(event) => {
            setQuery(event.target.value);
            setPage(0);
          }}
          placeholder="Address, ME ID or #line"
          autoComplete="off"
          spellCheck={false}
        />
      </div>
      {found.length === 0 ? (
        <EmptyLine>No line matches “{query.trim()}”.</EmptyLine>
      ) : (
        <ol className="flex flex-col divide-y divide-border/60" aria-label={`Lines ${shown.from} to ${shown.to} of ${found.length}`}>
          {shown.items.map((index) => {
            const line = lines[index];
            if (line === undefined) return null;
            return (
              <li key={index} className="flex min-w-0 flex-col gap-0.5 py-2" data-testid={`${testId}-line`}>
                <div className="flex min-w-0 items-center justify-between gap-2">
                  <span className="flex min-w-0 items-baseline gap-2">
                    <span className="w-12 shrink-0 font-mono text-xs text-muted-foreground tabular-nums">#{index + 1}</span>
                    <Address address={line.address} />
                  </span>
                  <Amount base={line.amount} denom={denom} />
                </div>
                <span className="truncate pl-14 text-xs text-muted-foreground" title={line.note === undefined ? `ME ID ${line.did}` : `${line.note} · ME ID ${line.did}`}>
                  {line.note === undefined ? `ME ID ${line.did}` : `${line.note} · ME ID ${line.did}`}
                </span>
              </li>
            );
          })}
        </ol>
      )}
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs text-muted-foreground tabular-nums" role="status" aria-live="polite">
          {found.length === 0 ? "0 lines" : `${groupDigits(shown.from)} to ${groupDigits(shown.to)} of ${groupDigits(found.length)}${found.length === lines.length ? "" : ` matching (${groupDigits(lines.length)} in all)`}`}
        </span>
        <span className="flex gap-2">
          <Button variant="outline" size="sm" onClick={() => setPage(shown.page - 1)} disabled={shown.page === 0} data-testid={`${testId}-previous`}>
            Previous
          </Button>
          <Button variant="outline" size="sm" onClick={() => setPage(shown.page + 1)} disabled={shown.page >= shown.pages - 1} data-testid={`${testId}-next`}>
            Next
          </Button>
        </span>
      </div>
    </div>
  );
}

/** A paged list of flagged lines with the reason each was left out. */
function FlaggedList({ draft }: { draft: CheckedMerkleDraft["answer"] }) {
  const [page, setPage] = useState(0);
  const shown = pageOf(draft.flagged, page, 10);
  return (
    <div className="flex flex-col gap-2">
      <h4 className="font-mono text-[11px] tracking-widest text-status-danger uppercase">Left out ({groupDigits(draft.flagged.length)})</h4>
      <ul className="flex flex-col gap-2">
        {shown.items.map((line) => (
          <li key={`${line.index}-${line.address}`} className="flex min-w-0 flex-col gap-0.5 rounded-md border border-status-danger/40 px-3 py-2" data-testid="flagged-line">
            <span className="text-sm font-medium text-status-danger">{FLAG_WORDS[line.flag] ?? line.flag}</span>
            <span className="font-mono text-xs break-all">{line.address}</span>
            <span className="text-xs text-muted-foreground">
              {line.row === undefined ? "" : `Record ${groupDigits(line.row)}. `}
              {line.message ?? line.reason}
            </span>
          </li>
        ))}
      </ul>
      {shown.pages > 1 ? (
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground tabular-nums">
            {shown.from} to {shown.to} of {groupDigits(draft.flagged.length)}
          </span>
          <span className="flex gap-2">
            <Button variant="outline" size="sm" onClick={() => setPage(shown.page - 1)} disabled={shown.page === 0}>
              Previous
            </Button>
            <Button variant="outline" size="sm" onClick={() => setPage(shown.page + 1)} disabled={shown.page >= shown.pages - 1}>
              Next
            </Button>
          </span>
        </div>
      ) : null}
    </div>
  );
}

/** The allocated share of the pool, as a bar with its numbers. */
function PoolBar({ allocated, pool, denom }: { allocated: string; pool: string; denom: string }) {
  const share = BigInt(pool) === 0n ? 0 : Number((BigInt(allocated) * 10_000n) / BigInt(pool)) / 100;
  return (
    <div className="flex flex-col gap-1.5">
      <div className="h-2 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={share} aria-label="Share of the pool allocated">
        <div className="h-full bg-accent" style={{ width: `${Math.min(100, share)}%` }} />
      </div>
      <p className="text-xs text-muted-foreground">
        <Amount base={allocated} denom={denom} /> of the <Amount base={pool} denom={denom} /> pool ({share.toFixed(2)}%).
      </p>
    </div>
  );
}

/* ------------------------------------------------------------------ the draft review */

export function MerkleDraftReview({
  draft,
  proposing,
  proposeError,
  onPropose,
  onDownload,
  proRata = false,
}: {
  draft: CheckedMerkleDraft;
  proposing: { step: number; of: number; title: string } | undefined;
  proposeError: string | undefined;
  onPropose: () => void;
  onDownload: () => void;
  /** The round returns what it does not pay to its funders pro rata (tab-rounds 0.4.0). */
  proRata?: boolean;
}) {
  const { answer, tree } = draft;
  const lines = useMemo<ListLine[]>(() => answer.lines.map((line) => ({ address: line.address, did: line.me_id.did, amount: line.amount, note: line.reason })), [answer.lines]);
  return (
    <div className="flex min-w-0 flex-col gap-4 border-t border-border pt-4" data-testid="merkle-draft-review">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="font-host text-base font-semibold">The draft tree</h3>
        <span className="text-xs text-muted-foreground">AI-drafted plan, applied and checked by code{answer.model === undefined ? "" : ` (${answer.model.served_by})`}</span>
      </div>
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <div>
          <dt className="text-xs text-muted-foreground">Payees</dt>
          <dd className="font-semibold tabular-nums" data-testid="merkle-draft-count">
            {groupDigits(tree.lineCount)}
          </dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">Allocated</dt>
          <dd>
            <Amount base={answer.allocated} denom={answer.denom} strong />
          </dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{proRata ? "Back to its funders" : "Back to refund address"}</dt>
          <dd>
            <Amount base={answer.unallocated} denom={answer.denom} />
          </dd>
        </div>
      </dl>
      <PoolBar allocated={answer.allocated} pool={answer.pool} denom={answer.denom} />
      {answer.warnings.map((warning) => (
        <Notice key={warning} tone="pending" title="Check this">
          {warning}
        </Notice>
      ))}
      <div className="flex flex-col gap-1.5" data-testid="merkle-plan">
        <h4 className="font-mono text-[11px] tracking-widest text-muted-foreground uppercase">The plan the model proposed</h4>
        <ul className="flex list-disc flex-col gap-1 pl-5 text-sm text-foreground">
          {planWords(answer.plan).map((sentence) => (
            <li key={sentence}>{sentence}</li>
          ))}
        </ul>
        <p className="text-xs text-muted-foreground">
          Code applied the plan to every record, read each payee's ME ID ({regionName(answer.region)}, KYC level {answer.min_kyc} or more) and kept out
          what failed a check.{answer.unmatched_records > 0 ? ` ${groupDigits(answer.unmatched_records)} ${answer.unmatched_records === 1 ? "record" : "records"} matched no group.` : ""}
        </p>
      </div>
      {answer.flagged.length === 0 ? null : <FlaggedList draft={answer} />}
      <LineList lines={lines} denom={answer.denom} testId="merkle-draft-lines" label="Find a line" />
      <div className="flex flex-col">
        <HashLine label="Root" value={tree.rootHex} testId="merkle-draft-root" />
        <HashLine label="Split hash" value={tree.splitHashHex} />
      </div>
      {proposeError === undefined ? null : (
        <Notice tone="danger" title="Not sealed">
          {proposeError}
        </Notice>
      )}
      {proposing === undefined ? null : (
        <p role="status" className="text-sm text-foreground">
          Step {proposing.step} of {proposing.of}: {proposing.title}
        </p>
      )}
      <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-start">
        <ActionButton onClick={onPropose} busy={proposing !== undefined} busyLabel="Signing the steps" testId="merkle-propose">
          Propose and seal this tree
        </ActionButton>
        <ActionButton variant="outline" onClick={onDownload} testId="merkle-draft-download">
          Download tree JSON
        </ActionButton>
      </div>
      <p className="text-xs text-muted-foreground">
        You sign the proposal, then the seal of the root; each with its own explanation. Then the tree is published so approvers can check it. Keep the
        downloaded file: anyone can publish it again from the round page.
      </p>
    </div>
  );
}

/* ------------------------------------------------------------------ the tree panel */

function PublishLine({ publish, onPublish }: { publish: PublishView; onPublish: () => void }) {
  switch (publish.state) {
    case "idle":
      return (
        <Notice tone="notice" title="Not published yet" action={<Button variant="outline" size="sm" onClick={onPublish} data-testid="tree-publish">Publish the tree</Button>}>
          Approvers and payees read the tree from the indexer. It stores only a tree that rebuilds to the sealed root.
        </Notice>
      );
    case "publishing":
      return (
        <Notice tone="pending" title={`Publishing the tree (attempt ${publish.attempt})`}>
          {publish.waiting === undefined ? "Sending it to the indexer." : `${publish.waiting} Trying again in a few seconds.`}
        </Notice>
      );
    case "stored":
      return (
        <Notice tone="settled" title={publish.already ? "Already published" : "Published"}>
          The indexer {publish.already ? "already held" : "stored"} this tree for the sealed root, so approvers and payees can read it.
        </Notice>
      );
    case "refused":
      return (
        <Notice tone="danger" title="Not published">
          {publish.message}
        </Notice>
      );
    case "no-indexer":
      return (
        <Notice tone="muted" title="Share the tree file">
          This deployment has no indexer to publish trees from here. Download the tree file below and send it to the approvers: their devices load it,
          rebuild it and check it against the root on chain before anyone approves.
        </Notice>
      );
    case "failed":
      return (
        <Notice tone="danger" title="Not published" action={<Button variant="outline" size="sm" onClick={onPublish} data-testid="tree-publish-retry">Try again</Button>}>
          {publish.message}
        </Notice>
      );
  }
}

export interface TreePanelProps {
  readonly round: Rounds.RoundInfo;
  readonly tree: TreeView;
  readonly publish: PublishView;
  /** The tree is shown on its own (an approved round loads it on demand). */
  readonly onFetch: () => void;
  readonly onLoadFile: (text: string) => void;
  readonly onPublish: () => void;
  readonly onDownload: (tree: MerkleTree) => void;
  /** Show the line count and total; off where the screen already states them. */
  readonly showTotals?: boolean;
}

/** The tree behind a sealed Merkle round: where it came from, whether it matches the chain, and its lines. */
export function TreePanel({ round, tree, publish, onFetch, onLoadFile, onPublish, onDownload, showTotals = true }: TreePanelProps) {
  const lines = useMemo<ListLine[]>(() => (tree.state === "ready" ? tree.tree.lines.map((line) => ({ address: line.address, did: line.did, amount: line.amount })) : []), [tree]);
  const fileInput = (
    <label className="flex flex-col gap-1.5 text-sm font-medium text-foreground">
      Load a tree file
      <input
        type="file"
        accept=".json,application/json"
        data-testid="tree-file"
        onChange={(event) => {
          const file = event.target.files?.[0];
          if (file !== undefined) void file.text().then(onLoadFile);
          event.target.value = "";
        }}
        className="max-w-full text-sm font-normal file:mr-3 file:rounded-[2px] file:border file:border-border file:bg-background file:px-3 file:py-1.5 file:text-sm"
      />
    </label>
  );
  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="tree-panel">
      {showTotals ? (
        <dl>
          <FactRow label="Lines">{groupDigits(round.line_count)}</FactRow>
          <FactRow label="Total">
            <Amount base={round.total} denom={round.denom} strong />
          </FactRow>
        </dl>
      ) : null}
      <div className="flex flex-col">
        <HashLine label="Root" value={round.root ?? ""} testId="tree-root" />
        {round.split_hash === null || round.split_hash === undefined ? null : <HashLine label="Split hash" value={round.split_hash} />}
      </div>
      {tree.state === "idle" ? (
        <div className="flex flex-col gap-3">
          <p className="text-sm text-muted-foreground">The chain holds only the root. The lines behind it are in the published tree.</p>
          <ActionButton variant="outline" onClick={onFetch} testId="tree-fetch">
            Show the tree
          </ActionButton>
        </div>
      ) : tree.state === "loading" ? (
        <p role="status" className="flex items-center gap-3 text-sm text-muted-foreground">
          <span aria-hidden="true" className="size-3 animate-spin rounded-full border-2 border-current border-t-transparent" />
          Reading and checking {SOURCE_WORDS[tree.source]}…
        </p>
      ) : tree.state === "missing" ? (
        <Notice tone="pending" title="No tree published yet" action={<Button variant="outline" size="sm" onClick={onFetch} data-testid="tree-recheck">Check again</Button>}>
          The indexer holds no tree for this round's sealed root yet, so its lines cannot be shown or checked here. If you have the tree file the
          creator shared, load it below; once it checks out you can publish it.
        </Notice>
      ) : tree.state === "error" ? (
        <Notice tone="danger" title="Could not read the tree" action={<Button variant="outline" size="sm" onClick={onFetch}>Try again</Button>}>
          {tree.message}
        </Notice>
      ) : tree.state === "mismatch" ? (
        <Notice tone="danger" title="This tree does not match the round" action={<Button variant="outline" size="sm" onClick={onFetch} data-testid="tree-recheck">Read the published tree again</Button>}>
          <span data-testid="tree-mismatch">
            From {SOURCE_WORDS[tree.source]}: {tree.message}
          </span>
        </Notice>
      ) : (
        <>
          <Notice tone="settled" title="The tree matches the round on chain">
            <span data-testid="tree-checked">
              Rebuilt on this device from {SOURCE_WORDS[tree.source]}: {groupDigits(tree.tree.lineCount)} {tree.tree.lineCount === 1 ? "line" : "lines"}, each address and each ME ID once,
              adding up to the sealed total, under the sealed root and split hash.
            </span>
          </Notice>
          {tree.source === "indexer" || tree.source === "release" ? null : <PublishLine publish={publish} onPublish={onPublish} />}
          <LineList lines={lines} denom={round.denom} testId="tree-lines" label="Find a line" />
        </>
      )}
      <div className="flex flex-col gap-3 sm:flex-row sm:flex-wrap sm:items-end sm:justify-between">
        {tree.state === "ready" && tree.source !== "file" ? null : fileInput}
        {tree.state === "ready" ? (
          <ActionButton variant="outline" onClick={() => onDownload(tree.tree)} testId="tree-download">
            Download tree JSON
          </ActionButton>
        ) : null}
      </div>
    </div>
  );
}

/* ------------------------------------------------------------------ the payee's line */

export function ClaimPanel({
  round,
  me,
  claim,
  nowSeconds,
  onClaim,
  onRetry,
}: {
  round: Rounds.RoundInfo;
  me: string | undefined;
  claim: ClaimView;
  nowSeconds: number | undefined;
  onClaim: () => void;
  onRetry: () => void;
}) {
  if (me === undefined) return <p className="text-sm text-muted-foreground">Connect your wallet to see whether this round pays you.</p>;
  switch (claim.state) {
    case "idle":
    case "loading":
      return (
        <p role="status" className="flex items-center gap-3 text-sm text-muted-foreground">
          <span aria-hidden="true" className="size-3 animate-spin rounded-full border-2 border-current border-t-transparent" />
          Looking for your line…
        </p>
      );
    case "no-leaf":
      return <p className="text-sm text-muted-foreground" data-testid="claim-none">This round's tree has no line for your address.</p>;
    case "no-tree":
      return <p className="text-sm text-muted-foreground" data-testid="claim-no-tree">This round's tree is not published yet, so your line cannot be looked up here.</p>;
    case "error":
      return <Notice tone="danger" title="Could not look up your line" action={<Button variant="outline" size="sm" onClick={onRetry}>Try again</Button>}>{claim.message}</Notice>;
    case "unproven":
      return (
        <Notice tone="danger" title="Your line could not be proven">
          {claim.message} It is not offered for claiming.
        </Notice>
      );
    case "ready":
      break;
  }
  const { leaf, status } = claim;
  const words = status.state === "ready" ? claimStateWords(status.value) : undefined;
  const open = round.status === "approved" && nowSeconds !== undefined && nowSeconds < round.pay_by;
  const claimable = words !== undefined && status.state === "ready" && status.value !== "paid";
  const reason =
    status.state !== "ready"
      ? "Reading the line's state from the chain."
      : status.value === "paid"
        ? undefined
        : round.status !== "approved"
          ? "Lines can be claimed only while the round is approved and paying."
          : nowSeconds === undefined
            ? "Waiting for the chain's time."
            : nowSeconds >= round.pay_by
              ? `The pay-by deadline has passed; unclaimed lines go back to ${round.return_rule === "pro_rata" ? "its funders, in proportion to what each added," : "the refund address"} at close.`
              : undefined;
  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="claim-panel">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <Amount base={leaf.claim.amount} denom={round.denom} strong />
        {words === undefined ? <StateBadge tone="muted">Reading…</StateBadge> : <StateBadge tone={words.tone}>{words.title}</StateBadge>}
      </div>
      <dl>
        <FactRow label="Line">
          <span data-testid="claim-leaf">
            #{groupDigits(leaf.index + 1)} of {groupDigits(round.line_count)}
          </span>
        </FactRow>
        <FactRow label="ME ID in the line">{leaf.claim.did}</FactRow>
        <FactRow label="Proof">Checked on this device against the root sealed on chain</FactRow>
      </dl>
      {status.state === "error" ? <Notice tone="danger" title="Could not read the line's state">{status.message}</Notice> : null}
      {words === undefined ? null : <p className="text-sm text-muted-foreground" data-testid="claim-state-words">{words.detail}</p>}
      <details className="text-sm">
        <summary className="cursor-pointer text-accent">Proof hashes ({leaf.claim.proof.length})</summary>
        <div className="mt-2 flex flex-col">
          <HashLine label="Note hash" value={leaf.claim.note_hash} />
          {leaf.claim.proof.map((hash, level) => (
            <HashLine key={`${level}-${hash}`} label={`Level ${level + 1}`} value={hash} />
          ))}
          {leaf.claim.proof.length === 0 ? <p className="py-1.5 text-xs text-muted-foreground">A one-line tree: the line is the root.</p> : null}
        </div>
      </details>
      {claimable || reason !== undefined ? (
        <ActionButton onClick={onClaim} disabledReason={open ? reason : reason ?? "Lines can be claimed only while the round is approved and paying."} testId="claim-submit">
          {status.state === "ready" && typeof status.value === "object" ? "Claim again" : "Claim"}
        </ActionButton>
      ) : null}
    </div>
  );
}

/** Saves `text` as a file through the browser. */
export function downloadText(name: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "application/json" }));
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1_000);
}
