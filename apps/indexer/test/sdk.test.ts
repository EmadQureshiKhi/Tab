/**
 * `@trytabai/sdk` against this service, over HTTP: every read, the events feed
 * and every webhook request as a project would make them. The types it ships
 * are written from this service's schemas, so they are checked here too.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createServer, type IncomingHttpHeaders } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { serve } from "@hono/node-server";
import { MeKey } from "@tabai/chain";
import { ME_TESTNET } from "@tabai/shared";
import { createTabApi, createTabWebhooks, tabWebhookChallenge, verifyTabWebhook, type TabApi, type TabApiClient, type TabWebhookMessage } from "@trytabai/sdk";

import { createApi } from "../src/api.js";
import type { Sql } from "../src/db.js";
import { readSample } from "../src/v1/page.js";
import { createRoutes } from "../src/v1/routes.js";
import { sdkTypes } from "../src/v1/sdk-types.js";
import { createWebhookApi } from "../src/webhooks/api.js";
import { createOutbound } from "../src/webhooks/outbound.js";
import { WebhookSender } from "../src/webhooks/sender.js";
import { CONTRACTS, type FakeChain } from "./fake-chain.js";
import { postgresSkip } from "./pg.js";
import { call, DID } from "./story.js";
import { catchUp, indexed, status } from "./world.js";

const skip = await postgresSkip();
const MASTER = "a master key of the tests, long enough";

const must = <T>(result: { ok: true; value: T } | { ok: false; error: { code: string; message: string } }): T => {
  assert.ok(result.ok, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
  return result.value;
};

test("the types the SDK ships are the ones this service's schemas make", () => {
  const shipped = readFileSync(fileURLToPath(new URL("../../../packages/sdk/src/api/schema.ts", import.meta.url)), "utf8");
  assert.ok(shipped === sdkTypes(), "run pnpm --filter @tabai/indexer codegen");
});

interface Running {
  readonly sql: Sql;
  readonly chain: FakeChain;
  readonly origin: string;
  readonly api: TabApiClient;
  readonly sender: WebhookSender;
  happen(...events: Parameters<typeof call>[1][]): Promise<void>;
  end(): Promise<void>;
}

async function running(): Promise<Running> {
  const { sql, chain } = await indexed();
  let app: ReturnType<typeof createApi> | undefined;
  const server = serve({ fetch: (request) => (app as ReturnType<typeof createApi>).fetch(request), hostname: "127.0.0.1", port: 0 });
  await new Promise((done) => server.once("listening", done));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const outbound = createOutbound({ local: true, timeoutMs: 1_000 });
  const sender = new WebhookSender({ sql, network: ME_TESTNET, masterKey: MASTER, outbound });
  app = createApi({
    sql,
    network: ME_TESTNET,
    status: () => status(chain.height),
    v1: { perMinute: 100_000, webhooks: createWebhookApi({ sql, network: ME_TESTNET, masterKey: MASTER, audience: origin, outbound }) },
  });
  return {
    sql,
    chain,
    origin,
    api: createTabApi({ baseUrl: origin }),
    sender,
    happen: async (...events) => {
      chain.block([[call(CONTRACTS.book, ...events)]]);
      chain.idle(1);
      await catchUp(sql, chain);
    },
    end: async () => {
      await new Promise((done) => server.close(done));
      await sql.end();
    },
  };
}

test("every read of the API is a method of the client, and answers what the API does", { skip }, async () => {
  const w = await running();
  try {
    const sample = await readSample(w.sql);
    let answered = 0;
    for (const route of createRoutes()) {
      const path = route.example(sample);
      const direct = (await (await fetch(`${w.origin}/v1${path}`)).json()) as Record<string, unknown>;
      // The example's own parameters, handed to the client as an object.
      const [pathname = "", query = ""] = path.split("?");
      const names = [...route.path.matchAll(/\{(\w+)\}/g)].map((match) => match[1] as string);
      const values = new RegExp(`^${route.path.replace(/\{\w+\}/g, "([^/]+)")}$`).exec(pathname)?.slice(1) ?? [];
      const params = { ...Object.fromEntries(names.map((name, at) => [name, decodeURIComponent(values[at] as string)])), ...Object.fromEntries(new URLSearchParams(query)) };
      const read = w.api[route.id as keyof TabApi.Operations] as (params: unknown) => ReturnType<TabApiClient["getStatus"]>;
      const answer = await read(params);
      if (answer.ok) assert.deepEqual(answer.value, direct, route.id);
      else assert.equal(answer.error.code, (direct["error"] as { code: string }).code, route.id);
      if (answer.ok) answered += 1;
    }
    // The story publishes no tree, so its two reads are the ones that say so.
    assert.equal(answered, createRoutes().length - 2);
    const services = must(await w.api.listServices({ tier: "curated" }));
    assert.ok(services.data.every((service) => service.tier === "curated"));
    const none = await w.api.getOwner({ did: "did:me:nobody" });
    assert.ok(!none.ok && none.error.code === "OWNER_NOT_FOUND" && !none.error.retryable);
  } finally {
    await w.end();
  }
});

test("the events iterator goes through everything once, follows what happens next, and starts again from what it saved", { skip }, async () => {
  const w = await running();
  try {
    const all: TabApi.Event[] = [];
    for await (const next of w.api.events({ follow: false })) all.push(must(next));
    const total = must(await w.api.getTotals()).data;
    assert.ok(all.length > 20, JSON.stringify(total));
    assert.equal(new Set(all.map((event) => event.id)).size, all.length);

    // Filtered, resumed from the middle by an event's own cursor.
    const rounds = all.filter((event) => event.type.startsWith("round."));
    const rest: string[] = [];
    for await (const next of w.api.events({ types: ["round.*"], after: rounds[1]?.cursor, follow: false })) rest.push(must(next).id);
    assert.deepEqual(rest, rounds.slice(2).map((event) => event.id));

    // Following from now: the place is saved before anything matched, and a restart misses nothing.
    const saved: string[] = [];
    const stop = new AbortController();
    const seen: string[] = [];
    const following = (async () => {
      for await (const next of w.api.events({ after: "latest", types: ["owner.unfrozen"], pollMs: 20, signal: stop.signal, onCursor: (cursor) => saved.push(cursor) })) {
        seen.push(must(next).id);
        stop.abort();
      }
    })();
    while (saved.length === 0) await new Promise((done) => setTimeout(done, 5));
    const place = saved[0] as string;
    await w.happen(["unfrozen", { did: DID }]);
    await following;
    assert.equal(seen.length, 1);
    const again: string[] = [];
    for await (const next of w.api.events({ after: place, types: ["owner.unfrozen"], follow: false })) again.push(must(next).id);
    assert.deepEqual(again, seen);

    const wrong = [];
    for await (const next of w.api.events({ after: "nonsense" })) wrong.push(next);
    assert.equal(wrong.length, 1);
    assert.ok(wrong[0]?.ok === false && wrong[0].error.category === "VALIDATION");
  } finally {
    await w.end();
  }
});

test("the SDK makes, tests, rotates and removes a webhook, and its check accepts what is sent", { skip }, async () => {
  const w = await running();
  const got: { headers: IncomingHttpHeaders; body: string }[] = [];
  const receiver = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const challenge = tabWebhookChallenge(body);
      if (challenge === undefined) got.push({ headers: request.headers, body });
      response.end(challenge ?? "");
    });
  });
  await new Promise<void>((done) => receiver.listen(0, "127.0.0.1", done));
  try {
    for (const kind of ["secp256k1", "ethsecp256k1"] as const) {
      got.length = 0;
      const key = must(MeKey.fromPrivateKey(new Uint8Array(32).fill(3), { kind }));
      const webhooks = createTabWebhooks({ baseUrl: w.origin, key });
      const url = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/`;
      const refused = await webhooks.add({ url });
      assert.ok(!refused.ok && refused.error.code === "NO_PART_IN_TAB");

      await w.sql`UPDATE indexer.owner SET main = ${key.address} WHERE did = ${DID}`;
      const { webhook, secret } = must(await webhooks.add({ url, types: ["owner.*"], did: DID }));
      assert.deepEqual(must(await webhooks.list()), [webhook]);
      const rotated = must(await webhooks.rotate(webhook.id));
      assert.equal(must(await webhooks.test(webhook.id)).delivered, true);
      await w.happen(["unfrozen", { did: DID }]);
      assert.equal(await w.sender.drain(), 1);

      const messages = got.flatMap(({ headers, body }): TabWebhookMessage[] => {
        assert.ok(!verifyTabWebhook(`${body} `, headers, secret).ok);
        assert.deepEqual(verifyTabWebhook(body, headers, rotated.secret), verifyTabWebhook(body, headers, secret));
        return [must(verifyTabWebhook(Buffer.from(body), headers, secret))];
      });
      assert.deepEqual(messages.map((message) => message.type), ["webhook.test", "owner.unfrozen"]);
      const event = messages[1] as TabApi.EventOf<"owner.unfrozen">;
      assert.equal(event.data.did, DID);

      assert.deepEqual(must(await webhooks.remove(webhook.id)), { id: webhook.id, removed: true });
      const gone = await webhooks.remove(webhook.id);
      assert.ok(!gone.ok && gone.error.code === "WEBHOOK_NOT_FOUND");
    }
  } finally {
    await new Promise((done) => receiver.close(done));
    await w.end();
  }
});
