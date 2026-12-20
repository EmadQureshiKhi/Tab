"use client";

/**
 * The example account a visitor without a wallet sees on Home, Charges,
 * Agents and Identity: read live from the chain, and always labelled.
 */

import { readMeId, type MeIdLookup, type TabBookContractTypes as Book } from "@tabai/chain";
import { ok } from "@tabai/shared";

import { isNotFoundError, smartQuery } from "../../src/chain/reads";
import { EXAMPLE_OWNERS } from "../../src/config/example-owner";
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

/** Reads the example account while `enabled`; idle otherwise. */
export function useExampleAccount(enabled: boolean): ExampleAccount {
  const app = useApp();
  const { address } = EXAMPLE_OWNERS[app.network];
  const book = app.contracts["tab-book"];
  const [identity] = useRead(enabled, () => readMeId(app.config, address), [app.config, address]);
  const [owner] = useRead<OwnerRecord>(
    enabled && book !== undefined,
    async () => {
      const answer = await smartQuery<Book.OwnerResponse>(app.config, book ?? "", { owner_by_address: { address } });
      if (answer.ok) return ok(answer.value.owner);
      return isNotFoundError(answer.error) ? ok(null) : answer;
    },
    [app.config, book, address],
  );
  return { address, identity, owner };
}

/** The line above every example screen: whose account this is, and the two ways on. */
export function ExampleBannerView({ whose, address, explorerUrl, other, switching, onSwitch }: { whose: string; address: string; explorerUrl: string; other: string | undefined; switching: boolean; onSwitch: () => void }) {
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
      <div className="flex shrink-0 flex-wrap gap-2">
        <Button asChild variant="customTallPrimary" size="sm">
          <a href="/connect" className="no-underline">
            Connect
          </a>
        </Button>
        {other === undefined ? null : (
          <Button variant="outline" size="sm" onClick={onSwitch} disabled={switching} data-testid="example-switch">
            See it on {other}
          </Button>
        )}
      </div>
    </aside>
  );
}

export function ExampleBanner() {
  const app = useApp();
  const { pending, choose } = useNetworkChoice(app.network);
  const { address, whose } = EXAMPLE_OWNERS[app.network];
  const other = app.network === "mainnet" ? "Testnet" : app.mainnetLive ? "Mainnet" : undefined;
  return (
    <ExampleBannerView
      whose={whose}
      address={address}
      explorerUrl={app.explorerUrl}
      other={other}
      switching={pending}
      onSwitch={() => choose(app.network === "mainnet" ? "testnet" : "mainnet")}
    />
  );
}
