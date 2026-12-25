/**
 * The small vocabulary every app screen is drawn with.
 *
 * One panel, one notice, one stat, one address line, one action button and one
 * field, so twelve screens read as one product. Colours come only from the
 * theme tokens (the five status colours carry meaning, never decoration).
 *
 * Every component here is a pure function of its props, so the screens built
 * from them render to static markup in the unit suite.
 */

import type { ReactNode } from "react";

import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { cn } from "../ui/cn";
import { CopyButton } from "../custom-ui/copy-button";
import { formatAssetAmount, assetUnitFor } from "../custom-ui/format";
import { sourceWords, type ReadSource } from "../../src/indexer/client";
import { missingRecord } from "../../src/chain/reads";

export type Tone = "neutral" | "pending" | "settled" | "danger" | "muted" | "notice" | "accent";

/** A screen's heading, its one-line purpose and an optional action row. */
export function ScreenHeader({ eyebrow, title, children, actions }: { eyebrow?: string; title: string; children?: ReactNode; actions?: ReactNode }) {
  return (
    <header className="flex flex-col gap-3">
      {eyebrow === undefined ? null : <p className="font-mono text-xs tracking-widest text-muted-foreground uppercase">{eyebrow}</p>}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
        <h1 className="font-host text-2xl font-semibold tracking-tight break-words text-foreground sm:text-3xl">{title}</h1>
        {actions === undefined ? null : <div className="flex flex-wrap gap-2">{actions}</div>}
      </div>
      {children === undefined ? null : <div className="max-w-3xl text-sm leading-relaxed text-muted-foreground">{children}</div>}
    </header>
  );
}

/** A raised surface with an optional heading. */
export function Panel({ title, aside, children, className, as: Tag = "section", id }: { title?: ReactNode; aside?: ReactNode; children: ReactNode; className?: string; as?: "section" | "div" | "article"; id?: string }) {
  return (
    <Tag id={id} className={cn("raised-panel flex flex-col gap-4 rounded-lg p-4 sm:p-5", className)}>
      {title === undefined ? null : (
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="font-host text-base font-semibold text-foreground">{title}</h2>
          {aside}
        </div>
      )}
      {children}
    </Tag>
  );
}

const NOTICE_TONES: Record<Exclude<Tone, "accent" | "neutral">, string> = {
  pending: "border-status-pending/50 text-status-pending",
  settled: "border-status-settled/50 text-status-settled",
  danger: "border-status-danger/60 text-status-danger",
  muted: "border-border text-muted-foreground",
  notice: "border-status-notice/50 text-status-notice",
};

/** A sentence that needs to be read, with its tone in words as well as colour. */
export function Notice({ tone, title, children, action, role, testId }: { tone: keyof typeof NOTICE_TONES; title: string; children?: ReactNode; action?: ReactNode; role?: "status" | "alert"; testId?: string }) {
  return (
    <div role={role ?? (tone === "danger" ? "alert" : "status")} data-testid={testId} className={cn("flex flex-col gap-2 rounded-lg border bg-background px-4 py-3 sm:flex-row sm:items-center sm:justify-between", NOTICE_TONES[tone])}>
      <div className="flex min-w-0 flex-col gap-1">
        <p className="text-sm font-semibold">{title}</p>
        {children === undefined ? null : <div className="text-sm text-foreground/90">{children}</div>}
      </div>
      {action === undefined ? null : <div className="shrink-0">{action}</div>}
    </div>
  );
}

/** A label over a value. */
export function Stat({ label, value, hint }: { label: string; value: ReactNode; hint?: ReactNode }) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <dt className="font-mono text-[11px] tracking-widest text-muted-foreground uppercase">{label}</dt>
      <dd className="min-w-0 text-base font-medium break-words text-foreground">{value}</dd>
      {hint === undefined ? null : <dd className="text-xs text-muted-foreground">{hint}</dd>}
    </div>
  );
}

export function StatGrid({ children, className }: { children: ReactNode; className?: string }) {
  return <dl className={cn("grid grid-cols-2 gap-4 sm:grid-cols-3", className)}>{children}</dl>;
}

/** `me1abcd…wxyz`, with the full address for pointers and screen readers. */
export function shortAddress(address: string): string {
  return address.length <= 20 ? address : `${address.slice(0, 9)}…${address.slice(-6)}`;
}

export function Address({ address, href, full = false, label }: { address: string; href?: string; full?: boolean; label?: string }) {
  // The shortened form is for the eye; a screen reader is given the whole
  // address (and what it is, when labelled) from an sr-only span, so nothing
  // relies on aria-label on a plain span, which assistive technology may ignore.
  const body = full ? (
    <span className="font-mono text-sm break-all" title={address}>
      {label === undefined ? null : <span className="sr-only">{`${label}: `}</span>}
      {address}
    </span>
  ) : (
    <span className="font-mono text-sm" title={address}>
      <span aria-hidden="true">{shortAddress(address)}</span>
      <span className="sr-only">{label === undefined ? address : `${label}: ${address}`}</span>
    </span>
  );
  if (href === undefined) return body;
  return (
    <a href={href} target="_blank" rel="noreferrer" className="text-accent underline-offset-2 hover:underline">
      {body}
    </a>
  );
}

/** An amount in its asset, from base units: `0.05 MEC`, exact base units in `title`. */
export function Amount({ base, denom, strong = false }: { base: string | bigint; denom: string; strong?: boolean }) {
  const value = typeof base === "bigint" ? base : /^[0-9]+$/.test(base) ? BigInt(base) : 0n;
  const formatted = formatAssetAmount(value, assetUnitFor(denom), 0);
  return (
    <span className={cn("font-mono tabular-nums whitespace-nowrap", strong && "font-semibold")} title={formatted.title}>
      {formatted.decimal} <span className="text-muted-foreground">{formatted.symbol}</span>
    </span>
  );
}

/** `0.05 MEC` as plain text. */
export function amountText(base: string | bigint, denom: string): string {
  const value = typeof base === "bigint" ? base : /^[0-9]+$/.test(base) ? BigInt(base) : 0n;
  return formatAssetAmount(value, assetUnitFor(denom), 0).text;
}

export function StateBadge({ tone, children }: { tone: Tone; children: ReactNode }) {
  return (
    <Badge tone={tone === "accent" ? "accent" : tone} variant="solid" className="whitespace-nowrap">
      {children}
    </Badge>
  );
}

/**
 * A button with every state a person needs: busy (with what it is doing),
 * disabled with the reason written beside it, and the normal call.
 */
export function ActionButton({
  children,
  onClick,
  busy = false,
  busyLabel,
  disabledReason,
  variant = "customTallPrimary",
  size = "lg",
  type = "button",
  className,
  testId,
}: {
  children: ReactNode;
  onClick?: () => void;
  busy?: boolean;
  busyLabel?: string;
  disabledReason?: string | undefined;
  variant?: "customTallPrimary" | "customTallSecondary" | "customTallAccent" | "danger" | "outline" | "ghostCustom";
  size?: "lg" | "sm" | "default";
  type?: "button" | "submit";
  className?: string;
  testId?: string;
}) {
  const disabled = busy || disabledReason !== undefined;
  const reasonId = disabledReason === undefined ? undefined : `reason-${Math.abs(hashCode(disabledReason))}`;
  return (
    <div className={cn("flex flex-col gap-1 sm:items-start", className)}>
      <Button
        type={type}
        variant={variant}
        size={size}
        onClick={onClick}
        disabled={disabled}
        aria-busy={busy || undefined}
        aria-describedby={disabledReason !== undefined && !busy ? reasonId : undefined}
        data-testid={testId}
        className="h-auto min-h-10 w-full py-2 text-center whitespace-normal sm:w-auto"
      >
        {busy ? (
          <>
            <span aria-hidden="true" className="size-3 animate-spin rounded-full border-2 border-current border-t-transparent" />
            {busyLabel ?? "Working"}
          </>
        ) : (
          children
        )}
      </Button>
      {disabledReason === undefined || busy ? null : (
        <p id={reasonId} className="text-xs text-muted-foreground">
          {disabledReason}
        </p>
      )}
    </div>
  );
}

function hashCode(text: string): number {
  let h = 0;
  for (let i = 0; i < text.length; i += 1) h = (h * 31 + text.charCodeAt(i)) | 0;
  return h;
}

/** A labelled form field with its hint and error. */
export function Field({ id, label, hint, error, children }: { id: string; label: string; hint?: ReactNode; error?: string | undefined; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={id} className="text-sm font-medium text-foreground">
        {label}
      </label>
      {children}
      {error === undefined ? (hint === undefined ? null : <p id={`${id}-hint`} className="text-xs text-muted-foreground">{hint}</p>) : (
        <p id={`${id}-error`} role="alert" className="text-xs text-status-danger">
          {error}
        </p>
      )}
    </div>
  );
}

/** A list with a sentence when it is empty. */
export function EmptyLine({ children }: { children: ReactNode }) {
  return <p className="rounded-md border border-dashed border-border px-4 py-6 text-center text-sm text-muted-foreground">{children}</p>;
}

/** A loading placeholder that says what it is waiting for. */
export function Loading({ what }: { what: string }) {
  return (
    <div role="status" aria-live="polite" className="flex items-center gap-3 rounded-lg border border-border px-4 py-6 text-sm text-muted-foreground">
      <span aria-hidden="true" className="size-3 animate-spin rounded-full border-2 border-current border-t-transparent" />
      Reading {what} from ME Network…
    </div>
  );
}

/** A failed read, with the reason and a retry. A record the contract says does not exist is not a failure, and says so plainly. */
export function ReadError({ what, message, onRetry }: { what: string; message: string; onRetry?: () => void }) {
  const missing = missingRecord(message);
  if (missing !== undefined) {
    return (
      <Notice tone="muted" title={`Nothing to show for ${what}`}>
        The chain says: {missing}.
      </Notice>
    );
  }
  return (
    <Notice
      tone="danger"
      title={`Could not read ${what}`}
      action={
        onRetry === undefined ? undefined : (
          <Button variant="outline" size="sm" onClick={onRetry}>
            Try again
          </Button>
        )
      }
    >
      {message}
    </Notice>
  );
}

/**
 * What a screen shows when the contract it reads has no address on this
 * network: it says so and shows no figure, so nothing on it is made up.
 */
export function NotDeployed({ contract, network }: { contract: string; network: string }) {
  return (
    <Notice tone="muted" title={`Not on ${network}`}>
      This screen reads {contract}, which is not deployed on {network}, so nothing is shown and no figure here is made up.
    </Notice>
  );
}

/** `2026-12-25 10:00 UTC`, from Unix seconds. */
export const utcText = (seconds: number): string => `${new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** `0a1b2c3d4e…f9e8d7c6`: a 64-hex root or hash shortened for a narrow screen; the copy button carries it whole. */
export function shortHash(hex: string): string {
  return hex.length <= 24 ? hex : `${hex.slice(0, 10)}…${hex.slice(-8)}`;
}

/** A labelled hash, shortened, with the whole value in `title` and a copy button. */
export function HashLine({ label, value, testId }: { label: string; value: string; testId?: string }) {
  return (
    <div className="flex min-w-0 items-center justify-between gap-2 border-b border-border/60 py-1.5 last:border-b-0" data-testid={testId}>
      <span className="shrink-0 text-xs text-muted-foreground">{label}</span>
      <span className="flex min-w-0 items-center gap-1">
        <span className="truncate font-mono text-xs text-foreground" title={value} aria-label={`${label}: ${value}`}>
          {shortHash(value)}
        </span>
        <CopyButton text={value} label={label.toLowerCase()} className="p-1" />
      </span>
    </div>
  );
}

/** A definition list row for two-column facts. */
export function FactRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex flex-col gap-0.5 border-b border-border/60 py-2 last:border-b-0 sm:flex-row sm:items-baseline sm:justify-between sm:gap-4">
      <dt className="text-xs text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-sm break-words text-foreground sm:text-right">{children}</dd>
    </div>
  );
}

/** Plain words where `back-quoted` parts (tool names) are set in code type. */
export function Words({ text }: { text: string }) {
  const parts = text.split("`");
  return (
    <>
      {parts.map((part, index) =>
        index % 2 === 1 ? (
          <code key={index} className="font-mono text-[0.95em]">
            {part}
          </code>
        ) : (
          <span key={index}>{part}</span>
        ),
      )}
    </>
  );
}

/** Where a list came from: the indexer and how far behind it is, or the node and why. */
export function SourceLine({ source }: { source: ReadSource }) {
  return (
    <p className={source.kind === "indexer" ? "text-xs text-muted-foreground" : "text-xs text-status-pending"} data-testid="read-source">
      {sourceWords(source)}
    </p>
  );
}

