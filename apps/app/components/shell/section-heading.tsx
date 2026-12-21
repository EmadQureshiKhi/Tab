/**
 * The head of a landing section: a kicker, the heading and an optional lede,
 * set the same way everywhere so the page keeps one rhythm.
 *
 * The kicker is teal and led by a short rule, which is what tells a reader a
 * new section has started before they have read a word of it. The heading is
 * balanced across its lines and the lede kept to a readable measure.
 */

import type { ReactNode } from "react";

import { Reveal, type RevealFrom } from "../motion/reveal";
import { cn } from "../ui/cn";

/** The kicker's look, for a section that lays out its own head (the FAQ). */
export const KICKER_CLASS =
  "flex items-center gap-2.5 font-mono text-xs tracking-[0.18em] text-teal-700 uppercase dark:text-teal-300";

/** The heading's look, for the same. */
export const SECTION_TITLE_CLASS =
  "font-host text-[1.75rem] leading-[1.15] font-semibold tracking-tight text-balance text-foreground sm:text-4xl";

export const LEDE_CLASS = "max-w-2xl text-[15px] leading-relaxed text-pretty text-muted-foreground sm:text-base";

export function Kicker({ children }: { readonly children: ReactNode }) {
  return (
    <p className={KICKER_CLASS}>
      <span aria-hidden="true" className="h-px w-6 bg-current opacity-70" />
      {children}
    </p>
  );
}

export interface SectionHeadingProps {
  readonly kicker: string;
  readonly title: ReactNode;
  /** The heading's id, for the section's `aria-labelledby`. */
  readonly id?: string;
  readonly lede?: ReactNode;
  readonly from?: RevealFrom;
  readonly className?: string;
}

export function SectionHeading({ kicker, title, id, lede, from = "up", className }: SectionHeadingProps) {
  return (
    <Reveal from={from} className={cn("flex flex-col gap-3", className)}>
      <Kicker>{kicker}</Kicker>
      <h2 id={id} className={cn(SECTION_TITLE_CLASS, "max-w-3xl")}>
        {title}
      </h2>
      {lede === undefined ? null : <p className={cn(LEDE_CLASS, "mt-1")}>{lede}</p>}
    </Reveal>
  );
}
