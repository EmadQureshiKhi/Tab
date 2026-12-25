"use client";

/**
 * The masthead.
 *
 * Three columns on a wide screen so the links sit centred regardless of how long
 * the brand or the actions are, giving way only where the actions with a
 * connected wallet would run into them, and two on a narrow one with the links folded
 * into a sheet. Links are mono, uppercase and letter-spaced, and the current one
 * is marked with a dotted underline rather than a colour alone, so the state
 * survives a reader who cannot separate the two.
 *
 * ## The network switch
 *
 * The app shows one ME Network chain at a time and the visitor picks which,
 * so the masthead both states the network and offers the other one. The word
 * `Testnet` or `Mainnet` is in the text, not only in a colour, because a reader
 * should never have to know that a name means Testnet to read a balance
 * correctly. It is on every page because a reader about to sign needs to know
 * which chain before they press, not after a wallet prompt opens.
 *
 * ## Inside ME Pass
 *
 * ME Pass draws its own capsule at the top right, in the row under the status
 * bar. The masthead shares that row (see `styles/host.css`): the parts marked
 * `data-shell` let the stylesheet keep the capsule's corner clear, size every
 * control to a 44 px target, move the theme choice into the menu (the menu
 * offers it on every narrow screen) and shorten the address pill as the row
 * narrows, from 480 px down to 320 px. The row reads logo, wallet pill, then
 * the menu and Exit together at the right edge of Tab's part of the row, just
 * before the capsule's corner.
 *
 * ## The menu
 *
 * The wallet comes first: Connect (or the connected address), the ME ID, the
 * receipts of payout rounds, and inside ME Pass the wallet test and the ME Pass check, so a person finds
 * them without scrolling to the footer. The list scrolls on a short phone and
 * the network switch stays pinned at the bottom.
 */

import { useEffect, useState } from "react";
import { BadgeCheck, FlaskConical, Menu, Moon, ReceiptText, Stethoscope, Sun, Wallet, X } from "lucide-react";

import { cn } from "../ui/cn";
import { FOCUS_RING } from "../ui/focus-ring";
import { Button } from "../ui/button";
import { useTheme } from "../providers/theme-context";
import { ScrollProgress } from "../motion/scroll-progress";
import { useApp } from "../app/app-state";
import { shortAddress } from "../app/kit";
import { MePassExit, useInMePass } from "../app/mepass-exit";
import { WalletChip } from "../app/wallet-chip";
import { NetworkSwitch } from "./network-switch";

const LINKS = [
  { href: "/home", label: "Home" },
  { href: "/charges", label: "Charges" },
  { href: "/agents", label: "Apps" },
  { href: "/services", label: "Services" },
  { href: "/rounds", label: "Rounds" },
  { href: "/records", label: "Records" },
] as const;

const LINK_CLASSES =
  "h-8 px-2 font-mono text-[13px] tracking-wider text-muted-foreground hover:text-foreground hover:underline hover:decoration-dotted underline-offset-2";
const ACTIVE_CLASSES = "text-foreground underline decoration-dotted";

/** One row of the phone menu: a full-width 48 px target. */
const MENU_ROW = "flex min-h-12 items-center gap-3 py-3 font-mono text-base tracking-wider text-muted-foreground uppercase no-underline";

export interface NavbarProps {
  readonly pathname: string;
  /** Which network the figures on this page come from. */
  readonly networkKind: "testnet" | "mainnet";
  readonly docsUrl: string;
}

export function Navbar({ pathname, networkKind, docsUrl }: NavbarProps) {
  const { isDark, mounted, toggleTheme } = useTheme();
  const [menuOpen, setMenuOpen] = useState(false);
  const { wallet } = useApp();
  const inMePass = useInMePass();
  const connected = wallet.status === "connected" && wallet.address !== undefined;

  // The sheet is a full-screen overlay, so the page behind it must not scroll
  // under the reader's finger while it is open.
  useEffect(() => {
    if (!menuOpen) return undefined;
    const previous = document.body.style.overflow;
    document.body.style.overflow = "hidden";
    return () => {
      document.body.style.overflow = previous;
    };
  }, [menuOpen]);

  const isActive = (href: string) => pathname === href || pathname.startsWith(`${href}/`);
  const brandColor = mounted ? (isDark ? "text-white" : "text-black") : "";

  return (
    <>
    <nav data-shell="masthead" className="sticky top-0 z-40 w-full border-b border-gray-200 bg-white/95 backdrop-blur transition-colors duration-200 dark:border-gray-800 dark:bg-black/95">
      <ScrollProgress />
      {/*
        The desktop masthead folds at `lg`, not at `sm`, so the links, the docs
        link, the network switch and the theme button never run past the
        viewport and make the whole page scroll sideways. Below `lg` everything
        folds into the sheet, which carries the switch too.
      */}
      <div data-shell="masthead-inner" className="w-full px-2">
        <div data-shell="masthead-row" className="flex items-center justify-between py-2 lg:grid lg:grid-cols-[1fr_auto_minmax(max-content,1fr)]">
          <div className="flex shrink-0 items-center">
            <a href="/" aria-label="Tab home" className="flex items-center gap-2 no-underline">
              <img
                src="/logo.png"
                alt=""
                width={34}
                height={34}
                className="size-[30px] rounded-sm lg:size-[34px]"
              />
              {/*
                Nudged down by a pixel and a half. The wordmark has no descender,
                so metric centring puts its optical mass above the centre of the
                square mark beside it and the two read as misaligned.
              */}
              <span data-shell="wordmark" className="translate-y-[1.5px] font-host text-lg font-bold lg:text-xl">
                <span className={brandColor}>Tab</span>
                <span className="text-neutral-400">.</span>
              </span>
            </a>
          </div>

          <div className="hidden items-center justify-center gap-1 lg:flex xl:gap-3">
            {LINKS.map((link) => (
              <a
                key={link.href}
                href={link.href}
                aria-current={isActive(link.href) ? "page" : undefined}
                className={cn(
                  "inline-flex items-center no-underline",
                  LINK_CLASSES,
                  isActive(link.href) && ACTIVE_CLASSES,
                )}
              >
                {link.label.toUpperCase()}
              </a>
            ))}
            <a
              href={docsUrl}
              target="_blank"
              rel="noreferrer"
              className={cn("inline-flex items-center no-underline", LINK_CLASSES)}
            >
              DOCS
            </a>
          </div>

          <div data-shell="masthead-actions" className="flex min-w-0 items-center justify-end gap-1">
            <NetworkSwitch networkKind={networkKind} className="hidden lg:inline-flex" />
            <WalletChip className="ml-1" />
            <Button
              variant="link"
              size="icon"
              aria-label={mounted && isDark ? "Switch to the light theme" : "Switch to the dark theme"}
              onClick={toggleTheme}
              data-shell="theme-toggle"
              className="text-muted-foreground hover:text-foreground"
            >
              {mounted && isDark ? (
                <Sun className="h-4 w-4 text-amber-500" />
              ) : (
                <Moon className="h-4 w-4" />
              )}
            </Button>
            {/*
              Menu and Exit as one group. Inside ME Pass `styles/host.css` draws it
              as a pill the size of ME Pass's own capsule, right beside it;
              anywhere else the group adds no box of its own.
            */}
            <div data-shell="host-tools" className="contents">
              <Button
                variant="ghost"
                size="icon"
                className="lg:hidden"
                data-shell="menu-button"
                aria-label="Open the menu"
                aria-expanded={menuOpen}
                onClick={() => setMenuOpen(true)}
              >
                <Menu className="h-5 w-5" />
              </Button>
              <MePassExit />
            </div>
          </div>
        </div>
      </div>
    </nav>

      {/*
        The sheet is a sibling of the masthead, not a child. The masthead carries
        `backdrop-blur`, and a backdrop filter makes its element the containing
        block for every fixed descendant, so a sheet rendered inside it would be
        sized to the masthead rather than to the viewport.
      */}
      {menuOpen ? (
        <div
          role="dialog"
          aria-modal="true"
          aria-label="Menu"
          data-shell="menu"
          className="fixed inset-0 z-50 flex flex-col bg-white text-foreground lg:hidden dark:bg-black"
        >
          <div data-shell="menu-row" className="flex items-center justify-between px-6 py-4">
            <div className="flex items-center gap-2">
              <img src="/logo.png" alt="" width={28} height={28} className="rounded-sm" />
              <span className="translate-y-[1.5px] font-host text-2xl font-bold">
                <span className={brandColor}>Tab</span>
                <span className="text-neutral-400">.</span>
              </span>
            </div>
            <Button
              variant="ghost"
              size="icon"
              aria-label="Close the menu"
              onClick={() => setMenuOpen(false)}
            >
              <X className="h-6 w-6" />
            </Button>
          </div>
          <div data-shell="menu-list" className="min-h-0 flex-1 overflow-y-auto overscroll-contain px-6 pb-4">
            <div className="flex flex-col border-b border-border/60 pb-2">
              <a
                href="/connect"
                onClick={() => setMenuOpen(false)}
                data-testid="menu-connect"
                aria-current={pathname === "/connect" ? "page" : undefined}
                className={cn(MENU_ROW, "justify-between", pathname === "/connect" && "text-foreground", FOCUS_RING)}
              >
                <span className="flex items-center gap-3">
                  <Wallet aria-hidden="true" className="size-5" />
                  {connected ? "Wallet" : "Connect a wallet"}
                </span>
                {connected ? <span className="truncate text-sm tracking-normal normal-case">{shortAddress(wallet.address ?? "")}</span> : null}
              </a>
              <a
                href="/identity"
                onClick={() => setMenuOpen(false)}
                aria-current={pathname === "/identity" ? "page" : undefined}
                className={cn(MENU_ROW, pathname === "/identity" && "text-foreground", FOCUS_RING)}
              >
                <BadgeCheck aria-hidden="true" className="size-5" />
                Your ME ID
              </a>
              <a
                href="/receipts"
                onClick={() => setMenuOpen(false)}
                data-testid="menu-receipts"
                aria-current={pathname === "/receipts" ? "page" : undefined}
                className={cn(MENU_ROW, pathname === "/receipts" && "text-foreground", FOCUS_RING)}
              >
                <ReceiptText aria-hidden="true" className="size-5" />
                Your receipts
              </a>
              {inMePass ? (
                <>
                  <a href="/connect#test-wallet" onClick={() => setMenuOpen(false)} data-testid="menu-test-wallet" className={cn(MENU_ROW, FOCUS_RING)}>
                    <FlaskConical aria-hidden="true" className="size-5" />
                    Test this wallet
                  </a>
                  <a
                    href="/mepass"
                    onClick={() => setMenuOpen(false)}
                    data-testid="menu-mepass-check"
                    aria-current={pathname === "/mepass" ? "page" : undefined}
                    className={cn(MENU_ROW, pathname === "/mepass" && "text-foreground", FOCUS_RING)}
                  >
                    <Stethoscope aria-hidden="true" className="size-5" />
                    ME Pass check
                  </a>
                </>
              ) : null}
            </div>
            <div className="flex flex-col border-b border-border/60 py-2">
              {LINKS.map((link) => (
                <a
                  key={link.href}
                  href={link.href}
                  onClick={() => setMenuOpen(false)}
                  aria-current={isActive(link.href) ? "page" : undefined}
                  className={cn(MENU_ROW, isActive(link.href) && "text-foreground", FOCUS_RING)}
                >
                  {link.label.toUpperCase()}
                </a>
              ))}
              <a href={docsUrl} target="_blank" rel="noreferrer" className={cn(MENU_ROW, FOCUS_RING)}>
                DOCS
              </a>
            </div>
            <div className="flex flex-col pt-2">
              <button type="button" onClick={toggleTheme} data-testid="menu-theme" className={cn(MENU_ROW, "text-left", FOCUS_RING)}>
                {mounted && isDark ? <Sun aria-hidden="true" className="size-5 text-amber-500" /> : <Moon aria-hidden="true" className="size-5" />}
                {mounted && isDark ? "Light theme" : "Dark theme"}
              </button>
              <MePassExit variant="row" />
            </div>
          </div>
          <div data-shell="menu-network" className="flex flex-wrap items-center justify-between gap-3 border-t border-border/60 px-6 pt-3 pb-4">
            <span className="font-mono text-xs tracking-widest text-muted-foreground uppercase">Network</span>
            <NetworkSwitch networkKind={networkKind} size="comfortable" />
          </div>
        </div>
      ) : null}
    </>
  );
}
