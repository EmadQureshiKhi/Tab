/**
 * The unversioned routes answer the live app, the keeper and the published
 * SDK, so their answers may not change: every one of them, over the whole
 * story, is compared with the answer recorded in `golden/unversioned.json`.
 *
 * The file was recorded before `/v1` was built beside these routes. When it is
 * missing this test writes it and fails, so a new recording is always a
 * deliberate, reviewed change. The one field left out is `schemaVersion`,
 * which counts migrations.
 */

import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { ME_TESTNET, treeDocument } from "@tabai/shared";

import { createApi, ROUTES } from "../src/api.js";
import { keyCursor, positionCursor } from "../src/paging.js";
import { CONTRACTS } from "./fake-chain.js";
import { postgresSkip } from "./pg.js";
import { A, ACTORS, B, DID, MERKLE_ROUND, merkleStoryTree } from "./story.js";
import { indexed, status } from "./world.js";

const skip = await postgresSkip();
const GOLDEN = fileURLToPath(new URL("./golden/unversioned.json", import.meta.url));

const did = encodeURIComponent(DID);
const { owner, agent, payer, creator } = ACTORS;
const payee = ACTORS.payees[0] as string;

/** The paths asked, under the route each one exercises. */
const PATHS: Record<(typeof ROUTES)[number], readonly string[]> = {
  "/health": ["/health"],
  "/healthz": ["/healthz"],
  "/readyz": ["/readyz"],
  "/services": ["/services", "/services?limit=1", "/services?limit=0", "/services?cursor=nonsense"],
  "/services/:serviceId": [`/services/${A}`, `/services/${B}`, "/services/tab.none", "/services/NOT%20AN%20ID"],
  "/changes": ["/changes", `/changes?serviceId=${A}`, "/changes?target=config", "/changes?status=dropped"],
  "/config": ["/config"],
  "/owners/:did": [`/owners/${did}`, "/owners/nobody"],
  "/owners/by-address/:address": [`/owners/by-address/${owner}`, `/owners/by-address/${agent}`, "/owners/by-address/me1nope"],
  "/owners/:did/agents": [`/owners/${did}/agents`, "/owners/nobody/agents"],
  "/owners/:did/tabs": [`/owners/${did}/tabs`],
  "/owners/:did/history/:denom": [`/owners/${did}/history/umec`],
  "/owners/:did/credit/:denom": [`/owners/${did}/credit/umec`],
  "/agents/:address": [`/agents/${agent}`, `/agents/${owner}`],
  "/tabs": [`/tabs?serviceId=${A}`, `/tabs?did=${did}&delinquent=true`, `/tabs?did=${did}&delinquent=false&limit=1`, "/tabs", `/tabs?did=${did}&delinquent=maybe`],
  "/tabs/:did/:serviceId/:denom": [`/tabs/${did}/${A}/umec`, `/tabs/${did}/${A}/uusdt`],
  "/cover": ["/cover"],
  "/deliveries": ["/deliveries", "/deliveries?limit=2", `/deliveries?did=${did}&serviceId=${B}`, `/deliveries?agent=${agent}&state=refunded`, "/deliveries?denom=umec&limit=1"],
  "/settlements": ["/settlements", `/settlements?did=${did}&limit=1`, `/settlements?serviceId=${A}&denom=umec`, `/settlements?payer=${payer}`],
  "/prepayments": ["/prepayments", `/prepayments?payer=${payer}`, `/prepayments?serviceId=${A}&limit=1`, "/prepayments?ref=nothing"],
  "/rejections": ["/rejections", `/rejections?serviceId=${A}`],
  "/delinquency": ["/delinquency", `/delinquency?did=${did}&limit=1`],
  "/disputes": ["/disputes", `/disputes?did=${did}&status=refunded`, `/disputes?serviceId=${B}&limit=1`],
  "/rounds": ["/rounds", "/rounds?limit=1", "/rounds?status=closed", `/rounds?creator=${creator}`, "/rounds?cursor=nonsense"],
  "/rounds/:roundId": ["/rounds/1", "/rounds/2", "/rounds/3", "/rounds/4", "/rounds/9", "/rounds/x"],
  "/rounds/:roundId/lines": ["/rounds/1/lines", "/rounds/1/lines?splitVersion=1", "/rounds/3/lines", "/rounds/4/lines", "/rounds/9/lines"],
  "/rounds/:roundId/payouts": ["/rounds/1/payouts", "/rounds/3/payouts", "/rounds/9/payouts"],
  "/rounds/:roundId/tree": [`/rounds/${MERKLE_ROUND}/tree`, "/rounds/1/tree", "/rounds/4/tree", "/rounds/9/tree"],
  "/rounds/:roundId/claims/:address": [`/rounds/${MERKLE_ROUND}/claims/${payee}`, `/rounds/${MERKLE_ROUND}/claims/${owner}`, `/rounds/1/claims/${payee}`],
  "/payees/:address/receipts": [`/payees/${payee}/receipts`, `/payees/${payee}/receipts?limit=1`, `/payees/${owner}/receipts`],
  "/payments": [`/payments?from=${CONTRACTS.rounds}&to=${payee}`, `/payments?from=${payer}&to=${ACTORS.collection}&limit=1`, `/payments?from=${payer}`],
  "/run-records": ["/run-records", "/run-records?limit=3", "/run-records?kind=settled", `/run-records?contract=${CONTRACTS.bond}`],
  "/keeper/overdue": ["/keeper/overdue", "/keeper/overdue?before=1"],
  "/keeper/disputes": ["/keeper/disputes"],
  "/keeper/rounds": ["/keeper/rounds"],
  "/keeper/limits": ["/keeper/limits"],
  "/keeper/vault-hooks": ["/keeper/vault-hooks"],
  "/keeper/vault-services": [`/keeper/vault-services?vault=${CONTRACTS.vault}`, "/keeper/vault-services"],
  "/keeper/vault-refunds": [`/keeper/vault-refunds?vault=${CONTRACTS.vault}`],
};

/** Input no row can hold, for every parameter that takes text or a number: refused as what it is. */
const REFUSED: readonly string[] = [
  ...["/owners/X", "/owners/X/agents", "/owners/X/tabs", "/owners/X/history/umec", "/owners/X/credit/umec", `/tabs/X/${A}/umec`].flatMap((path) => ["%00", "a%00b", "%1F"].map((bad) => path.replace("X", bad))),
  ...["/tabs", "/deliveries", "/settlements", "/delinquency", "/disputes"].map((path) => `${path}?did=%00`),
  "/prepayments?ref=%00",
  `/services?cursor=${keyCursor("\u0000")}`,
  ...["/deliveries", "/settlements", "/prepayments", "/rejections", "/delinquency"].flatMap((path) =>
    [{ height: 1, txIndex: 2147483648, eventIndex: 0 }, { height: 1, txIndex: 0, eventIndex: 999_999_999_999_999 }].map((position) => `${path}?cursor=${positionCursor(position)}`),
  ),
  "/rounds/1/lines?splitVersion=2147483648",
  "/rounds/9999999999999999",
];

interface Answer {
  readonly status: number;
  readonly contentType: string | null;
  readonly body: unknown;
}

test("every unversioned route answers exactly as recorded", { skip }, async () => {
  const { sql, chain } = await indexed();
  try {
    const app = createApi({ sql, network: ME_TESTNET, status: () => status(chain.height), now: () => 1_900_000_000 });
    const posted = await app.request(`/rounds/${MERKLE_ROUND}/tree`, { method: "POST", body: JSON.stringify(treeDocument(merkleStoryTree(2))) });
    const answers: Record<string, Answer> = {
      "/": await read(await app.request("/")),
      "/nowhere": await read(await app.request("/nowhere")),
      [`POST /rounds/${MERKLE_ROUND}/tree`]: await read(posted),
      "POST /tick": await read(await app.request("/tick", { method: "POST" })),
    };
    assert.equal(posted.status, 201);
    for (const paths of Object.values(PATHS)) for (const path of paths) answers[path] = await read(await app.request(path));
    const text = `${JSON.stringify(answers, null, 1)}\n`;
    if (!existsSync(GOLDEN)) {
      await mkdir(new URL("./golden/", import.meta.url), { recursive: true });
      await writeFile(GOLDEN, text);
      assert.fail(`${GOLDEN} was missing and has been recorded; review it and run again`);
    }
    const golden = JSON.parse(await readFile(GOLDEN, "utf8")) as Record<string, Answer>;
    assert.deepEqual(Object.keys(answers), Object.keys(golden));
    // Compared as text, so a field that moved, or a number that became text, is seen.
    for (const [path, answer] of Object.entries(answers)) assert.equal(JSON.stringify(answer), JSON.stringify(golden[path]), path);
  } finally {
    await sql.end();
  }
});

test("what no row can hold is refused as a bad request, and a failure tells the caller nothing of the database", { skip }, async () => {
  const { sql, chain } = await indexed();
  const lines: string[] = [];
  const app = createApi({ sql, network: ME_TESTNET, status: () => status(chain.height), report: (error, path) => lines.push(`${path}: ${String(error)}`) });
  try {
    for (const path of REFUSED) {
      const answer = await read(await app.request(path));
      assert.deepEqual([answer.status, (answer.body as { error: { category: string } }).error.category], [400, "VALIDATION"], path);
    }
    assert.deepEqual(lines, []);
    await sql`DROP TABLE indexer.owner CASCADE`;
    const failed = await read(await app.request("/owners/nobody"));
    assert.deepEqual([failed.status, failed.body], [500, { error: { category: "INTERNAL", code: "READ_FAILED", message: "the read failed; try again" } }]);
    assert.equal(lines.length, 1);
    assert.match(lines[0] ?? "", /^\/owners\/nobody: .*indexer\.owner/, "the detail is in the log");
  } finally {
    await sql.end();
  }
});

async function read(response: Response): Promise<Answer> {
  const text = await response.text();
  const contentType = response.headers.get("content-type");
  let body: unknown = text;
  if (contentType?.startsWith("application/json") === true) {
    body = JSON.parse(text);
    if (typeof body === "object" && body !== null) delete (body as Record<string, unknown>)["schemaVersion"];
  }
  return { status: response.status, contentType, body };
}
