import assert from "node:assert/strict";
import { test } from "node:test";

import { clientBlock } from "../dist/index.js";

test("an IPv6 customer is one client however an address in the /64 is written", () => {
  for (const address of ["2001:db8:0:1::1", "2001:0db8:0000:0001:ffff:ffff:ffff:ffff", "2001:DB8:0:1:2::3", "2001:db8:0:1::1%en0"]) {
    assert.equal(clientBlock(address), "2001:db8:0:1::/64", address);
  }
  assert.notEqual(clientBlock("2001:db8:0:2::1"), clientBlock("2001:db8:0:1::1"));
  assert.equal(clientBlock("::1"), "0:0:0:0::/64");
});

test("an IPv4 address is itself, also when written as IPv6, and anything else is left alone", () => {
  assert.equal(clientBlock("203.0.113.7"), "203.0.113.7");
  assert.equal(clientBlock("::ffff:203.0.113.7"), "203.0.113.7");
  assert.equal(clientBlock("unknown"), "unknown");
});
