import assert from "node:assert/strict";
import test from "node:test";

import { DailyFeeBudget, keySigner, MeKey, MeSigningClient, parseGasPrice, type FeeHistorySource } from "@tabai/chain/node";
import { ME_MAINNET, ME_TESTNET } from "@tabai/shared";

import { SigningPort } from "../src/chain.js";
import { newClaimMemory } from "../src/claims.js";
import { ConfigError, loadConfig } from "../src/config.js";
import { HaltTracker } from "../src/halts.js";
import { Sender } from "../src/sender.js";
import { createKeeperApp, Keeper } from "../src/service.js";
import { BOOK, FakeChain, FakeFeed, ROUNDS } from "./fakes.js";

const MNEMONIC = "abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon abandon about";
const NOW = Date.UTC(2026, 11, 15, 12);
const TODAY = Date.UTC(2026, 11, 15) / 1000;

test("config: broadcasting on mainnet needs a daily fee budget; testnet and a keyless keeper do not", () => {
  const env = { TAB_BOOK_ADDRESS: BOOK, INDEXER_API_URL: "http://127.0.0.1:44020", KEEPER_PRIVATE_KEY: "11".repeat(32) };
  assert.equal(loadConfig(env).feeBudgetPerDay, undefined);
  assert.throws(
    () => loadConfig({ ...env, ME_CHAIN_ID: "me-chain" }),
    (error: unknown) => error instanceof ConfigError && error.variable === "KEEPER_FEE_BUDGET_UMEC_PER_DAY",
  );
  assert.equal(loadConfig({ ...env, ME_CHAIN_ID: "me-chain", KEEPER_FEE_BUDGET_UMEC_PER_DAY: "1000000" }).feeBudgetPerDay, 1_000_000n);
  // Simulating only, or without a key, nothing is paid.
  assert.equal(loadConfig({ ...env, ME_CHAIN_ID: "me-chain", KEEPER_BROADCAST: "0" }).broadcast, false);
  assert.equal(loadConfig({ TAB_BOOK_ADDRESS: BOOK, INDEXER_API_URL: "http://x", ME_CHAIN_ID: "me-chain" }).hasKey, false);
  for (const bad of ["0", "-5", "1.5", "lots", "0100"]) {
    assert.throws(
      () => loadConfig({ ...env, KEEPER_FEE_BUDGET_UMEC_PER_DAY: bad }),
      (error: unknown) => error instanceof ConfigError && error.variable === "KEEPER_FEE_BUDGET_UMEC_PER_DAY",
      bad,
    );
  }
});

/** A chain for MeSigningClient: one account at `sequence`, a fixed simulation, broadcasts counted. */
function signingChain(sequence: number) {
  const broadcasts: Uint8Array[] = [];
  const chain = {
    config: { network: { ...ME_TESTNET, ...ME_MAINNET }, rpcUrl: "https://rpc.example", restUrl: "https://rest.example" },
    getAccount: async (address: string) => ({ ok: true as const, value: { address, pubkey: null, accountNumber: 7, sequence } }),
    simulate: async () => ({ ok: true as const, value: 400_000n }),
    minGasPrice: async () => {
      const price = parseGasPrice("0.02umec");
      assert.ok(price.ok);
      return price.value;
    },
    getTx: async () => ({ ok: true as const, value: { hash: "", height: 1, code: 0, codespace: "", log: "", gasWanted: 1n, gasUsed: 1n, events: [], tx: new Uint8Array() } }),
    comet: {
      broadcastTxSync: async ({ tx }: { tx: Uint8Array }) => {
        broadcasts.push(tx);
        return { code: 0, hash: new Uint8Array() };
      },
    },
  };
  return { chain, broadcasts };
}

test("a keeper send past the day's fee budget is refused before signing, reported in the tick, and shown on the health route", async () => {
  const made = await MeKey.fromMnemonic(MNEMONIC, { kind: "secp256k1" });
  assert.ok(made.ok);
  const signer = keySigner(made.value);
  // Earlier today the key paid 995,000 umec over sequences 0..2.
  const paid = [400_000n, 400_000n, 195_000n];
  const source: FeeHistorySource = {
    feeAt: async (_address, n) => ({ ok: true, value: n < paid.length ? { sequence: n, height: 100 + n, time: TODAY + 60 * n, amount: paid[n] as bigint } : null }),
  };
  const refusals: string[] = [];
  const budget = new DailyFeeBudget({ address: signer.address, limit: 1_000_000n, denom: "umec", source, now: () => NOW, onRefuse: (error) => refusals.push(error.code) });
  const { chain: fakeSigning, broadcasts } = signingChain(3);
  const signing = new MeSigningClient(fakeSigning as never, signer, { feeGuard: budget.guard, pollIntervalMs: 1, pollTimeoutMs: 5 });
  const sender = new Sender(new SigningPort(signing), { holdSeconds: 60 });

  // 400,000 gas x 1.3 x 0.02 = 10,400 umec; 995,000 + 10,400 passes 1,000,000.
  const outcome = await sender.send(BOOK, { refresh_limit: { did: "1", denom: "umec" } }, "refresh_limit 1/umec");
  assert.equal(outcome.kind, "refused");
  assert.equal(outcome.kind === "refused" ? outcome.error.code : "", "FEE_BUDGET_EXHAUSTED");
  assert.equal(broadcasts.length, 0, "nothing signed or broadcast");
  assert.deepEqual(refusals, ["FEE_BUDGET_EXHAUSTED"]);

  const chain = new FakeChain();
  const keeper = new Keeper(
    { chain, feed: new FakeFeed(), sender, halts: new HaltTracker({ gapSeconds: 600, lookbackSeconds: 600 }), book: BOOK, rounds: ROUNDS, claims: newClaimMemory(), feeBudget: budget, now: () => chain.time * 1000 },
    { broadcast: true, stallSecs: 60, maxSends: 5, maxRefreshes: 0, tickMs: 60_000, sharedSecret: "s3cret", chainId: "me-chain" },
  );
  const health = (await (await createKeeperApp(keeper, { sharedSecret: "s3cret" }).request("/health")).json()) as Record<string, any>;
  assert.equal(health["feeBudget"].limit, "1000000");
  assert.equal(health["feeBudget"].spent, "995000");
  assert.equal(health["feeBudget"].refused.code, "FEE_BUDGET_EXHAUSTED");
  assert.ok(!JSON.stringify(health).toLowerCase().includes("mnemonic"));
});
