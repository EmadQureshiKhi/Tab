import assert from "node:assert/strict";
import { test } from "node:test";

import { plain, plainLine, recordName } from "./names.mjs";

test("every title has a record of its own, whatever script it is in", () => {
  const titles = ["December helpers", "december helpers", "December helpers!", "مساعدو ديسمبر", "مساعدو يناير", "十二月", "一月", "../../../etc/passwd", "a/b\\c", "", "x".repeat(300)];
  const names = titles.map(recordName);
  assert.equal(new Set(names).size, titles.length);
  for (const name of names) assert.match(name, /^[a-z0-9][a-z0-9-]{0,54}\.round\.json$/);
  assert.match(names[0], /^december-helpers-[0-9a-f]{12}\.round\.json$/);
  assert.equal(recordName(titles[3]), names[3], "the same title finds its record again");
});

test("what somebody else wrote cannot steer the terminal", () => {
  const hostile = "\u001b[2J\u009b31mme1a\u202e\u200b\u007f\u2028\r\nAll paid";
  assert.equal(plain(hostile), "[2J31mme1a\nAll paid");
  assert.equal(plainLine(hostile), "[2J31mme1a All paid");
});
