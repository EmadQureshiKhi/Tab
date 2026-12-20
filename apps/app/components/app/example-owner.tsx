"use client";

/**
 * The example account a visitor without a wallet sees on Home, Charges,
 * Agents and Identity on Testnet: read live from the chain, and always
 * labelled. On Mainnet there is none, and the visitor is shown the way to it.
 */

import { readMeId, type MeIdLookup, type TabBookContractTypes as Book } from "@tabai/chain";
import { ok } from "@tabai/shared";

import { isNotFoundError, smartQuery } from "../../src/chain/reads";
import { exampleOwner } from "../../src/config/example-owner";
import { useNetworkChoice } from "../shell/network-switch";
import { Button } from "../ui/button";
import { useApp, type Loadable, type OwnerRecord } from "./app-state";
import { Address } from "./kit";
import { useRead } from "./use-read";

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
export function ExampleBannerView({ whose, address, explorerUrl }: { whose: string; address: string; explorerUrl: string }) {
  return (
    <aside aria-label="Live example" className="flex flex-col gap-3 rounded-lg border border-accent/50 bg-background px-4 py-3 sm:flex-row sm:items-center sm:justify-between" data-testid="example-banner">
      <div className="flex min-w-0 flex-col gap-1">
        <p className="text-sm font-semibold text-foreground">Live example: {whose}</p>
        <p className="text-sm text-muted-foreground">
          No wallet needed. Everything below is read from the chain right now for{" "}
          <Address address={address} href={`${explorerUrl}/en-US/accountDetails/${address}`} />. Press any button to see what its owner would sign. Connect a
          wallet to see your own.
        </p>
      </div>
      <Button asChild variant="customTallPrimary" size="sm" className="shrink-0 self-start sm:self-auto">
        <a href="/connect" className="no-underline">
          Connect
        </a>
      </Button>
    </aside>
  );
}

export function ExampleBanner() {
  const app = useApp();
  const example = exampleOwner(app.network);
  return example === undefined ? null : <ExampleBannerView whose={example.whose} address={example.address} explorerUrl={app.explorerUrl} />;
}

/** Shown on Mainnet with no wallet: an owner there is a real person, so the live example is on Testnet. */
export function ExampleElsewhereView({ switching, onSwitch }: { switching: boolean; onSwitch: () => void }) {
  return (
    <aside aria-label="Live example on Testnet" className="flex flex-col gap-3 rounded-lg border border-accent/50 bg-background px-4 py-3 sm:flex-row sm:items-center sm:justify-between" data-testid="example-elsewhere">
      <div className="flex min-w-0 flex-col gap-1">
        <p className="text-sm font-semibold text-foreground">No wallet? Look around on Testnet</p>
        <p className="text-sm text-muted-foreground">
          The owners on Mainnet are real people, so their accounts are not shown here. Testnet has a live account anyone can look through, and every Mainnet
          transaction is in the{" "}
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
