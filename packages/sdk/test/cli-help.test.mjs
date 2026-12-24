/** The help, one command's part of it, and the options each command refuses. */

import assert from "node:assert/strict";
import test from "node:test";

import { HELP } from "../dist/cli/help.js";
import { runCli } from "../dist/cli/index.js";

async function run(...args) {
  const out = [];
  const err = [];
  const code = await runCli(args, { io: { out: (line) => out.push(line), err: (line) => err.push(line) }, env: {}, allowBroadcast: false });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

test("a command's --help prints its own part only, and so does `tab help <command>`", async () => {
  const settle = await run("settle", "--help");
  assert.equal(settle.code, 0);
  assert.match(settle.err, /^tab settle\n/);
  assert.match(settle.err, /tab settle --key-file <owner's key file>/);
  assert.match(settle.err, /TAB_DELEGATE_MNEMONIC_FILE/);
  assert.doesNotMatch(settle.err, /webhook|round\.\*|TAB_PREPAY_MAX_BASE_UNITS/);
  assert.equal((await run("help", "settle")).err, settle.err);

  const made = await run("agent", "new", "--help");
  assert.match(made.err, /tab agent new --owner-did/);
  assert.doesNotMatch(made.err, /tab agent update/);
  const both = await run("agent", "--help");
  assert.match(both.err, /tab agent new --owner-did[\s\S]*tab agent update <agent me1\.\.>/);

  for (const whole of [await run(), await run("help"), await run("--help")]) assert.deepEqual([whole.code, whole.err], [0, HELP]);
  for (const unknown of [await run("teleport", "--help"), await run("help", "teleport")]) {
    assert.equal(unknown.code, 1);
    assert.match(unknown.err, /`teleport` is not a command/);
  }
});

test("a command refuses an option it does not read, names it, and does nothing", async () => {
  const cases = [
    [["key", "--key-file", "k"], /^tab key: --key-file is not one of its options, so nothing was done; they are --new, --json \(tab key --help/],
    [["settle", "--service", "tab.demo.a", "--denom", "umec"], /^tab settle: --denom .* --asset/],
    [["settle", "--service", "tab.demo.a", "--key-style", "evm"], /^tab settle: --key-style /],
    [["settle", "--key-file", "k", "--amount", "5"], /^tab settle --key-file: --amount .* --service, --denom/],
    [["settle", "--as", "me1x", "--mode", "agent"], /^tab settle --as: --mode /],
    [["settle", "--service", "tab.demo.a", "--dry-run"], /^tab settle: --dry-run .* --broadcast/],
    // Once this revoked: the option was read only when authorising.
    [["authorise", "--revoke", "tab.demo.a", "--dry-run"], /^tab authorise --revoke: --dry-run /],
    [["connect", "--json"], /^tab connect: --json /],
    [["mcp", "--agent", "me1x"], /^tab mcp: --agent /],
    [["agent", "new", "--owner-did", "1", "--key-file", "k"], /^tab agent new: --key-file /],
    [["agent", "update", "me1x", "--service", "tab.demo.a"], /^tab agent update: --service .* --services/],
    [["cover", "--broadcast"], /^tab cover: --broadcast /],
    [["delegate", "list", "--owner", "me1x", "--key-file", "k"], /^tab delegate list: --key-file /],
    [["webhook", "list", "--types", "round.*"], /^tab webhook list: --types /],
    [["status", "--key-file", "k"], /^tab status: --key-file /],
  ];
  for (const [args, message] of cases) {
    const answer = await run(...args);
    assert.equal(answer.code, 1, args.join(" "));
    assert.match(answer.err, message);
    assert.equal(answer.err.split("\n").length, 1, "one line, and nothing ran");
  }
  // A subcommand nobody knows is what is said, not its options.
  assert.match((await run("cover", "drain", "--all", "1", "--book", "x")).err, /the subcommands are fund and claim/);
});
