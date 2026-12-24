/**
 * The gateway end to end over the contracts' stand-in: a signed call served on
 * credit and recorded in a batch, every refusal before serving (forged,
 * replayed, stale, future, unauthorised, capped, frozen, delinquent), the
 * revocation and price change that land between serve and flush, a failed
 * flush, the 402 with its prepay offer, and the prepaid retry with its
 * single-use ref.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import * as nodeFiles from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";

import { serve } from "@hono/node-server";

import { parseChargeHeaders, readPaymentRequired, X402_HEADER } from "@trytabai/sdk";

import { DailyFeeBudget } from "@tabai/chain";

import { createMinuteLimiter } from "../dist/limiter.js";
import { DID, value, world } from "./helpers.mjs";

const codeOf = async (response) => (await response.clone().json()).error?.code;

test("a signed call is served on credit, carries the charge block, and lands on the tab at the flush", async () => {
  const w = await world();
  const response = await w.call("tab.demo.a", "quote.generate", await w.signed());
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { ok: true, tool: "quote.generate", echo: 18 });
  const block = value(parseChargeHeaders(response.headers));
  assert.equal(block.amount, 1_000_000n);
  assert.equal(block.openAmount, 1_000_000n);
  assert.equal(block.headroom, 9_000_000n);
  assert.equal(w.gateway.queue.size(), 1);
  assert.equal(w.chain.tabs.size, 0, "nothing is on chain before the flush");

  const second = await w.call("tab.demo.b", "text.stats", await w.signed("tab.demo.b", "text.stats"));
  assert.equal(value(parseChargeHeaders(second.headers)).headroom, 8_500_000n, "the pending queue counts against headroom across services");

  const flushed = value(await w.gateway.queue.flush());
  assert.equal(flushed.recorded.length, 2);
  assert.equal(w.gateway.queue.size(), 0);
  const tab = value(await w.gateway.reads.book.tab(DID, "tab.demo.a", "umec"));
  assert.equal(tab.open, "1000000");
  assert.equal(w.chain.executed.filter((entry) => entry.ok).length, 1, "both deliveries went out in one record_deliveries");
  assert.ok(w.log.lines.some((line) => line.event === "recorded"));
});

test("a forged claim is refused before anything is served", async () => {
  const w = await world();
  const forger = w.signerFor(w.stranger, { agent: w.agent });
  const headers = await w.signed("tab.demo.a", "quote.generate", forger);
  delete headers["Tab-Claim-Delegate"];
  const response = await w.call("tab.demo.a", "quote.generate", headers);
  assert.equal(response.status, 403);
  assert.equal(await codeOf(response), "CLAIM_SIGNATURE_INVALID");
  assert.equal(w.calls.length, 0);
  assert.equal(w.gateway.queue.size(), 0);

  const unsigned = await w.call("tab.demo.a", "quote.generate", { "Tab-Agent": w.agent });
  assert.equal(await codeOf(unsigned), "METERING_CLAIM_MISSING");
  const named = await w.call("tab.demo.a", "quote.generate", { ...(await w.signed()), "Tab-Claim-Delegate": Buffer.from(w.stranger.pubkey).toString("base64") });
  assert.equal(await codeOf(named), "DELEGATE_UNKNOWN_OR_EXPIRED");
});

test("a replayed nonce is refused before serving, including one the book already recorded", async () => {
  const w = await world();
  const headers = await w.signed();
  assert.equal((await w.call("tab.demo.a", "quote.generate", headers)).status, 200);
  const replay = await w.call("tab.demo.a", "quote.generate", headers);
  assert.equal(replay.status, 403);
  assert.equal(await codeOf(replay), "NONCE_NOT_INCREASING");
  assert.equal(w.calls.length, 1);

  // A fresh gateway seeds from the book's last nonce.
  value(await w.gateway.queue.flush());
  const fresh = await world({ chain: w.chain });
  const again = await fresh.call("tab.demo.a", "quote.generate", headers);
  assert.equal(await codeOf(again), "NONCE_NOT_INCREASING");
});

test("the claim window follows the chain's clock: stale and future claims are refused", async () => {
  const w = await world();
  // The agent's clock runs two minutes ahead of the chain's.
  const fast = w.signerFor(w.agentKey, { now: () => w.clock.ms + 120_000 });
  const ahead = await w.call("tab.demo.a", "quote.generate", await w.signed("tab.demo.a", "quote.generate", fast));
  assert.equal(await codeOf(ahead), "CLAIM_FROM_FUTURE");

  const stale = w.signerFor(w.agentKey, { now: () => w.clock.ms - 280_000 });
  const old = await w.call("tab.demo.a", "quote.generate", await w.signed("tab.demo.a", "quote.generate", stale));
  assert.equal(await codeOf(old), "CLAIM_STALE", "a claim that would land older than 300 s is refused at the door");

  const slightlyAhead = w.signerFor(w.agentKey, { now: () => w.clock.ms + 55_000 });
  assert.equal((await w.call("tab.demo.a", "quote.generate", await w.signed("tab.demo.a", "quote.generate", slightlyAhead))).status, 200);
  value(await w.gateway.queue.flush());
  assert.equal(w.gateway.unrecorded.length, 0, "the book took the claim the gateway accepted");
});

test("a claim that waited too long in the queue is dropped and reported, not sent", async () => {
  const w = await world();
  w.chain.failNextExecute = { category: "UPSTREAM", code: "READ_FAILED", message: "node down", retryable: true };
  assert.equal((await w.call("tab.demo.a", "quote.generate", await w.signed())).status, 200);
  assert.equal((await w.gateway.queue.flush()).ok, false);
  await w.advance(400);
  const after = value(await w.gateway.queue.flush());
  assert.equal(after, undefined);
  assert.deepEqual(w.gateway.unrecorded.map((entry) => entry.reason), ["CLAIM_EXPIRED_IN_QUEUE"]);
});

test("an agent revoked between serve and flush: the item is refused, logged, and the agent is stopped at the door", async () => {
  const w = await world();
  assert.equal((await w.call("tab.demo.a", "quote.generate", await w.signed())).status, 200);
  w.chain.revokeAgent(w.agent);
  const batch = value(await w.gateway.queue.flush());
  assert.deepEqual(batch.rejected.map((r) => r.reason), ["agent_revoked"]);
  const logged = w.log.lines.find((line) => line.event === "delivery_unrecorded");
  assert.equal(logged.fields.reason, "agent_revoked");
  assert.equal(logged.fields.denied, "agent");
  const next = await w.call("tab.demo.a", "quote.generate", await w.signed());
  assert.equal(next.status, 403);
  assert.equal(await codeOf(next), "AGENT_REVOKED");
});

test("a price change between serve and flush is refused by the book, and the next claim must sign the new price", async () => {
  const w = await world();
  assert.equal((await w.call("tab.demo.a", "quote.generate", await w.signed())).status, 200);
  w.chain.setPrice("tab.demo.a", "quote.generate", "umec", 1_500_000n);
  const batch = value(await w.gateway.queue.flush());
  assert.deepEqual(batch.rejected.map((r) => r.reason), ["price_changed_mid_call"]);

  // An agent still holding the old price signs it; the gateway now reads the new one.
  const oldTerms = w.signerFor(w.agentKey, { terms: { terms: async () => ({ ok: true, value: { denom: "umec", unitPrice: 1_000_000n } }) } });
  const stalePrice = await w.call("tab.demo.a", "quote.generate", await w.signed("tab.demo.a", "quote.generate", oldTerms));
  assert.equal(stalePrice.status, 403);
  const body = await stalePrice.json();
  assert.equal(body.error.code, "CLAIM_SIGNATURE_INVALID");
  assert.equal(body.error.details.unitPrice, "1500000");
  const fresh = await w.call("tab.demo.a", "quote.generate", await w.signed());
  assert.equal(fresh.status, 200);
  assert.equal(value(parseChargeHeaders(fresh.headers)).amount, 1_500_000n);
});

test("a failed flush keeps the batch and sends it again, smaller", async () => {
  const w = await world({ flushMaxItems: 5 });
  for (let i = 0; i < 4; i += 1) assert.equal((await w.call("tab.demo.a", "quote.generate", await w.signed())).status, 200);
  w.chain.failNextExecute = { category: "UPSTREAM", code: "READ_FAILED", message: "node down", retryable: true };
  const failed = await w.gateway.queue.flush();
  assert.equal(failed.ok, false);
  assert.equal(w.gateway.queue.size(), 4, "kept");
  const retried = value(await w.gateway.queue.flush());
  assert.equal(retried.recorded.length, 2, "half the batch after a failure");
  value(await w.gateway.queue.drain());
  assert.equal(w.gateway.queue.size(), 0);
  assert.equal(value(await w.gateway.reads.book.tab(DID, "tab.demo.a", "umec")).last_seq, 4);
});

test("a service handed to another operator with a call queued does not cost the other services their billing", async () => {
  const w = await world();
  assert.equal((await w.call("tab.demo.a", "quote.generate", await w.signed())).status, 200);
  for (let i = 0; i < 3; i += 1) assert.equal((await w.call("tab.demo.b", "text.stats", await w.signed("tab.demo.b", "text.stats"))).status, 200);
  w.chain.setOperator("tab.demo.a", w.stranger.address);
  assert.equal((await w.gateway.queue.flush()).ok, true);
  assert.equal(value(await w.gateway.reads.book.tab(DID, "tab.demo.b", "umec")).last_seq, 3);
  assert.equal(w.gateway.queue.size(), 1);
  assert.equal((await w.call("tab.demo.b", "text.stats", await w.signed("tab.demo.b", "text.stats"))).status, 200, "and the gateway goes on");
  value(await w.gateway.queue.drain());
  assert.equal(value(await w.gateway.reads.book.tab(DID, "tab.demo.b", "umec")).last_seq, 4);
});

test("no headroom is a 402 with the six charge headers and a prepay offer to tab-book", async () => {
  const w = await world({ limit: 1_500_000n });
  assert.equal((await w.call("tab.demo.a", "quote.generate", await w.signed())).status, 200);
  const refused = await w.call("tab.demo.a", "quote.generate", await w.signed());
  assert.equal(refused.status, 402);
  const block = value(parseChargeHeaders(refused.headers));
  assert.equal(block.amount, 1_000_000n);
  assert.equal(block.headroom, 500_000n, "headroom minus the gateway's own pending queue");
  assert.equal(block.openAmount, 1_000_000n);
  const offer = value(readPaymentRequired(refused.headers)).accepts[0];
  assert.equal(offer.network, "cosmos:mechain_400-1");
  assert.equal(offer.asset, "umec");
  assert.equal(offer.amount, "1000000");
  assert.equal(offer.payTo, w.chain.book);
  assert.equal(offer.extra.service_id, "tab.demo.a");
  assert.match(offer.extra.ref, /^x402:[0-9a-f]{32}$/);
  const body = await refused.json();
  assert.equal(body.requiredBaseUnits, "1000000");
  assert.equal(w.calls.length, 1, "the refused call did no work");
});

test("a batch already in a block but not yet confirmed is not counted twice against headroom", async () => {
  // The operator's record_deliveries lands on chain, then its confirmation is held back.
  let release;
  const held = new Promise((resolve) => (release = resolve));
  let landed = false;
  const wrapSigning = (signing) =>
    new Proxy(signing, {
      get(target, name) {
        const original = Reflect.get(target, name, target);
        if (name !== "executeContract") return typeof original === "function" ? original.bind(target) : original;
        return async (...args) => {
          const outcome = await original.apply(target, args);
          landed = true;
          await held;
          return outcome;
        };
      },
    });
  const w = await world({ limit: 2_000_000n, wrapSigning });
  assert.equal((await w.call("tab.demo.a", "quote.generate", await w.signed())).status, 200);
  const flushing = w.gateway.queue.flush();
  while (!landed) await new Promise((resolve) => setImmediate(resolve));
  assert.equal(w.gateway.queue.size(), 1, "the first call is still queued while its batch awaits confirmation");

  const second = await w.call("tab.demo.a", "quote.generate", await w.signed());
  assert.equal(second.status, 200, "the chain already counts the first call; the queue must not count it again");
  assert.equal(value(parseChargeHeaders(second.headers)).headroom, 0n);

  release();
  value(await flushing);
  const third = await w.call("tab.demo.a", "quote.generate", await w.signed());
  assert.equal(third.status, 402, "with both calls counted the limit is used up");
});

test("concurrent calls cannot oversell headroom", async () => {
  const w = await world({ limit: 1_200_000n });
  const headers = await Promise.all([w.signed(), w.signed(), w.signed()]);
  const responses = await Promise.all(headers.map((h) => w.call("tab.demo.a", "quote.generate", h)));
  assert.deepEqual(responses.map((r) => r.status).sort(), [200, 402, 402]);
});

test("a prepaid retry is verified on chain, served once without touching the tab, and its ref never works again", async () => {
  const w = await world({ limit: 0n });
  const refused = await w.call("tab.demo.a", "quote.generate", await w.signed());
  assert.equal(refused.status, 402);
  const offer = value(readPaymentRequired(refused.headers)).accepts[0];
  const proof = await w.pay(offer);

  // The proof is public once the payment is in a block: alone, or with someone else's signature, it buys nothing.
  assert.equal(await codeOf(await w.call("tab.demo.a", "quote.generate", proof)), "PREPAY_CLAIM_REQUIRED");
  const thief = { ...(await w.signed("tab.demo.a", "quote.generate", w.signerFor(w.stranger, { agent: w.agent }))), ...proof };
  delete thief["Tab-Claim-Delegate"];
  assert.equal(await codeOf(await w.call("tab.demo.a", "quote.generate", thief)), "CLAIM_SIGNATURE_INVALID");
  const posing = { ...(await w.signed("tab.demo.a", "quote.generate", w.signerFor(w.stranger), w.stranger.address)), ...proof };
  assert.equal(await codeOf(await w.call("tab.demo.a", "quote.generate", posing)), "PREPAY_NOT_YOURS");
  assert.equal(w.calls.length, 0);

  const paid = await w.call("tab.demo.a", "quote.generate", { ...(await w.signed()), ...proof });
  assert.equal(paid.status, 200);
  assert.ok(paid.headers.get(X402_HEADER.paymentResponse));
  assert.equal(w.gateway.queue.size(), 0, "a prepaid call lands on no tab");
  assert.equal(w.ledger.state(offer.extra.ref), "served");

  const reused = await w.call("tab.demo.a", "quote.generate", { ...(await w.signed()), ...proof });
  assert.equal(reused.status, 409);
  assert.equal(await codeOf(reused), "PREPAY_REF_SPENT");

  // The ledger is durable: a gateway restarted on the same data directory refuses it too.
  await w.ledger.close();
  const restarted = await world({ chain: w.chain, dataDir: w.dataDir });
  const afterRestart = await restarted.call("tab.demo.a", "quote.generate", { ...(await restarted.signed()), ...proof });
  assert.equal(await codeOf(afterRestart), "PREPAY_REF_SPENT");
  assert.equal(w.calls.length + restarted.calls.length, 1);
});

test("a paid ref survives a failed delivery and a restart, and is served on the repeat", async () => {
  let up = false;
  const deliver = async () => (up ? new Response("{\"ok\":true}", { status: 200 }) : new Response("{\"ok\":false}", { status: 503 }));
  const w = await world({ limit: 0n, deliver });
  const offer = value(readPaymentRequired((await w.call("tab.demo.a", "quote.generate", await w.signed())).headers)).accepts[0];
  await w.ledger.close();
  // The agent pays after the gateway restarted: the offer was written down.
  const restarted = await world({ chain: w.chain, dataDir: w.dataDir, deliver });
  const proof = await restarted.pay(offer);
  assert.equal((await restarted.call("tab.demo.a", "quote.generate", { ...(await restarted.signed()), ...proof })).status, 503);
  assert.equal(restarted.ledger.state(offer.extra.ref), "paid");
  up = true;
  assert.equal((await restarted.call("tab.demo.a", "quote.generate", { ...(await restarted.signed()), ...proof })).status, 200);
});

test("a proof for a ref the gateway never offered, or for another call, is refused", async () => {
  const w = await world({ limit: 0n });
  const offer = value(readPaymentRequired((await w.call("tab.demo.a", "quote.generate", await w.signed())).headers)).accepts[0];
  const proof = await w.pay(offer);
  const elsewhere = await w.call("tab.demo.b", "text.stats", proof);
  assert.equal(await codeOf(elsewhere), "PREPAY_REF_MISMATCH");
  const invented = await w.pay({ ...offer, extra: { ...offer.extra, ref: "x402:00000000000000000000000000000000" } });
  assert.equal(await codeOf(await w.call("tab.demo.a", "quote.generate", invented)), "PREPAY_REF_UNKNOWN");
});

test("authorisation, cap, freeze and delinquency are checked live before serving", async () => {
  const w = await world();
  w.chain.auths.delete(`${w.agent} tab.demo.a umec`);
  assert.equal(await codeOf(await w.call("tab.demo.a", "quote.generate", await w.signed())), "AUTHORISATION_MISSING");
  w.chain.authorise(w.agent, "tab.demo.a", "umec", 1_500_000n);
  assert.equal((await w.call("tab.demo.a", "quote.generate", await w.signed())).status, 200);
  assert.equal(await codeOf(await w.call("tab.demo.a", "quote.generate", await w.signed())), "AUTHORISATION_EXCEEDED", "the pending queue counts against the authorisation");
  w.chain.agents.get(w.agent).caps.get("umec").max = 1_200_000n;
  assert.equal(await codeOf(await w.call("tab.demo.b", "text.stats", await w.signed("tab.demo.b", "text.stats"))), "CAP_EXCEEDED");
  w.chain.agents.get(w.agent).caps.get("umec").max = 100_000_000n;
  w.chain.freeze(DID);
  assert.equal(await codeOf(await w.call("tab.demo.b", "text.stats", await w.signed("tab.demo.b", "text.stats"))), "OWNER_FROZEN");
  w.chain.freeze(DID, false);
  value(await w.gateway.queue.flush());
  w.chain.markDelinquent(DID, "tab.demo.a", "umec");
  const delinquent = await w.call("tab.demo.b", "text.stats", await w.signed("tab.demo.b", "text.stats"));
  assert.equal(delinquent.status, 409);
  assert.equal(await codeOf(delinquent), "DELINQUENT");
});

test("a service that failed is not charged, and an unregistered or unpriced tool is refused by name", async () => {
  const w = await world({ deliver: async () => new Response("{\"ok\":false}", { status: 500 }) });
  const failed = await w.call("tab.demo.a", "quote.generate", await w.signed());
  assert.equal(failed.status, 500);
  assert.equal(w.gateway.queue.size(), 0);
  assert.equal(w.gateway.queue.pending(() => true), 0n, "the reservation was released");

  w.chain.setPrice("tab.demo.b", "text.stats", "umec", undefined);
  const fixedTerms = w.signerFor(w.agentKey, { terms: { terms: async () => ({ ok: true, value: { denom: "umec", unitPrice: 500_000n } }) } });
  const unpriced = await w.call("tab.demo.b", "text.stats", await w.signed("tab.demo.b", "text.stats", fixedTerms));
  assert.equal(unpriced.status, 503);
  assert.equal(await codeOf(unpriced), "SERVICE_NOT_REGISTERED");
  assert.equal(await codeOf(await w.call("tab.demo.a", "other", await w.signed())), "TOOL_NOT_PRICED");
  assert.equal(await codeOf(await w.call("tab.demo.x", "quote.generate", await w.signed())), "SERVICE_UNKNOWN");
});

test("the directory, health and status routes answer without a signature", async () => {
  const w = await world();
  const directory = await (await w.gateway.app.request("http://gateway.test/services")).json();
  assert.equal(directory.network, "mechain_400-1");
  assert.deepEqual(
    directory.services.map((s) => [s.serviceId, s.endpoint, s.tools[0].registryPriceBaseUnits]),
    [
      ["tab.demo.a", "http://gateway.test/tab.demo.a", "1000000"],
      ["tab.demo.b", "http://gateway.test/tab.demo.b", "500000"],
    ],
  );
  assert.equal((await w.gateway.app.request("http://gateway.test/healthz")).status, 200);
  assert.deepEqual(await (await w.gateway.app.request("http://gateway.test/health")).json(), await (await w.gateway.app.request("http://gateway.test/healthz")).json());
  assert.equal((await w.gateway.app.request("http://gateway.test/tab.demo.a/healthz")).status, 200);
  assert.deepEqual(await (await w.gateway.app.request("http://gateway.test/tab.demo.a/health")).json(), await (await w.gateway.app.request("http://gateway.test/tab.demo.a/healthz")).json());
  const status = await (await w.gateway.app.request("http://gateway.test/status")).json();
  assert.equal(status.operator, w.operator.address);
  assert.equal((await w.gateway.app.request("http://gateway.test/nowhere")).status, 404);
});

test("the log never carries a claim signature or a request body", async () => {
  const w = await world();
  const headers = await w.signed();
  await w.call("tab.demo.a", "quote.generate", headers, { topic: "secret-topic-text" });
  value(await w.gateway.queue.flush());
  const logged = JSON.stringify(w.log.lines);
  assert.ok(!logged.includes(headers["Tab-Claim-Signature"]));
  assert.ok(!logged.includes("secret-topic-text"));
});

test("overlapping calls are recorded in nonce order, and a batch waits for an earlier call still being served", async () => {
  let releaseFirst;
  const firstDone = new Promise((resolve) => (releaseFirst = resolve));
  let calls = 0;
  const w = await world({
    deliver: async () => {
      calls += 1;
      if (calls === 1) await firstDone;
      return new Response("{\"ok\":true}", { status: 200 });
    },
  });
  const earlier = await w.signed();
  const later = await w.signed();
  assert.ok(BigInt(later["Tab-Claim-Nonce"]) > BigInt(earlier["Tab-Claim-Nonce"]));
  const slow = w.call("tab.demo.a", "quote.generate", earlier);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal((await w.call("tab.demo.a", "quote.generate", later)).status, 200, "the later call finished first");
  assert.equal(value(await w.gateway.queue.flush()), undefined, "it waits behind the earlier call still in flight");
  releaseFirst();
  assert.equal((await slow).status, 200);
  const batch = value(await w.gateway.queue.flush());
  assert.equal(batch.rejected.length, 0, JSON.stringify(batch.rejected));
  assert.equal(batch.recorded.length, 2);
});

test("with no new block for minutes, ME Network is paused and nothing is served on credit", async () => {
  const w = await world();
  w.clock.ms += 600_000;
  value(await w.gateway.clock.refresh());
  const paused = await w.call("tab.demo.a", "quote.generate", await w.signed());
  assert.equal(paused.status, 503);
  assert.equal(await codeOf(paused), "CHAIN_PAUSED");
  assert.equal(w.calls.length, 0);
});

test("a service the registry marks paused is refused up front, and serves again once it resumes", async () => {
  const w = await world();
  w.chain.services.get("tab.demo.a").paused = true;
  w.gateway.reads.invalidatePrices("tab.demo.a");
  const paused = await w.call("tab.demo.a", "quote.generate", await w.signed());
  assert.equal(paused.status, 503);
  assert.equal(await codeOf(paused), "SERVICE_PAUSED");
  assert.equal(w.calls.length, 0);
  w.chain.services.get("tab.demo.a").paused = false;
  w.gateway.reads.invalidatePrices("tab.demo.a");
  assert.equal((await w.call("tab.demo.a", "quote.generate", await w.signed())).status, 200);
});

test("with today's fee budget spent, metered calls are refused before anything is served, and the status route shows the budget", async () => {
  let room = true;
  const feeBudget = {
    hasRoomFor: (reserve) => room && reserve > 0n,
    status: () => ({ address: "me1op", denom: "umec", day: "2026-12-08", limit: "1000000", spent: room ? "0" : "990000", remaining: room ? "1000000" : "10000", largestFee: null, refused: null }),
  };
  const w = await world({ feeBudget });
  assert.equal((await w.call("tab.demo.a", "quote.generate", await w.signed())).status, 200);
  room = false;
  const refused = await w.call("tab.demo.a", "quote.generate", await w.signed());
  assert.equal(refused.status, 503);
  assert.equal(await codeOf(refused), "FEE_BUDGET_EXHAUSTED");
  assert.match((await refused.json()).error.message, /nothing was charged/);
  assert.equal(w.calls.length, 1, "the refused call never reached the service");
  assert.equal(w.gateway.queue.size(), 1, "and nothing was queued for it");
  const status = await (await w.gateway.app.request("http://gateway.test/status")).json();
  assert.equal(status.feeBudget.limit, "1000000");
  assert.equal(status.feeBudget.remaining, "10000");
});

test("a flush the fee budget refuses keeps its batch, like any failed flush, until its claims expire", async () => {
  const w = await world({ flushMaxItems: 5 });
  for (let i = 0; i < 2; i += 1) assert.equal((await w.call("tab.demo.a", "quote.generate", await w.signed())).status, 200);
  w.chain.failNextExecute = { category: "UNAVAILABLE", code: "FEE_BUDGET_EXHAUSTED", message: "the daily budget is spent", retryable: true };
  const failed = await w.gateway.queue.flush();
  assert.equal(failed.ok, false);
  assert.equal(failed.error.code, "FEE_BUDGET_EXHAUSTED");
  assert.equal(w.gateway.queue.size(), 2, "kept");
  assert.ok(w.log.lines.some((line) => line.event === "flush_failed" && line.fields.code === "FEE_BUDGET_EXHAUSTED"));
});

test("a gateway that has not read today's fees yet, or failed to, takes no call on credit; once read with room, it does", async () => {
  let fail = true;
  const now = Date.UTC(2026, 11, 15, 12);
  const source = {
    feeAt: async () =>
      fail ? { ok: false, error: { category: "UPSTREAM", code: "READ_FAILED", message: "node down", retryable: true } } : { ok: true, value: { sequence: 0, height: 1, time: now / 1000 - 60, amount: 10_000n } },
  };
  const feeBudget = new DailyFeeBudget({ address: "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m", limit: 1_000_000n, denom: "umec", source, now: () => now });
  const w = await world({ feeBudget });
  const cold = await w.call("tab.demo.a", "quote.generate", await w.signed());
  assert.equal(cold.status, 503);
  assert.equal(await codeOf(cold), "FEE_BUDGET_EXHAUSTED");
  assert.equal((await feeBudget.refresh(1)).ok, false);
  assert.equal((await w.call("tab.demo.a", "quote.generate", await w.signed())).status, 503, "a failed read keeps it closed");
  fail = false;
  assert.ok((await feeBudget.refresh(1)).ok);
  assert.equal((await w.call("tab.demo.a", "quote.generate", await w.signed())).status, 200);
  assert.equal(w.calls.length, 1);
});

test("a nonce above 2^53 - 1 is refused before serving; one at the bound is served and recorded unchanged", async () => {
  const w = await world();
  const fixed = (nonce) => w.signerFor(w.agentKey, { nonces: { next: async () => ({ ok: true, value: nonce }) } });
  const tooLarge = await w.call("tab.demo.a", "quote.generate", await w.signed("tab.demo.a", "quote.generate", fixed(2n ** 53n)));
  assert.equal(await codeOf(tooLarge), "METERING_CLAIM_MISSING");
  assert.match((await tooLarge.json()).error.message, /2\^53 - 1/);
  assert.equal(w.calls.length, 0, "nothing was served");
  assert.equal(w.gateway.queue.size(), 0);

  const atBound = await w.call("tab.demo.a", "quote.generate", await w.signed("tab.demo.a", "quote.generate", fixed(2n ** 53n - 1n)));
  assert.equal(atBound.status, 200);
  value(await w.gateway.queue.flush());
  assert.equal(w.gateway.unrecorded.length, 0, "the book took the claim as signed");
  assert.equal(value(await w.gateway.reads.book.nonce(w.agent, "tab.demo.a")), 2n ** 53n - 1n, "recorded exactly, not rounded");
});

test("a body that cannot be read charges nothing, reserves nothing, and the same claim serves on the retry", async () => {
  const w = await world();
  const headers = await w.signed();
  const aborted = new ReadableStream({
    pull(controller) {
      controller.error(new Error("the client went away"));
    },
  });
  const response = await w.gateway.app.request("http://gateway.test/tab.demo.a/meter/quote.generate", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: aborted,
    duplex: "half",
  });
  assert.equal(response.status, 400);
  assert.equal(await codeOf(response), "BODY_UNREADABLE");
  assert.equal(w.calls.length, 0);
  assert.equal(w.gateway.queue.pending(() => true), 0n, "no reservation is left behind");
  assert.equal((await w.call("tab.demo.a", "quote.generate", headers)).status, 200, "the nonce was not consumed");
  value(await w.gateway.queue.flush());
  assert.equal(w.gateway.queue.size(), 0, "nothing blocks the pair's flush");
});

test("a service registered under another operator is refused up front, because the book would fail the whole batch", async () => {
  const w = await world();
  w.chain.setOperator("tab.demo.a", w.stranger.address);
  w.gateway.reads.invalidatePrices("tab.demo.a");
  const refused = await w.call("tab.demo.a", "quote.generate", await w.signed());
  assert.equal(refused.status, 503);
  assert.equal(await codeOf(refused), "SERVICE_OPERATOR_MISMATCH");
  assert.equal(w.calls.length, 0);
  assert.equal((await w.call("tab.demo.b", "text.stats", await w.signed("tab.demo.b", "text.stats"))).status, 200, "the other service still serves");
  w.chain.setOperator("tab.demo.a", w.operator.address);
  w.gateway.reads.invalidatePrices("tab.demo.a");
  assert.equal((await w.call("tab.demo.a", "quote.generate", await w.signed())).status, 200);
});

test("a gateway that dies before its flush: the next one bills the served call once, and the claim cannot be served again", async () => {
  const w = await world();
  const headers = await w.signed();
  assert.equal((await w.call("tab.demo.a", "quote.generate", headers)).status, 200);
  // No flush, no clean stop: the process is gone, and another starts on the same directory and chain.
  const next = await world({ chain: w.chain, dataDir: w.dataDir });
  assert.equal(await next.gateway.restore(), 1);
  assert.equal(next.gateway.queue.size(), 1);
  const replay = await next.call("tab.demo.a", "quote.generate", headers);
  assert.equal(await codeOf(replay), "NONCE_NOT_INCREASING");
  const batch = value(await next.gateway.queue.flush());
  assert.equal(batch.recorded.length, 1);
  assert.equal(next.gateway.unrecorded.length, 0);
  await next.journal.settled();

  // Nothing is left for a third start.
  const third = await world({ chain: w.chain, dataDir: w.dataDir });
  assert.equal(await third.gateway.restore(), 0);
  assert.equal(third.gateway.queue.size(), 0);
});

test("a call the old gateway recorded while the new one started is not billed twice", async () => {
  const w = await world();
  assert.equal((await w.call("tab.demo.a", "quote.generate", await w.signed())).status, 200);
  const next = await world({ chain: w.chain, dataDir: w.dataDir });
  // The old process flushes on its way out, after the new one has read its file.
  assert.equal(value(await w.gateway.queue.flush()).recorded.length, 1);
  assert.equal(await next.gateway.restore(), 0);
  assert.equal(next.gateway.queue.size(), 0);
});

test("a restored call whose claim is too old by now is dropped and reported, like any that waited too long", async () => {
  const w = await world();
  assert.equal((await w.call("tab.demo.a", "quote.generate", await w.signed())).status, 200);
  const next = await world({ chain: w.chain, dataDir: w.dataDir });
  await next.advance(400);
  assert.equal(await next.gateway.restore(), 1);
  assert.equal(value(await next.gateway.queue.flush()), undefined);
  assert.deepEqual(next.gateway.unrecorded.map((entry) => entry.reason), ["CLAIM_EXPIRED_IN_QUEUE"]);
});

test("the answer waits until the call is on disk, and calls made meanwhile share the next write", async () => {
  const opened = [];
  let open;
  const files = {
    ...nodeFiles,
    open: async (path, ...rest) => {
      if (path.endsWith(".json")) {
        opened.push(path);
        if (opened.length === 1) await new Promise((resolve) => (open = resolve));
      }
      return nodeFiles.open(path, ...rest);
    },
  };
  const w = await world({ journalFiles: files });
  const answered = [];
  const make = async (name) => {
    const response = await w.call("tab.demo.a", "quote.generate", await w.signed());
    answered.push([name, response.status, readdirSync(w.dataDir).filter((file) => file.startsWith("unbilled-")).length]);
  };
  const first = make("first");
  while (open === undefined) await new Promise((resolve) => setImmediate(resolve));
  const later = [make("second"), make("third")];
  while (w.calls.length < 3) await new Promise((resolve) => setImmediate(resolve));
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.deepEqual(answered, [], "the services are done and nobody has an answer yet");
  assert.equal(w.gateway.queue.size(), 0);
  assert.equal(w.gateway.queue.pending(() => true), 3_000_000n, "they still count against the limit");
  open();
  await Promise.all([first, ...later]);
  assert.deepEqual(answered.map(([name, status]) => [name, status]).sort(), [["first", 200], ["second", 200], ["third", 200]]);
  assert.equal(answered.find(([name]) => name === "first")[2] >= 1, true);
  assert.equal(opened.length, 2, "one write for the first call, one for the two that arrived during it");
  assert.equal(value(await w.gateway.queue.flush()).recorded.length, 3);
  await w.journal.settled();
  assert.deepEqual(readdirSync(w.dataDir).filter((file) => file.startsWith("unbilled-")), []);
});

test("a call that cannot be written down is not answered with its result and not charged, and no more are taken for a few seconds", async () => {
  let full = true;
  const files = {
    ...nodeFiles,
    open: async (path, ...rest) => {
      if (full && path.endsWith(".json")) throw Object.assign(new Error("no space left"), { code: "ENOSPC" });
      return nodeFiles.open(path, ...rest);
    },
  };
  const w = await world({ journalFiles: files });
  const lost = await w.call("tab.demo.a", "quote.generate", await w.signed());
  assert.equal(lost.status, 503);
  assert.equal(await codeOf(lost.clone()), "CALL_NOT_KEPT");
  assert.equal(JSON.stringify(await lost.json()).includes("echo"), false, "the result is not in the answer");
  assert.equal(lost.headers.get("tab-charge-amount"), null);
  assert.equal(w.gateway.queue.pending(() => true), 0n);

  const refused = await w.call("tab.demo.a", "quote.generate", await w.signed());
  assert.equal(await codeOf(refused), "CALLS_NOT_KEPT");
  assert.equal(w.calls.length, 1, "no more work is done that could not be billed");

  full = false;
  await w.advance(15);
  assert.equal((await w.call("tab.demo.a", "quote.generate", await w.signed())).status, 200);
  assert.equal(value(await w.gateway.queue.flush()).recorded.length, 1, "only the call that was answered is billed");
});

test("a call restored while the book cannot be read is still queued, and later calls are still checked against the book's nonce", async () => {
  const w = await world();
  assert.equal((await w.call("tab.demo.a", "quote.generate", await w.signed())).status, 200);
  const next = await world({ chain: w.chain, dataDir: w.dataDir });
  const down = { category: "UPSTREAM", code: "READ_FAILED", message: "node down", retryable: true };
  w.chain.failQueries = down;
  assert.equal(await next.gateway.restore(), 1);
  w.chain.failQueries = undefined;
  // Meanwhile the old process records it, and one more after it that this one never saw.
  const replayed = await w.signed();
  assert.equal((await w.call("tab.demo.a", "quote.generate", replayed)).status, 200);
  assert.equal(value(await w.gateway.queue.flush()).recorded.length, 2);
  assert.equal(await codeOf(await next.call("tab.demo.a", "quote.generate", replayed)), "NONCE_NOT_INCREASING");
  assert.equal(value(await next.gateway.queue.flush()).recorded.length, 0);
  assert.deepEqual(next.gateway.unrecorded, [], "recorded by the old process, so not reported as lost");
});

test("a claim answered with a 402 is used up: sending it again reads nothing more and mints no second offer", async () => {
  const w = await world({ limit: 500_000n });
  const headers = await w.signed();
  const first = await w.call("tab.demo.a", "quote.generate", headers);
  assert.equal(first.status, 402);
  const again = await w.call("tab.demo.a", "quote.generate", headers);
  assert.equal(await codeOf(again), "NONCE_NOT_INCREASING");
  assert.equal(again.headers.get("payment-required"), null);
  assert.equal(readFileSync(join(w.dataDir, "prepay-ledger.jsonl"), "utf8").split("\n").filter((line) => line.includes('"offer"')).length, 1, "one offer on disk");
});

test("when recording keeps failing the gateway stops serving on credit, then lets calls in again to try", async () => {
  const w = await world();
  const down = { category: "UPSTREAM", code: "READ_FAILED", message: "node down", retryable: true };
  assert.equal((await w.call("tab.demo.a", "quote.generate", await w.signed())).status, 200);
  for (let i = 0; i < 3; i += 1) {
    w.chain.failNextExecute = down;
    assert.equal((await w.gateway.queue.flush()).ok, false);
  }
  const stopped = await w.call("tab.demo.a", "quote.generate", await w.signed());
  assert.equal(stopped.status, 503);
  assert.equal(await codeOf(stopped), "RECORDING_FAILING");
  assert.equal(w.calls.length, 1, "nothing was served that could not be billed");
  const status = await (await w.gateway.app.request("http://gateway.test/status")).json();
  assert.equal(status.recording, "failing");

  // A minute on, one call is let in, and a flush that lands opens the gateway again.
  await w.advance(61);
  assert.equal((await w.call("tab.demo.a", "quote.generate", await w.signed())).status, 200);
  value(await w.gateway.queue.drain());
  assert.equal((await w.call("tab.demo.a", "quote.generate", await w.signed())).status, 200);
  assert.equal((await (await w.gateway.app.request("http://gateway.test/status")).json()).recording, "ok");
});

test("too many requests from one address stop before any chain read, and one agent's limit cannot be spent by another", async () => {
  const w = await world({ clientLimiter: createMinuteLimiter(3), agentLimiter: createMinuteLimiter(1), trustProxy: true });
  const post = (headers, from) => w.call("tab.demo.a", "quote.generate", { ...headers, "x-forwarded-for": `203.0.113.9, ${from}` });
  // A forged signature naming the agent never counts against that agent.
  const forged = await w.signed("tab.demo.a", "quote.generate", w.signerFor(w.stranger, { agent: w.agent }));
  delete forged["Tab-Claim-Delegate"];
  assert.equal(await codeOf(await post(forged, "198.51.100.1")), "CLAIM_SIGNATURE_INVALID");
  assert.equal((await post(await w.signed(), "198.51.100.1")).status, 200);
  const second = await post(await w.signed(), "198.51.100.1");
  assert.equal(second.status, 429);
  assert.match((await second.json()).error.message, /this agent sent too many calls/);
  const fourth = await post(await w.signed(), "198.51.100.1");
  assert.equal(fourth.status, 429);
  assert.match((await fourth.json()).error.message, /this address sent too many calls/);
  assert.notEqual((await post({}, "198.51.100.2")).status, 429, "another address is unaffected");
  assert.equal(w.calls.length, 1);
});

test("an address is the connection's, whatever the caller writes, unless a proxy is trusted to have written the last hop", async () => {
  const ask = async (w, forwarded, peer) => {
    const env = { incoming: { socket: { remoteAddress: peer } } };
    const headers = forwarded === undefined ? {} : { "x-forwarded-for": forwarded };
    return (await w.gateway.app.request("http://gateway.test/tab.none/meter/x", { method: "POST", headers }, env)).status;
  };
  const direct = await world({ clientLimiter: createMinuteLimiter(1) });
  assert.equal(await ask(direct, "198.51.100.1", "192.0.2.1"), 404);
  assert.equal(await ask(direct, "198.51.100.2", "192.0.2.1"), 429, "a new header is not a new caller");
  assert.equal(await ask(direct, "198.51.100.1", "192.0.2.2"), 404);

  const behind = await world({ clientLimiter: createMinuteLimiter(1), trustProxy: true });
  assert.equal(await ask(behind, "203.0.113.9, 198.51.100.1", "192.0.2.1"), 404);
  assert.equal(await ask(behind, "203.0.113.8, 198.51.100.1", "192.0.2.1"), 429, "the hops before the last are the caller's own words");
  assert.equal(await ask(behind, "198.51.100.2", "192.0.2.1"), 404);
  assert.equal(await ask(behind, undefined, "192.0.2.1"), 404, "without the header, the connection's address");
  assert.equal(await ask(behind, "nonsense", "192.0.2.1"), 429);
  assert.equal(await ask(behind, "2001:db8:0:1::1", "192.0.2.1"), 404);
  assert.equal(await ask(behind, "2001:db8:0:1:ffff::2", "192.0.2.1"), 429, "one IPv6 customer has a whole /64");
  assert.equal(await ask(behind, "2001:db8:0:2::1", "192.0.2.1"), 404);
});

test("a body over 256 KiB is refused before it is kept, charges nothing, and leaves the claim usable", async () => {
  const w = await world({ bookVersion: "0.6.0" });
  const server = serve({ fetch: w.gateway.app.fetch, port: 0, hostname: "127.0.0.1" });
  try {
    await new Promise((resolve) => server.once("listening", resolve));
    const url = `http://127.0.0.1:${server.address().port}/tab.demo.a/meter/quote.generate`;
    const post = async (headers, body) => fetch(url, { method: "POST", headers: { "content-type": "application/json", ...headers }, body, ...(typeof body === "string" ? {} : { duplex: "half" }) });
    const headers = await w.signed();
    const max = 256 * 1024;
    const stated = await post(headers, "x".repeat(max + 1));
    assert.deepEqual([stated.status, await codeOf(stated)], [413, "BODY_TOO_LARGE"]);

    // One that states no size is read, and only as far as it takes to know.
    let pulled = 0;
    const endless = new ReadableStream({ pull: (controller) => (pulled += 1) > 1_000 ? controller.close() : controller.enqueue(new Uint8Array(64 * 1024)) });
    const refused = await w.gateway.app.request("http://gateway.test/tab.demo.a/meter/quote.generate", { method: "POST", headers, body: endless, duplex: "half" });
    assert.deepEqual([refused.status, await codeOf(refused)], [413, "BODY_TOO_LARGE"]);
    assert.ok(pulled < 10, `${pulled} pieces were read`);
    assert.equal(w.calls.length, 0);
    assert.equal(w.gateway.queue.pending(() => true), 0n, "no reservation is left behind");
    assert.equal((await post(headers, "x".repeat(max))).status, 200, "the most that is taken, and the nonce was not consumed");
    assert.equal(w.calls[0].body.length, max);

    // A smaller one sent in chunks reaches the service whole, and is what a bound claim is checked against.
    const chunks = ["{\"topic\":", "\"credit\"}"].map((part) => new TextEncoder().encode(part));
    const chunked = new ReadableStream({ start: (controller) => (chunks.forEach((chunk) => controller.enqueue(chunk)), controller.close()) });
    await w.advance(1); // a new signer counts its nonces from the clock
    const bound = value(await w.signerFor(w.agentKey, { bindRequests: true })({ agent: w.agent, serviceId: "tab.demo.a", tool: "quote.generate", units: 1, method: "POST", url, body: "{\"topic\":\"credit\"}" }));
    const whole = await post({ "Tab-Agent": w.agent, ...bound }, chunked);
    assert.equal(whole.status, 200, await whole.clone().text());
    assert.equal(w.calls[1].body, "{\"topic\":\"credit\"}");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("the public status names no agent", async () => {
  const w = await world();
  assert.equal((await w.call("tab.demo.a", "quote.generate", await w.signed())).status, 200);
  w.chain.revokeAgent(w.agent);
  value(await w.gateway.queue.flush());
  const status = await (await w.gateway.app.request("http://gateway.test/status")).json();
  assert.deepEqual(status.unrecorded.map((entry) => entry.reason), ["agent_revoked"]);
  assert.ok(!JSON.stringify(status).includes(w.agent));
});
