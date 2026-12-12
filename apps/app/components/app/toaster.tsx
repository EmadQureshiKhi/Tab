"use client";

/**
 * The toaster: shows the toasts raised with `notify` (see `src/toast/store.ts`).
 *
 * Each toast has a glowing line along its bottom edge that runs from one edge
 * to the other over the toast's life and closes it when it arrives. A finger
 * or a pointer on the toast, or focus inside it, holds the line where it is.
 * With reduced motion asked for, the line stands still and a timer closes the
 * toast instead.
 *
 * Errors and warnings are announced at once (`role="alert"`), the rest
 * politely (`role="status"`). On a phone they sit under the masthead (inside
 * ME Pass, under the capsule row), clear of the tab bar and of the capsule; on
 * a wide screen at the bottom right.
 */

import { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { CircleAlert, CircleCheck, Info, TriangleAlert, X } from "lucide-react";

import { addToast, removeToast, TOAST_EVENT, type Toast, type ToastInput, type ToastTone } from "../../src/toast/store";
import { cn } from "../ui/cn";
import { FOCUS_RING } from "../ui/focus-ring";

const TONE: Record<ToastTone, { readonly icon: typeof Info; readonly ink: string; readonly edge: string; readonly name: string }> = {
  success: { icon: CircleCheck, ink: "text-status-settled", edge: "border-status-settled/40", name: "Done" },
  info: { icon: Info, ink: "text-teal-700 dark:text-teal-300", edge: "border-teal-700/30 dark:border-teal-300/30", name: "Note" },
  warning: { icon: TriangleAlert, ink: "text-status-pending", edge: "border-status-pending/50", name: "Heads up" },
  error: { icon: CircleAlert, ink: "text-status-danger", edge: "border-status-danger/50", name: "Problem" },
};

function useReducedMotion(): boolean {
  const [reduced, setReduced] = useState(false);
  useEffect(() => {
    const query = window.matchMedia("(prefers-reduced-motion: reduce)");
    const update = () => setReduced(query.matches);
    update();
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  return reduced;
}

export function ToastCard({ toast, onClose, reducedMotion }: { toast: Toast; onClose: () => void; reducedMotion: boolean }) {
  const [held, setHeld] = useState(false);
  const remaining = useRef(toast.durationMs);
  const tone = TONE[toast.tone];
  const Icon = tone.icon;

  // With reduced motion the line does not run, so a timer closes the toast; holding it stops the clock.
  useEffect(() => {
    if (!reducedMotion || held) return undefined;
    const started = Date.now();
    const timer = window.setTimeout(onClose, remaining.current);
    return () => {
      window.clearTimeout(timer);
      remaining.current = Math.max(0, remaining.current - (Date.now() - started));
    };
  }, [reducedMotion, held, onClose]);

  const action = toast.action;
  return (
    <div
      role={toast.tone === "error" || toast.tone === "warning" ? "alert" : "status"}
      data-testid="toast"
      data-tone={toast.tone}
      data-held={held || undefined}
      onPointerEnter={() => setHeld(true)}
      onPointerLeave={() => setHeld(false)}
      onPointerCancel={() => setHeld(false)}
      onFocus={() => setHeld(true)}
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setHeld(false);
      }}
      className={cn(
        "pointer-events-auto relative flex w-full items-start gap-3 overflow-hidden rounded-lg border bg-background py-2.5 pr-1 pl-3 shadow-lg",
        "toast-enter",
        tone.edge,
      )}
    >
      <Icon aria-hidden="true" className={cn("mt-0.5 size-5 shrink-0", tone.ink)} />
      <div className="flex min-w-0 flex-1 flex-col gap-0.5 py-0.5">
        <p className="text-sm font-semibold text-foreground">
          <span className="sr-only">{tone.name}: </span>
          {toast.title}
        </p>
        {toast.body === undefined ? null : <p className="text-sm break-words text-foreground/80">{toast.body}</p>}
        {action === undefined ? null : action.href !== undefined ? (
          <a
            href={action.href}
            {...(action.external === true ? { target: "_blank", rel: "noreferrer" } : {})}
            onClick={onClose}
            className={cn("-ml-1 inline-flex min-h-11 items-center self-start px-1 font-mono text-xs tracking-wider uppercase underline-offset-2 hover:underline", tone.ink, FOCUS_RING)}
          >
            {action.label}
          </a>
        ) : (
          <button
            type="button"
            onClick={() => {
              action.onClick?.();
              onClose();
            }}
            className={cn("-ml-1 inline-flex min-h-11 items-center self-start px-1 font-mono text-xs tracking-wider uppercase underline-offset-2 hover:underline", tone.ink, FOCUS_RING)}
          >
            {action.label}
          </button>
        )}
      </div>
      <button
        type="button"
        onClick={onClose}
        aria-label="Close this message"
        className={cn("inline-flex size-11 shrink-0 items-center justify-center rounded-md text-muted-foreground hover:text-foreground", FOCUS_RING)}
      >
        <X aria-hidden="true" className="size-4" />
      </button>
      <span
        aria-hidden="true"
        data-testid="toast-line"
        className={cn("toast-line", tone.ink)}
        style={{ animationDuration: `${toast.durationMs}ms`, animationPlayState: held ? "paused" : "running" }}
        onAnimationEnd={reducedMotion ? undefined : onClose}
      />
    </div>
  );
}

export function Toaster() {
  const [toasts, setToasts] = useState<readonly Toast[]>([]);
  const nextId = useRef(1);
  const reducedMotion = useReducedMotion();

  useEffect(() => {
    const onToast = (event: Event) => {
      const input = (event as CustomEvent<ToastInput>).detail;
      if (input === undefined || input === null || typeof input.title !== "string") return;
      const id = nextId.current;
      nextId.current += 1;
      setToasts((list) => addToast(list, input, id));
    };
    window.addEventListener(TOAST_EVENT, onToast);
    return () => window.removeEventListener(TOAST_EVENT, onToast);
  }, []);

  const close = useCallback((id: number) => setToasts((list) => removeToast(list, id)), []);
  const [host, setHost] = useState<HTMLElement | undefined>(undefined);
  useEffect(() => setHost(document.body), []);

  // A child of <body> of its own, which an open dialog leaves live (`data-dialog-keep-live`): a transaction's
  // toasts arrive while the sign sheet is open, and must be seen, heard and closable there.
  if (host === undefined) return null;
  return createPortal(
    <section
      aria-label="Messages"
      data-shell="toasts"
      data-dialog-keep-live=""
      className="pointer-events-none fixed inset-x-3 z-[60] flex flex-col gap-2 lg:inset-x-auto lg:right-4 lg:w-96"
    >
      {toasts.map((toast) => (
        <ToastCard key={toast.id} toast={toast} reducedMotion={reducedMotion} onClose={() => close(toast.id)} />
      ))}
    </section>,
    host,
  );
}
