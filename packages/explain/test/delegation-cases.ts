/**
 * Golden cases for delegated settlement: the grant, the revoke and the
 * delegate's MsgExec of a settlement, with every refusal the sheet predicts.
 * `golden/delegation.json` holds the expected output of each.
 */

import { err, ok, type Result } from "@tabai/shared";

import type { DelegatedGrant, DelegationHost, DelegationReader, DelegationToSign } from "../src/index.js";
import { ALICE, BOOK, CAROL, CHAIN_ID, DEPLOYMENT, DID_ALICE, DID_BOB, NEWCOMER, NOW, REGISTRY, FakeChain, FakeMeIds, baseMeIds, basePayments, baseWorld } from "./world.js";

/** The delegate: a key Alice trusts (a keeper, her spare key). */
export const DELEGATE = CAROL;

export class FakeDelegation implements DelegationReader {
  readonly reads: string[] = [];
  private readonly table: Record<string, DelegatedGrant | "fail">;

  constructor(table: Record<string, DelegatedGrant | "fail">) {
    this.table = table;
  }

  async grant(granter: string, grantee: string): Promise<Result<DelegatedGrant | null>> {
    const key = `${granter}/${grantee}`;
    this.reads.push(key);
    const entry = this.table[key];
    if (entry === "fail") return err({ category: "UPSTREAM", code: "READ_FAILED", message: "authz grants read answered HTTP 503", retryable: true });
    return ok(entry ?? null);
  }
}

const GRANT: DelegatedGrant = {
  expiration: NOW + 86_400,
  grants: [
    {
      contract: BOOK,
      limit: { kind: "max_funds", amounts: [{ denom: "umec", amount: "1000000" }] },
      filter: { kind: "keys", keys: ["settle_own", "settle_batch_own"] },
    },
  ],
};
const withLimit = (limit: DelegatedGrant["grants"][number]["limit"], filter: DelegatedGrant["grants"][number]["filter"] = GRANT.grants[0]!.filter): DelegatedGrant => ({
  ...GRANT,
  grants: [{ contract: BOOK, limit, filter }],
});

export interface DelegationCase {
  readonly name: string;
  readonly input: DelegationToSign;
  readonly grants?: Record<string, DelegatedGrant | "fail">;
  /** Block time; `null` runs without one. */
  readonly now?: number | null;
}

const pair = (granter: string, grantee: string) => `${granter}/${grantee}`;
const grantInput = (extra: Partial<Extract<DelegationToSign, { type: "grant" }>> = {}): DelegationToSign => ({
  type: "grant",
  chain_id: CHAIN_ID,
  sender: ALICE,
  grantee: DELEGATE,
  contract: BOOK,
  keys: ["settle_own", "settle_batch_own"],
  max_funds: [{ denom: "umec", amount: "2000000" }],
  max_calls: null,
  expiration: NOW + 7 * 86_400,
  ...extra,
});
const settle = (throughSeq: number, did = DID_ALICE) => ({ settle_own: { did, service_id: "tab.demo.a", denom: "umec", through_seq: throughSeq } });
const execInput = (msg: unknown, amount: string | null, extra: Partial<Extract<DelegationToSign, { type: "exec" }>> = {}): DelegationToSign => ({
  type: "exec",
  chain_id: CHAIN_ID,
  sender: DELEGATE,
  granter: ALICE,
  contract: BOOK,
  msg,
  funds: amount === null ? [] : [{ denom: "umec", amount }],
  ...extra,
});

export const DELEGATION_CASES: readonly DelegationCase[] = [
  // ------------------------------------------------------------------ grant
  { name: "grant settle_own and settle_batch_own with a budget and an expiry", input: grantInput() },
  { name: "grant replacing the grant in force", input: grantInput(), grants: { [pair(ALICE, DELEGATE)]: GRANT } },
  { name: "grant with a call count as well", input: grantInput({ keys: ["settle_own"], max_calls: 5 }) },
  { name: "grant to a key with no ME ID", input: grantInput({ grantee: NEWCOMER }) },
  { name: "grant to yourself", input: grantInput({ grantee: ALICE }) },
  { name: "grant with an expiry already past", input: grantInput({ expiration: NOW - 60 }) },
  { name: "grant from an address that is not an owner", input: grantInput({ sender: DELEGATE, grantee: ALICE }) },
  { name: "grant when the grant read fails", input: grantInput(), grants: { [pair(ALICE, DELEGATE)]: "fail" } },
  { name: "grant on a contract that is not tab-book", input: grantInput({ contract: REGISTRY }) },
  { name: "grant letting through a message that is not a settlement", input: grantInput({ keys: ["settle_own", "revoke_agent"] }) },
  { name: "grant letting through plain settle, which pays anyone's tabs", input: grantInput({ keys: ["settle", "settle_batch"] }) },
  { name: "grant with no budget", input: grantInput({ max_funds: [] }) },
  // ------------------------------------------------------------------ revoke
  { name: "revoke the grant in force", input: { type: "revoke", chain_id: CHAIN_ID, sender: ALICE, grantee: DELEGATE }, grants: { [pair(ALICE, DELEGATE)]: GRANT } },
  { name: "revoke with no grant in force", input: { type: "revoke", chain_id: CHAIN_ID, sender: ALICE, grantee: DELEGATE } },
  // ------------------------------------------------------------------ the delegate's MsgExec
  { name: "delegate settles the person's tab within the grant", input: execInput(settle(4), "800000"), grants: { [pair(ALICE, DELEGATE)]: GRANT } },
  { name: "delegate settle above the budget left", input: execInput(settle(6), "1100000"), grants: { [pair(ALICE, DELEGATE)]: GRANT } },
  { name: "delegate settle with no grant", input: execInput(settle(4), "800000") },
  { name: "delegate settle after the grant expired", input: execInput(settle(4), "800000"), grants: { [pair(ALICE, DELEGATE)]: { ...GRANT, expiration: NOW - 1 } } },
  {
    name: "delegate settle_batch_own the grant does not let through",
    input: execInput({ settle_batch_own: { items: [{ did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 4 }] } }, "800000"),
    grants: { [pair(ALICE, DELEGATE)]: withLimit(GRANT.grants[0]!.limit, { kind: "keys", keys: ["settle_own"] }) },
  },
  {
    name: "delegate settle with no calls left",
    input: execInput(settle(4), "800000"),
    grants: { [pair(ALICE, DELEGATE)]: withLimit({ kind: "combined", amounts: [{ denom: "umec", amount: "1000000" }], calls_remaining: "0" }) },
  },
  { name: "delegate aims the grant at another person's tab", input: execInput(settle(4, DID_BOB), "800000"), grants: { [pair(ALICE, DELEGATE)]: GRANT } },
  {
    name: "delegate settle_batch_own with another person's tab in it",
    input: execInput(
      {
        settle_batch_own: {
          items: [
            { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 4 },
            { did: DID_BOB, service_id: "tab.demo.a", denom: "umec", through_seq: 4 },
          ],
        },
      },
      "800000",
    ),
    grants: { [pair(ALICE, DELEGATE)]: GRANT },
  },
  {
    name: "delegate exec of plain settle, which a grant should never let through",
    input: execInput({ settle: { did: DID_ALICE, service_id: "tab.demo.a", denom: "umec", through_seq: 4 } }, "800000"),
    grants: { [pair(ALICE, DELEGATE)]: GRANT },
  },
  { name: "delegate settle without the block time", input: execInput(settle(4), "800000"), grants: { [pair(ALICE, DELEGATE)]: GRANT }, now: null },
  { name: "delegate exec of a message that is not a settlement", input: execInput({ refresh_limit: { did: DID_ALICE, denom: "umec" } }, null), grants: { [pair(ALICE, DELEGATE)]: GRANT } },
  { name: "delegate exec as itself", input: execInput(settle(4), "800000", { granter: DELEGATE }) },
];

export function setupDelegation(c: DelegationCase): { input: DelegationToSign; host: DelegationHost } {
  return {
    input: c.input,
    host: {
      meId: new FakeMeIds(baseMeIds()),
      chain: new FakeChain(baseWorld(), []),
      payments: basePayments(),
      deployment: DEPLOYMENT,
      now: c.now === null ? undefined : (c.now ?? NOW),
      delegation: new FakeDelegation(c.grants ?? {}),
    },
  };
}
