/**
 * The ME Pass log: every bridge call and answer, plus what the diagnostics
 * page found, as plain lines a person can copy and send.
 *
 * Lines are masked before they get here (see `maskBridgeText`), so the log may
 * be kept across page loads: ME Pass reloads the page on every full navigation,
 * and an answer that arrives just before one must not be lost. It is capped so
 * storage never fills.
 */

import type { BridgeTraceEntry } from "@trytabai/me/mepass";

export const MEPASS_LOG_KEY = "tab-mepass-log";
export const MEPASS_LOG_MAX_LINES = 400;

export interface LogLine {
  readonly at: number;
  /** `bridge` for the bridge's own trace; otherwise what wrote it (`page`, `lookup`, `app`). */
  readonly source: string;
  readonly text: string;
  /** The raw message, masked, when there is one. */
  readonly raw?: string | undefined;
}

export interface LogStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

const KIND_WORDS: Readonly<Record<BridgeTraceEntry["kind"], string>> = {
  sent: "sent",
  post_returned: "channel returned",
  post_failed: "channel refused the call",
  answer: "answer",
  late_answer: "LATE answer",
  duplicate: "repeated answer",
  unmatched: "message with no matching call",
  host_event: "host event",
  timeout: "no answer (timeout)",
  refused_method: "refused by Tab before sending",
};

/** One bridge trace entry as a log line. */
export function lineFromTrace(entry: BridgeTraceEntry): LogLine {
  const parts = [KIND_WORDS[entry.kind]];
  if (entry.method !== undefined) parts.push(entry.method);
  if (entry.methodId !== undefined) parts.push(entry.methodId);
  if (entry.afterMs !== undefined) parts.push(`after ${(entry.afterMs / 1000).toFixed(1)} s`);
  if (entry.note !== undefined) parts.push(`- ${entry.note}`);
  return { at: entry.at, source: "bridge", text: parts.join(" "), ...(entry.raw === undefined ? {} : { raw: entry.raw }) };
}

/** The whole log as text, one entry per line and its raw message indented under it. */
export function logText(lines: readonly LogLine[], header: readonly string[] = []): string {
  const body = lines.map((line) => {
    const head = `${new Date(line.at).toISOString()} [${line.source}] ${line.text}`;
    return line.raw === undefined ? head : `${head}\n    ${line.raw}`;
  });
  return [...header.map((h) => `# ${h}`), ...body].join("\n");
}

/** A capped, persisted list of log lines with change listeners. */
export class MePassLog {
  #lines: LogLine[];
  readonly #storage: LogStorage | undefined;
  readonly #listeners = new Set<(lines: readonly LogLine[]) => void>();

  constructor(storage: LogStorage | undefined) {
    this.#storage = storage;
    this.#lines = MePassLog.#load(storage);
  }

  static #load(storage: LogStorage | undefined): LogLine[] {
    if (storage === undefined) return [];
    try {
      const raw = storage.getItem(MEPASS_LOG_KEY);
      if (raw === null) return [];
      const parsed = JSON.parse(raw) as unknown;
      if (!Array.isArray(parsed)) return [];
      return parsed
        .filter((line): line is LogLine => typeof line === "object" && line !== null && typeof (line as LogLine).at === "number" && typeof (line as LogLine).text === "string" && typeof (line as LogLine).source === "string")
        .slice(-MEPASS_LOG_MAX_LINES);
    } catch {
      return [];
    }
  }

  get lines(): readonly LogLine[] {
    return this.#lines;
  }

  add(line: LogLine): void {
    this.#lines = [...this.#lines, line].slice(-MEPASS_LOG_MAX_LINES);
    this.#save();
  }

  clear(): void {
    this.#lines = [];
    try {
      this.#storage?.removeItem(MEPASS_LOG_KEY);
    } catch {
      // Storage may be off inside a container.
    }
    this.#emit();
  }

  subscribe(listener: (lines: readonly LogLine[]) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #save(): void {
    try {
      this.#storage?.setItem(MEPASS_LOG_KEY, JSON.stringify(this.#lines));
    } catch {
      // Storage may be off or full; the log still works for this page.
    }
    this.#emit();
  }

  #emit(): void {
    for (const listener of this.#listeners) listener(this.#lines);
  }
}
