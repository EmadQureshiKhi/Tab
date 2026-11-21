/**
 * `PageIntro` - a route's heading, what the screen is for, and where it stands.
 *
 * Every route that has nothing to show yet says what it is for and then says,
 * in its own line, why it is empty. Keeping both in one component keeps the
 * wording and the measure the same on every route.
 *
 * This is a server component. It has no state and no clock.
 */

import type { ReactNode } from "react";

import { cn } from "../ui/cn";

export interface PageIntroProps {
  /** The small label above the heading, such as the network name. */
  readonly eyebrow?: string | undefined;
  readonly title: string;
  /** What the screen is for, in one or two sentences. */
  readonly children?: ReactNode;
  readonly className?: string | undefined;
}

export function PageIntro({ eyebrow, title, children, className }: PageIntroProps) {
  return (
    <header className={cn("flex flex-col gap-3", className)}>
      {eyebrow === undefined ? null : (
        <p className="font-mono text-xs tracking-widest text-muted-foreground uppercase">{eyebrow}</p>
      )}
      <h1 className="font-host text-2xl font-semibold tracking-tight break-words text-foreground sm:text-3xl lg:text-4xl">
        {title}
      </h1>
      {children === undefined ? null : (
        <div className="max-w-3xl text-sm leading-relaxed text-muted-foreground">{children}</div>
      )}
    </header>
  );
}
