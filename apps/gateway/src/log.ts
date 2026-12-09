/**
 * The gateway's log: one JSON line per event on stderr.
 *
 * Fields are primitives chosen at each call site: addresses, service ids,
 * amounts, codes and hashes. Nothing here ever receives a key, a mnemonic, a
 * claim signature or a request body.
 */

export type LogFields = Readonly<Record<string, string | number | boolean | null>>;

export interface Logger {
  info(event: string, fields?: LogFields): void;
  warn(event: string, fields?: LogFields): void;
  error(event: string, fields?: LogFields): void;
}

const line = (level: string, event: string, fields: LogFields = {}): string => `${JSON.stringify({ level, event, ...fields })}\n`;

export const stderrLogger: Logger = {
  info: (event, fields) => process.stderr.write(line("info", event, fields)),
  warn: (event, fields) => process.stderr.write(line("warn", event, fields)),
  error: (event, fields) => process.stderr.write(line("error", event, fields)),
};

/** A logger that keeps its lines, for tests. */
export function memoryLogger(): Logger & { readonly lines: { level: string; event: string; fields: LogFields }[] } {
  const lines: { level: string; event: string; fields: LogFields }[] = [];
  return {
    lines,
    info: (event, fields = {}) => lines.push({ level: "info", event, fields }),
    warn: (event, fields = {}) => lines.push({ level: "warn", event, fields }),
    error: (event, fields = {}) => lines.push({ level: "error", event, fields }),
  };
}
