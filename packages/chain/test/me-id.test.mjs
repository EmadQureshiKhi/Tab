import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import { chainConfig, classifyMeIdAnswer, lookupTier, readMeId, tierOf, whois } from "../dist/index.js";

// Real REST answers recorded by deploy/did-check.mjs on testnet.
const recorded = JSON.parse(readFileSync(new URL("../../../deploy/records/testnet-did-check.json", import.meta.url), "utf8"));
const KNOWN = recorded.subjects.known_level_two;
const SUB = recorded.subjects.sub_account;
const FRESH = recorded.subjects.fresh_random;

const value = (result) => {
  assert.ok(result.ok, result.ok ? "" : result.error.message);
  return result.value;
};

test("a known level-two ME ID is found, tier 2, with its region and sub-account", () => {
  const answer = recorded.rest.known_level_two;
  const lookup = value(classifyMeIdAnswer(KNOWN, answer.status, answer.body));
  assert.equal(lookup.found, true);
  assert.deepEqual(lookup.id, {
    did: "1000000000001",
    address: KNOWN,
    active: true,
    kycLevel: 2,
    regionId: "me_earth",
    subAccount: SUB,
  });
  assert.equal(lookupTier(lookup), 2);
  assert.equal("pubkey" in lookup.id, false, "DidInfo.pubkey is never exposed");
});

test("code 111 is not found, for a fresh address and for a sub-account", () => {
  for (const name of ["fresh_random", "sub_account"]) {
    const answer = recorded.rest[name];
    assert.deepEqual(value(classifyMeIdAnswer(recorded.subjects[name], answer.status, answer.body)), { found: false });
  }
  assert.equal(lookupTier({ found: false }), 0);
});

test("an invalid address and any other error are errors, never not found", () => {
  const invalid = classifyMeIdAnswer("me1invalid", recorded.rest.invalid.status, recorded.rest.invalid.body);
  assert.equal(invalid.ok, false);
  assert.equal(invalid.error.code, "ME_ID_READ_FAILED");
  assert.equal(invalid.error.retryable, false);
  const outage = classifyMeIdAnswer(FRESH, 500, { code: 2, message: "codespace did code 1110: other" });
  assert.equal(outage.ok, false);
  assert.equal(outage.error.retryable, true);
  assert.equal(classifyMeIdAnswer(FRESH, 500, { code: 2, message: "rpc error: codespace did code 111: DID not found" }).ok, false);
  assert.equal(classifyMeIdAnswer(FRESH, 502, "<html>bad gateway</html>").ok, false);
  assert.equal(classifyMeIdAnswer(FRESH, 404, {}).ok, false);
});

const info = (overrides) => ({
  info: {
    did: "42",
    address: KNOWN,
    status: "DID_STATUS_ACTIVE",
    regionId: "ken",
    kycLevel: "KYC_LEVEL_ONE",
    sub_account: "",
    ...overrides,
  },
});

test("strict enums: names (trimmed) or numbers, and nothing else", () => {
  assert.equal(value(classifyMeIdAnswer(KNOWN, 200, info({ status: "DID_STATUS_ACTIVE " }))).id.active, true);
  assert.equal(value(classifyMeIdAnswer(KNOWN, 200, info({ status: 0 }))).id.active, false);
  assert.equal(value(classifyMeIdAnswer(KNOWN, 200, info({ kycLevel: 5 }))).id.kycLevel, 5);
  assert.equal(value(classifyMeIdAnswer(KNOWN, 200, info({ kycLevel: "KYC_LEVEL_FIVE" }))).id.kycLevel, 5);
  assert.equal(value(classifyMeIdAnswer(KNOWN, 200, info({ kycLevel: undefined, kyc_level: "KYC_LEVEL_TWO" }))).id.kycLevel, 2);
  for (const bad of [
    { status: "DID_STATUS_SUSPENDED" },
    { status: 2 },
    { status: undefined },
    { status: true },
    { kycLevel: "KYC_LEVEL_SIX" },
    { kycLevel: 6 },
    { kycLevel: -1 },
    { kycLevel: null },
    { did: "" },
    { address: "" },
  ]) {
    const result = classifyMeIdAnswer(KNOWN, 200, info(bad));
    assert.equal(result.ok, false, JSON.stringify(bad));
    assert.equal(result.error.code, "ME_ID_READ_FAILED");
  }
  assert.equal(classifyMeIdAnswer(KNOWN, 200, { other: 1 }).ok, false);
});

test("the record must name the queried address; a sub-account match is not found", () => {
  const other = classifyMeIdAnswer(KNOWN, 200, info({ address: SUB }));
  assert.equal(other.ok, false);
  assert.match(other.error.message, /not the queried address/);
  assert.deepEqual(value(classifyMeIdAnswer(SUB, 200, info({ sub_account: SUB }))), { found: false });
});

test("tiers: inactive or level 0 is 0, level 1 is 1, levels 2 to 5 are 2", () => {
  assert.equal(tierOf({ active: false, kycLevel: 5 }), 0);
  assert.equal(tierOf({ active: true, kycLevel: 0 }), 0);
  assert.equal(tierOf({ active: true, kycLevel: 1 }), 1);
  for (const level of [2, 3, 4, 5]) assert.equal(tierOf({ active: true, kycLevel: level }), 2);
});

/** A fetch answering one recorded body per path. */
function fetchFrom(routes) {
  const calls = [];
  const fetch = async (url) => {
    calls.push(url);
    const route = routes.find(([pattern]) => url.includes(pattern));
    if (route === undefined) throw new Error(`no route for ${url}`);
    const [, status, body] = route;
    return { status, text: async () => (typeof body === "string" ? body : JSON.stringify(body)) };
  };
  return { fetch, calls };
}

test("readMeId reads REST through the configured endpoint and fetch", async () => {
  const { fetch, calls } = fetchFrom([
    [KNOWN, 200, recorded.rest.known_level_two.body],
    [FRESH, 500, recorded.rest.fresh_random.body],
  ]);
  const config = value(chainConfig("testnet", { restUrl: "https://proxy.example/rest/", fetch }));
  assert.equal(value(await readMeId(config, KNOWN)).found, true);
  assert.equal(value(await readMeId(config, FRESH)).found, false);
  assert.equal(calls[0], `https://proxy.example/rest/metaearth/did/did?address=${KNOWN}`);
  assert.equal((await readMeId(config, "not-an-address")).ok, false);
});

test("readMeId retries a proxy's bare 502 and reports a dead endpoint as retryable", async () => {
  let attempts = 0;
  const flaky = async () => {
    attempts += 1;
    return attempts < 2 ? { status: 502, text: async () => "bad gateway" } : { status: 200, text: async () => JSON.stringify(recorded.rest.known_level_two.body) };
  };
  const config = value(chainConfig("testnet", { fetch: flaky }));
  assert.equal(value(await readMeId(config, KNOWN)).found, true);
  assert.equal(attempts, 2);

  const dead = value(chainConfig("testnet", { fetch: async () => { throw new TypeError("fetch failed"); } }));
  const failed = await readMeId(dead, KNOWN);
  assert.equal(failed.ok, false);
  assert.equal(failed.error.retryable, true);
});

test("whois reads the probe's typed answer", async () => {
  const probe = "me1gdp5xs6rgdp5xs6rgdp5xs6rgdp5xs6rgdp5xs6rgdp5xs6rgdps4d4xez";
  const answers = recorded.tab_probe.whois;
  const chain = {
    smartQuery: async (contract, msg) => {
      assert.equal(contract, probe);
      const name = Object.entries(recorded.subjects).find(([, address]) => address === msg.whois.address)?.[0];
      return answers[name].ok ? { ok: true, value: answers[name].data } : { ok: false, error: { code: "CONTRACT_ERROR", message: answers[name].error } };
    },
  };
  const found = value(await whois(chain, probe, KNOWN));
  assert.equal(found.tier, 2);
  assert.equal(found.lookup.found, true);
  assert.equal(found.lookup.id.kycLevel, 2);
  assert.equal(found.lookup.id.subAccount, SUB);
  assert.deepEqual(value(await whois(chain, probe, SUB)).lookup, { found: false });
  assert.equal((await whois(chain, probe, "me1invalid")).ok, false);
  const odd = { smartQuery: async () => ({ ok: true, value: { address: KNOWN, lookup: "not_found", tier: 7 } }) };
  assert.equal((await whois(odd, probe, KNOWN)).ok, false);
  const refused = { smartQuery: async () => ({ ok: false, error: { code: "READ_FAILED" } }) };
  assert.equal((await whois(refused, probe, KNOWN)).error.code, "READ_FAILED");
});
