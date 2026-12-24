/**
 * Delegated settlement in the app: the panel's states and words, which signers
 * may grant, the form's checks, and the sign sheet built from
 * `@trytabai/explain`'s delegation explainer with the grant in force read live.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import type { ContractExecutionGrant } from "@tabai/chain";
import { ME_TESTNET } from "@tabai/shared";

import { checkDelegationForm, DelegationPanelView, grantUnsupportedReason, type DelegationPanelViewProps } from "../components/app/screens/delegation";
import { buildSheet, type SheetHost } from "../src/sheet/model";

const html = (node: React.ReactElement) => renderToStaticMarkup(node).replace(/<!-- -->/g, "");
const noop = () => undefined;
const OWNER = "me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq";
const DELEGATE = "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m";
const BOOK = "me1mmcu5h7zfg9e7ptzqh8hfvaphr95etlr07cfqjt8jattjpklfpts8wfccq";
const NOW = 1_797_120_000;

const grant: ContractExecutionGrant = {
  granter: OWNER,
  grantee: DELEGATE,
  expiration: new Date("2026-12-21T10:00:00Z"),
  grants: [{ contract: BOOK, limit: { kind: "max_funds", amounts: [{ denom: "umec", amount: 2_500_000n }] }, filter: { kind: "keys", keys: ["settle_own", "settle_batch_own"] } }],
};

const props = (patch: Partial<DelegationPanelViewProps> = {}): DelegationPanelViewProps => ({
  owner: OWNER,
  grants: { state: "ready", value: [grant] },
  book: BOOK,
  unsupported: undefined,
  form: { delegate: "", budget: "0.05", days: "7", calls: "" },
  showErrors: false,
  busy: false,
  onForm: noop,
  onGrant: noop,
  onRevoke: noop,
  onRetry: noop,
  ...patch,
});

test("the panel lists each grant with its budget left and expiry, and says what a grant allows", () => {
  const page = html(<DelegationPanelView {...props()} />);
  assert.match(page, /Delegated settlement/);
  assert.match(page, /settle_own<\/code> and <code>settle_batch_own<\/code>/);
  assert.match(page, /pay your own tabs and no one else&#x27;s/);
  assert.doesNotMatch(page, /pay anyone&#x27;s tabs/);
  assert.match(page, /0\.025 MEC/);
  assert.match(page, /2026-12-21 10:00 UTC/);
  assert.match(page, /data-testid="delegation-revoke"/);
  assert.match(html(<DelegationPanelView {...props({ grants: { state: "ready", value: [] } })} />), /No address may settle for you/);
  assert.match(html(<DelegationPanelView {...props({ grants: { state: "loading" } })} />), /your settlement grants/);
  assert.match(html(<DelegationPanelView {...props({ grants: { state: "error", message: "HTTP 503" } })} />), /HTTP 503/);
  // A grant from before tab-book 0.5.0 lets plain settle through: it is marked, with what to do.
  const legacy = { ...grant, grants: [{ ...grant.grants[0]!, filter: { kind: "keys" as const, keys: ["settle", "settle_batch"] } }] };
  const legacyPage = html(<DelegationPanelView {...props({ grants: { state: "ready", value: [legacy] } })} />);
  assert.match(legacyPage, /This grant lets the delegate pay anyone&#x27;s tabs/);
  assert.match(legacyPage, /revoke it and grant again/);
  // A grant on another contract is not a Tab settlement grant and is not listed.
  const other = { ...grant, grants: [{ ...grant.grants[0]!, contract: DELEGATE }] };
  assert.match(html(<DelegationPanelView {...props({ grants: { state: "ready", value: [other] } })} />), /No address may settle for you/);
});

test("only signers that can sign a grant are offered the buttons; the others are told why", () => {
  assert.equal(grantUnsupportedReason("keplr", true), undefined);
  assert.match(grantUnsupportedReason("mewallet", false) ?? "", /signs contract calls only/);
  assert.match(grantUnsupportedReason("mepass", false) ?? "", /ME Pass signs contract calls only/);
  for (const kind of ["mewallet", "mepass"] as const) assert.match(grantUnsupportedReason(kind, false) ?? "", /Connect Keplr with this address/);
  assert.match(grantUnsupportedReason(undefined, false) ?? "", /Connect a wallet/);
  const page = html(<DelegationPanelView {...props({ unsupported: grantUnsupportedReason("mewallet", false) })} />);
  assert.match(page, /signs contract calls only/);
  assert.match(page, /disabled=""/);
});

test("the form checks the delegate, the budget, the days and the calls", () => {
  const ok = checkDelegationForm({ delegate: DELEGATE, budget: "0.05", days: "7", calls: "" }, OWNER);
  assert.deepEqual(ok.terms, { delegate: DELEGATE, budget: 5_000_000n, days: 7, calls: null });
  assert.equal(checkDelegationForm({ delegate: OWNER, budget: "0.05", days: "7", calls: "" }, OWNER).errors.delegate, "That is your own address; a delegate is another address.");
  const bad = checkDelegationForm({ delegate: "me1nope", budget: "0", days: "400", calls: "0" }, OWNER);
  assert.deepEqual(Object.keys(bad.errors).sort(), ["budget", "calls", "days", "delegate"]);
  assert.equal(checkDelegationForm({ delegate: DELEGATE, budget: "0.05", days: "7", calls: "3" }, OWNER).terms?.calls, 3);
  const shown = html(<DelegationPanelView {...props({ form: { delegate: "x", budget: "", days: "7", calls: "" }, showErrors: true })} />);
  assert.match(shown, /That is not a valid me1 address/);
});

const host = (grants: Record<string, ContractExecutionGrant | null>): SheetHost => ({
  meId: { read: async () => ({ ok: true, value: { found: false } }) },
  chain: {
    smart: async (_contract: string, query: unknown) =>
      (query as Record<string, unknown>)["owner_by_address"] !== undefined
        ? { ok: true, value: { owner: { did: "2612129581092", main: OWNER, guardian: null, frozen: false, registered_at: NOW - 100, delinquent_tabs: 0 } } }
        : { ok: false, error: { category: "CHAIN", code: "CONTRACT_ERROR", message: "unexpected", retryable: false } },
  },
  deployment: { "tab-book": BOOK },
  now: NOW,
  delegation: {
    grant: async (granter: string, grantee: string) => {
      const found = grants[`${granter}/${grantee}`];
      if (found === undefined || found === null) return { ok: true, value: null };
      return {
        ok: true,
        value: { expiration: Math.floor((found.expiration?.getTime() ?? 0) / 1000), grants: [{ contract: BOOK, limit: { kind: "max_funds", amounts: [{ denom: "umec", amount: "2500000" }] }, filter: { kind: "keys", keys: ["settle_own", "settle_batch_own"] } }] },
      };
    },
  },
});

test("the sign sheet explains a grant exactly and sends the grant; a revoke with nothing to revoke is blocked", async () => {
  const terms = { book: BOOK, budget: 5_000_000n, denom: "umec", expiration: new Date((NOW + 7 * 86_400) * 1000), maxCalls: null, keys: ["settle_own", "settle_batch_own"] as const };
  const sheet = await buildSheet({ type: "delegate_grant", grantee: DELEGATE, terms: { ...terms, keys: [...terms.keys] }, title: "Let an address settle your tabs" }, OWNER, ME_TESTNET.chainId, host({}));
  assert.equal(sheet.status, "explained", JSON.stringify(sheet.facts));
  assert.match(sheet.sentence, /settle tabs on tab-book from your balance/);
  assert.match(sheet.sentence, /0\.05 MEC in total/);
  // The grant pays only the owner's own tabs, and the sheet says so instead of warning.
  assert.ok(!sheet.warnings.some((w) => w.code === "ANY_TAB"));
  assert.ok(sheet.facts.some((f) => f.label === "Whose tabs" && /^Only yours/.test(f.value)));
  // Chain times read as a person reads them, and a delegate key with no ME ID is a key, not a refusal.
  assert.match(sheet.sentence, /until \d{4}-\d{2}-\d{2} \d{2}:\d{2} UTC\.$/);
  assert.doesNotMatch(sheet.sentence, /`/);
  assert.equal(sheet.parties[0]?.identity, "A key (a delegate needs no ME ID)");
  assert.equal(sheet.parties[0]?.identityTone, "muted");
  assert.ok(sheet.facts.some((f) => f.label === "Message" && f.value === "/cosmos.authz.v1beta1.MsgGrant"));
  assert.ok(sheet.facts.some((f) => f.label === "Expires" && /UTC$/.test(f.value)));
  assert.equal(sheet.blocked, undefined);
  assert.equal(sheet.send?.type, "delegate_grant");

  const replacing = await buildSheet({ type: "delegate_grant", grantee: DELEGATE, terms: { ...terms, keys: [...terms.keys] }, title: "t" }, OWNER, ME_TESTNET.chainId, host({ [`${OWNER}/${DELEGATE}`]: grant }));
  assert.ok(replacing.warnings.some((w) => w.code === "REPLACES_GRANT"));

  const revoke = await buildSheet({ type: "delegate_revoke", grantee: DELEGATE, title: "End a settlement grant" }, OWNER, ME_TESTNET.chainId, host({ [`${OWNER}/${DELEGATE}`]: grant }));
  assert.equal(revoke.send?.type, "delegate_revoke");
  assert.match(revoke.sentence, /No money moves/);
  const nothing = await buildSheet({ type: "delegate_revoke", grantee: DELEGATE, title: "t" }, OWNER, ME_TESTNET.chainId, host({}));
  assert.match(nothing.blocked ?? "", /no contract grant to revoke/);

  const self = await buildSheet({ type: "delegate_grant", grantee: OWNER, terms: { ...terms, keys: [...terms.keys] }, title: "t" }, OWNER, ME_TESTNET.chainId, host({}));
  assert.match(self.blocked ?? "", /cannot grant yourself/);
});
