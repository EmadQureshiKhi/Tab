/** What several test files share: checks on a Result, and a fake ME Pass container. */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { inspect } from "node:util";

/** Asserts that a Result failed and that `check` accepts its error, which it returns. */
export async function fails(result, check) {
  const answer = await result;
  assert.equal(answer.ok, false, `expected a failure, got ${inspect(answer)}`);
  assert.equal(answer.error.name, "MeError");
  assert.ok(answer.error.hint.length > 0, "an error says what to do next");
  assert.ok(check(answer.error), `not the expected error: ${inspect(answer.error)}`);
  return answer.error;
}

/** The value of a Result that must have succeeded. */
export async function value(result) {
  const answer = await result;
  assert.ok(answer.ok, `expected a success, got ${inspect(answer)}`);
  return answer.value;
}

export const turn = (ms = 0) => new Promise((done) => setTimeout(done, ms));

export const ADDRESS = "me15p7qemeuk7gn0ul62xqaqjzarpzzsd77w8efrq";
export const PROBE = "me1yg603fzc5cfhw5qhudzfzqddlux6qx2eckmvfjr80fkzn8t2cjcssjep5z";
export const HASH = "DFFE0BCA48DA1727BF366654EBF82CF1B0DBC8986D0CD556BA3A714D3C748450";

/**
 * A real ME Pass 4.6.9 answer to sendAuthSign, from an iPhone: the signed
 * whoami on the Mainnet probe that landed as ED445DDD...260A. Public on chain,
 * so its signature is fine in a fixture.
 */
export const FIELD = JSON.parse(readFileSync(new URL("../../chain/test/fixtures/mepass-signed.json", import.meta.url), "utf8"));

/** What the network's REST API answers for a transaction in a block that carried `messages`. */
export const inBlock = (hash, messages, response = {}) => ({
  tx: { "@type": "/cosmos.tx.v1beta1.Tx", body: { messages }, auth_info: { fee: { granter: "" } } },
  tx_response: { txhash: hash, height: "100", code: 0, raw_log: "", gas_used: "165327", timestamp: "2026-12-11T03:06:27Z", events: [], ...response },
});

/** One contract call as the network's REST API writes it. */
export const callIn = (sender, contract, msg, funds = []) => ({ "@type": "/cosmwasm.wasm.v1.MsgExecuteContract", sender, contract, msg, funds });

/** A `fetch` over a network where every transaction asked for is in a block already, as `answer` says. */
export const landedFetch = (answer) => async (url) => {
  const listed = decodeURIComponent(url).includes("events=tx.hash");
  return { status: 200, text: async () => JSON.stringify(listed ? { total: "1", tx_responses: [] } : answer) };
};

/**
 * A fake ME Pass container: records every posted string and answers through
 * MeConnect on request. With `address`, it answers getUserInfo at once with it.
 */
export function fakeHost(post, options = {}) {
  const host = {};
  const sent = [];
  const answered = new Set();
  const meConnect = (message) => host.MeConnect(message);
  const answer = (index, params, method) => {
    answered.add(index);
    return meConnect(JSON.stringify({ method: method ?? sent[index]?.method, params: { methodId: sent[index]?.params.methodId, ...params } }));
  };
  host.jsToApp = {
    postMessage: (payload) => {
      const request = JSON.parse(payload);
      sent.push(request);
      const returned = post?.(payload);
      if (options.address !== undefined && request.method === "getUserInfo") answer(sent.length - 1, { result: true, address: options.address });
      return returned;
    },
  };
  /** Waits for the next unanswered call of `method` and answers it. */
  const answerNext = async (method, params) => {
    const open = () => sent.findIndex((request, index) => request.method === method && !answered.has(index));
    for (let tries = 0; tries < 100 && open() < 0; tries += 1) await turn(1);
    assert.ok(open() >= 0, `no ${method} call was posted`);
    return answer(open(), params);
  };
  return { host, sent, answer, answerNext, meConnect };
}
