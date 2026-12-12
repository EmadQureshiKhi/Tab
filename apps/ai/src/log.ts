/**
 * The service's log: one JSON line per event on stderr.
 *
 * Fields are a closed set of primitives chosen at each call site. Nothing
 * here ever receives the Anthropic key, a request body, the task records or
 * a model's raw text; draft events carry hashes and counts instead.
 */

export type LogFields = Record<string, string | number | boolean | null>;

export interface Logger {
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
}

export const stderrLogger: Logger = {
  info(event, fields = {}) {
    process.stderr.write(`${JSON.stringify({ level: "info", event, ...fields })}\n`);
  },
  warn(event, fields = {}) {
    process.stderr.write(`${JSON.stringify({ level: "warn", event, ...fields })}\n`);
  },
};

/** A logger that keeps its lines, for tests. */
export function memoryLogger(): Logger & { lines: string[] } {
  const lines: string[] = [];
  return {
    lines,
    info(event, fields = {}) {
      lines.push(JSON.stringify({ level: "info", event, ...fields }));
    },
    warn(event, fields = {}) {
      lines.push(JSON.stringify({ level: "warn", event, ...fields }));
    },
  };
}
