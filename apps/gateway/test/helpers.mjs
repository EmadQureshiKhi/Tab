/**
 * A whole gateway over `@tabai/chain/testing`'s stand-in for the contracts:
 * real keys, real claim signatures, the real wiring (`assembleGateway`), a
 * stub for the services' work, and a ledger in a temporary directory. No test
 * listens on a port or touches a network.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";

import { MeKey, TabBook } from "@tabai/chain";
import { FakeMeChain } from "@tabai/chain/testing";
import { createMeClaimSigner, createMePrepayPayer, prepayProofHeaders, registryClaimTerms, timeNonces } from "@trytabai/sdk";

import { assembleGateway } from "../dist/assemble.js";
import { openDeliveryJournal } from "../dist/journal.js";
import { openPrepayLedger } from "../dist/ledger.js";
import { memoryLogger } from "../dist/log.js";

export const MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
export const DID = "1000000000001";

export const value = (result) => {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
};

export const SERVICES = [
  { serviceId: "tab.demo.a", name: "Quote", description: "", upstream: "http://127.0.0.1:44011", tools: [{ tool: "quote.generate", unitPrice: 1_000_000n, description: "" }] },
  { serviceId: "tab.demo.b", name: "Text statistics", description: "", upstream: "http://127.0.0.1:44012", tools: [{ tool: "text.stats", unitPrice: 500_000n, description: "" }] },
];

/** Tab's four paid services, as the services file lists them (one tool each is enough here). */
export const DEMO_SERVICES = [
  { serviceId: "tab.explain", name: "Transaction explainer", description: "", upstream: "http://127.0.0.1:44011", tools: [{ tool: "explain.msgs", unitPrice: 1_000_000n, description: "" }] },
  { serviceId: "tab.watch", name: "Transaction and bridge watcher", description: "", upstream: "http://127.0.0.1:44012", tools: [{ tool: "watch.address", unitPrice: 500_000n, description: "" }] },
  { serviceId: "tab.demo.c", name: "ME ID check", description: "", upstream: "http://127.0.0.1:44013", tools: [{ tool: "meid.lookup", unitPrice: 2_000_000n, description: "" }] },
  { serviceId: "tab.grants", name: "Authorisation reviewer", description: "", upstream: "http://127.0.0.1:44015", tools: [{ tool: "grants.review", unitPrice: 1_000_000n, description: "" }] },
];

/** How many journals this file's worlds opened, so each has its own file as each process does. */
let journals = 0;

/** Ledgers opened by this file's worlds, closed when its tests are done. */
const openLedgers = [];
after(async () => {
  for (const ledger of openLedgers) await ledger.close().catch(() => undefined);
});

export const tempDir = () => mkdtempSync(join(tmpdir(), "tab-gateway-test-"));

/** Builds the chain, the people and a gateway. `limit` is the person's credit limit in umec. */
export async function world({ limit = 10_000_000n, dataDir = tempDir(), deliver, flushMaxItems = 20, chain: given, services = SERVICES, wrapSigning = (signing) => signing, feeBudget, clientLimiter, agentLimiter, trustProxy, bookVersion, time, journalFiles } = {}) {
  const chain = given ?? new FakeMeChain({ ...(bookVersion === undefined ? {} : { bookVersion }), ...(time === undefined ? {} : { time }) });
  const key = async (index) => value(await MeKey.fromMnemonic(MNEMONIC, { index }));
  const operator = await key(1);
  const owner = await key(2);
  const agentKey = await key(3);
  const stranger = await key(4);
  let agent = agentKey.address;
  if (given === undefined) {
    chain.fund(operator.address, "umec", 100_000_000n);
    chain.fund(agentKey.address, "umec", 50_000_000n);
    chain.setMeId(owner.address, { did: DID, active: true, kycLevel: 2, regionId: "me_earth" });
    for (const service of services) {
      chain.registerService({
        serviceId: service.serviceId,
        owner: owner.address,
        ownerDid: DID,
        operator: operator.address,
        collections: { umec: owner.address },
        prices: service.tools.map((tool) => ({ tool: tool.tool, denom: "umec", unitPrice: tool.unitPrice })),
      });
    }
    chain.registerOwner({ did: DID, main: owner.address });
    agent = chain.addAgent({ did: DID, pubkey: agentKey.pubkey, caps: { umec: 100_000_000n } });
    for (const service of services) chain.authorise(agent, service.serviceId, "umec", 100_000_000n);
    chain.setLimit(DID, "umec", limit);
  }

  const clock = { ms: chain.time * 1000 };
  const log = memoryLogger();
  const calls = [];
  const ledger = await openPrepayLedger(dataDir, () => clock.ms);
  openLedgers.push(ledger);
  journals += 1;
  const journal = await openDeliveryJournal(dataDir, { id: `test-${journals}`, now: () => clock.ms, ...(journalFiles === undefined ? {} : { files: journalFiles }) });
  const gateway = assembleGateway({
    network: chain.config.network,
    denom: "umec",
    services,
    publicUrl: "http://gateway.test",
    tabBook: chain.book,
    tabRegistry: chain.registry,
    chain,
    signing: wrapSigning(chain.signer(operator.address)),
    ...(feeBudget === undefined ? {} : { feeBudget }),
    ...(clientLimiter === undefined ? {} : { clientLimiter }),
    ...(agentLimiter === undefined ? {} : { agentLimiter }),
    ...(trustProxy === undefined ? {} : { trustProxy }),
    ledger,
    journal,
    flushIntervalMs: 10_000,
    flushMaxItems,
    log,
    localNowMs: () => clock.ms,
    sleep: async () => {},
    deliver:
      deliver ??
      (async (service, tool, body) => {
        calls.push({ service: service.serviceId, tool, body });
        return new Response(JSON.stringify({ ok: true, tool, echo: body.length }), { status: 200, headers: { "content-type": "application/json" } });
      }),
  });
  value(await gateway.clock.refresh());

  /** Moves the chain and the local clock together. */
  const advance = async (seconds) => {
    chain.advance(seconds);
    clock.ms += seconds * 1000;
    value(await gateway.clock.refresh());
  };

  const signerFor = (signingKey, options = {}) =>
    createMeClaimSigner({
      key: signingKey,
      chainId: chain.config.network.chainId,
      book: chain.book,
      terms: registryClaimTerms({ chain, registry: chain.registry, defaultDenom: "umec", ttlMs: 0 }),
      nonces: timeNonces({ now: () => clock.ms }),
      now: () => clock.ms,
      ...options,
    });
  const signer = signerFor(agentKey);

  /** Signed headers for one call. */
  const signed = async (serviceId = "tab.demo.a", tool = "quote.generate", sign = signer, as = agent) => ({
    "Tab-Agent": as,
    ...value(await sign({ agent: as, serviceId, tool, units: 1, method: "POST", url: `http://gateway.test/${serviceId}/meter/${tool}` })),
  });

  const call = (serviceId, tool, headers, body = { topic: "credit" }) =>
    gateway.app.request(`http://gateway.test/${serviceId}/meter/${tool}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
    });

  /** Pays an offer as the agent and returns the proof headers. */
  const pay = async (offer) => {
    const payer = createMePrepayPayer({ signing: chain.signer(agentKey.address), book: new TabBook(chain, chain.book), maxAmount: { umec: 10_000_000n } });
    const proof = value(await payer(offer));
    return value(prepayProofHeaders(proof));
  };

  return { chain, operator, owner, agentKey, stranger, agent, gateway, clock, advance, log, calls, ledger, journal, dataDir, signer, signerFor, signed, call, pay };
}
