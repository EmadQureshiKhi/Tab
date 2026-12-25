"use client";

/**
 * Connect: the signer this browser offers, a "which wallet" list for the
 * rest, and the network. Keplr asks once which address style the person's
 * ME Pass uses; a wallet already set up the other way is caught and
 * explained. Once connected, one harmless probe transaction tests the wallet.
 */

import { useEffect, useState } from "react";

import { WALLETS, type DetectedWallet, type KeyStyle, type TxStatus, type WalletKind } from "@trytabai/me";

import type { NetworkKey } from "../../../src/config/contracts";
import { networkOf } from "../../../src/config/endpoints";
import { Button } from "../../ui/button";
import { cn } from "../../ui/cn";
import { useApp, type WalletState } from "../app-state";
import { ActionButton, Address, Notice, Panel, ScreenHeader, StateBadge } from "../kit";
import { WalletChoiceView } from "../wallet-choice";

export interface ConnectViewProps {
  /** The network the page shows, as a key, so no wording below depends on the display name. */
  readonly network: NetworkKey;
  readonly networkName: string;
  readonly detected: readonly DetectedWallet[];
  readonly wallet: WalletState;
  readonly style: KeyStyle;
  readonly probeAddress: string | undefined;
  /** The network the test call goes to, when it is not the masthead's (ME Pass signs on Mainnet). */
  readonly probeNetworkName?: string | undefined;
  readonly probeResult: TxStatus | undefined;
  readonly explorerUrl: string;
  readonly onStyle: (style: KeyStyle) => void;
  readonly onConnect: (kind: WalletKind) => void;
  readonly onDisconnect: () => void;
  readonly onProbe: () => void;
}

export function ConnectView(props: ConnectViewProps) {
  const { wallet, detected, networkName } = props;
  const connected = wallet.status === "connected" && wallet.address !== undefined;
  const mismatch = wallet.styles !== undefined && wallet.styles.requested !== wallet.styles.actual;
  const mepassFound = detected.some((signer) => signer.kind === "mepass" && signer.available);
  return (
    <section className="flex flex-col gap-6">
      <ScreenHeader eyebrow={networkName} title="Connect">
        Tab never holds your key, and your money moves only by the contracts&apos; rules. Your wallet signs each action after Tab explains it in plain words.
      </ScreenHeader>

      {connected ? (
        <Panel title="Connected" aside={<StateBadge tone="settled">{wallet.signer === undefined ? "Wallet" : wallet.signer.name}</StateBadge>}>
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
            {props.probeNetworkName === undefined ? null : ` ${WALLETS.mepass.name} signs on its own network, so this test goes to the probe on ${props.probeNetworkName}.`}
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
            The ME Pass check shows what Tab sees inside ME Pass, runs one test signature step by step, and keeps a log you can copy. Also in the
            menu.
          </p>
          <Button asChild variant="outline" size="lg" className="w-full sm:w-auto">
            <a href="/mepass" className="no-underline" data-testid="open-mepass-check">
              Run the ME Pass check
            </a>
          </Button>
        </Panel>
      ) : null}

      {connected ? null : <WalletChoiceView detected={detected} wallet={wallet} style={props.style} onStyle={props.onStyle} onConnect={props.onConnect} />}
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
  const [style, setStyle] = useState<KeyStyle>("evm");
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
