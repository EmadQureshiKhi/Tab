/**
 * Tab's side of a wallet, over `@trytabai/me`'s own (whose tests cover each
 * wallet): Tab's name and pages in the sentences, ME Pass always on Mainnet,
 * sponsored gas left out where a wallet chooses the fee, and the grants, which
 * only a wallet that signs any message takes.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { detectWallets, MeError, WALLETS, type AnyMessage, type ExecuteOptions, type MeWallet, type SigningWallet, type WalletKind } from "@trytabai/me";

import { grantFeeAllowance, grantSettlement, revokeSettlement } from "../src/signer/grants";
import { APP_NAME, connectTabWallet, sendWith, tabBridge } from "../src/signer/wallet";

const ADDRESS = "me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq";
const CONTRACT = "me1yg603fzc5cfhw5qhudzfzqddlux6qx2eckmvfjr80fkzn8t2cjcssjep5z";
const DELEGATE = "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m";
const HASH = "DFFE0BCA48DA1727BF366654EBF82CF1B0DBC8986D0CD556BA3A714D3C748450";
const ORIGIN = "http://localhost:44000";
const FIELD = JSON.parse(readFileSync(new URL("../../../packages/chain/test/fixtures/mepass-signed.json", import.meta.url), "utf8")) as { txnData: string; contract: string };

/** A ME Pass container that answers each call at once with what `answers` says for its method. */
function mepassWindow(answers: Record<string, unknown>) {
  const posted: { method: string; params: Record<string, unknown> }[] = [];
  const host: Record<string, unknown> = {
    jsToApp: {
      postMessage: (payload: string) => {
        const { method, params } = JSON.parse(payload) as (typeof posted)[number];
        posted.push({ method, params });
        queueMicrotask(() => (host["MeConnect"] as (message: unknown) => void)({ method, params: { methodId: params["methodId"], ...(answers[method] as object) } }));
      },
    },
  };
  return { host, posted };
}

/** A wallet that records what it is asked to sign. */
function recordingWallet(kind: WalletKind) {
  const calls: { funds: unknown; options: ExecuteOptions | undefined }[] = [];
  const messages: AnyMessage[] = [];
  const wallet: MeWallet = {
    kind,
    name: WALLETS[kind].name,
    address: ADDRESS,
    network: "testnet",
    keyStyle: undefined,
    supports: WALLETS[kind],
    submit: async (_contract, _msg, funds, options) => {
      calls.push({ funds, options });
      return { ok: true, value: { hash: HASH } };
    },
    execute: async () => assert.fail("the sheet follows the hash itself"),
  };
  const signing: SigningWallet = {
    ...wallet,
    submitMessages: async (sent, options) => {
      messages.push(...sent);
      options?.onHash?.(HASH);
      return { ok: true, value: { hash: HASH } };
    },
  };
  return { wallet: kind === "keplr" ? signing : wallet, signing, calls, messages };
}

test("ME Pass is connected on Mainnet whatever the page shows, and every call carries Tab's name", async () => {
  const { host, posted } = mepassWindow({ getUserInfo: { address: ADDRESS }, sendAuthSign: { authSignResult: "SUCCESS", txnData: HASH } });
  const connected = await connectTabWallet("mepass", "testnet", ORIGIN, { window: host });
  assert.ok(connected.ok);
  assert.deepEqual([connected.value.kind, connected.value.address, connected.value.network], ["mepass", ADDRESS, "mainnet"]);
  const sent = await sendWith(connected.value, { type: "execute", contract: CONTRACT, msg: { whoami: {} }, funds: [], feeGranter: DELEGATE }, () => undefined);
  assert.deepEqual(sent, { ok: true, value: { hash: HASH } });
  assert.match(String(posted[1]?.params["methodId"]), /^\/tab-sendAuthSign-/);
  assert.equal(tabBridge(host), tabBridge(host));
});

test("a wrong or unreadable ME Pass answer points to Tab's own check page and the raw answer", async () => {
  const signing = async (contract: string, answer: object) => {
    const { host } = mepassWindow({ getUserInfo: { address: ADDRESS }, sendAuthSign: answer });
    const connected = await connectTabWallet("mepass", "mainnet", ORIGIN, { window: host });
    assert.ok(connected.ok);
    const sent = await sendWith(connected.value, { type: "execute", contract, msg: { whoami: {} }, funds: [], feeGranter: undefined }, () => undefined);
    assert.equal(sent.ok, false);
    return sent.ok ? assert.fail() : sent.error;
  };
  const wrong = await signing(FIELD.contract, { authSignResult: "SUCCESS", txnData: FIELD.txnData });
  assert.equal(wrong.code, "not_what_was_asked");
  assert.match(wrong.message, /^ME Pass signed something other than the call Tab asked for, so Tab did not send it: the sender is me1gvtx/);
  assert.match(wrong.hint, /Nothing was sent.*ME Pass check \(\/mepass\) and copy its log/);
  const odd = await signing(CONTRACT, { authSignResult: "SUCCESS", txnData: { status: "ok" } });
  assert.match(odd.message, /^ME Pass answered, but Tab could not read a signed transaction or a hash from it/);
  assert.match(odd.hint, /Tab sent nothing.*The raw answer is below\.$/);
  assert.match(odd.raw ?? "", /"status":"ok"/);
});

test("the extension reconnects with the address it shared before, and a wallet that is not there says what to do in Tab's words", async () => {
  let asked = 0;
  const meWallet = { connect: async () => ((asked += 1), { status: "success", addressList: [ADDRESS] }), requestTransaction: async () => ({ txHash: HASH }) };
  const again = await connectTabWallet("mewallet", "testnet", ORIGIN, { window: { meWallet }, address: ADDRESS });
  assert.equal(again.ok && again.value.address, ADDRESS);
  assert.equal(asked, 0);
  const missing = await connectTabWallet("mewallet", "testnet", ORIGIN, { window: {} });
  assert.ok(!missing.ok && missing.error instanceof MeError && missing.error.code === "unavailable" && /Chrome Web Store/.test(missing.error.hint));
  assert.equal(detectWallets({ window: {}, appName: APP_NAME })[0]?.reason, "Open Tab inside the ME Pass app to sign with it.");
});

test("sponsored gas is asked for only where the wallet can name the payer", async () => {
  const send = { type: "execute", contract: CONTRACT, msg: { settle: {} }, funds: [{ denom: "umec", amount: "5" }], feeGranter: DELEGATE } as const;
  for (const [kind, granter] of [["keplr", DELEGATE], ["mewallet", undefined], ["mepass", undefined]] as const) {
    const { wallet, calls } = recordingWallet(kind);
    assert.equal((await sendWith(wallet, send, () => undefined)).ok, true);
    assert.deepEqual([calls[0]?.funds, calls[0]?.options?.feeGranter], [send.funds, granter]);
  }
});

const TERMS = { book: "me1mmcu5h7zfg9e7ptzqh8hfvaphr95etlr07cfqjt8jattjpklfpts8wfccq", budget: 5_000_000n, denom: "umec", expiration: new Date(Date.now() + 86_400_000), maxCalls: null, keys: ["settle_own", "settle_batch_own"] } as const;

test("a fee allowance is granted from the wallet's address, limited to contract calls", async () => {
  const { signing, messages } = recordingWallet("keplr");
  const hashes: string[] = [];
  await grantFeeAllowance(signing, DELEGATE, { spendLimit: 5_000_000n, denom: "umec", expiration: new Date("2027-01-01T00:00:00Z") }, (hash) => hashes.push(hash));
  assert.equal(messages[0]?.typeUrl, "/cosmos.feegrant.v1beta1.MsgGrantAllowance");
  const value = messages[0]?.value as { granter: string; grantee: string; allowance: { typeUrl: string } };
  assert.deepEqual([value.granter, value.grantee, value.allowance.typeUrl], [ADDRESS, DELEGATE, "/cosmos.feegrant.v1beta1.AllowedMsgAllowance"]);
  assert.deepEqual(hashes, [HASH]);
});

test("delegated settlement is granted and revoked: MsgGrant of a contract execution authorization, then MsgRevoke", async () => {
  const { signing, messages } = recordingWallet("keplr");
  assert.equal((await grantSettlement(signing, DELEGATE, TERMS)).ok, true);
  assert.equal((await revokeSettlement(signing, DELEGATE)).ok, true);
  assert.deepEqual(messages.map((message) => message.typeUrl), ["/cosmos.authz.v1beta1.MsgGrant", "/cosmos.authz.v1beta1.MsgRevoke"]);
  assert.equal((messages[0]?.value as { grant: { authorization: { typeUrl: string } } }).grant.authorization.typeUrl, "/cosmwasm.wasm.v1.ContractExecutionAuthorization");
  // A grant to oneself cannot be built, so the wallet is never asked.
  const self = await grantSettlement(signing, ADDRESS, TERMS);
  assert.ok(!self.ok && /Nothing was signed or sent/.test(self.error.hint));
  assert.equal(messages.length, 2);
});

test("a wallet that signs contract calls only says which wallet can sign a grant", async () => {
  const { wallet } = recordingWallet("mewallet");
  for (const [send, what] of [
    [{ type: "fee_grant", grantee: DELEGATE, terms: { spendLimit: 1n, denom: "umec", expiration: new Date() } }, "gas sponsorship"],
    [{ type: "fee_revoke", grantee: DELEGATE }, "an end to gas sponsorship"],
    [{ type: "delegate_grant", grantee: DELEGATE, terms: TERMS }, "a settlement grant"],
    [{ type: "delegate_revoke", grantee: DELEGATE }, "a revoke of a settlement grant"],
  ] as const) {
    const refused = await sendWith(wallet, send, () => undefined);
    assert.ok(!refused.ok);
    assert.equal(refused.error.message, `This wallet cannot sign ${what}.`);
    assert.match(refused.error.hint, /Keplr/);
  }
  const { wallet: keplr, messages } = recordingWallet("keplr");
  assert.equal((await sendWith(keplr, { type: "delegate_revoke", grantee: DELEGATE }, () => undefined)).ok, true);
  assert.equal((await sendWith(keplr, { type: "fee_revoke", grantee: DELEGATE }, () => undefined)).ok, true);
  assert.deepEqual(messages.map((message) => message.typeUrl), ["/cosmos.authz.v1beta1.MsgRevoke", "/cosmos.feegrant.v1beta1.MsgRevokeAllowance"]);
  assert.deepEqual(messages[1]?.value, { granter: ADDRESS, grantee: DELEGATE });
});
