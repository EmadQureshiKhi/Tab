"use client";

/**
 * What every owner screen needs before it can read anything: a connected
 * wallet, the tab book on this network, and an owner record for the address.
 * Each missing piece gets its own sentence and the one step that fixes it.
 *
 * With no wallet, a screen that asks for it (`example`) shows Testnet's
 * example account instead, read live and labelled, so the product can be
 * looked at before anything is connected; on Mainnet it points there.
 */

import { useCallback, type ReactNode } from "react";

import { smartQuery } from "../../src/chain/reads";
import type { Query } from "../../src/screens/owner";
import { Button } from "../ui/button";
import { useApp, type AppState, type OwnerRecord } from "./app-state";
import { ExampleBanner, ExampleElsewhere, useExampleAccount, type ExampleAccount, type SampleKind } from "./example-owner";
import { Loading, NotDeployed, Notice, ReadError, ScreenHeader } from "./kit";

export type Gate =
  | { readonly kind: "no-wallet" }
  | { readonly kind: "not-deployed"; readonly network: string }
  | { readonly kind: "loading" }
  | { readonly kind: "error"; readonly message: string }
  | { readonly kind: "not-registered" }
  /** ME Pass on Testnet with no owner record: registering would be a Testnet call, which ME Pass cannot sign. */
  | { readonly kind: "mepass-testnet"; readonly mainnetLive: boolean }
  | {
      readonly kind: "ready";
      readonly did: string;
      readonly book: string;
      readonly address: string;
      readonly frozen: boolean;
      /** The owner record as the book answers it: with `frozen_at` and `lost_dispute_at` from tab-book 0.6.0 on. */
      readonly owner?: OwnerRecord;
      readonly example?: ExampleAccount;
    };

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
  return { kind: "ready", did: app.owner.value.did, book, address: app.wallet.address, frozen: app.owner.value.frozen, owner: app.owner.value };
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

/**
 * Renders `children` with the owner's DID once every prerequisite holds; until
 * then the screen's title and the one step that is missing.
 *
 * `example`: with no wallet, show the example account, its banner offering that
 * kind of sample sheet. `elsewhere`: what stands under the pointer to it on a
 * network that has none.
 */
export function OwnerGate({ title, example, elsewhere, children }: { title: string; example?: SampleKind; elsewhere?: ReactNode; children: (ready: Extract<Gate, { kind: "ready" }>) => ReactNode }) {
  const app = useApp();
  const gate = gateOf(app);
  const book = app.contracts["tab-book"];
  const noWallet = example !== undefined && gate.kind === "no-wallet" && book !== undefined;
  const account = useExampleAccount(noWallet && app.walletSettled);
  const shown = noWallet && account !== undefined ? exampleGate(app, account, book) : gate;
  if (shown.kind === "ready") {
    return shown.example !== undefined ? (
      <div className="flex flex-col gap-6">
        <ExampleBanner did={shown.did} {...(example === undefined ? {} : { sample: example })} />
        {children(shown)}
      </div>
    ) : (
      <>{children(shown)}</>
    );
  }
  return (
    <section className="flex flex-col gap-6">
      <ScreenHeader eyebrow={app.networkName} title={title} />
      {noWallet && shown.kind === "loading" ? <Loading what="a live example" /> : <GateView gate={shown} onRetry={app.refreshIdentity} />}
      {noWallet && shown.kind === "no-wallet" ? (
        <>
          <ExampleElsewhere />
          {elsewhere}
        </>
      ) : null}
    </section>
  );
}

/**
 * The gate with the example account in the wallet's place: loading until its
 * owner record is read, and back to "connect your wallet" when the example
 * cannot be shown, so a failed read never looks like an error of the visitor's.
 */
export function exampleGate(app: Pick<AppState, "wallet" | "walletSettled">, account: ExampleAccount, book: string): Gate {
  const { owner, address } = account;
  if (!app.walletSettled || app.wallet.status === "connecting" || owner.state === "idle" || owner.state === "loading") return { kind: "loading" };
  if (owner.state === "error" || owner.value === null) return { kind: "no-wallet" };
  return { kind: "ready", did: owner.value.did, book, address, frozen: owner.value.frozen, owner: owner.value, example: account };
}
