import assert from "node:assert/strict";
import { test } from "node:test";

import { payoutsFrom, readPayoutCsv } from "@trytabai/sdk";

import { approveCommand, contractLine, listCsv, listName, plain, plainLine, recordName } from "./names.mjs";

test("every title has a record of its own, whatever script it is in", () => {
  const titles = ["December helpers", "december helpers", "December helpers!", "مساعدو ديسمبر", "مساعدو يناير", "十二月", "一月", "../../../etc/passwd", "a/b\\c", "", "x".repeat(300)];
  const names = titles.map(recordName);
  assert.equal(new Set(names).size, titles.length);
  for (const name of names) assert.match(name, /^[a-z0-9][a-z0-9-]{0,54}\.round\.json$/);
  assert.match(names[0], /^december-helpers-[0-9a-f]{12}\.round\.json$/);
  assert.equal(recordName(titles[3]), names[3], "the same title finds its record again");
});

test("the list the approvers get reads back as the very payouts, whatever is in a note", () => {
  const people = [
    { address: "me1gq79xfsgjc9jlsr0lwseeea70xzjnxq0t9mhdz", baseAmount: 18_000_001n, note: 'Wrote "the guide", twice\nand mapped it' },
    { address: "me1druq45u07kg89z52xkm64qtscj38avqjjk4lmh", baseAmount: 1n },
  ];
  const { payouts } = payoutsFrom(people, { denom: "uusdt" }).value;
  const read = readPayoutCsv(listCsv(payouts), { denom: "uusdt" });
  assert.deepEqual(read.value.payouts.map(({ address, amount, note }) => ({ address, amount, note })), payouts.map(({ address, amount, note }) => ({ address, amount, note })));
  assert.match(listName("December helpers"), /^december-helpers-[0-9a-f]{12}\.list\.csv$/);
});

test("a run says whose contract it uses, and the approvers are sent to the same one", () => {
  const [own, other] = ["me1jpgttdy94c097zw7t6wvweagldueuajfall2x8dq08dcww4fkefs8494dw", "me1yg603fzc5cfhw5qhudzfzqddlux6qx2eckmvfjr80fkzn8t2cjcssjep5z"];
  assert.equal(contractLine(own, "testnet", undefined), `Contract ${own} on testnet, Tab's own`);
  assert.equal(contractLine(other, "testnet", other), `Contract ${other} on testnet, from TAB_ROUNDS_ADDRESS`);
  assert.match(approveCommand(7, "testnet", undefined), /^npx -y @trytabai\/sdk round approve 7 --tree .+ --csv .+ --network testnet --key-file /);
  assert.equal(approveCommand(7, "testnet", other), `TAB_ROUNDS_ADDRESS=${other} ${approveCommand(7, "testnet", undefined)}`);
});

test("what somebody else wrote cannot steer the terminal", () => {
  const hostile = "\u001b[2J\u009b31mme1a\u202e\u200b\u007f\u2028\r\nAll paid";
  assert.equal(plain(hostile), "[2J31mme1a\nAll paid");
  assert.equal(plainLine(hostile), "[2J31mme1a All paid");
});
