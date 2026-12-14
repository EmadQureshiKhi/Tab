"use client";

/**
 * The way out of Tab inside the ME Pass app. Renders nothing elsewhere.
 *
 * ME Pass runs Tab full screen, so the page must offer its own exit. It asks
 * ME Pass to close the mini program with the bridge's documented
 * `closeMiniApp`. If ME Pass refuses or the page is still open shortly after,
 * it goes back a page, or closes the window when there is nothing to go back to.
 */

import { useEffect, useState } from "react";
import { X } from "lucide-react";

import { inMePass, note } from "../../src/signer/mepass-host";
import { sharedBridge } from "../../src/signer/mepass";
import { cn } from "../ui/cn";
import { FOCUS_RING } from "../ui/focus-ring";

/** Leaves Tab: ME Pass's own close first, then the browser's. */
export async function exitMePass(win: Window): Promise<void> {
  const bridge = sharedBridge(win);
  const fallback = (why: string) => {
    if (win.history.length > 1) {
      note("app", `closeMiniApp ${why}; going back instead`);
      win.history.back();
      return;
    }
    note("app", `closeMiniApp ${why}; closing the window instead`);
    win.close();
  };
  if (bridge === undefined) {
    fallback("is not available here");
    return;
  }
  try {
    const answer = await bridge.call("closeMiniApp", {}, { timeoutMs: 3_000 });
    if (answer["result"] === false || answer["result"] === "false") fallback(`was refused: ${String(answer["message"] ?? answer["code"] ?? "no reason given")}`);
  } catch (error) {
    // Still here after the wait, or the bridge refused the call.
    fallback(error instanceof Error ? `failed: ${error.message}` : "failed");
  }
}

/** Whether the page runs inside ME Pass, checked after mount and again when a late bridge appears. */
export function useInMePass(): boolean {
  const [inside, setInside] = useState(false);
  useEffect(() => {
    const check = () => setInside(inMePass(window));
    check();
    const later = window.setTimeout(check, 1_500);
    window.addEventListener("flutterInAppWebViewPlatformReady", check);
    return () => {
      window.clearTimeout(later);
      window.removeEventListener("flutterInAppWebViewPlatformReady", check);
    };
  }, []);
  return inside;
}

/** A compact exit button for the masthead, or a labelled one for the menu. */
export function MePassExit({ variant = "icon", className }: { variant?: "icon" | "row"; className?: string }) {
  const inside = useInMePass();
  if (variant === "row") {
    if (!inside) return null;
    return (
      <button
        type="button"
        onClick={() => void exitMePass(window)}
        data-testid="mepass-exit-row"
        className={cn("flex min-h-12 items-center gap-3 py-3 text-left font-mono text-base tracking-wider text-muted-foreground uppercase", FOCUS_RING, className)}
      >
        <X aria-hidden="true" className="size-5" />
        Exit Tab
      </button>
    );
  }
  // Rendered from the server on and hidden outside ME Pass: where the boot script already marked ME Pass
  // (`styles/host.css` shows it), it holds its place from the first paint, so the menu button never jumps.
  return (
    <button
      type="button"
      onClick={() => void exitMePass(window)}
      aria-label="Exit Tab and go back to ME Pass"
      data-testid="mepass-exit"
      data-shell="exit"
      className={cn("size-10 items-center justify-center rounded-md text-muted-foreground hover:text-foreground", inside ? "inline-flex" : "hidden", FOCUS_RING, className)}
    >
      <X aria-hidden="true" className="size-5" />
    </button>
  );
}
