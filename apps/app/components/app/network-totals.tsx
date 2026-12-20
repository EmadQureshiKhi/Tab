"use client";

/**
 * Tab on this network so far, in public totals: what a visitor to Mainnet sees
 * on Home, where no person's account is shown. Each figure links to the
 * screen or the records that hold the detail.
 */

import { useEffect, useState } from "react";

import type { NetworkTotals } from "../../src/totals";
import { useApp } from "./app-state";
import { Amount, Panel, Stat, StatGrid } from "./kit";

export function NetworkTotalsView({ networkName, totals }: { networkName: string; totals: NetworkTotals }) {
  const { refunded, released, split, open } = totals.disputes;
  const endings = [
    refunded === 0 ? "" : `${refunded} refunded`,
    released === 0 ? "" : `${released} ruled for the service`,
    split === 0 ? "" : `${split} split`,
    open === 0 ? "" : `${open} open`,
  ].filter((part) => part !== "");
  const paid = totals.rounds.paid;
  return (
    <Panel title={`Tab on ${networkName} so far`} aside={<a className="text-sm text-accent underline-offset-2 hover:underline" href="/records">Every transaction</a>}>
      <div data-testid="network-totals">
        <StatGrid>
          <Stat label="Calls billed" value={`${totals.partial ? "At least " : ""}${totals.calls.toLocaleString("en-US")}`} hint="Each one signed by an agent" />
          <Stat
            label="Settled"
            value={totals.settled.length === 0 ? "Nothing yet" : totals.settled.map((sum) => <span key={sum.denom} className="block"><Amount base={sum.amount} denom={sum.denom} strong /></span>)}
            hint="Paid to services by the people behind the agents"
          />
          <Stat label="Disputes" value={refunded + released + split + open} hint={endings.length === 0 ? "None raised" : endings.join(", ")} />
          <Stat
            label="Payout rounds"
            value={totals.rounds.count}
            hint={paid.length === 0 ? "None paid yet" : <>{paid.map((sum) => <Amount key={sum.denom} base={sum.amount} denom={sum.denom} />)} paid out</>}
          />
          <Stat
            label="Services"
            value={totals.services.length}
            hint={totals.services.map((id) => (
              <a key={id} href={`/services/${encodeURIComponent(id)}`} className="mr-2 font-mono text-accent underline-offset-2 hover:underline">
                {id}
              </a>
            ))}
          />
        </StatGrid>
      </div>
    </Panel>
  );
}

/** Reads the totals through this app's own route; shows nothing when they cannot be read. */
export function NetworkTotalsPanel() {
  const { network, networkName, indexerConfigured } = useApp();
  const [totals, setTotals] = useState<NetworkTotals | undefined>(undefined);
  useEffect(() => {
    if (!indexerConfigured) return;
    let stopped = false;
    void fetch(`/api/totals/${network}`, { headers: { accept: "application/json" } })
      .then(async (response) => (response.ok ? ((await response.json()) as { totals: NetworkTotals | null }).totals : null))
      .then((read) => {
        if (!stopped && read !== null) setTotals(read);
      })
      .catch(() => undefined);
    return () => {
      stopped = true;
    };
  }, [network, indexerConfigured]);
  return totals === undefined ? null : <NetworkTotalsView networkName={networkName} totals={totals} />;
}
