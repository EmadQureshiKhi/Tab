/**
 * Receipts by payee, in both round modes: the indexer's list (Merkle leaves
 * paid, skipped and waiting, beside lines-mode lines), the node fallback
 * (Merkle leaves found by their outcome events and read back from the
 * contract), the proxy rule that lets the read through, and the words each
 * state gets on the page.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import type { TabRoundsContractTypes as Rounds } from "@tabai/chain";
import { ok, type Result } from "@tabai/shared";

import { addressProblem, typedAddress } from "../src/screens/address-input";
import { ReceiptsView, receiptsFromNode, receiptWords, type Receipt, type TxSearch } from "../components/app/screens/rounds";
import { IndexerClient, type IndexerFetch } from "../src/indexer/client";
import { indexerAllowed } from "../src/proxy/indexer";
import type { Query } from "../src/screens/owner";

const html = (node: React.ReactElement) => renderToStaticMarkup(node).replace(/<!-- -->/g, "");
const noop = () => undefined;
const PAYEE = "me1ryw4t6uvu896ayykggsa3pmle0rct4gqpj2tpc";
const OTHER = "me1cnccjxcyc88rkxllta63kxn5qpykm36uxzpz5n";
const ROUNDS = "me1jpgttdy94c097zw7t6wvweagldueuajfall2x8dq08dcww4fkefs8494dw";
const ELSEWHERE = "me1mmcu5h7zfg9e7ptzqh8hfvaphr95etlr07cfqjt8jattjpklfpts8wfccq";
const CLAIM_TX = "51365020EBA0A838B8C46AE92C573AAAF2BF9B1978119E7C4F8A30677C7A29D8";
const SKIP_TX = "7150C5A5CC7DE73DEBCDA7A9A51BFBF3ED93600F75E0B506BAB4A04733BF210A";
const NOW = 1_797_300_000;

const row = (patch: Record<string, unknown>) => ({
  roundId: 5,
  title: "Merkle round on testnet",
  mode: "merkle",
  status: "closed",
  denom: "umec",
  payBy: 1_797_265_018,
  splitVersion: 1,
  index: 0,
  amount: "100000",
  state: "paid",
  skipReason: null,
  skipCount: 0,
  provenance: { height: 5_845_960, txHash: CLAIM_TX, explorer: `https://www.explorer-testnet.me/en-US/transactions/${CLAIM_TX}` },
  ...patch,
});

function fakeIndexer(pages: Record<string, { status: number; body: unknown }>) {
  const asked: string[] = [];
  const fetchImpl: IndexerFetch = async (url) => {
    asked.push(url);
    const hit = pages[url];
    if (hit === undefined) return { status: 404, json: async () => ({ error: { message: "no route" } }) };
    return { status: hit.status, json: async () => hit.body };
  };
  return { asked, client: new IndexerClient("/api/indexer/testnet", fetchImpl) };
}

test("the indexer's receipts: a paid Merkle leaf with its claim, a skipped line with its reason, a waiting leaf with no transaction, across pages", async () => {
  const base = `/api/indexer/testnet/payees/${PAYEE}/receipts?limit=200`;
  const { client, asked } = fakeIndexer({
    [base]: {
      status: 200,
      body: { index: { lagBlocks: 1 }, receipts: [row({}), row({ roundId: 6, mode: "merkle", status: "approved", index: 7, state: "pending", provenance: null })].reverse(), nextCursor: "next" },
    },
    [`${base}&cursor=next`]: {
      status: 200,
      body: { index: { lagBlocks: 0 }, receipts: [row({ roundId: 3, title: null, mode: "lines", status: "approved", index: 1, state: "skipped", skipReason: "kyc", skipCount: 2, provenance: { height: 1, txHash: SKIP_TX } })], nextCursor: null },
    },
  });
  const read = await client.payeeReceipts(PAYEE);
  assert.ok(read.ok, read.ok ? "" : read.error.message);
  assert.equal(read.value.lagBlocks, 1);
  assert.deepEqual(
    read.value.value.map((r) => [r.roundId, r.mode, r.roundStatus, r.index, r.state, r.txHash]),
    [
      [6, "merkle", "approved", 7, "pending", undefined],
      [5, "merkle", "closed", 0, "paid", CLAIM_TX],
      [3, "lines", "approved", 1, { skipped: { reason: "kyc" } }, SKIP_TX],
    ],
  );
  assert.deepEqual(asked, [base, `${base}&cursor=next`]);
  // A round indexed without a title still lists.
  assert.equal(read.value.value[2]?.title, "");
});

test("the client refuses a receipt it cannot read rather than guessing", async () => {
  const base = `/api/indexer/testnet/payees/${PAYEE}/receipts?limit=200`;
  for (const bad of [row({ state: "lost" }), row({ state: "skipped", skipReason: "weather" }), row({ provenance: null }), row({ mode: "other" }), row({ amount: "1.5" }), row({ roundId: "5" })]) {
    const { client } = fakeIndexer({ [base]: { status: 200, body: { receipts: [bad], nextCursor: null } } });
    const read = await client.payeeReceipts(PAYEE);
    assert.ok(!read.ok);
    assert.match(read.error.message, /missing a field/);
  }
  const { client } = fakeIndexer({ [base]: { status: 404, body: { error: { message: "no route" } } } });
  const missing = await client.payeeReceipts(PAYEE);
  assert.ok(!missing.ok);
  assert.match(missing.error.message, /the indexer answered: no route/);
});

test("the proxy forwards the receipts read for an ME address with only its paging keys", () => {
  assert.ok(indexerAllowed(`/payees/${PAYEE}/receipts`, new URLSearchParams("limit=200")));
  assert.ok(indexerAllowed(`/payees/${PAYEE}/receipts`, new URLSearchParams("limit=200&cursor=abc")));
  assert.ok(!indexerAllowed(`/payees/${PAYEE}/receipts`, new URLSearchParams("status=paid")));
  assert.ok(!indexerAllowed("/payees/not-an-address/receipts", new URLSearchParams()));
  assert.ok(!indexerAllowed(`/payees/${PAYEE}`, new URLSearchParams()));
});

/** A rounds contract with a closed Merkle round 5 and an approved lines-mode round 3. */
function fakeRounds(claimed: Record<number, Rounds.LineState>): { query: Query; asked: unknown[] } {
  const asked: unknown[] = [];
  const info = (patch: Partial<Rounds.RoundInfo>): Rounds.RoundInfo =>
    ({ id: 0, title: "", mode: "lines", status: "approved", denom: "umec", pay_by: NOW + 3_600, line_count: 2, approvals: 2, approvers: [], quorum: 2, ...patch }) as Rounds.RoundInfo;
  const rounds = [info({ id: 3, title: "Market clean-up" }), info({ id: 5, title: "Merkle round on testnet", mode: "merkle", status: "closed", pay_by: NOW - 3_600, line_count: 4 })];
  const lines: Rounds.Line[] = [
    { index: 0, address: OTHER, did: "1", amount: "10", note_hash: "", state: "pending" },
    { index: 1, address: PAYEE, did: "2", amount: "20", note_hash: "", state: "paid" },
  ];
  const query = (async (_contract: string, msg: Record<string, Record<string, number>>): Promise<Result<unknown>> => {
    asked.push(msg);
    if (msg["rounds"] !== undefined) return ok({ rounds });
    if (msg["round"] !== undefined) return ok({ round: rounds.find((r) => r.id === msg["round"]?.["round_id"]) });
    if (msg["approvals"] !== undefined) return ok({ approvals: [] });
    if (msg["lines"] !== undefined) return ok({ round_id: 3, split_version: 1, lines });
    if (msg["claim_state"] !== undefined) return ok({ round_id: 5, index: msg["claim_state"]["index"], state: claimed[msg["claim_state"]["index"] ?? -1] ?? "pending" });
    throw new Error(`unexpected query ${JSON.stringify(msg)}`);
  }) as Query;
  return { query, asked };
}

const outcome = (type: string, contract: string, roundId: number, index: number, address: string, extra: Record<string, string> = {}) => ({
  type,
  attributes: Object.entries({ _contract_address: contract, round_id: String(roundId), index: String(index), address, amount: "100000", ...extra }).map(([key, value]) => ({ key, value })),
});

test("read from the node: a Merkle leaf is found by its outcome events and read back from the contract; lines-mode lines name their transaction", async () => {
  const searched: string[][] = [];
  const search: TxSearch = async (events) => {
    searched.push([...events]);
    if (events[0] === `wasm-tab_line_paid.address='${PAYEE}'`) {
      return ok([
        // One claim pays several leaves; only this payee's leaf on this contract counts.
        { hash: CLAIM_TX, height: 5_845_960, timestamp: "", events: [outcome("wasm-tab_round_claimed", ROUNDS, 5, 0, PAYEE), outcome("wasm-tab_line_paid", ROUNDS, 5, 0, PAYEE), outcome("wasm-tab_line_paid", ROUNDS, 5, 2, OTHER)] },
        { hash: "AA".repeat(32), height: 5, timestamp: "", events: [outcome("wasm-tab_line_paid", ROUNDS, 3, 1, PAYEE, { amount: "20" }), outcome("wasm-tab_line_paid", ELSEWHERE, 9, 0, PAYEE)] },
      ]);
    }
    // Newest first: the leaf's latest skip is the one listed first.
    return ok([
      { hash: SKIP_TX, height: 6, timestamp: "", events: [outcome("wasm-tab_line_skipped", ROUNDS, 5, 1, PAYEE, { reason: "kyc" })] },
      { hash: "BB".repeat(32), height: 4, timestamp: "", events: [outcome("wasm-tab_line_skipped", ROUNDS, 5, 1, PAYEE, { reason: "no_id" })] },
    ]);
  };
  const { query, asked } = fakeRounds({ 0: "paid", 1: { skipped: { reason: "kyc" } } });
  const read = await receiptsFromNode(query, ROUNDS, PAYEE, search);
  assert.ok(read.ok, read.ok ? "" : read.error.message);
  assert.deepEqual(
    read.value.map((r) => [r.roundId, r.mode, r.roundStatus, r.index, r.amount, r.state, r.txHash]),
    [
      [5, "merkle", "closed", 0, "100000", "paid", CLAIM_TX],
      [5, "merkle", "closed", 1, "100000", { skipped: { reason: "kyc" } }, SKIP_TX],
      [3, "lines", "approved", 1, "20", "paid", "AA".repeat(32)],
    ],
  );
  assert.deepEqual(searched, [[`wasm-tab_line_paid.address='${PAYEE}'`], [`wasm-tab_line_skipped.address='${PAYEE}'`]]);
  // The leaf states come from the contract, not from the events alone.
  assert.deepEqual(
    asked.filter((m) => (m as Record<string, unknown>)["claim_state"] !== undefined),
    [{ claim_state: { round_id: 5, index: 0 } }, { claim_state: { round_id: 5, index: 1 } }],
  );
});

test("words: paid, skipped and retryable until pay_by, skipped in a closed round, waiting to be claimed, and not paid once the round ended", () => {
  const receipt = (patch: Partial<Receipt>): Receipt => ({ roundId: 5, title: "R", mode: "merkle", roundStatus: "approved", denom: "umec", payBy: NOW + 600, index: 0, amount: "100000", state: "paid", txHash: CLAIM_TX, ...patch });
  assert.deepEqual(receiptWords(receipt({}), NOW), { text: "Paid", tone: "settled", note: undefined });
  const retry = receiptWords(receipt({ state: { skipped: { reason: "kyc" } }, txHash: SKIP_TX }), NOW);
  assert.equal(retry.text, "Skipped: KYC too low");
  assert.match(retry.note ?? "", /^Retryable until \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC: a new claim pays it once the reason no longer applies\.$/);
  assert.match(receiptWords(receipt({ mode: "lines", state: { skipped: { reason: "region" } } }), NOW).note ?? "", /a later payout pays it/);
  assert.match(receiptWords(receipt({ state: { skipped: { reason: "kyc" } } }), NOW + 601).note ?? "", /^The payout window ended .*; this amount is returned with the rest of what the round did not pay when it closes\.$/);
  assert.equal(receiptWords(receipt({ roundStatus: "closed", state: { skipped: { reason: "kyc" } } }), NOW).note, "The round closed and this amount was returned with the rest of what it did not pay.");
  const waiting = receiptWords(receipt({ state: "pending", txHash: undefined }), NOW);
  assert.equal(waiting.text, "Waiting");
  assert.match(waiting.note ?? "", /^Not claimed yet: anyone can claim it until /);
  assert.deepEqual(receiptWords(receipt({ roundStatus: "closed", state: "pending", txHash: undefined }), NOW), { text: "Not paid", tone: "muted", note: "The round closed before this was paid." });
  assert.equal(receiptWords(receipt({ roundStatus: "cancelled", mode: "lines", state: "pending", txHash: undefined }), NOW).note, "The round was cancelled before this was paid.");
  assert.equal(receiptWords(receipt({ roundStatus: "sealed", state: "pending", txHash: undefined }), NOW).text, "Waiting for approval");
  assert.equal(receiptWords(receipt({ state: "pending", txHash: undefined }), NOW + 601).text, "Not paid");
});

test("the page lists a paid Merkle leaf with its round, amount and claim transaction, and a skipped one with its reason", () => {
  const receipts: Receipt[] = [
    { roundId: 5, title: "Merkle round on testnet", mode: "merkle", roundStatus: "closed", denom: "umec", payBy: NOW - 60, index: 0, amount: "100000", state: "paid", txHash: CLAIM_TX },
    { roundId: 5, title: "Merkle round on testnet", mode: "merkle", roundStatus: "closed", denom: "umec", payBy: NOW - 60, index: 1, amount: "100000", state: { skipped: { reason: "kyc" } }, txHash: SKIP_TX },
    { roundId: 6, title: "Water carriers", mode: "merkle", roundStatus: "approved", denom: "umec", payBy: NOW + 60, index: 7, amount: "2500000", state: "pending", txHash: undefined },
  ];
  const page = html(<ReceiptsView networkName="ME Network Testnet" explorerUrl="https://www.explorer-testnet.me" address={PAYEE} receipts={{ state: "ready", value: { receipts, source: { kind: "indexer", lagBlocks: 1 } } }} nowSeconds={NOW} onRetry={noop} />);
  assert.doesNotMatch(page, /No round has named this address/);
  assert.match(page, /href="\/rounds\/5"/);
  assert.match(page, /Merkle leaf #1/);
  assert.match(page, /Paid in/);
  assert.match(page, new RegExp(`href="https://www.explorer-testnet.me/en-US/transactions/${CLAIM_TX}"`));
  assert.match(page, /Skipped: KYC too low/);
  assert.match(page, /Last skipped in/);
  assert.match(page, /The round closed and this amount was returned with the rest of what it did not pay\./);
  assert.match(page, /Merkle leaf #8/);
  assert.match(page, /Not claimed yet: anyone can claim it until/);
  assert.match(page, /From the indexer, 1 block behind the chain\./);
  assert.doesNotMatch(page, /known only from the round/);
  assert.equal((page.match(/data-testid="receipt"/g) ?? []).length, 3);
  assert.equal((page.match(/data-testid="receipt-tx"/g) ?? []).length, 2);
  const empty = html(<ReceiptsView networkName="T" explorerUrl="x" address={PAYEE} receipts={{ state: "ready", value: { receipts: [], source: { kind: "indexer", lagBlocks: 0 } } }} nowSeconds={NOW} onRetry={noop} />);
  assert.match(empty, /No round has named this address on T\./);
});

test("a typed address: spaces from a copy are dropped, and each kind of mistake gets its own words", () => {
  assert.equal(typedAddress(` ${PAYEE.slice(0, 10)}\n${PAYEE.slice(10)}\t`), PAYEE);
  assert.equal(addressProblem(` ${PAYEE} `), undefined);
  assert.match(addressProblem("  ") ?? "", /^Paste the address/);
  assert.match(addressProblem("cosmos1abc") ?? "", /starts with me1/);
  assert.match(addressProblem("0xAb5801a7D398351b8bE11C439e05C5B3259aeC9B") ?? "", /0x form/);
  assert.match(addressProblem(PAYEE.slice(0, -1)) ?? "", /Copy it again, whole/);
  assert.match(addressProblem(PAYEE.toUpperCase()) ?? "", /starts with me1/);
});

test("your own receipts are called yours, and a wrong address is named once with nothing else claimed about it", () => {
  const none = { state: "ready" as const, value: { receipts: [], source: { kind: "indexer" as const, lagBlocks: 0 } } };
  const own = html(<ReceiptsView own networkName="T" explorerUrl="x" address={PAYEE} receipts={none} nowSeconds={NOW} onRetry={noop} />);
  assert.match(own, /Your receipts/);
  assert.match(own, /named your address, /);
  assert.match(own, /No round has named your address on T\. Each network keeps its own rounds/);
  const bad = html(<ReceiptsView networkName="T" explorerUrl="x" address="me1nope" receipts="bad-address" nowSeconds={NOW} onRetry={noop} lookup={<p>the field</p>} />);
  assert.equal((bad.match(/me1nope/g) ?? []).length, 1);
  assert.doesNotMatch(bad, /Payout rounds that named/);
  assert.match(bad, /the field/);
});
