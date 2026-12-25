/**
 * Who pays an agent's network fees: what the panel says in each state, what is
 * signed to start and to stop it, and what the sign sheet says about both.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import { ME_TESTNET } from "@tabai/shared";

import { AgentFeesPanel, FEE_LIMIT, payFeesRequest, stopFeesRequest } from "../components/app/screens/agent-fees";
import { buildSheet, type SheetHost } from "../src/sheet/model";

const OWNER = "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m";
const AGENT = "me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq";
const NOW = 1_800_000_000;
const DAY = 86_400;
const LEFT = { spendLimit: { denom: "umec", amount: "4200000" }, expiration: "2027-02-14T08:00:00Z" };

const shown = (props: Partial<Parameters<typeof AgentFeesPanel>[0]>): string => {
  const noop = () => undefined;
  const html = renderToStaticMarkup(<AgentFeesPanel agent={AGENT} owner={OWNER} allowance={null} until={NOW + 30 * DAY} over={false} canSign onPay={noop} onStop={noop} onRetry={noop} {...props} />);
  return html.replace(/<button[^>]*data-testid="([^"]+)"[^>]*>/g, "[$1]").replace(/<[^>]+>/g, "");
};

test("an agent that pays its own fees: send it some, or pay them where the wallet can sign that", () => {
  assert.match(shown({}), /needs a little MEC\. Send it some, or pay its fees from your own balance: at most 0\.05 MEC in all, and for its fees only\..*\[agent-fees-pay\]Pay its fees/);
  const cannot = shown({ canSign: false, showAddress: true });
  assert.match(cannot, /Send it some\. With Keplr you can pay its fees/);
  assert.match(cannot, new RegExp(AGENT));
  assert.doesNotMatch(cannot, /agent-fees-pay/);
  assert.doesNotMatch(shown({}), new RegExp(AGENT), "the agent's own page shows its address already");
});

test("an agent whose fees are paid: what is left, what to tell it, and how to stop", () => {
  const paid = shown({ allowance: LEFT });
  assert.match(paid, /You pay its network fees: 0\.042 MEC left, until 2027-02-14 08:00 UTC\./);
  assert.match(paid, new RegExp(`TAB_AGENT_FEE_GRANTER=${OWNER}`));
  assert.match(paid, /\[agent-fees-stop\]Stop paying its fees/);
  assert.match(shown({ allowance: LEFT, canSign: false }), /Connect Keplr with this address to stop paying them/);
  assert.match(shown({ allowance: { spendLimit: null, expiration: null } }), /You pay its network fees: no limit\./);
});

test("a stopped agent: the owner is told what its key can still spend, and is offered nothing new", () => {
  const left = shown({ allowance: LEFT, over: true });
  assert.match(left, /This agent is stopped, and its key can still spend what is left of your fee allowance on contract calls: 0\.042 MEC left/);
  assert.match(left, /Stop paying its fees/);
  assert.doesNotMatch(left, /TAB_AGENT_FEE_GRANTER/);
  assert.equal(shown({ over: true }), "");
  assert.match(shown({ allowance: "unread" }), /could not be read|did not answer/i, "one that was not read is said, and can be read again");
  assert.doesNotMatch(shown({ allowance: "unread" }), /needs a little MEC|You pay/, "and nothing is claimed about it");
});

test("what is signed ends with the agent, and after a year at most", () => {
  const until = (expiry: number) => {
    const request = payFeesRequest(AGENT, "Research bot", expiry, NOW);
    return request.type === "fee_grant" ? [request.grantee, request.terms.spendLimit, request.terms.expiration.getTime() / 1000] : undefined;
  };
  assert.deepEqual(until(NOW + 30 * DAY), [AGENT, FEE_LIMIT, NOW + 30 * DAY]);
  // An agent may be good for longer than a date can say.
  assert.deepEqual(until(Number.MAX_SAFE_INTEGER), [AGENT, FEE_LIMIT, NOW + 365 * DAY]);
});

test("the sign sheet says what starting and stopping it does", async () => {
  const host = {} as SheetHost;
  const pay = await buildSheet(payFeesRequest(AGENT, "Research bot", NOW + 30 * DAY, NOW), OWNER, ME_TESTNET.chainId, host);
  assert.match(pay.sentence, /You let Research bot pay its network fees from your balance, up to 0\.05 MEC in total until 2027-02-14 08:00 UTC, and only for contract calls\./);
  const stop = await buildSheet(stopFeesRequest(AGENT, ""), OWNER, ME_TESTNET.chainId, host);
  assert.equal(stop.sentence, "You stop paying the network fees of this agent. From then on it pays its own.");
  assert.deepEqual([stop.status, stop.complete, stop.blocked, stop.send], ["explained", true, undefined, { type: "fee_revoke", grantee: AGENT }]);
});
