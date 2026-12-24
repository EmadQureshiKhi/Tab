/**
 * A real gateway process for `kill.test.mjs`: the real wiring, journal, ledger
 * and HTTP server, started and stopped by the same code as `main.ts`. Only the
 * chain and the services' work stay with the parent test, over Node's IPC
 * channel, so both outlive this process when the test kills it.
 */

import { stderrLogger } from "../../dist/log.js";
import { assembleGateway } from "../../dist/assemble.js";
import { openDeliveryJournal } from "../../dist/journal.js";
import { openPrepayLedger } from "../../dist/ledger.js";
import { runGateway } from "../../dist/run.js";

const waiting = new Map();
let calls = 0;
let start;
const started = new Promise((resolve) => (start = resolve));
process.on("message", (message) => {
  if (message.type === "start") start(message);
  if (message.type === "hash") waiting.get(message.id)?.onHash?.(message.hash);
  if (message.type === "answer") {
    waiting.get(message.id)?.resolve(message.value);
    waiting.delete(message.id);
  }
});
// A parent that is gone takes its gateways with it.
process.on("disconnect", () => process.exit(0));

/** Asks the parent, which holds the chain and the services. */
const ask = (method, args, onHash) =>
  new Promise((resolve) => {
    const id = ++calls;
    waiting.set(id, { resolve, onHash });
    process.send({ type: "ask", id, method, args });
  });

const { network, book, registry, operator, services, dataDir, flushIntervalMs, flushMaxItems } = await started;
const chain = {
  config: { network },
  comet: { status: async () => ({ syncInfo: { latestBlockTime: new Date(await ask("blockTimeMs", [])) } }) },
  ...Object.fromEntries(["smartQuery", "rawQuery", "getTx", "searchTxs", "getAccount"].map((method) => [method, (...args) => ask(method, args)])),
};
const signing = { address: operator, executeContract: (contract, msg, funds, options) => ask("executeContract", [contract, msg, funds], options?.onHash) };

const ledger = await openPrepayLedger(dataDir);
const journal = await openDeliveryJournal(dataDir, { onError: (stage, error) => stderrLogger.error("journal_failed", { stage, message: error.message }) });
const gateway = assembleGateway({
  network,
  denom: "umec",
  services,
  publicUrl: "http://gateway.test",
  tabBook: book,
  tabRegistry: registry,
  chain,
  signing,
  ledger,
  journal,
  flushIntervalMs,
  flushMaxItems,
  log: stderrLogger,
  deliver: async (service, tool, body) => {
    const answer = await ask("deliver", [service.serviceId, tool, body]);
    return new Response(answer.body, { status: answer.status, headers: { "content-type": "application/json" } });
  },
});
await gateway.clock.refresh();
const running = await runGateway({ gateway, journal, ledger, host: "127.0.0.1", port: 0, log: stderrLogger });
process.on("SIGTERM", () => void running.stop().then(() => process.exit(0)));
process.send({ type: "listening", port: running.port });
