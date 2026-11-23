/**
 * `EmptyChain` - what a view shows when it has nothing to list.
 *
 * ## Empty is a fact, and it has to read like one
 *
 * A view with no rows is not an error state, not a spinner and not a blank
 * region: it is a sentence saying why there is nothing to show. When the reason
 * is that nothing has been read, the second line says so, so a reader can tell
 * "nothing exists" from "nothing was looked at" without opening a console.
 *
 * This is a server component. It has no state and no clock.
 */

import { cn } from "../ui/cn";

export interface EmptyChainProps {
  /** The sentence for this view. Comes from the network option or the page, never invented here. */
  readonly message: string;
  /** A second line naming what would fill the view, when that is known. */
  readonly detail?: string | undefined;
  readonly className?: string | undefined;
}

export function EmptyChain({ message, detail, className }: EmptyChainProps) {
  return (
    <div
      className={cn(
        "rounded-lg border border-dashed border-border/60 bg-muted/30 px-6 py-10 text-center",
        className,
      )}
    >
      <p className="text-sm text-foreground">{message}</p>
      {detail === undefined ? null : (
        <p className="mt-2 font-mono text-xs text-muted-foreground">{detail}</p>
      )}
    </div>
  );
}
