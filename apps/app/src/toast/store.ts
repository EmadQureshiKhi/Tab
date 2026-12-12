/**
 * Toasts: short messages about something that just happened, on top of the
 * page, that close on their own.
 *
 * Anything in the app raises one with {@link notify}, which dispatches a
 * window event; the one toaster in the shell listens for it. An event rather
 * than a React context, so code outside the provider tree (a copy button in a
 * separately built component set, a read helper) can raise one too.
 *
 * The list rules are pure and live here: at most three at once (the oldest
 * goes first), and a toast with a `key` replaces the one already showing
 * under that key instead of stacking, so a node that keeps failing says so
 * once. Toasts add to the inline messages a screen already shows; they never
 * replace them.
 */

export type ToastTone = "success" | "info" | "warning" | "error";

export interface ToastAction {
  readonly label: string;
  /** A link: opens `href` (outside the app when `external`). */
  readonly href?: string;
  readonly external?: boolean;
  /** A button: runs `onClick`, then the toast closes. */
  readonly onClick?: () => void;
}

export interface ToastInput {
  readonly tone: ToastTone;
  readonly title: string;
  readonly body?: string;
  readonly action?: ToastAction;
  /** Replaces a showing toast with the same key instead of adding another. */
  readonly key?: string;
  /** How long it shows; see {@link toastDuration} for the defaults. */
  readonly durationMs?: number;
}

export interface Toast extends ToastInput {
  readonly id: number;
  readonly durationMs: number;
}

/** No more than this many show at once. */
export const MAX_TOASTS = 3;

/** The window event {@link notify} dispatches; its `detail` is a {@link ToastInput}. */
export const TOAST_EVENT = "tab-toast";

/**
 * How long a toast shows: 4 s, 5 s for a warning or an error, 8 s for an
 * error that offers an action (time to read it and press Retry). A given
 * duration is kept between 2 and 15 s.
 */
export function toastDuration(input: ToastInput): number {
  if (input.durationMs !== undefined && Number.isFinite(input.durationMs)) return Math.min(15_000, Math.max(2_000, Math.round(input.durationMs)));
  if (input.tone === "error") return input.action === undefined ? 5_000 : 8_000;
  if (input.tone === "warning") return 5_000;
  return 4_000;
}

/** The list after `input` arrives as toast `id`. */
export function addToast(list: readonly Toast[], input: ToastInput, id: number): readonly Toast[] {
  const toast: Toast = { ...input, id, durationMs: toastDuration(input) };
  if (input.key !== undefined) {
    const at = list.findIndex((item) => item.key === input.key);
    if (at !== -1) return list.map((item, index) => (index === at ? toast : item));
  }
  const next = [...list, toast];
  return next.length > MAX_TOASTS ? next.slice(next.length - MAX_TOASTS) : next;
}

/** The list without toast `id`. */
export function removeToast(list: readonly Toast[], id: number): readonly Toast[] {
  return list.filter((item) => item.id !== id);
}

/** Raises a toast. Browser only; does nothing on the server. */
export function notify(input: ToastInput): void {
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent<ToastInput>(TOAST_EVENT, { detail: input }));
}

/** Where {@link notifySparingly} remembers when a keyed toast last showed, for the browser session. */
export const TOAST_SEEN_PREFIX = "tab-toast-seen-";

/**
 * Whether a keyed toast last shown at `lastShown` (ms, or `undefined`) may show
 * again at `now`. Every link in Tab is a full page load, so a state that lasts
 * (a node that is down, an indexer that is not answering) would otherwise say
 * so again on every page.
 */
export function mayShowAgain(lastShown: number | undefined, now: number, windowMs: number): boolean {
  return lastShown === undefined || !Number.isFinite(lastShown) || now < lastShown || now - lastShown >= windowMs;
}

/** Raises a keyed toast at most once per `windowMs` (two minutes by default) in this browser session. */
export function notifySparingly(input: ToastInput & { readonly key: string }, windowMs = 120_000): void {
  if (typeof window === "undefined") return;
  const now = Date.now();
  let last: number | undefined;
  try {
    const raw = window.sessionStorage.getItem(`${TOAST_SEEN_PREFIX}${input.key}`);
    last = raw === null ? undefined : Number(raw);
  } catch {
    last = undefined;
  }
  if (!mayShowAgain(last, now, windowMs)) return;
  try {
    window.sessionStorage.setItem(`${TOAST_SEEN_PREFIX}${input.key}`, String(now));
  } catch {
    // Storage off: the toast shows on each page, which is better than never.
  }
  notify(input);
}

/** Forgets that a keyed toast showed, so the next occurrence shows at once (the state it reported is over). */
export function forgetShown(key: string): void {
  if (typeof window === "undefined") return;
  try {
    window.sessionStorage.removeItem(`${TOAST_SEEN_PREFIX}${key}`);
  } catch {
    // Nothing kept.
  }
}
