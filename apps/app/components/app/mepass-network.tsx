"use client";

/**
 * Inside ME Pass on Testnet: one line that says why nothing here asks ME Pass
 * to sign, and the way to Mainnet, where it does.
 *
 * ME Pass signs only for its own wallet's network, ME Network Mainnet. Tab
 * runs on both networks, so on Testnet an ME Pass user can look around but
 * cannot sign; the sign sheet holds any Testnet call
 * with the reason. The banner sits under the status line on every app page
 * but Connect, Your ME ID and the ME Pass check, which say it in their own
 * panels. Elsewhere it renders nothing.
 */

import { ArrowRightLeft } from "lucide-react";

import { useNetworkChoice } from "../shell/network-switch";
import { cn } from "../ui/cn";
import { FOCUS_RING } from "../ui/focus-ring";
import { useApp } from "./app-state";

/** The banner's words, so the screens and the tests share them. */
export function mepassTestnetWords(mainnetLive: boolean): string {
  return mainnetLive
    ? "ME Pass signs on Mainnet, and Tab is live there. Here on Testnet ME Pass cannot sign."
    : "ME Pass signs on Mainnet. Here on Testnet you can look around, but ME Pass cannot sign.";
}

export function MePassNetworkBannerView({ mainnetLive, pending, onSwitch }: { mainnetLive: boolean; pending: boolean; onSwitch: () => void }) {
  return (
    <div
      role="note"
      data-testid="mepass-network-banner"
      className="border-b border-teal-700/20 bg-teal-500/[0.06] px-4 py-1.5 dark:border-teal-400/20 dark:bg-teal-400/[0.06]"
    >
      <div className="mx-auto flex w-full max-w-4xl flex-wrap items-center justify-between gap-x-3">
        <p className="min-w-0 flex-[1_1_16rem] py-1 text-xs leading-snug text-foreground/85">{mepassTestnetWords(mainnetLive)}</p>
        <button
          type="button"
          onClick={onSwitch}
          aria-busy={pending || undefined}
          data-testid="mepass-switch-mainnet"
          className={cn(
            "-ml-2 inline-flex min-h-11 shrink-0 items-center gap-1.5 rounded-md px-2 font-mono text-xs tracking-wide text-teal-700 uppercase hover:bg-teal-500/10 sm:ml-0 dark:text-teal-200",
            pending && "animate-pulse",
            FOCUS_RING,
          )}
        >
          <ArrowRightLeft aria-hidden="true" className="size-3.5" />
          Switch to Mainnet
        </button>
      </div>
    </div>
  );
}

export function MePassNetworkBanner() {
  const app = useApp();
  const { pending, choose } = useNetworkChoice(app.network);
  if (!app.mepassOnTestnet) return null;
  return <MePassNetworkBannerView mainnetLive={app.mainnetLive} pending={pending} onSwitch={() => choose("mainnet")} />;
}
