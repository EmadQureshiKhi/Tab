/** `tab agent connect`: an agent asks a person with a code, and says what they approved. */

import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { fromHex, toBase64 } from "@cosmjs/encoding";
import { agentAddressFromPubkey, connectKeyBytes, readConnectCode, verifyAddAgentConsent, verifyConnectRequest } from "@tabai/chain";
import { FakeMeChain } from "@tabai/chain/testing";

import { ME_MAINNET, ME_TESTNET } from "@tabai/shared";

import { parseCaps } from "../dist/cli/agent-connect.js";
import { runCli } from "../dist/cli/index.js";
import { personOf, relayOf, value } from "./connect-world.mjs";

const NAME = "Research bot";

function world({ bookVersion = "0.6.0" } = {}) {
  const chain = new FakeMeChain({ bookVersion });
  const relay = relayOf(chain);
  const home = mkdtempSync(join(tmpdir(), "tab-connect-"));
  const env = { HOME: home, ME_CHAIN_ID: "mechain_400-1", TAB_BOOK_ADDRESS: chain.book, TAB_REGISTRY_ADDRESS: chain.registry, INDEXER_API_URL: "https://relay.example" };
  const out = [];
  const err = [];
  /** Runs the command; `meanwhile(look)` happens at its every wait, counted from 1. */
  const run = async (args = [], meanwhile = () => undefined) => {
    out.length = 0;
    err.length = 0;
    let look = 0;
    const code = await runCli(["agent", "connect", ...args], {
      io: { out: (line) => out.push(line), err: (line) => err.push(line) },
      env,
      cwd: home,
      chain,
      apiFetch: relay.fetch,
      now: () => chain.time * 1000,
      wait: async (ms) => {
        chain.advance(Math.ceil(ms / 1000));
        look += 1;
        assert.ok(look < 1_000, "it ends");
        await meanwhile(look);
      },
    });
    return { code, out: out.join("\n"), err: err.join("\n"), looks: look };
  };
  const held = () => [...relay.requests.values()].at(-1);
  /** The code as the terminal shows it, read back as Tab does. */
  const shown = () => readConnectCode(/Code {7}(\S+)/.exec(err.join("\n"))?.[1] ?? "");
  const looksAt = (person) => held().people.set(person.did, null);
  const approve = async (person, changes = {}) => {
    const { payload, publicKey, signature, people } = held();
    const request = value(verifyConnectRequest(payload, fromHex(publicKey), fromHex(signature)));
    const pubkey = connectKeyBytes(request.key);
    const consent = fromHex(people.get(person.did));
    assert.ok(verifyAddAgentConsent({ chainId: request.chainId, book: request.book, ownerDid: person.did }, pubkey, consent));
    const agent = value(agentAddressFromPubkey(pubkey));
    value(
      await person.signer.executeContract(request.book, {
        add_agent: {
          agent,
          pubkey: request.key,
          caps: request.caps.map(({ denom, max }) => ({ denom, max_spend: max })),
          expiry: chain.time + request.lasts,
          label: request.name,
          signature: toBase64(consent),
          services: request.services,
          ...changes,
        },
      }),
    );
    return { agent, request };
  };
  return { chain, relay, env, home, run, held, shown, looksAt, approve, err };
}

test("the code is shown, whoever opens it gets the consent, and what they approved is what is said", async () => {
  const w = world();
  const ada = personOf(w.chain, "11");
  let made;
  const answer = await w.run(["--name", NAME, "--max", "5000000umec", "--expiry", "7d", "--services", "tab.explain,tab.watch", "--json"], async (look) => {
    if (look === 1) {
      assert.equal(w.shown(), w.held().code, "the code is there before anybody has to act");
      assert.match(w.err.join("\n"), new RegExp(`Page {7}https://tabai\\.tech/approve/\\S+\\?chain=mechain_400-1`));
      assert.match(w.err.join("\n"), new RegExp(`Key {8}${agentAddressFromPubkey(connectKeyBytes(JSON.parse(w.held().payload).key)).value}`), "to compare with the page");
      assert.match(w.err.join("\n"), /0\.05 MEC at most, until .* UTC, for tab\.explain, tab\.watch, on ME Network Testnet/);
    }
    if (look === 2) w.looksAt(ada);
    // Lowered and narrowed on Tab's page.
    if (look === 4) made = await w.approve(ada, { caps: [{ denom: "umec", max_spend: "4000000" }], services: ["tab.explain"] });
  });
  assert.equal(answer.code, 0, answer.err);
  assert.equal(made.request.kind, "agent");
  assert.equal(made.request.name, NAME);
  assert.equal(made.request.lasts, 7 * 86_400);
  const result = JSON.parse(answer.out);
  assert.deepEqual(
    { ...result, expiry: undefined, mnemonicFile: undefined },
    { action: "approved", agent: made.agent, did: ada.did, label: NAME, caps: [{ denom: "umec", max: "4000000", spent: "0" }], expiry: undefined, services: ["tab.explain"], owner: ada.address, mnemonicFile: undefined, chainId: "mechain_400-1", book: w.chain.book },
  );
  const file = join(w.home, ".tab", "keys", `testnet-${made.agent}.mnemonic`);
  assert.equal(result.mnemonicFile, file);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const words = readFileSync(file, "utf8").trim().split(" ");
  assert.ok(!`${answer.out}${answer.err}`.includes(words.slice(0, 2).join(" ")), "the mnemonic is never printed");
  assert.match(answer.err, new RegExp(`ME ID ${ada.did} is looking at it\\.`));
  assert.match(answer.err, new RegExp(`Approved by ME ID ${ada.did}: 0\\.04 MEC at most, until .* UTC, for tab\\.explain\\.`));
  assert.match(answer.err, new RegExp(`TAB_AGENT_FEE_GRANTER=${ada.address}`));
  assert.ok(answer.err.includes(`  TAB_AGENT_MNEMONIC_FILE=${file} tab authorise tab.explain --denom umec --max 4000000`));
  assert.ok(answer.err.includes(`  TAB_AGENT_MNEMONIC_FILE=${file} tab connect`));

  // Run again with that key: nothing is asked, and it says where it stands.
  w.env.TAB_AGENT_MNEMONIC_FILE = file;
  const asked = w.relay.requests.size;
  const twice = await w.run(["--name", NAME, "--json"]);
  assert.equal(twice.code, 0);
  assert.equal(JSON.parse(twice.out).action, "already");
  assert.equal(w.relay.requests.size, asked);
});

test("a cap in each currency, where Tab takes both", () => {
  assert.deepEqual(value(parseCaps("5000000, 2000000uusdt", "umec", ME_MAINNET)), [{ denom: "umec", max: "5000000" }, { denom: "uusdt", max: "2000000" }]);
  assert.match(parseCaps("5000000,2000000uusdt", "umec", ME_TESTNET).error.message, /Tab takes no uusdt on ME Network Testnet/);
});

test("two people open it: each gets a consent of their own, and the first on chain has the agent", async () => {
  const w = world();
  const [ada, bo] = [personOf(w.chain, "11"), personOf(w.chain, "12")];
  const answer = await w.run(["--name", NAME, "--json"], async (look) => {
    if (look === 1) [ada, bo].forEach(w.looksAt);
    if (look === 3) await w.approve(bo);
  });
  assert.equal(answer.code, 0);
  assert.equal(JSON.parse(answer.out).did, bo.did);
  assert.equal(JSON.parse(answer.out).services, null);
  assert.match(answer.err, /tab authorise <service_id> --denom umec/);
});

test("turned down, and a code that ran out: nothing is approved, and the same key can ask again", async () => {
  const w = world();
  const ada = personOf(w.chain, "11");
  const declined = await w.run(["--name", NAME, "--json"], (look) => {
    if (look === 2) w.held().declined = true;
  });
  assert.equal(declined.code, 1);
  assert.match(declined.err, /It was turned down\. Nothing was approved\./);
  const { action, mnemonicFile, agent } = JSON.parse(declined.out);
  assert.equal(action, "declined");
  assert.ok(declined.err.includes(`TAB_AGENT_MNEMONIC_FILE=${mnemonicFile} tab agent connect --name 'Research bot'`));
  assert.equal(declined.looks, 2, "it stops at once");

  w.env.TAB_AGENT_MNEMONIC_FILE = mnemonicFile;
  const expired = await w.run(["--name", NAME, "--json"]);
  assert.equal(expired.code, 1);
  assert.deepEqual([JSON.parse(expired.out).action, JSON.parse(expired.out).agent], ["expired", agent]);
  assert.match(expired.err, /The code ran out, and nothing was approved\./);
  assert.equal(readdirSync(join(w.home, ".tab", "keys")).length, 1, "no second key");

  // Signed in the last seconds, on chain just after them.
  const late = await w.run(["--name", NAME, "--json"], async () => {
    const { people, request } = w.held();
    if (people.size === 0) return w.looksAt(ada);
    if (w.chain.time > request.expiresAt + 10 && w.chain.agents.size === 0) await w.approve(ada);
  });
  assert.equal(late.code, 0, late.err);
  assert.equal(JSON.parse(late.out).action, "approved");
});

test("a relay that is down for a while is waited for, and said once", async () => {
  const w = world();
  const ada = personOf(w.chain, "11");
  const answer = await w.run(["--name", NAME], async (look) => {
    w.relay.down = look >= 2 && look <= 6;
    if (look === 7) w.looksAt(ada);
    if (look === 9) await w.approve(ada);
  });
  assert.equal(answer.code, 0, answer.err);
  assert.equal(answer.err.match(/Still waiting:/g)?.length, 1);

  const down = world();
  down.relay.down = true;
  const refused = await down.run(["--name", NAME]);
  assert.equal(refused.code, 1);
  assert.match(refused.err, /try again with it: TAB_AGENT_MNEMONIC_FILE=/);
});

test("a key that was stopped or ran out is not asked for again, and says what to do", async () => {
  const w = world();
  const ada = personOf(w.chain, "11");
  const { out } = await w.run(["--name", NAME, "--expiry", "1h", "--json"], async (look) => {
    if (look === 1) w.looksAt(ada);
    if (look === 3) await w.approve(ada);
  });
  const { mnemonicFile, agent } = JSON.parse(out);
  w.env.TAB_AGENT_MNEMONIC_FILE = mnemonicFile;
  w.chain.advance(3_700);
  assert.match((await w.run(["--name", NAME])).err, /was approved by ME ID \d+ until .* UTC\. They set a later end date/);
  value(await ada.signer.executeContract(w.chain.book, { revoke_agent: { agent } }));
  const stopped = await w.run(["--name", NAME]);
  assert.equal(stopped.code, 1);
  assert.match(stopped.err, /was stopped by ME ID \d+, and a stopped key stays stopped/);
  assert.match((await w.run(["--name", NAME, "--out", "k"])).err, /names this agent's key already/);
});

test("what cannot be asked is refused before a key is made", async () => {
  const w = world();
  for (const [args, message] of [
    [[], /--name says who asks/],
    [["--name", NAME, "--max", "0"], /"0" is not one/],
    [["--name", NAME, "--max", "0.5"], /"0\.5" is not one/],
    [["--name", NAME, "--max", "5umec,6umec"], /umec is there twice/],
    [["--name", NAME, "--max", "5uatom"], /Tab takes no uatom/],
    [["--name", NAME, "--denom", "uatom"], /Tab takes no uatom/],
    [["--name", NAME, "--expiry", "1m"], /between five minutes and a year/],
    [["--name", NAME, "--expiry", "soon"], /is not an expiry/],
    [["--name", NAME, "--services", "Not An Id"], /is not a service id/],
    [["--name", NAME, "--owner-did", "1"], /--owner-did is not one of its options/],
  ]) {
    const answer = await w.run(args);
    assert.equal(answer.code, 1, args.join(" "));
    assert.match(answer.err, message);
  }
  assert.deepEqual(readdirSync(w.home), []);
  assert.equal(w.relay.requests.size, 0);

  // On Mainnet, an agent that may use any service could be used for one nobody reviewed.
  const main = world();
  main.env.ME_CHAIN_ID = "me-chain";
  assert.match((await main.run(["--name", NAME])).err, /asks for the services it buys from by name/);
  assert.deepEqual(readdirSync(main.home), []);

  const old = world({ bookVersion: "0.5.0" });
  const answer = await old.run(["--name", NAME]);
  assert.equal(answer.code, 1);
  assert.match(answer.err, /runs 0\.5\.0, and asking with a code needs 0\.6\.0 or later\. .*tab agent new --owner-did/);
  assert.deepEqual(readdirSync(old.home), []);
});
