"use client";

/**
 * What every owner screen needs before it can read anything: a connected
 * wallet, the tab book on this network, and an owner record for the address.
 * Each missing piece gets its own sentence and the one step that fixes it.
 */

import { useCallback, type ReactNode } from "react";

import { smartQuery } from "../../src/chain/reads";
import type { Query } from "../../src/screens/owner";
import { Button } from "../ui/button";
import { useApp, type AppState } from "./app-state";
import { Loading, NotDeployed, Notice, ReadError, ScreenHeader } from "./kit";

export type Gate =
  | { readonly kind: "no-wallet" }
  | { readonly kind: "not-deployed"; readonly network: string }
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "not-registered" }
  /** ME Pass on Testnet with no owner record: registering would be a Testnet call, which ME Pass cannot sign. */
  | { readonly kind: "mepass-testnet"; readonly mainnetLive: boolean }
  | { readonly kind: "ready"; readonly did: string; readonly book: string; readonly address: string; readonly frozen: boolean };

export function gateOf(app: Pick<AppState, "wallet" | "contracts" | "owner" | "networkName"> & Partial<Pick<AppState, "network" | "mainnetLive">>): Gate {
  if (app.wallet.status !== "connected" || app.wallet.address === undefined) return { kind: "no-wallet" };
  const book = app.contracts["tab-book"];
  if (book === undefined) return { kind: "not-deployed", network: app.networkName };
  if (app.owner.state === "idle" || app.owner.state === "loading") return { kind: "loading" };
  if (app.owner.state === "error") return { kind: "error", message: app.owner.message };
  if (app.owner.value === null) {
    // ME Pass signs only on Mainnet: on Testnet it is offered no Register it could not sign.
    if (app.wallet.signer?.kind === "mepass" && app.network === "testnet") return { kind: "mepass-testnet", mainnetLive: app.mainnetLive ?? false };
    return { kind: "not-registered" };
  }
  return { kind: "ready", did: app.owner.value.did, book, address: app.wallet.address, frozen: app.owner.value.frozen };
}

export function GateView({ gate, onRetry }: { gate: Exclude<Gate, { kind: "ready" }>; onRetry?: () => void }) {
  switch (gate.kind) {
    case "no-wallet":
      return (
        <Notice
          tone="muted"
          title="Connect your wallet first"
          action={
            <Button asChild variant="customTallPrimary" size="sm">
              <a href="/connect" className="no-underline">
                Connect
              </a>
            </Button>
          }
        >
          This screen shows what belongs to your ME ID, so it needs the address that holds it.
        </Notice>
      );
    case "not-deployed":
      return <NotDeployed contract="the tab book" network={gate.network} />;
    case "loading":
      return <Loading what="your owner record" />;
    case "error":
      return <ReadError what="your owner record" message={gate.message} {...(onRetry === undefined ? {} : { onRetry })} />;
    case "mepass-testnet":
      return (
        <Notice
          tone="notice"
          title="No owner record here on Testnet"
          action={
            <Button asChild variant="customTallPrimary" size="sm">
              <a href="/identity" className="no-underline">
                See your ME ID
              </a>
            </Button>
          }
        >
          {gate.mainnetLive
            ? "Registering here would be a Testnet call, which ME Pass cannot sign. Your ME ID is on Mainnet, where Tab is live: register there."
            : "Registering here would be a Testnet call, which ME Pass cannot sign. Your ME ID is on Mainnet; the wallet test works there."}
        </Notice>
      );
    case "not-registered":
      return (
        <Notice
          tone="notice"
          title="This address is not registered as an owner yet"
          action={
            <Button asChild variant="customTallPrimary" size="sm">
              <a href="/identity" className="no-underline">
                Register
              </a>
            </Button>
          }
        >
          Registering takes one signature and moves no money. Your ME ID is read live when you do.
        </Notice>
      );
  }
}

/** A smart query over the app's endpoints. */
export function useQuery(): Query {
  const { config } = useApp();
  return useCallback(<T,>(contract: string, msg: unknown) => smartQuery<T>(config, contract, msg), [config]);
}

/** Renders `children` with the owner's DID once every prerequisite holds; until then the screen's title and the one step that is missing. */
export function OwnerGate({ title, children }: { title: string; children: (ready: Extract<Gate, { kind: "ready" }>) => ReactNode }) {
  const app = useApp();
  const gate = gateOf(app);
  if (gate.kind !== "ready") {
    return (
      <section className="flex flex-col gap-6">
        <ScreenHeader eyebrow={app.networkName} title={title} />
        <GateView gate={gate} onRetry={app.refreshIdentity} />
      </section>
    );
  }
  return <>{children(gate)}</>;
}
