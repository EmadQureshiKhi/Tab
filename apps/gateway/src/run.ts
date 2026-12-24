/**
 * Runs an assembled gateway: takes over what earlier processes left unbilled,
 * serves, and stops cleanly. `main.ts` runs it, and so does the process the
 * kill tests start and kill.
 */

import { serve } from "@hono/node-server";

import type { Gateway } from "./assemble.js";
import type { DeliveryJournal } from "./journal.js";
import type { PrepayLedger } from "./ledger.js";
import type { Logger } from "./log.js";

/** The longest a stop waits for the calls being served and for what is queued to be recorded. */
export const STOP_WAIT_MS = 30_000;

export interface RunOptions {
  readonly gateway: Gateway;
  readonly journal: DeliveryJournal;
  readonly ledger: PrepayLedger;
  readonly host: string;
  readonly port: number;
  readonly log: Logger;
}

export interface RunningGateway {
  /** The port it listens on. */
  readonly port: number;
  /**
   * Takes no more calls, lets the ones being served finish, records what is
   * queued, and resolves once the files are closed; at most
   * {@link STOP_WAIT_MS}. What could not be recorded by then stays on disk for
   * the next start.
   */
  stop(): Promise<void>;
}

export async function runGateway(options: RunOptions): Promise<RunningGateway> {
  const { gateway, journal, ledger, log } = options;
  // Before the first call, so a claim an earlier process served is refused here too; it is recorded with the first flush.
  await gateway.restore();
  gateway.queue.start();
  const { server, port } = await new Promise<{ server: ReturnType<typeof serve>; port: number }>((resolve, reject) => {
    const server = serve({ fetch: gateway.app.fetch, port: options.port, hostname: options.host }, (info) => resolve({ server, port: info.port }));
    server.once("error", reject);
  });

  const recordAll = async (): Promise<void> => {
    const closed = new Promise<void>((resolve) => server.close(() => resolve()));
    // A caller's kept-alive connection would hold the close open long after its last answer.
    const idle = setInterval(() => "closeIdleConnections" in server && server.closeIdleConnections(), 50);
    await gateway.queue.drain();
    await closed;
    clearInterval(idle);
    // What was being served when the stop came is queued by now.
    await gateway.queue.drain();
  };

  let stopped: Promise<void> | undefined;
  const stop = async (): Promise<void> => {
    log.info("stopping", { queued: gateway.queue.size() });
    gateway.queue.stop();
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([recordAll(), new Promise((resolve) => (timer = setTimeout(resolve, STOP_WAIT_MS)))]);
    clearTimeout(timer);
    if (gateway.queue.size() > 0) log.error("stopped_with_queue", { queued: gateway.queue.size() });
    await journal.settled();
    await ledger.close();
  };
  return { port, stop: () => (stopped ??= stop()) };
}
