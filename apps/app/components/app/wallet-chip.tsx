"use client";

/**
 * The masthead's wallet control. With nothing connected it is a solid
 * Connect button; while a wallet connects it says so; once connected it is
 * the short address. Every state opens `/connect`, where the wallet is
 * connected, tested or disconnected.
 *
 * The link is the tap target and the pill inside it is the look, so the
 * target can grow to a full 44 px inside ME Pass without the pill growing.
 * Each label comes in lengths (`data-chip`); `styles/host.css` picks a
 * shorter one where the row shares its width with ME Pass's own capsule.
 */

import { Wallet } from "lucide-react";

import { SIGNER_NAMES } from "../../src/signer/types";
import { cn } from "../ui/cn";
import { FOCUS_RING } from "../ui/focus-ring";
import { useApp } from "./app-state";
import { shortAddress } from "./kit";

export function WalletChip({ className }: { className?: string }) {
  const { wallet } = useApp();
  const connected = wallet.status === "connected" && wallet.address !== undefined;
  const connecting = wallet.status === "connecting";
  const address = wallet.address ?? "";
  return (
    <a
      href="/connect"
      className={cn("inline-flex min-w-0 shrink-0 items-center justify-center rounded-md no-underline", FOCUS_RING, className)}
      data-testid="wallet-chip"
      data-state={connected ? "connected" : connecting ? "connecting" : "disconnected"}
    >
      <span
        data-shell="chip-pill"
        className={cn(
          "inline-flex h-[30px] min-w-0 items-center gap-2 rounded-md border px-2 font-mono text-xs tracking-wide whitespace-nowrap",
          connected || connecting ? "border-border text-foreground" : "border-foreground bg-foreground text-background",
        )}
      >
        {connected || connecting ? (
          <span
            aria-hidden="true"
            className={cn("size-1.5 shrink-0 rounded-full", connected ? "bg-status-settled" : "animate-pulse bg-status-pending")}
          />
        ) : (
          <Wallet aria-hidden="true" data-chip-icon="" className="size-3.5 shrink-0" />
        )}
        {connected ? (
          <span>
            <span className="sr-only">
              Connected with {wallet.signer === undefined ? "a wallet" : SIGNER_NAMES[wallet.signer.kind]}: {address}. Open Connect.
            </span>
            <span aria-hidden="true" data-chip="full">
              {shortAddress(address)}
            </span>
            <span aria-hidden="true" data-chip="compact" className="hidden">
              {address.length <= 12 ? address : `${address.slice(0, 5)}…${address.slice(-4)}`}
            </span>
            <span aria-hidden="true" data-chip="tiny" className="hidden">
              …{address.slice(-4)}
            </span>
          </span>
        ) : connecting ? (
          <span>
            <span className="sr-only">Connecting a wallet. Open Connect.</span>
            <span aria-hidden="true" data-chip="full">
              CONNECTING
            </span>
            <span aria-hidden="true" data-chip="compact" className="hidden">
              CONNECTING
            </span>
            <span aria-hidden="true" data-chip="tiny" className="hidden">
              WAIT
            </span>
          </span>
        ) : (
          "CONNECT"
        )}
      </span>
    </a>
  );
}
