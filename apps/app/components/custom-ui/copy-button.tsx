"use client";

/**
 * Copy, with the result shown on the control that did it.
 *
 * Addresses, hashes, commands and registrations are all handed to a reader to
 * paste, and a copy control that says nothing after a press leaves them pressing
 * it again. The tick replaces the glyph for two seconds, which is long enough to
 * be seen and short enough that the control is ready again before it is wanted.
 *
 * The result is also said in a toast (the app's `tab-toast` window event, so
 * this component set needs nothing from the app): "Copied", or, when
 * `navigator.clipboard` is absent on an insecure origin or refused by
 * permission, that the copy did not happen and what to do instead. The tick
 * shows only for a copy that happened, so a reader never pastes nothing
 * without knowing why.
 */

import { useState } from "react";
import { Check, Copy } from "lucide-react";

import { cn } from "../ui/cn";
import { FOCUS_RING } from "../ui/focus-ring";

/** Raises a toast through the app's toaster, if one is listening. */
function say(detail: { tone: "success" | "warning"; title: string; body: string }): void {
  window.dispatchEvent(new CustomEvent("tab-toast", { detail }));
}

export function CopyButton({
  text,
  label,
  className,
}: {
  readonly text: string;
  /** Named in the accessible label, so a screen reader is told what was copied. */
  readonly label: string;
  readonly className?: string;
}) {
  const [copied, setCopied] = useState(false);

  const copy = (): void => {
    const refused = () => say({ tone: "warning", title: "Could not copy", body: "This browser refused the clipboard. Press and hold the text to copy it by hand." });
    if (navigator.clipboard === undefined) {
      refused();
      return;
    }
    void navigator.clipboard
      .writeText(text)
      .then(() => {
        setCopied(true);
        say({ tone: "success", title: "Copied", body: `The ${label} is on your clipboard.` });
        setTimeout(() => setCopied(false), 2000);
      })
      .catch(refused);
  };

  return (
    <button
      type="button"
      onClick={copy}
      aria-label={copied ? `${label} copied` : `Copy ${label}`}
      className={cn(
        "shrink-0 rounded-md p-1.5 transition-colors hover:bg-foreground/10",
        FOCUS_RING,
        className,
      )}
    >
      {copied ? (
        <Check className="h-4 w-4 text-teal-600 dark:text-teal-300" aria-hidden="true" />
      ) : (
        <Copy className="h-4 w-4 text-muted-foreground" aria-hidden="true" />
      )}
    </button>
  );
}
