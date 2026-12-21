/**
 * The explainer against its golden outputs, plus the properties the golden
 * table alone cannot show: every message variant of every contract schema is
 * covered, every explained fixture is a valid message by that schema, the
 * output is deterministic and canonical, and nothing ever throws.
 */

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { Ajv } from "ajv";

import {
  EXPLAINED_KINDS,
  EXPLAINED_MESSAGES,
  MERKLE_SAMPLE_SIZE,
  MESSAGES,
  RELEASES,
  canonicalExecute,
  explain,
  limitReads,
  merkleSample,
  type Explanation,
} from "../src/index.js";
import { CASES, CAST, caseVersion, setup } from "./cases.js";
import { ALICE, BOND, BOOK, FakeMeIds, REGISTRY, ROUNDS, type FakeTrees } from "./world.js";

const here = dirname(fileURLToPath(import.meta.url));
const REPO = join(here, "..", "..", "..");
const golden = JSON.parse(readFileSync(join(here, "golden", "explanations.json"), "utf8")) as {
  cast: Record<string, string>;
  cases: Record<string, Explanation>;
};

/**
 * A contract's execute schema: today's from `contracts/schema`, or, for the
 * older release still live (tab-book 0.5.0, tab-registry 0.2.0, tab-bond
 * 0.3.0, tab-rounds 0.3.0), the one generated at that release, kept in
 * `test/schema-older`. Tab Vault has one release.
 */
const schemaPath = (kind: string, release: "newer" | "older"): string =>
  release === "older" && kind in RELEASES ? join(here, "schema-older", kind, "execute.json") : join(REPO, "contracts", "schema", kind, "raw", "execute.json");
const schemaOf = (kind: string, release: "newer" | "older"): { oneOf: { required: string[] }[] } =>
  JSON.parse(readFileSync(schemaPath(kind, release), "utf8")) as { oneOf: { required: string[] }[] };
const schemaVariants = (kind: string, release: "newer" | "older" = "newer"): string[] =>
  schemaOf(kind, release)
    .oneOf.map((variant) => variant.required[0] ?? "")
    .sort();
const RELEASE_NAMES = ["newer", "older"] as const;
/** Which release a case's world runs for its contract, or `undefined` when its version read fails. */
const releaseOf = (c: (typeof CASES)[number]): "newer" | "older" | undefined => {
  const version = caseVersion(c);
  if (version === undefined) return undefined;
  const releases = RELEASES[c.kind as keyof typeof RELEASES];
  if (releases === undefined) return "newer";
  return version === releases.older ? "older" : "newer";
};

test("every case matches its golden explanation", async (t) => {
  assert.deepEqual(golden.cast, CAST, "the golden cast is current");
  assert.deepEqual(Object.keys(golden.cases).sort(), CASES.map((c) => c.name).sort(), "one golden entry per case");
  for (const c of CASES) {
    await t.test(c.name, async () => {
      const { input, host } = setup(c);
      const actual = JSON.parse(JSON.stringify(await explain(input, host))) as Explanation;
      assert.deepEqual(actual, golden.cases[c.name]);
    });
  }
});

test("the explainer covers exactly the execute messages of both live releases of each contract", () => {
  for (const kind of EXPLAINED_KINDS) {
    const variants = [...new Set([...schemaVariants(kind, "newer"), ...schemaVariants(kind, "older")])].sort();
    assert.deepEqual([...EXPLAINED_MESSAGES[kind]].sort(), variants, `${kind} explainers`);
    assert.deepEqual(Object.keys(MESSAGES[kind]).sort(), variants, `${kind} message shapes`);
  }
});

test("every message variant has an explained golden case on each release that takes it, and on the one that does not", () => {
  for (const kind of EXPLAINED_KINDS) {
    for (const variant of EXPLAINED_MESSAGES[kind]) {
      for (const release of RELEASE_NAMES) {
        // Tab Vault has one release; the other three have the same variants in both, so both are checked.
        if (kind === "tab-vault" && release === "older") continue;
        const covered = CASES.some((c) => {
          const result = golden.cases[c.name];
          return c.kind === kind && releaseOf(c) === release && result?.status === "explained" && result.message === variant;
        });
        assert.ok(covered, `${kind} ${variant} has an explained case on its ${release} release`);
      }
    }
  }
});

test("every explained fixture is valid by its release's JSON schema, or its sheet says the contract refuses it", () => {
  const ajv = new Ajv({ strict: false, validateFormats: false, allErrors: true });
  const validators = new Map<string, ReturnType<typeof ajv.compile>>();
  const validator = (kind: string, release: "newer" | "older") => {
    const key = `${kind}/${release}`;
    let found = validators.get(key);
    if (found === undefined) {
      found = ajv.compile(schemaOf(kind, release));
      validators.set(key, found);
    }
    return found;
  };
  let refusedByRelease = 0;
  for (const c of CASES) {
    const { input } = setup(c);
    const result = golden.cases[c.name];
    if (result?.status !== "explained") continue;
    const release = releaseOf(c);
    if (release === undefined) continue;
    const validate = validator(c.kind, release);
    if (validate(input.msg)) continue;
    // A message (or field) only the other release takes: explained, with the refusal named.
    refusedByRelease += 1;
    assert.ok(
      result.warnings.some((warning) => warning.level === "refused"),
      `${c.name}: not valid for ${c.kind} ${release} (${JSON.stringify(validate.errors?.[0])}) and the sheet names no refusal`,
    );
  }
  assert.ok(refusedByRelease > 0, "some cases send a message only the other release takes");
});

test("a message that is not valid by the schema is never explained", () => {
  const ajv = new Ajv({ strict: false, validateFormats: false });
  for (const c of CASES) {
    const result = golden.cases[c.name];
    if (result?.status !== "cannot_explain" || !["UNKNOWN_MESSAGE", "MALFORMED_MESSAGE"].includes(result.code)) continue;
    // Schema-valid but semantically unexplainable shapes (a leading zero, a negative amount) are refused by our stricter shapes.
    for (const release of RELEASE_NAMES) {
      const validate = ajv.compile(schemaOf(c.kind, release));
      if (validate(setup(c).input.msg)) assert.match(result.reason, /decimal string|whole number/, c.name);
    }
  }
});

test("every cannot-explain result tells the signer not to sign blindly", () => {
  for (const [name, result] of Object.entries(golden.cases)) {
    if (result.status === "cannot_explain") {
      assert.equal(result.sentence, "Tab cannot explain this message. Do not sign it blindly.", name);
      assert.ok(result.reason.length > 0, name);
    }
  }
});

test("the message hash is the canonical execute hash, whatever the key order", async () => {
  const c = CASES.find((item) => item.name === "book settle exactly what is due");
  assert.ok(c !== undefined);
  const { input, host } = setup(c);
  const reordered = { ...input, msg: { settle: { through_seq: 4, denom: "umec", service_id: "tab.demo.a", did: "2612129581092" } } };
  const a = await explain(input, host);
  const b = await explain(reordered, host);
  assert.equal(a.status, "explained");
  assert.equal(b.status, "explained");
  if (a.status !== "explained" || b.status !== "explained") return;
  assert.equal(a.canonical.message_hash, b.canonical.message_hash);
  assert.equal(a.canonical.msg_json, '{"settle":{"denom":"umec","did":"2612129581092","service_id":"tab.demo.a","through_seq":4}}');
  assert.equal(JSON.stringify(JSON.parse(a.canonical.msg_json)), a.canonical.msg_json, "signing JSON.parse(msg_json) sends the canonical bytes");
  const again = canonicalExecute({ chainId: input.chain_id, contract: input.contract, sender: input.sender, funds: input.funds, msg: JSON.parse(a.canonical.msg_json) });
  assert.ok(again.ok);
  if (again.ok) assert.equal(again.value.message_hash, a.canonical.message_hash);
});

test("explaining twice gives the same output, and the reads stay within the deployment", async () => {
  for (const c of CASES) {
    const first = setup(c);
    const second = setup(c);
    assert.deepEqual(JSON.parse(JSON.stringify(await explain(first.input, first.host))), JSON.parse(JSON.stringify(await explain(second.input, second.host))), c.name);
    for (const call of first.chain.calls) {
      assert.ok(Object.values(first.host.deployment).includes(call.contract), `${c.name} queried only Tab's contracts`);
    }
  }
});

test("a reader that throws does not escape: the result is explicit", async () => {
  const c = CASES.find((item) => item.name === "book settle exactly what is due");
  assert.ok(c !== undefined);
  const { input, host } = setup(c);
  const result = await explain(input, {
    ...host,
    chain: {
      smart: async () => {
        throw new Error("socket hang up");
      },
    },
  });
  assert.equal(result.status, "cannot_explain");
  if (result.status === "cannot_explain") {
    assert.equal(result.code, "EXPLAINER_FAILED");
    assert.match(result.reason, /socket hang up/);
  }
});

test("money lines always name a recipient kind and never a float", () => {
  for (const [name, result] of Object.entries(golden.cases)) {
    if (result.status !== "explained") continue;
    for (const line of [...result.recipients, ...result.parties]) {
      assert.ok(["person", "tab_contract", "account", "agent_key", "module_account", "invalid"].includes(line.holder), name);
      if (line.amount !== null) assert.match(line.amount.base, /^(0|[1-9][0-9]*)$/, name);
      if (line.holder !== "person") assert.equal(line.me_id, null, name);
    }
    for (const { amount } of result.amounts) assert.match(amount.base, /^(0|[1-9][0-9]*)$/, name);
  }
});

test("limitReads keeps at most the given number of ME ID reads in flight", async () => {
  let inFlight = 0;
  let peak = 0;
  const slow = new FakeMeIds({});
  const reader = limitReads(
    {
      async read(address) {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await new Promise((resolve) => setTimeout(resolve, 2));
        inFlight -= 1;
        return slow.read(address);
      },
    },
    3,
  );
  await Promise.all(Array.from({ length: 20 }, (_, index) => reader.read(`${ALICE}${index}`)));
  assert.equal(peak, 3);
  assert.equal(slow.reads.length, 20);
});

test("the Merkle approve sample is bounded, deterministic and keeps the largest lines", () => {
  const amounts = Array.from({ length: 5_000 }, (_, index) => BigInt(1_000 + (index % 7)) + (index === 4_321 ? 10n ** 12n : 0n));
  const sample = merkleSample(amounts);
  assert.equal(sample.length, MERKLE_SAMPLE_SIZE);
  assert.deepEqual(sample, merkleSample(amounts), "the same tree samples the same leaves");
  assert.deepEqual([...sample].sort((a, b) => a - b), sample, "in index order");
  assert.equal(new Set(sample).size, sample.length, "no leaf twice");
  assert.ok(sample.includes(4_321), "the largest line is always shown");
  assert.ok(sample.includes(0) && sample.some((index) => index > 4_000), "the spread reaches both ends");
  assert.deepEqual(merkleSample([5n, 1n, 3n]), [0, 1, 2], "a small tree is shown whole");
});

test("Merkle sheets read the published tree only where it matters", async () => {
  for (const [name, reads] of [
    ["rounds seal_tree checked against the published tree", [5]],
    ["rounds approve_split of a Merkle tree", [6]],
    ["rounds claim two leaves", []],
    ["rounds approve_split", []],
  ] as const) {
    const c = CASES.find((item) => item.name === name);
    assert.ok(c !== undefined, name);
    const { input, host } = setup(c);
    await explain(input, host);
    assert.deepEqual((host.trees as FakeTrees).reads, reads, name);
  }
});

test("a settle_batch of one tab names the same recipients as the settle of that tab", async () => {
  for (const [single, batch] of [
    ["book settle a service that collects at a Tab contract", "book settle_batch of a service that collects at a Tab contract"],
    ["book settle a financed tab", "book settle_batch of a financed tab"],
  ] as const) {
    const one = CASES.find((c) => c.name === single);
    const many = CASES.find((c) => c.name === batch);
    assert.ok(one !== undefined && many !== undefined, single);
    const ready = [setup(one), setup(many)];
    const [a, b] = await Promise.all(ready.map((r) => explain(r.input, r.host)));
    assert.ok(a !== undefined && b !== undefined);
    assert.equal(a.status, "explained");
    assert.equal(b.status, "explained");
    if (a.status !== "explained" || b.status !== "explained") return;
    const shape = (result: typeof a) => result.recipients.map((line) => [line.role, line.address, line.amount?.base ?? null, line.note]);
    assert.deepEqual(shape(b), shape(a), single);
    assert.deepEqual(
      b.warnings.filter((w) => w.code === "PAYS_OWNER"),
      a.warnings.filter((w) => w.code === "PAYS_OWNER"),
      single,
    );
  }
});

test("the contracts named in the cast are the deployment", () => {
  assert.equal(CAST["BOOK"], BOOK);
  assert.equal(CAST["ROUNDS"], ROUNDS);
});

test("a sheet reads each contract's version at most once, and only where its rules differ", async () => {
  for (const [name, reads] of [
    ["bond request_withdraw on tab-bond 0.4.0 with tab-book 0.6.0", [BOND, BOOK]],
    ["book resolve_expired with a silent owner on tab-book 0.6.0", [BOOK]],
    ["book set_guardian", []],
    ["registry queue_change set_book_terms", [REGISTRY, BOOK]],
  ] as const) {
    const c = CASES.find((item) => item.name === name);
    assert.ok(c !== undefined, name);
    const { input, host, chain } = setup(c);
    await explain(input, host);
    assert.deepEqual([...chain.versionReads].sort(), [...reads].sort(), name);
  }
});

test("a version reader that throws leaves the version unknown, said plainly", async () => {
  const c = CASES.find((item) => item.name === "book settle on tab-book 0.6.0 keeps the cover pool's share of the fee");
  assert.ok(c !== undefined);
  const { input, host, chain } = setup(c);
  const result = await explain(input, {
    ...host,
    chain: {
      smart: (contract, query) => chain.smart(contract, query),
      contractVersion: async () => {
        throw new Error("socket hang up");
      },
    },
  });
  assert.equal(result.status, "explained");
  if (result.status !== "explained") return;
  assert.equal(result.complete, false);
  assert.ok(result.warnings.some((warning) => warning.code === "VERSION_UNKNOWN" && /socket hang up/.test(warning.message)));
});
