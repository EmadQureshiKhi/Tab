"use client";

/**
 * Receipts: what payout rounds paid an address, and what is still waiting.
 *
 * `/receipts/<address>` shows one address. `/receipts` shows the connected
 * wallet's own; with no wallet it asks for an address, since reading needs
 * none. The field stays on every one of these pages, so a wrong address can be
 * put right where it is reported.
 */

import { useState, type FormEvent } from "react";
import { useRouter } from "next/navigation";
import { isMeAddress, ok, type Result } from "@tabai/shared";

import { searchTxs } from "../../../src/chain/reads";
import { readWithFallback } from "../../../src/indexer/client";
import { addressProblem, typedAddress } from "../../../src/screens/address-input";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { useApp } from "../app-state";
import { ActionButton, Field, ScreenHeader } from "../kit";
import { useQuery } from "../owner-gate";
import { useRead } from "../use-read";
import { ReceiptsView, receiptsFromNode, type ReceiptList } from "./rounds";

export function ReceiptLookupView({ label, value, error, onChange, onSubmit }: { label: string; value: string; error: string | undefined; onChange: (value: string) => void; onSubmit: (event: FormEvent<HTMLFormElement>) => void }) {
  return (
    // The action is where the form goes if it is sent before the page's script is ready.
    <form action="/receipts" method="get" noValidate onSubmit={onSubmit} className="flex flex-col gap-3 sm:flex-row sm:items-start" data-testid="receipt-lookup">
      <div className="min-w-0 flex-1">
        <Field id="receipt-address" label={label} hint="It starts with me1. No wallet is needed to look." error={error}>
          <Input
            id="receipt-address"
            name="address"
            variant="mono"
            value={value}
            onChange={(event) => onChange(event.target.value)}
            placeholder="me1 address"
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            // As tall as the button beside it.
            className="sm:h-10"
            aria-invalid={error !== undefined}
            aria-describedby={error === undefined ? "receipt-address-hint" : "receipt-address-error"}
          />
        </Field>
      </div>
      {/* Beside the field on a wide screen: down by the label's height, so the two line up. */}
      <ActionButton type="submit" size="default" variant="customTallSecondary" className="sm:pt-[26px]" testId="receipt-find">
        Show receipts
      </ActionButton>
    </form>
  );
}

function ReceiptLookup({ label, initial = "" }: { label: string; initial?: string }) {
  const router = useRouter();
  const [value, setValue] = useState(initial);
  const [error, setError] = useState(initial === "" ? undefined : addressProblem(initial));
  return (
    <ReceiptLookupView
      label={label}
      value={value}
      error={error}
      onChange={(next) => {
        setValue(next);
        // Once a fault is named, it goes as soon as it is put right, and no new one is raised while typing.
        if (error !== undefined && addressProblem(next) === undefined) setError(undefined);
      }}
      onSubmit={(event) => {
        event.preventDefault();
        const problem = addressProblem(value);
        setError(problem);
        if (problem === undefined) router.push(`/receipts/${typedAddress(value)}`);
      }}
    />
  );
}

/** `/receipts` with no wallet: what the page shows, and the field. */
export function ReceiptsStart({ networkName, connect, lookup }: { networkName: string; connect: boolean; lookup: React.ReactNode }) {
  return (
    <section className="flex flex-col gap-6">
      <ScreenHeader eyebrow={networkName} title="Receipts">
        What payout rounds paid an address, with the transaction of each payment, and what is still waiting.
      </ScreenHeader>
      {lookup}
      {connect ? (
        <p className="flex flex-col items-start gap-3 text-sm text-muted-foreground sm:flex-row sm:items-center" data-testid="receipts-connect">
          With your wallet connected, this page opens on your own receipts.
          <Button asChild variant="outline" size="sm">
            <a href="/connect" className="no-underline">
              Connect a wallet
            </a>
          </Button>
        </p>
      ) : null}
    </section>
  );
}

/** One address's receipts. Mounted anew for each address, so one person's list never shows under another's name. */
function ReceiptsOf({ address, own }: { address: string; own: boolean }) {
  const app = useApp();
  const query = useQuery();
  const contract = app.contracts["tab-rounds"];
  const valid = isMeAddress(address);
  const [receipts, reload] = useRead(
    contract !== undefined && valid && app.indexerHealth.state !== "checking",
    async (): Promise<Result<ReceiptList>> => {
      // One source for the whole list: the indexer (which also holds the published trees, so it knows waiting Merkle leaves), else the node.
      const read = await readWithFallback(
        app.indexerHealth,
        () => app.indexer.payeeReceipts(address),
        () => receiptsFromNode(query, contract ?? "", address, (events, limit) => searchTxs(app.config, events, limit)),
      );
      return read.ok ? ok({ receipts: read.value.value, source: read.value.source }) : read;
    },
    [contract, address, app.indexerHealth.state],
  );
  const nowSeconds = app.heartbeat.latest === undefined ? undefined : Math.floor(app.heartbeat.latest.timeMs / 1000);
  return (
    <ReceiptsView
      networkName={app.networkName}
      explorerUrl={app.explorerUrl}
      address={address}
      own={own}
      receipts={!valid ? "bad-address" : contract === undefined ? "not-deployed" : receipts}
      nowSeconds={nowSeconds}
      onRetry={reload}
      lookup={<ReceiptLookup label={valid ? "Look up another address" : "Look up an address"} initial={valid ? "" : address} />}
    />
  );
}

export function ReceiptsScreen({ address }: { address?: string }) {
  const { wallet, walletSettled, networkName } = useApp();
  const mine = wallet.status === "connected" ? wallet.address : undefined;
  const shown = address ?? mine;
  if (shown !== undefined) return <ReceiptsOf key={shown} address={shown} own={shown === mine} />;
  // Until it is known that no wallet is about to connect on its own, the page does not ask for one.
  return <ReceiptsStart networkName={networkName} connect={walletSettled} lookup={<ReceiptLookup label="Look up an address" />} />;
}
