"use client";

/**
 * The state behind a Merkle round's screens: the tree on screen (drafted on
 * this device, read from the indexer, or loaded from a file, and always
 * checked against the round on chain first), publishing it, and the
 * connected payee's own line.
 *
 * Everything is keyed by the round's id, split version and root, so a round
 * that moves on (a new proposal, a new seal) never shows the old tree.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import type { TabRoundsContractTypes as Rounds } from "@tabai/chain";
import { claimInput, leafIndicesOf, treeDocument, type MerkleTree } from "@tabai/shared";

import {
  checkTreeForRound,
  fetchLeaf,
  fetchTree,
  treeSource,
  parseTreeFile,
  publishTree,
  publishWithRetry,
  treeIsSealed,
  verifyLeaf,
  type PublishOutcome,
  type TreeFetch,
} from "../../../src/rounds/tree";
import type { Query } from "../../../src/screens/owner";
import type { ClaimView, PublishView, TreeView } from "./merkle";

const browserFetch: TreeFetch = (url, init) => fetch(url, { ...init, cache: "no-store" });
const sleep = (ms: number) => new Promise<void>((resolve) => window.setTimeout(resolve, ms));

const keyOf = (round: Rounds.RoundInfo | undefined): string | undefined =>
  round === undefined || round.mode !== "merkle" || round.root === null || round.root === undefined ? undefined : `${round.id}:${round.split_version}:${round.root.toLowerCase()}`;

export function publishView(outcome: PublishOutcome): PublishView {
  switch (outcome.kind) {
    case "stored":
      return { state: "stored", already: false };
    case "already":
      return { state: "stored", already: true };
    case "refused":
      return { state: "refused", message: outcome.message };
    case "waiting":
      return { state: "failed", message: `${outcome.message} It may still be catching up: try again in a minute.` };
    case "failed":
      return { state: "failed", message: outcome.message };
    case "no-indexer":
      return { state: "no-indexer" };
  }
}

export interface MerkleRoundState {
  readonly tree: TreeView;
  readonly publish: PublishView;
  readonly claim: ClaimView;
  fetchTree(): void;
  loadFile(text: string): void;
  publish_(): void;
  /** Holds the tree this device drafted, so the sealed round shows and publishes it without a round trip. */
  adoptDraft(tree: MerkleTree): void;
  /** Publishes `tree` (just sealed) with retries while the indexer catches up with the seal. */
  publishSealed(tree: MerkleTree): Promise<void>;
  refreshClaim(): void;
}

export function useMerkleRound(input: {
  readonly round: Rounds.RoundInfo | undefined;
  readonly network: string;
  readonly contract: string | undefined;
  readonly query: Query;
  readonly me: string | undefined;
  /** Whether this deployment names an indexer for the network; without one, trees are read from those published with the app. */
  readonly indexerConfigured: boolean;
  /** Read the published tree as soon as the round is sealed (approvers need it); otherwise on demand. */
  readonly autoFetch: boolean;
}): MerkleRoundState {
  const { round, network, contract, query, me, autoFetch, indexerConfigured } = input;
  const { base, source } = treeSource(network, indexerConfigured);
  const key = keyOf(round);
  const [drafted, setDrafted] = useState<MerkleTree | undefined>(undefined);
  const [loaded, setLoaded] = useState<{ key: string; view: TreeView } | undefined>(undefined);
  const [published, setPublished] = useState<{ key: string; view: PublishView } | undefined>(undefined);
  const [claim, setClaim] = useState<{ key: string; view: ClaimView } | undefined>(undefined);
  const [claimNonce, setClaimNonce] = useState(0);
  const roundRef = useRef(round);
  roundRef.current = round;

  // A file the person loaded wins; then the tree drafted here, when it is the sealed one; then whatever was read.
  const current = loaded !== undefined && loaded.key === key ? loaded.view : undefined;
  let tree: TreeView;
  if (key === undefined || round === undefined) tree = { state: "idle" };
  else if (current !== undefined && current.state !== "idle" && "source" in current && current.source === "file") tree = current;
  else if (drafted !== undefined && treeIsSealed(drafted, round)) tree = { state: "ready", source: "draft", tree: drafted };
  else tree = current ?? { state: "idle" };

  const fetchNow = useCallback(() => {
    const target = roundRef.current;
    const at = keyOf(target);
    if (target === undefined || at === undefined) return;
    setLoaded({ key: at, view: { state: "loading", source } });
    void fetchTree(base, target.id, browserFetch).then((answer) => {
      let view: TreeView;
      if (!answer.ok) view = { state: "error", message: answer.error.message };
      else if (answer.value === null) view = { state: "missing" };
      else {
        const checked = checkTreeForRound(answer.value, target);
        view = checked.ok ? { state: "ready", source, tree: checked.value } : { state: "mismatch", source, message: checked.error.message };
      }
      setLoaded((previous) => (previous?.key === at ? { key: at, view } : previous));
    });
  }, [base, source]);

  // A sealed round's tree is read at once, unless this device drafted it.
  const draftedIsSealed = drafted !== undefined && round !== undefined && treeIsSealed(drafted, round);
  useEffect(() => {
    if (!autoFetch || key === undefined || round?.status !== "sealed" || draftedIsSealed) return;
    if (loaded?.key === key) return;
    fetchNow();
  }, [autoFetch, key, round?.status, draftedIsSealed, loaded?.key, fetchNow]);

  const loadFile = useCallback(
    (text: string) => {
      const target = roundRef.current;
      const at = keyOf(target);
      if (target === undefined || at === undefined) return;
      const parsed = parseTreeFile(text);
      const checked = parsed.ok ? checkTreeForRound(parsed.value, target) : parsed;
      setLoaded({ key: at, view: checked.ok ? { state: "ready", source: "file", tree: checked.value } : { state: "mismatch", source: "file", message: checked.error.message } });
      setPublished(undefined);
    },
    [],
  );

  const runPublish = useCallback(
    async (target: MerkleTree, at: string) => {
      setPublished({ key: at, view: { state: "publishing", attempt: 1, waiting: undefined } });
      const outcome = await publishWithRetry(
        () => publishTree(base, target, browserFetch),
        sleep,
        (attempt, last) => setPublished({ key: at, view: { state: "publishing", attempt, waiting: last?.kind === "waiting" ? last.message : last?.kind === "failed" ? last.message : undefined } }),
      );
      setPublished({ key: at, view: publishView(outcome) });
    },
    [base],
  );

  const publish_ = useCallback(() => {
    if (key === undefined || tree.state !== "ready") return;
    void runPublish(tree.tree, key);
  }, [key, tree, runPublish]);

  const publishSealed = useCallback(
    async (target: MerkleTree) => {
      const at = `${target.roundId}:${target.splitVersion}:${target.rootHex}`;
      setDrafted(target);
      await runPublish(target, at);
    },
    [runPublish],
  );

  /* ---- the connected payee's line */
  const claimKey = key === undefined || me === undefined || (round?.status !== "approved" && round?.status !== "closed") ? undefined : `${key}:${me}:${claimNonce}`;
  const localTree = tree.state === "ready" ? tree.tree : undefined;
  useEffect(() => {
    const target = roundRef.current;
    if (claimKey === undefined || target === undefined || me === undefined || contract === undefined) return;
    let stopped = false;
    const set = (view: ClaimView) => {
      if (!stopped) setClaim({ key: claimKey, view });
    };
    setClaim((previous) => (previous !== undefined && previous.view.state === "ready" && previous.key.startsWith(`${key}:${me}:`) ? { key: claimKey, view: previous.view } : { key: claimKey, view: { state: "loading" } }));
    void (async () => {
      // From a tree already checked on this device, else the indexer's leaf; either way proven against the chain's root.
      let answer: unknown;
      if (localTree !== undefined) {
        const index = leafIndicesOf(localTree, me)[0];
        if (index === undefined) return set({ state: "no-leaf" });
        answer = { claim: claimInput(localTree, index) };
      } else {
        const lookup = await fetchLeaf(base, target.id, me, browserFetch);
        if (!lookup.ok) return set({ state: "error", message: lookup.error.message });
        if (lookup.value.kind === "no-leaf") return set({ state: "no-leaf" });
        if (lookup.value.kind === "no-tree") return set({ state: "no-tree" });
        answer = lookup.value.answer;
      }
      const leaf = verifyLeaf(answer, target, me);
      if (!leaf.ok) return set({ state: "unproven", message: leaf.error.message });
      set({ state: "ready", leaf: leaf.value, status: { state: "loading" } });
      const state = await query<Rounds.ClaimStateResponse>(contract, { claim_state: { round_id: target.id, index: leaf.value.index } });
      set({ state: "ready", leaf: leaf.value, status: state.ok ? { state: "ready", value: state.value.state } : { state: "error", message: state.error.message } });
    })();
    return () => {
      stopped = true;
    };
  }, [claimKey, key, me, contract, base, query, localTree]);

  return {
    tree,
    publish: key !== undefined && published?.key === key ? published.view : { state: "idle" },
    claim: claimKey !== undefined && claim?.key === claimKey ? claim.view : { state: claimKey === undefined ? "idle" : "loading" },
    fetchTree: fetchNow,
    loadFile,
    publish_,
    adoptDraft: setDrafted,
    publishSealed,
    refreshClaim: () => setClaimNonce((n) => n + 1),
  };
}

/** The tree document a sign sheet checks, for `seal_tree` and `approve_split`. */
export const sheetTree = (tree: MerkleTree): { roundId: number; document: unknown } => ({ roundId: Number(tree.roundId), document: treeDocument(tree) });
