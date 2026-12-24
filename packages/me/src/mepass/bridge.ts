/**
 * The ME Pass JSBridge: calls out, answers back.
 *
 * A call posts `{method, params: {method, methodId, ...}}` as a JSON string to
 * the container's channel; the answer arrives later through `window.MeConnect`.
 * What makes it more than a promise:
 *
 * - ME Pass may never answer, so every call has a timeout. A late answer to a
 *   call that already timed out is reported to the trace and settles nothing.
 * - ME Pass sends the answer to a signature three times (as `sendAuthSign`,
 *   `authSign` and `sendAuthSignEncryption`), often with an empty `methodId`.
 *   The first settles the call; the others are recognised as repeats, so one
 *   signature is never read, or sent, twice.
 * - Only the methods in {@link MEPASS_METHODS} are ever posted. The bridge also
 *   has methods for a login code and for personal details; this package never
 *   calls them.
 */

import { fail, ok, thrownText, type Result } from "../error.js";
import { appWords, type AppWords } from "../words.js";
import { maskBridgeText, readBridgeMessage, readTxnData, REFUSED } from "./answer.js";
import { findBridgeChannel, type BridgeChannel } from "./channel.js";

/** How long a signature may take: the person reads and approves inside ME Pass. */
export const MEPASS_SIGN_TIMEOUT_MS = 120_000;
/** How long the address may take: no person is involved, so a short wait. */
export const MEPASS_INFO_TIMEOUT_MS = 15_000;

/**
 * Every bridge method this package may post. Anything else is refused before it
 * reaches the channel, so a login or personal-data method can never be called
 * by mistake.
 */
export const MEPASS_METHODS = ["getUserInfo", "sendAuthSign", "openLink", "closeMiniApp"] as const;
export type MePassMethod = (typeof MEPASS_METHODS)[number];

/** The fields of one answer, flattened. Read it with `readSignAnswer` or `addressFromUserInfo`. */
export type BridgeAnswer = Readonly<Record<string, unknown>>;

/** One line of the bridge's trace: everything sent and everything that came back, masked. */
export interface BridgeTraceEntry {
  /** Milliseconds since the epoch. */
  readonly at: number;
  readonly kind: "sent" | "post_returned" | "post_failed" | "answer" | "late_answer" | "duplicate" | "unmatched" | "host_event" | "timeout" | "refused_method";
  readonly method?: string | undefined;
  readonly methodId?: string | undefined;
  /** Milliseconds from the call to this line, for lines that belong to a call. */
  readonly afterMs?: number | undefined;
  /** The exact text sent or received, with secrets and personal fields masked. */
  readonly raw?: string | undefined;
  readonly note?: string | undefined;
}

export type BridgeTraceListener = (entry: BridgeTraceEntry) => void;

interface Pending {
  readonly method: string;
  readonly startedAt: number;
  readonly settle: (answer: Result<BridgeAnswer>) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

type MeConnectHost = { MeConnect?: (message: unknown) => unknown } & Record<string, unknown>;

export interface BridgeOptions {
  /** The app's name, for the sentences, the trace and the start of each call's id. */
  readonly appName?: string | undefined;
  /** Default timeout for calls that name none. */
  readonly timeoutMs?: number | undefined;
  /** The clock, for tests. */
  readonly now?: (() => number) | undefined;
}

/**
 * Other names ME Pass answers a call with. After a signature ME Pass 4.6.9
 * sends the same answer as `sendAuthSign`, `authSign` and
 * `sendAuthSignEncryption`; whichever comes first settles the call.
 */
const ANSWER_ALIASES: Readonly<Record<string, string>> = { authSign: "sendAuthSign", sendAuthSignEncryption: "sendAuthSign" };

/**
 * What makes a repeated answer recognisable: the hash of the transaction it
 * carries (signed or sent). Answers without one (an address, a refusal) are
 * never treated as repeats, so declining twice in a row reads as two answers.
 */
function answerFingerprint(answer: Record<string, unknown>): string | undefined {
  const auth = answer["authSignResult"];
  if (typeof auth === "string" && REFUSED.test(auth.trim())) return undefined;
  return readTxnData(answer["txnData"]).hash;
}

/** The bridge to one ME Pass container: calls out, answers back by `methodId`. */
export class MePassBridge {
  readonly channel: BridgeChannel;
  readonly #pending = new Map<string, Pending>();
  /** Calls that timed out, kept so a late answer can be named. */
  readonly #expired = new Map<string, { method: string; startedAt: number }>();
  /**
   * Answers already taken (or logged late), by fingerprint, and when: a repeat
   * never settles a call that was already open then. A call started later (the
   * person tapped again, and ME Pass signed the same bytes again because
   * nothing was sent) may take the same answer.
   */
  readonly #seen = new Map<string, { readonly takenFor: string; readonly at: number }>();
  readonly #listeners = new Set<BridgeTraceListener>();
  readonly #timeoutMs: number;
  readonly #now: () => number;
  readonly #app: AppWords;
  #counter = 0;

  constructor(host: object, channel: BridgeChannel, options: BridgeOptions = {}) {
    this.channel = channel;
    this.#timeoutMs = options.timeoutMs ?? MEPASS_SIGN_TIMEOUT_MS;
    this.#now = options.now ?? Date.now;
    this.#app = appWords(options.appName);
    const target = host as MeConnectHost;
    const prior = typeof target.MeConnect === "function" ? target.MeConnect : undefined;
    target.MeConnect = (message: unknown) => {
      this.receive(message);
      if (prior !== undefined) {
        try {
          prior(message);
        } catch {
          // The earlier handler is not ours.
        }
      }
      return true;
    };
  }

  /** Adds a trace listener; returns the function that removes it. */
  observe(listener: BridgeTraceListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #trace(entry: Omit<BridgeTraceEntry, "at">): void {
    const line: BridgeTraceEntry = { at: this.#now(), ...entry };
    for (const listener of this.#listeners) {
      try {
        listener(line);
      } catch {
        // A listener's failure is not the bridge's.
      }
    }
  }

  /** Handles one message from the container. */
  receive(message: unknown): void {
    const raw = maskBridgeText(message);
    const read = readBridgeMessage(message);
    if (read === undefined) {
      this.#trace({ kind: "unmatched", raw, note: "not JSON or not an object; ignored" });
      return;
    }
    if (read.method === undefined && read.type !== undefined) {
      this.#trace({ kind: "host_event", raw, note: `host event ${read.type}; ${this.#app.name} takes no action on it` });
      return;
    }
    const method = read.method === undefined ? undefined : ANSWER_ALIASES[read.method] ?? read.method;
    const named = read.method !== undefined && read.method !== method ? ` (sent as ${read.method})` : "";
    // ME Pass may leave methodId empty; an empty one names no call.
    const id = typeof read.answer["methodId"] === "string" && read.answer["methodId"] !== "" ? read.answer["methodId"] : undefined;
    const fingerprint = answerFingerprint(read.answer);
    const repeatOf = fingerprint === undefined ? undefined : this.#seen.get(fingerprint);
    const newerCall = repeatOf !== undefined && [...this.#pending.values()].some((pending) => pending.method === method && pending.startedAt > repeatOf.at);
    if (repeatOf !== undefined && !newerCall) {
      // The same answer again: it never settles a call that was open when it was first taken, so one answer is never read, or sent, twice.
      this.#trace({ kind: "duplicate", method, methodId: id, raw, note: `the same answer again${named}, already taken for ${repeatOf.takenFor}; ignored` });
      return;
    }
    let key = id !== undefined && this.#pending.has(id) ? id : undefined;
    let note: string | undefined;
    if (key === undefined && method !== undefined) {
      // ME Pass may leave methodId empty: the answer then goes to the oldest open call of its method, as ME Pass answers in order.
      const open = [...this.#pending.entries()].filter(([, pending]) => pending.method === method);
      if (open.length > 0) {
        key = open[0]?.[0];
        const which = open.length === 1 ? "matched by method" : `matched by method to the oldest of ${open.length} open calls`;
        note = id === undefined ? `no methodId in the answer${named}; ${which}` : `methodId ${id} matched no call${named}; ${which}`;
      }
    }
    const pending = key === undefined ? undefined : this.#pending.get(key);
    if (key === undefined || pending === undefined) {
      const expiredById = id === undefined ? undefined : this.#expired.get(id);
      const expiredByMethod = [...this.#expired.entries()].filter(([, call]) => call.method === method);
      const expired = expiredById !== undefined ? ([id ?? "", expiredById] as const) : expiredByMethod.length === 1 ? expiredByMethod[0] : undefined;
      if (expired !== undefined) {
        if (fingerprint !== undefined) this.#seen.set(fingerprint, { takenFor: `${expired[0]} (late)`, at: this.#now() });
        this.#trace({
          kind: "late_answer",
          method: expired[1].method,
          methodId: expired[0],
          afterMs: this.#now() - expired[1].startedAt,
          raw,
          note: `arrived after the timeout${named}; the call had already ended, so ${this.#app.name} neither reads nor sends it`,
        });
      } else {
        this.#trace({ kind: "unmatched", method, methodId: id, raw, note: `no open call matches this answer${named}` });
      }
      return;
    }
    this.#pending.delete(key);
    clearTimeout(pending.timer);
    if (fingerprint !== undefined) this.#seen.set(fingerprint, { takenFor: key, at: this.#now() });
    this.#trace({ kind: "answer", method: pending.method, methodId: key, afterMs: this.#now() - pending.startedAt, raw, note: note ?? (named === "" ? undefined : named.trim()) });
    pending.settle(ok(read.answer));
  }

  /** Posts `method` and waits for its answer. An answer may itself be a refusal: this only says that ME Pass answered. */
  call(method: MePassMethod, params: Record<string, unknown> = {}, options: { readonly timeoutMs?: number | undefined } = {}): Promise<Result<BridgeAnswer>> {
    if (!(MEPASS_METHODS as readonly string[]).includes(method)) {
      this.#trace({ kind: "refused_method", method, note: `${this.#app.start} never posts this method` });
      return Promise.resolve(fail("unsupported", `${this.#app.start} does not call ${String(method)} in ME Pass.`, "Only the address and signing calls are used."));
    }
    this.#counter += 1;
    const startedAt = this.#now();
    const methodId = `/${this.#app.slug}-${method}-${startedAt.toString(36)}-${this.#counter}`;
    const payload = JSON.stringify({ method, params: { method, methodId, ...params } });
    const timeoutMs = options.timeoutMs ?? this.#timeoutMs;
    const reopen = `Close and reopen ${this.#app.name} inside ME Pass, then try again.`;
    return new Promise((settle) => {
      const couldNotPost = (error: unknown) => {
        const text = thrownText(error);
        this.#trace({ kind: "post_failed", method, methodId, note: text });
        const pending = this.#pending.get(methodId);
        if (pending === undefined) return;
        clearTimeout(pending.timer);
        this.#pending.delete(methodId);
        settle(fail("unavailable", `ME Pass could not take the request: ${text}`, reopen, { raw: text }));
      };
      const timer = setTimeout(() => {
        if (!this.#pending.has(methodId)) return;
        this.#pending.delete(methodId);
        this.#expired.set(methodId, { method, startedAt });
        this.#trace({ kind: "timeout", method, methodId, afterMs: this.#now() - startedAt, note: `no answer within ${Math.round(timeoutMs / 1000)} s; still listening for a late one` });
        settle(
          fail(
            "timeout",
            `ME Pass did not answer ${method} within ${Math.round(timeoutMs / 1000)} seconds.`,
            method === "sendAuthSign"
              ? `${this.#app.start} sent nothing and will not send a signature that arrives after this. If ME Pass still shows the request, decline it there, then try again.`
              : reopen,
          ),
        );
      }, timeoutMs);
      this.#pending.set(methodId, { method, startedAt, settle, timer });
      this.#trace({ kind: "sent", method, methodId, raw: maskBridgeText(payload), note: `through ${this.channel.name}` });
      try {
        const returned = this.channel.post(payload);
        if (returned !== null && typeof returned === "object" && typeof (returned as Promise<unknown>).then === "function") {
          (returned as Promise<unknown>).then(
            (value) => this.#trace({ kind: "post_returned", method, methodId, raw: maskBridgeText(value), note: "the channel's own return value, not the answer" }),
            couldNotPost,
          );
        } else if (returned !== undefined) {
          this.#trace({ kind: "post_returned", method, methodId, raw: maskBridgeText(returned), note: "the channel's own return value, not the answer" });
        }
      } catch (error) {
        couldNotPost(error);
      }
    });
  }
}

/* ------------------------------------------------------------------ one bridge per window */

const SHARED = new WeakMap<object, MePassBridge>();
const SHARED_LISTENERS = new Set<BridgeTraceListener>();

/**
 * The one bridge for `host`, made on first use. A wallet, a link handler and a
 * diagnostics page all share it, so one `MeConnect` handler sees every answer
 * and one trace holds every call. The first caller's `options` are kept.
 */
export function sharedBridge(host: object, options: BridgeOptions = {}): MePassBridge | undefined {
  const existing = SHARED.get(host);
  if (existing !== undefined) return existing;
  const channel = findBridgeChannel(host);
  if (channel === undefined) return undefined;
  const bridge = new MePassBridge(host, channel, options);
  bridge.observe((entry) => {
    for (const listener of SHARED_LISTENERS) listener(entry);
  });
  SHARED.set(host, bridge);
  return bridge;
}

/** Listens to every shared bridge's trace; returns the function that stops. */
export function observeSharedBridges(listener: BridgeTraceListener): () => void {
  SHARED_LISTENERS.add(listener);
  return () => SHARED_LISTENERS.delete(listener);
}
