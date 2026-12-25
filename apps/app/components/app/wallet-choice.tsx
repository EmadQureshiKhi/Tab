"use client";

/**
 * Choosing a wallet: the signers this browser offers, the address style Keplr
 * has to be told, and what a wallet answered when it did not connect. The
 * Connect screen shows it, and so does every screen that needs a signature
 * before it has a wallet and should not send the person away for one.
 */

import { useState } from "react";
import { WALLETS, type DetectedWallet, type KeyStyle, type WalletKind } from "@trytabai/me";

import { useApp, type WalletState } from "./app-state";
import { ActionButton, Notice, Panel, StateBadge } from "./kit";

const BLURB: Record<WalletKind, string> = {
  mepass: "Sign inside the ME Pass app. Best on a phone.",
  mewallet: "Meta Earth's own browser extension. Pays its own fees.",
  keplr: "A browser wallet set up for ME Network. Can use sponsored gas.",
};

export interface WalletChoiceViewProps {
  readonly detected: readonly DetectedWallet[];
  readonly wallet: WalletState;
  readonly style: KeyStyle;
  readonly onStyle: (style: KeyStyle) => void;
  readonly onConnect: (kind: WalletKind) => void;
  /** What a browser with no wallet is told to do. */
  readonly none?: string;
}

export function WalletChoiceView({ detected, wallet, style, onStyle, onConnect, none }: WalletChoiceViewProps) {
  const best = detected.find((signer) => signer.available);
  const needsStyle = detected.some((signer) => signer.kind === "keplr" && signer.available);
  return (
    <>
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

      {best === undefined ? (
        <Notice tone="muted" title="No wallet found in this browser">
          {none ?? "Open Tab inside ME Pass on your phone, or install the Meta Earth Wallet extension or Keplr on a computer, then reload this page."}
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
                <input type="radio" name="address-style" value={value} checked={style === value} onChange={() => onStyle(value)} className="accent-[var(--tab-accent)]" />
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
                  {signer.name}
                  {signer === best ? <StateBadge tone="accent">Found</StateBadge> : signer.available ? null : <StateBadge tone="muted">Not here</StateBadge>}
                </p>
                <p className="text-sm text-muted-foreground">{signer.available ? BLURB[signer.kind] : signer.reason}</p>
              </div>
              {signer.available ? (
                <ActionButton
                  size="default"
                  variant={signer === best ? "customTallPrimary" : "customTallSecondary"}
                  onClick={() => onConnect(signer.kind)}
                  busy={wallet.status === "connecting" && wallet.connecting === signer.kind}
                  busyLabel="Connecting"
                  disabledReason={
                    wallet.status === "connecting" && wallet.connecting !== signer.kind
                      ? `Wait: ${wallet.connecting === undefined ? "another wallet" : WALLETS[wallet.connecting].name} is connecting.`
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
  );
}

/** The same, connected to the app's own wallet state. */
export function WalletChoice({ none }: { readonly none?: string }) {
  const app = useApp();
  const [style, setStyle] = useState<KeyStyle>("evm");
  return (
    <WalletChoiceView
      detected={app.detected}
      wallet={app.wallet}
      style={style}
      onStyle={setStyle}
      onConnect={(kind) => void app.connect(kind, kind === "keplr" ? { style } : {})}
      {...(none === undefined ? {} : { none })}
    />
  );
}
