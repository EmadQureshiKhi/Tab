/**
 * Run records: what the product did on chain, per network, each with its
 * explorer link, folded by run so the page stays short. A server component: it
 * is a list of facts and needs no state.
 */

import type { RunRecord } from "../../../src/records/parse";
import type { IndexerRecords } from "../../../src/records/read";
import { EmptyLine, Panel, ScreenHeader, StateBadge } from "../kit";

function indexerLine(name: string, answer: IndexerRecords | undefined): string | undefined {
  if (answer === undefined || answer.state === "unset") return undefined;
  if (answer.state === "failed") return `${name}: ${answer.reason}, so only the deploy records are listed and this may be incomplete.`;
  return `${name}: the indexer's latest ${answer.records.length} transactions are included${answer.lagBlocks === null ? "" : answer.lagBlocks === 0 ? ", up to date" : `, ${answer.lagBlocks} block${answer.lagBlocks === 1 ? "" : "s"} behind the chain`}.`;
}

export function RecordsView({
  records,
  sources,
  explorers,
  indexer,
}: {
  records: readonly RunRecord[];
  sources: readonly string[];
  explorers: { testnet: string; mainnet: string };
  indexer?: { testnet: IndexerRecords; mainnet: IndexerRecords };
}) {
  const indexerNotes = [indexerLine("ME Network Mainnet", indexer?.mainnet), indexerLine("ME Network Testnet", indexer?.testnet)].filter((line): line is string => line !== undefined);
  const groups: { key: RunRecord["network"]; title: string }[] = [
    { key: "mainnet", title: "ME Network Mainnet" },
    { key: "testnet", title: "ME Network Testnet" },
    { key: "unknown", title: "Network not stated" },
  ];
  return (
    <section className="flex flex-col gap-6">
      <ScreenHeader eyebrow="On-chain proof" title="Run records">
        The transactions of Tab's deploys and recorded runs, read from {sourceWords(sources)} and grouped by the run that made them. Open a run to see
        its transactions; each one opens in the ME Network explorer.
      </ScreenHeader>
      {indexerNotes.length === 0 ? null : (
        <ul className="flex flex-col gap-1" data-testid="indexer-notes">
          {indexerNotes.map((note) => (
            <li key={note} className={/incomplete/.test(note) ? "text-xs text-status-pending" : "text-xs text-muted-foreground"}>
              {note}
            </li>
          ))}
        </ul>
      )}
      {records.length === 0 ? <EmptyLine>No run records yet.</EmptyLine> : null}
      {groups.map((group) => {
        const list = records.filter((record) => record.network === group.key);
        if (list.length === 0) return null;
        const explorer = group.key === "mainnet" ? explorers.mainnet : explorers.testnet;
        const refused = list.filter((record) => record.refused !== undefined).length;
        return (
          <Panel
            key={group.key}
            id={group.key}
            title={group.title}
            aside={
              <span className="text-sm text-muted-foreground">
                {list.length} transaction{list.length === 1 ? "" : "s"}
                {refused === 0 ? "" : `, ${refused} refused by design`}
              </span>
            }
          >
            <div className="flex flex-col divide-y divide-border/60">
              {recordRuns(list).map((run) => (
                <details key={run.source} className="group py-1" data-testid="record-run">
                  <summary className="flex min-h-11 cursor-pointer flex-wrap items-center justify-between gap-x-3 py-2 text-sm">
                    <span className="font-medium text-foreground underline-offset-2 group-open:underline">{run.title}</span>
                    <span className="text-xs text-muted-foreground">
                      {run.records.length}
                      {run.latest === undefined ? "" : `, latest ${run.latest.slice(0, 10)}`}
                    </span>
                  </summary>
                  <ul className="flex flex-col divide-y divide-border/40 pb-2">
                    {run.records.map((record) => (
                      <RecordRow key={record.hash} record={record} explorer={explorer} />
                    ))}
                  </ul>
                </details>
              ))}
            </div>
          </Panel>
        );
      })}
    </section>
  );
}

/** One transaction: what it did, when, and its explorer link. The whole hash is in the link's title. */
function RecordRow({ record, explorer }: { record: RunRecord; explorer: string }) {
  return (
    <li className="flex flex-col gap-0.5 py-2" data-testid={record.refused === undefined ? "record-row" : "record-refused"}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-sm text-foreground first-letter:uppercase">{record.label.replace(/_/g, " ")}</span>
        {record.refused === undefined ? null : <StateBadge tone="notice">Refused by design</StateBadge>}
        {record.note === undefined ? null : <StateBadge tone="muted">{record.note}</StateBadge>}
      </div>
      {record.refused === undefined ? null : (
        <p className="text-xs text-status-notice">
          Meant to fail, and it did: {record.refused.reason}. It shows the contract refusing what it must refuse.
        </p>
      )}
      <p className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
        <a className="font-mono text-accent underline-offset-2 hover:underline" href={`${explorer}/en-US/transactions/${record.hash}`} title={record.hash} target="_blank" rel="noreferrer">
          <span aria-hidden="true">
            {record.hash.slice(0, 8)}…{record.hash.slice(-6)}
          </span>
          <span className="sr-only">Transaction {record.hash}</span>
        </a>
        {record.height === undefined ? null : <span>block {record.height.toLocaleString("en-US")}</span>}
        {record.at === undefined ? null : <span>{record.at.slice(0, 16).replace("T", " ")} UTC</span>}
      </p>
    </li>
  );
}

export interface RecordRun {
  readonly source: string;
  readonly title: string;
  /** The newest time in it, as the records write it. */
  readonly latest: string | undefined;
  readonly records: readonly RunRecord[];
}

/** The records folded by the run that made them, in the order each run first appears: newest first, as the list is. */
export function recordRuns(records: readonly RunRecord[]): RecordRun[] {
  const runs = new Map<string, RunRecord[]>();
  for (const record of records) runs.set(record.source, [...(runs.get(record.source) ?? []), record]);
  return [...runs].map(([source, list]) => ({
    source,
    title: runTitle(source),
    latest: list.map((record) => record.at).filter((at) => at !== undefined).sort().at(-1),
    records: list,
  }));
}

/** Record files whose name reads backwards or too short as a title. */
const RUN_NAMES: Readonly<Record<string, string>> = { "rehearsal-launch": "Launch rehearsal", judges: "Judge wallets", "did-check": "ME ID check", v2: "Contract version 2" };

/** `testnet-credit-growth.json` as `Credit growth`; any other source keeps its own words. */
export function runTitle(source: string): string {
  if (source === "indexer") return "Seen on chain by Tab's indexer";
  const file = /^(?:testnet-|mainnet-)?([a-z0-9-]+)\.json$/.exec(source)?.[1];
  if (file === undefined) return source;
  if (file.startsWith("tab-")) return file;
  if (file === "e2e") return "End-to-end run";
  const named = RUN_NAMES[file];
  if (named !== undefined) return named;
  return file.charAt(0).toUpperCase() + file.slice(1).replace(/-/g, " ");
}

/** Where the rows came from, in one short phrase: the deploy record files are counted, not listed. */
export function sourceWords(sources: readonly string[]): string {
  const files = sources.filter((source) => source.startsWith("deploy/records/")).length;
  const parts = [files === 0 ? "" : `${files} deploy record file${files === 1 ? "" : "s"} in deploy/records`, sources.includes("RUN_RECORDS.md") ? "RUN_RECORDS.md" : ""].filter((part) => part !== "");
  return parts.length === 0 ? "the deploy records" : parts.join(" and ");
}
