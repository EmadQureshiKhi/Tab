"use client";

/**
 * Connect: the signer this browser offers, a "which wallet" list for the
 * rest, and the network. Keplr asks once which address style the person's
 * ME Pass uses; a wallet already set up the other way is caught and
 * explained. Once connected, one harmless probe transaction tests the wallet.
 */

import { useEffect, useState } from "react";

import type { DetectedSigner } from "../../../src/signer/detect";
import type { AddressStyle } from "../../../src/signer/keplr";
import type { NetworkKey } from "../../../src/config/contracts";
import { networkOf } from "../../../src/config/endpoints";
import { SIGNER_NAMES } from "../../../src/signer/types";
import type { TxStatus } from "../../../src/tx/tracker";
import { Button } from "../../ui/button";
import { cn } from "../../ui/cn";
import { useApp, type WalletState } from "../app-state";
import { ActionButton, Address, Notice, Panel, ScreenHeader, StateBadge } from "../kit";

const BLURB: Record<DetectedSigner["kind"], string> = {
  mepass: "Sign inside the ME Pass app. Best on a phone.",
  mewallet: "Meta Earth's own browser extension. Pays its own fees.",
  keplr: "A browser wallet set up for ME Network. Can use sponsored gas.",
};

export interface ConnectViewProps {
  /** The network the page shows, as a key, so no wording below depends on the display name. */
  readonly network: NetworkKey;
  readonly networkName: string;
  readonly detected: readonly DetectedSigner[];
  readonly wallet: WalletState;
  readonly style: AddressStyle;
  readonly probeAddress: string | undefined;
  /** The network the test call goes to, when it is not the masthead's (ME Pass signs on Mainnet). */
  readonly probeNetworkName?: string | undefined;
  readonly probeResult: TxStatus | undefined;
  readonly explorerUrl: string;
  readonly onStyle: (style: AddressStyle) => void;
  readonly onConnect: (kind: DetectedSigner["kind"]) => void;
  readonly onDisconnect: () => void;
  readonly onProbe: () => void;
}

export function ConnectView(props: ConnectViewProps) {
  const { wallet, detected, networkName } = props;
  const connected = wallet.status === "connected" && wallet.address !== undefined;
  const best = detected.find((signer) => signer.available);
  const needsStyle = detected.some((signer) => signer.kind === "keplr" && signer.available);
  const mismatch = wallet.styles !== undefined && wallet.styles.requested !== wallet.styles.actual;
  const mepassFound = detected.some((signer) => signer.kind === "mepass" && signer.available);
  return (
    <section className="flex flex-col gap-6">
      <ScreenHeader eyebrow={networkName} title="Connect">
        Tab never holds your key, and your money moves only by the contracts&apos; rules. Your wallet signs each action after Tab explains it in plain words.
      </ScreenHeader>

      {connected ? (
        <Panel title="Connected" aside={<StateBadge tone="settled">{wallet.signer === undefined ? "Wallet" : SIGNER_NAMES[wallet.signer.kind]}</StateBadge>}>
          <div className="flex flex-col gap-1">
            <p className="text-xs text-muted-foreground">Address</p>
            <Address address={wallet.address ?? ""} full />
            {wallet.styles === undefined ? null : (
              <p className="text-xs text-muted-foreground">{wallet.styles.actual === "evm" ? "EVM-style address" : "Standard address"}</p>
            )}
          </div>
          {mismatch ? (
            <Notice tone="pending" title="Your wallet uses the other address style">
              You asked for {wallet.styles?.requested === "evm" ? "EVM-style" : "standard"} addresses, but this wallet already had {networkName} set up
              with {wallet.styles?.actual === "evm" ? "EVM-style" : "standard"} addresses and kept that setup, so the address above may not be the one
              your ME Pass shows. To switch, remove {networkName} from the wallet's chain list, then connect again.
            </Notice>
          ) : null}
          <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
            <Button asChild variant="customTallPrimary" size="lg" className="w-full sm:w-auto">
              <a href="/identity" className="no-underline">
                See your ME ID
              </a>
            </Button>
            <Button variant="outline" size="lg" onClick={props.onDisconnect} className="w-full sm:w-auto">
              Disconnect
            </Button>
          </div>
        </Panel>
      ) : null}

      {connected && props.probeAddress !== undefined ? (
        <Panel title="Test this wallet" id="test-wallet" className="scroll-mt-28" aside={<StateBadge tone="muted">No money moves</StateBadge>}>
          <p className="text-sm text-muted-foreground">
            Sign one harmless transaction: the probe contract reads your ME ID on chain and writes what it found into the transaction. No money
            moves; you pay only the network fee.
            {props.probeNetworkName === undefined ? null : ` ${SIGNER_NAMES.mepass} signs on its own network, so this test goes to the probe on ${props.probeNetworkName}.`}
          </p>
          {props.probeResult === undefined ? null : (
            <p className={cn("text-sm", props.probeResult.phase === "failed" ? "text-status-danger" : "text-status-settled")}>
              {props.probeResult.phase === "failed"
                ? "The test failed: "
                : props.probeResult.phase === "final" || props.probeResult.phase === "included"
                  ? "Signed and on chain: "
                  : props.probeResult.phase === "not_found"
                    ? "Not seen on chain yet: "
                    : "Sent, waiting for the chain: "}
              <a className="font-mono break-all text-accent underline-offset-2 hover:underline" href={`${props.explorerUrl}/en-US/transactions/${props.probeResult.hash}`} target="_blank" rel="noreferrer">
                {props.probeResult.hash}
              </a>
            </p>
          )}
          <ActionButton variant="customTallSecondary" onClick={props.onProbe} testId="probe-test">
            Sign a test transaction
          </ActionButton>
        </Panel>
      ) : null}

      {mepassFound ? (
        <Panel title="ME Pass check" id="mepass-check" className="scroll-mt-28" aside={<StateBadge tone="accent">Inside ME Pass</StateBadge>}>
          {connected && wallet.signer?.kind === "mepass" ? (
            <p className="text-sm text-muted-foreground" data-testid="mepass-network-note">
              ME Pass signs on the network its own wallet uses, which Tab cannot choose: ME Network Mainnet. ME Pass only signs and sends nothing itself; Tab checks
              each signed call is the one you approved and sends it there itself. This page shows {networkName}
              {props.network === "mainnet" ? "." : "; its calls cannot land through ME Pass, so the sign sheet holds them with the reason. The wallet test goes to the Mainnet probe."}
            </p>
          ) : (
            <p className="text-sm text-muted-foreground">Tab found the ME Pass app around this page and connects to it on its own.</p>
          )}
          <p className="text-sm text-muted-foreground">
            The ME Pass check shows what Tab sees inside ME Pass, runs one test signature step by step, and keeps a log you can copy and send to
            the team. Also in the menu.
          </p>
          <Button asChild variant="outline" size="lg" className="w-full sm:w-auto">
            <a href="/mepass" className="no-underline" data-testid="open-mepass-check">
              Run the ME Pass check
            </a>
          </Button>
        </Panel>
      ) : null}

      {wallet.status === "error" && wallet.error !== undefined ? (
        <Notice tone="danger" title={wallet.error.message}>
          {wallet.error.hint}
          {wallet.error.raw === undefined ? null : (
            <details className="mt-2">
              <summary className="min-h-11 cursor-pointer py-2 text-xs">What the wallet answered</summary>
              <pre className="font-mono text-xs break-all whitespace-pre-wrap" data-testid="connect-error-raw">
                {wallet.error.raw}
              </pre>
            </details>
          )}
        </Notice>
      ) : null}

      {connected ? null : (
        <>
          {best === undefined ? (
            <Notice tone="muted" title="No wallet found in this browser">
              Open Tab inside ME Pass on your phone, or install the Meta Earth Wallet extension or Keplr on a computer, then reload this page.
            </Notice>
          ) : null}

          {needsStyle ? (
            <Panel title="Which address does your ME Pass show?">
              <fieldset className="flex flex-col gap-2">
                <legend className="mb-1 text-sm text-muted-foreground">
                  ME Pass wallets made since version 4.6 use EVM-style addresses and older ones use standard addresses; a browser wallet such as
                  Keplr can show only one style for ME Network, so pick the one your ME Pass address uses.
                </legend>
                {(
                  [
                    ["evm", "EVM-style (newer ME Pass wallets)"],
                    ["standard", "Standard (older ME Pass wallets)"],
                  ] as const
                ).map(([value, label]) => (
                  <label key={value} className="flex cursor-pointer items-center gap-3 rounded-md border border-border px-3 py-2.5 text-sm has-[:checked]:border-accent">
                    <input type="radio" name="address-style" value={value} checked={props.style === value} onChange={() => props.onStyle(value)} className="accent-[var(--tab-accent)]" />
                    {label}
                  </label>
                ))}
              </fieldset>
            </Panel>
          ) : null}

          <Panel title="Choose a wallet">
            <ul className="flex flex-col gap-3">
              {detected.map((signer) => (
                <li key={signer.kind} className="flex flex-col gap-3 rounded-md border border-border/70 p-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex min-w-0 flex-col gap-0.5">
                    <p className="flex items-center gap-2 text-sm font-semibold text-foreground">
                      {SIGNER_NAMES[signer.kind]}
                      {signer === best ? <StateBadge tone="accent">Found</StateBadge> : signer.available ? null : <StateBadge tone="muted">Not here</StateBadge>}
                    </p>
                    <p className="text-sm text-muted-foreground">{signer.available ? BLURB[signer.kind] : signer.reason}</p>
                  </div>
                  {signer.available ? (
                    <ActionButton
                      size="default"
                      variant={signer === best ? "customTallPrimary" : "customTallSecondary"}
                      onClick={() => props.onConnect(signer.kind)}
                      busy={wallet.status === "connecting" && wallet.connecting === signer.kind}
                      busyLabel="Connecting"
                      disabledReason={
                        wallet.status === "connecting" && wallet.connecting !== signer.kind
                          ? `Wait: ${wallet.connecting === undefined ? "another wallet" : SIGNER_NAMES[wallet.connecting]} is connecting.`
                          : undefined
                      }
                      testId={`connect-${signer.kind}`}
                    >
                      Connect
                    </ActionButton>
                  ) : null}
                </li>
              ))}
            </ul>
          </Panel>
        </>
      )}
    </section>
  );
}

export function ConnectScreen({ mainnetProbe }: { readonly mainnetProbe?: string | undefined } = {}) {
  const app = useApp();
  const connected = app.wallet.status === "connected";
  // The menu's "Test this wallet" and "ME Pass check" land here with a hash; the panel appears only once the wallet connects, after the browser's own jump.
  useEffect(() => {
    if (!connected) return;
    const id = window.location.hash.slice(1);
    if (id !== "test-wallet" && id !== "mepass-check") return;
    document.getElementById(id)?.scrollIntoView({ block: "start" });
  }, [connected]);
  const [style, setStyle] = useState<AddressStyle>("evm");
  const [probe, setProbe] = useState<TxStatus | undefined>(undefined);
  // ME Pass signs for its wallet's network, which is Mainnet (me-chain), whatever the masthead shows: its test goes to the Mainnet probe.
  const viaMePass = app.wallet.signer?.kind === "mepass" && app.network !== "mainnet";
  const probeAddress = viaMePass ? mainnetProbe : app.contracts.probe;
  const probeNetwork = viaMePass ? networkOf("mainnet") : undefined;
  return (
    <ConnectView
      network={app.network}
      networkName={app.networkName}
      detected={app.detected}
      wallet={app.wallet}
      style={style}
      probeAddress={probeAddress}
      probeNetworkName={probeNetwork?.name}
      probeResult={probe}
      explorerUrl={probeNetwork?.explorerUrl ?? app.explorerUrl}
      onStyle={setStyle}
      onConnect={(kind) => void app.connect(kind, kind === "keplr" ? { style } : {})}
      onDisconnect={app.disconnect}
      onProbe={() => {
        if (probeAddress === undefined) return;
        void app
          .sign({ type: "probe", contract: probeAddress, title: "Test this wallet", ...(viaMePass ? { network: "mainnet" as const } : {}) })
          .then((outcome) => setProbe(outcome.status));
      }}
    />
  );
}
