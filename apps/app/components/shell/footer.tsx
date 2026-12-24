"use client";

/**
 * The footer.
 *
 * A hairline rule, the mark and the year on the left, and links on the right, all
 * at the same small mono size as the masthead so the page is bracketed by the same
 * voice at both ends.
 *
 * It also names the network (Testnet or Mainnet, in its tint) beside a
 * switch with full-size halves, because on a phone the masthead has no room for the switch and the footer is where a reader looks
 * for "where am I".
 *
 * The destinations that leave the site are the documentation and the ME Network
 * explorer for the selected chain. Both arrive as props, so a page on Mainnet
 * links to the Mainnet explorer. On a phone every link is a 44 px target.
 */

import { Moon, Sun } from "lucide-react";

import type { ChainNetwork } from "../../src/dashboard/network";
import { Button } from "../ui/button";
import { cn } from "../ui/cn";
import { useTheme } from "../providers/theme-context";
import { NetworkSwitch } from "./network-switch";

export interface FooterProps {
  readonly docsUrl: string;
  /** The ME Network explorer for the selected chain. */
  readonly explorerUrl: string;
  /** The network the page shows. */
  readonly networkKind: ChainNetwork;
  readonly networkName: string;
}

const LINK_CLASSES =
  "inline-flex h-11 items-center px-2 font-mono text-[13px] tracking-wide text-muted-foreground no-underline hover:text-foreground hover:underline hover:decoration-dotted underline-offset-2 sm:h-8";

/** The network's tint, as on the switch and every network badge: amber for Testnet, teal for Mainnet. */
const MARKER_CLASSES: Record<ChainNetwork, string> = {
  testnet: "text-amber-600 dark:text-amber-400",
  mainnet: "text-teal-700 dark:text-teal-200",
};

export function Footer({ docsUrl, explorerUrl, networkKind, networkName }: FooterProps) {
  const { isDark, mounted, toggleTheme } = useTheme();
  const brandColor = mounted ? (isDark ? "text-white" : "text-black") : "";
  const year = new Date().getUTCFullYear();

  return (
    <footer className="w-full border-t border-gray-200 bg-white/95 dark:border-gray-800 dark:bg-black/95">
      <div className="w-full px-2">
        {/* From `lg` one row, or two where the links do not all fit: they move down together, never in part. */}
        <div className="flex flex-col gap-2 py-3 lg:flex-row lg:flex-wrap lg:items-center lg:justify-between lg:gap-y-1 lg:py-2">
          <div className="flex items-center gap-2 px-2 lg:px-0">
            <img src="/logo.png" alt="" width={30} height={30} className="rounded-sm" />
            <p className="text-[13px] font-semibold text-muted-foreground lg:whitespace-nowrap">
              <span className="font-mono font-medium tracking-wide">
                {year}{" "}
                <span className={brandColor}>Tab</span>
                <span className="text-neutral-400">.</span>
                <span className="ml-2 font-normal text-muted-foreground">Built on ME Network</span>
              </span>
            </p>
          </div>

          <div data-testid="footer-network" className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1 px-2 lg:justify-start lg:px-0">
            <p className="font-mono text-[13px] tracking-wide text-muted-foreground lg:sr-only">
              <span className="sr-only">This page shows </span>
              <span className={cn("font-medium uppercase", MARKER_CLASSES[networkKind])} data-testid="footer-network-marker">
                {networkKind === "testnet" ? "Testnet" : "Mainnet"}
              </span>
              <span className="sr-only">, on {networkName}.</span>
            </p>
            <NetworkSwitch networkKind={networkKind} size="comfortable" />
          </div>

          <div className="flex flex-wrap items-center gap-x-1 sm:gap-x-2 lg:flex-nowrap">
            <Button
              variant="link"
              size="icon"
              aria-label={mounted && isDark ? "Switch to the light theme" : "Switch to the dark theme"}
              onClick={toggleTheme}
              className="size-11 text-muted-foreground hover:text-foreground sm:size-9"
            >
              {mounted && isDark ? (
                <Sun className="h-4 w-4 text-amber-500" />
              ) : (
                <Moon className="h-4 w-4" />
              )}
            </Button>
            <a href={docsUrl} target="_blank" rel="noreferrer" className={LINK_CLASSES}>
              DOCS
            </a>
            <a href="/connect" className={LINK_CLASSES}>
              CONNECT
            </a>
            <a href="/services" className={LINK_CLASSES}>
              SERVICES
            </a>
            <a href="/rounds" className={LINK_CLASSES}>
              ROUNDS
            </a>
            {/* On a phone the menu has it, and a ninth link here would sit on a row of its own. */}
            <a href="/receipts" className={cn(LINK_CLASSES, "hidden sm:inline-flex")}>
              RECEIPTS
            </a>
            <a href="/records" className={LINK_CLASSES}>
              RECORDS
            </a>
            <a href="/vault" className={LINK_CLASSES}>
              VAULT
            </a>
            <a href={explorerUrl} target="_blank" rel="noreferrer" className={LINK_CLASSES}>
              EXPLORER
            </a>
            <a href={`${docsUrl.replace(/\/+$/, "")}/privacy`} target="_blank" rel="noreferrer" className={LINK_CLASSES}>
              PRIVACY
            </a>
          </div>
        </div>
      </div>
    </footer>
  );
}
