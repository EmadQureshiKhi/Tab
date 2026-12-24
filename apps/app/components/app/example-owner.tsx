"use client";

/**
 * The example account a visitor without a wallet sees on Home, Charges,
 * Agents and Identity on Testnet: read live from the chain, and always
 * labelled. On Mainnet there is none, and the visitor is shown the way to it.
 */

import { useState } from "react";
import { readMeId, type MeIdLookup, type TabBookContractTypes as Book } from "@tabai/chain";
import { sha256Hex } from "@trytabai/explain";
import { ok } from "@tabai/shared";

import { isNotFoundError, smartQuery } from "../../src/chain/reads";
import { exampleOwner } from "../../src/config/example-owner";
import type { Query } from "../../src/screens/owner";
import type { SignRequest } from "../../src/sheet/model";
import { findPastBill, type PastBill } from "../../src/sheet/past";
import { useNetworkChoice } from "../shell/network-switch";
import { Button } from "../ui/button";
import { useApp, type Loadable, type OwnerRecord } from "./app-state";
import { Address } from "./kit";
import { useRead } from "./use-read";

/** The service the sample sheet names when the account has no past bill to show. */
const SAMPLE_SERVICE = "tab.explain";

export interface ExampleAccount {
  readonly address: string;
  readonly identity: Loadable<MeIdLookup>;
  readonly owner: Loadable<OwnerRecord>;
}

/** Reads the network's example account while `enabled`; `undefined` where the network has none. */
export function useExampleAccount(enabled: boolean): ExampleAccount | undefined {
  const app = useApp();
  const address = exampleOwner(app.network)?.address;
  const book = app.contracts["tab-book"];
  const reads = enabled && address !== undefined;
  const [identity] = useRead(reads, () => readMeId(app.config, address ?? ""), [app.config, address]);
  const [owner] = useRead<OwnerRecord>(
    reads && book !== undefined,
    async () => {
      const answer = await smartQuery<Book.OwnerResponse>(app.config, book ?? "", { owner_by_address: { address } });
      if (answer.ok) return ok(answer.value.owner);
      return isNotFoundError(answer.error) ? ok(null) : answer;
    },
    [app.config, book, address],
  );
  return address === undefined ? undefined : { address, identity, owner };
}

/** The line above every example screen: whose account this is, and the way to one's own. */
export function ExampleBannerView({ whose, address, explorerUrl, trying = false, tryLabel = "Try signing", onTrySheet }: { whose: string; address: string; explorerUrl: string; trying?: boolean; tryLabel?: string; onTrySheet?: (() => void) | undefined }) {
  return (
    <aside aria-label="Live example" className="flex flex-col gap-3 rounded-lg border border-accent/50 bg-background px-4 py-3 sm:flex-row sm:items-center sm:justify-between" data-testid="example-banner">
      <div className="flex min-w-0 flex-col gap-1">
        <p className="text-sm font-semibold text-foreground">Live example: {whose}</p>
        <p className="text-sm text-muted-foreground">
          No wallet needed. Everything below is read from the chain right now for{" "}
          <Address address={address} href={`${explorerUrl}/en-US/accountDetails/${address}`} />. Connect a wallet to see your own.
        </p>
      </div>
      <div className="flex shrink-0 flex-wrap gap-2">
        {onTrySheet === undefined ? null : (
          <Button variant="outline" size="sm" onClick={onTrySheet} disabled={trying} aria-busy={trying || undefined} data-testid="try-sheet">
            {tryLabel}
          </Button>
        )}
        <Button asChild variant="customTallPrimary" size="sm">
          <a href="/connect" className="no-underline">
            Connect
          </a>
        </Button>
      </div>
    </aside>
  );
}

/** What "Try signing" opens: the bill a person pays, or the charge they dispute. */
export type SampleKind = "settle" | "dispute";

/** The message a person signs to pay `bill`, or to dispute it, with exactly the money it carries. */
export function sampleRequest(kind: SampleKind, book: string, bill: PastBill): SignRequest {
  const tab = { did: bill.did, service_id: bill.serviceId, denom: bill.denom };
  const { seq, amount } = bill.delivery;
  const msg = kind === "settle" ? { settle: { ...tab, through_seq: seq } } : { open_dispute: { ...tab, seq, reason_hash: sha256Hex("The answer was empty") } };
  return { type: "execute", kind: "tab-book", contract: book, msg, funds: [{ denom: bill.denom, amount }], title: kind === "settle" ? "Settle a tab" : "Dispute a charge", asOf: bill };
}

export function ExampleBanner({ did, sample = "settle" }: { did: string; sample?: SampleKind }) {
  const app = useApp();
  const [busy, setBusy] = useState(false);
  const example = exampleOwner(app.network);
  if (example === undefined) return null;
  const book = app.contracts["tab-book"];
  const bond = app.contracts["tab-bond"];
  // A real message, explained from the chain, and no wallet to send it.
  const trySheet = async () => {
    setBusy(true);
    const query: Query = (contract, msg) => smartQuery(app.config, contract, msg);
    const bill = book === undefined ? undefined : await findPastBill(query, book, did);
    setBusy(false);
    if (book !== undefined && bill?.ok === true && bill.value !== undefined) await app.sign(sampleRequest(sample, book, bill.value));
    else if (bond !== undefined) {
      await app.sign({ type: "execute", kind: "tab-bond", contract: bond, msg: { deposit: { service_id: SAMPLE_SERVICE } }, funds: [{ denom: "umec", amount: "1000000" }], title: "Add to a service's Bond" });
    }
  };
  return <ExampleBannerView whose={example.whose} address={example.address} explorerUrl={app.explorerUrl} trying={busy} onTrySheet={() => void trySheet()} tryLabel={sample === "settle" ? "Try paying a bill" : "Try a dispute"} />;
}

/** Shown on Mainnet with no wallet: an owner there is a real person, so the live example is on Testnet. */
export function ExampleElsewhereView({ switching, onSwitch }: { switching: boolean; onSwitch: () => void }) {
  return (
    <aside aria-label="Live example on Testnet" className="flex flex-col gap-3 rounded-lg border border-accent/50 bg-background px-4 py-3 sm:flex-row sm:items-center sm:justify-between" data-testid="example-elsewhere">
      <div className="flex min-w-0 flex-col gap-1">
        <p className="text-sm font-semibold text-foreground">No wallet? Look around on Testnet</p>
        <p className="text-sm text-muted-foreground">
          The owners on Mainnet are real people, so their accounts are not shown here. Testnet has a live account anyone can look through, and every
          transaction of the Mainnet launch is in the{" "}
          <a href="/records" className="text-accent underline-offset-2 hover:underline">
            run records
          </a>
          .
        </p>
      </div>
      <Button variant="outline" size="sm" onClick={onSwitch} disabled={switching} className="shrink-0 self-start sm:self-auto" data-testid="example-switch">
        See a live example
      </Button>
    </aside>
  );
}

export function ExampleElsewhere() {
  const app = useApp();
  const { pending, choose } = useNetworkChoice(app.network);
  return exampleOwner(app.network) === undefined ? <ExampleElsewhereView switching={pending} onSwitch={() => choose("testnet")} /> : null;
}
