/**
 * Run records: what the product did on chain, per network, each with its
 * explorer link. A server component: it is a list of facts and needs no state.
 */

import type { RunRecord } from "../../../src/records/parse";
import type { IndexerRecords } from "../../../src/records/read";
import { EmptyLine, Panel, ScreenHeader, StateBadge } from "../kit";

function indexerLine(name: string, answer: IndexerRecords | undefined): string | undefined {
  if (answer === undefined || answer.state === "unset") return undefined;
  if (answer.state === "failed") return `${name}: ${answer.reason}, so only the deploy records are listed and this may be incomplete.`;
  return `${name}: the indexer's latest ${answer.records.length} transactions are included${answer.lagBlocks === null ? "" : answer.lagBlocks === 0 ? ", up to date" : `, ${answer.lagBlocks} blocks behind the chain`}.`;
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
        Every transaction Tab has made, read from {sourceWords(sources)}. Each one opens in the ME
        Network explorer.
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
        return (
          <Panel
            key={group.key}
            title={group.title}
            aside={
              <span className="text-sm text-muted-foreground">
                {list.length} transaction{list.length === 1 ? "" : "s"}{list.some((r) => r.refused !== undefined) ? `, ${list.filter((r) => r.refused !== undefined).length} refused by design` : ""}
              </span>
            }
          >
            <ul className="flex flex-col divide-y divide-border/60">
              {list.map((record) => (
                <li key={record.hash} className="flex flex-col gap-1 py-3" data-testid={record.refused === undefined ? "record-row" : "record-refused"}>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-sm font-medium text-foreground first-letter:uppercase">{record.label.replace(/_/g, " ")}</span>
                    {record.refused === undefined ? null : <StateBadge tone="notice">Refused by design</StateBadge>}
                    {record.note === undefined ? null : <StateBadge tone="muted">{record.note}</StateBadge>}
                  </div>
                  {record.refused === undefined ? null : (
                    <p className="text-xs text-status-notice">
                      Meant to fail, and it did: {record.refused.reason}. It shows the contract refusing what it must refuse.
                    </p>
                  )}
                  <a className="font-mono text-xs break-all text-accent underline-offset-2 hover:underline" href={`${explorer}/en-US/transactions/${record.hash}`} target="_blank" rel="noreferrer">
                    {record.hash}
                  </a>
                  <span className="text-xs text-muted-foreground">
                    {record.source}
                    {record.at === undefined && record.height === undefined ? "" : " · "}
                      {record.height === undefined ? "" : `block ${record.height.toLocaleString("en-US")}`}
                      {record.height !== undefined && record.at !== undefined ? ", " : ""}
                    {record.at === undefined ? "" : `${record.at.slice(0, 16).replace("T", " ")} UTC`}
                  </span>
                </li>
              ))}
            </ul>
          </Panel>
        );
      })}
    </section>
  );
}

/** Where the rows came from, in one short phrase: the deploy record files are counted, not listed. */
export function sourceWords(sources: readonly string[]): string {
  const files = sources.filter((source) => source.startsWith("deploy/records/")).length;
  const parts = [files === 0 ? "" : `${files} deploy record file${files === 1 ? "" : "s"} in deploy/records`, sources.includes("RUN_RECORDS.md") ? "RUN_RECORDS.md" : ""].filter((part) => part !== "");
  return parts.length === 0 ? "the deploy records" : parts.join(" and ");
}
