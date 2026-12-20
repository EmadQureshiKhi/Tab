"use client";

/**
 * The chain's heartbeat under the masthead.
 *
 * Quiet while blocks arrive: the network, the latest height and how long ago
 * it was made. When no new block has arrived for two minutes it says
 * "ME Network paused", because deadlines and settlement windows stop moving
 * with the chain and a person about to sign should know.
 */

import { useEffect, useState } from "react";

import { cn } from "../ui/cn";
import type { IndexerHealth } from "../../src/indexer/client";
import { useApp, type Heartbeat } from "./app-state";

/** The indexer's part of the status line, or nothing when the deployment has none. */
export function indexerWords(health: IndexerHealth): string | undefined {
  if (health.state === "unset") return undefined;
  if (health.state === "checking") return "index checking";
  if (health.state === "healthy") return health.lagBlocks === 0 ? "index up to date" : `index ${health.lagBlocks} block${health.lagBlocks === 1 ? "" : "s"} behind`;
  return health.lagBlocks === null ? "index unavailable" : `index ${health.lagBlocks} blocks behind, not used`;
}

export function StatusBarView({ networkName, heartbeat, nowMs, indexer = { state: "unset" } }: { networkName: string; heartbeat: Heartbeat; nowMs: number; indexer?: IndexerHealth }) {
  const index = indexerWords(indexer);
  const latest = heartbeat.latest;
  const ago = latest === undefined ? undefined : Math.max(0, Math.round((nowMs - latest.timeMs) / 1000));
  if (heartbeat.paused) {
    return (
      <div role="alert" className="border-b border-status-danger/40 bg-background px-4 py-2 text-center text-sm text-status-danger" data-testid="status-paused">
        <strong className="font-semibold">ME Network paused.</strong> No new block for over two minutes
        {latest === undefined ? "" : ` (last was ${latest.height.toLocaleString("en-US")})`}. Nothing can be sent until blocks resume. Deadlines keep
        their clock times; Tab&apos;s keeper waits one settlement window after the chain resumes before marking a tab overdue.
      </div>
    );
  }
  return (
    <div className="border-b border-border/60 px-4 py-1 text-center font-mono text-[11px] tracking-wide text-muted-foreground" aria-live="off">
      <span className={cn("mr-1.5 inline-block size-1.5 rounded-full align-middle", latest === undefined ? "bg-status-muted" : "bg-status-settled")} aria-hidden="true" />
      {networkName}
      {latest === undefined
        ? heartbeat.error === undefined
          ? " · connecting"
          : " · waiting for the chain"
        : ` · block ${latest.height.toLocaleString("en-US")} · ${ago === undefined ? "" : ago < 60 ? `${ago}s ago` : `${Math.round(ago / 60)} min ago`}`}
      {index === undefined ? null : <span className={indexer.state === "healthy" ? undefined : "text-status-pending"}>{` · ${index}`}</span>}
    </div>
  );
}

export function StatusBar() {
  const { networkName, heartbeat, indexerHealth } = useApp();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 5_000);
    return () => window.clearInterval(timer);
  }, []);
  return <StatusBarView networkName={networkName} heartbeat={heartbeat} nowMs={now} indexer={indexerHealth} />;
}
