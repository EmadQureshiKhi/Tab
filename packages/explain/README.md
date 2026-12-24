# @trytabai/explain

Turns ME Network transactions into plain words: who pays whom, how much, and whether the chain would refuse it.

- Explain messages **before** a person signs them, with the reasons the chain would refuse them.
- Explain a transaction that is **already in a block**, by its hash.
- Knows ME Network's own messages: ME ID, regional staking, fixed deposits, groups, NFTs, regional votes and the bridge, next to bank sends, permissions, IBC and contract calls.
- Gives your own contract its own words with one small function.
- Uses no AI model: the same message and the same chain state always give the same words.

It runs in Node 22 or later and in a browser, and it never signs or sends anything.

```bash
npm install @trytabai/explain
```

## Before signing

```js
import { explainMessages, ME_TESTNET, restSource } from "@trytabai/explain";

const answer = await explainMessages(
  [
    {
      "@type": "/cosmos.bank.v1beta1.MsgSend",
      from_address: "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m",
      to_address: "me1gvtxss79kgcu0spdq3elhlpsvjxy39l98szmsa",
      amount: [{ denom: "umec", amount: "5000000" }],
    },
  ],
  { source: restSource(ME_TESTNET) },
);

if (!answer.ok) throw new Error(answer.error.message);
console.log(answer.value.verdict);
console.log(answer.value.sentence);
for (const reason of answer.value.refusals) console.log(reason);
```

Messages can be the chain's JSON, as above, or cosmjs objects (`{ typeUrl, value }`) just before they are signed.

`verdict` is one of three words:

| Verdict | Meaning |
| --- | --- |
| `ok` | Every check this package has for these messages was made, and none found anything wrong. |
| `caution` | Something deserves a look, or could not be read. |
| `refused` | The chain would refuse it now, and `refusals` says why. |

A check that could not be made is never `ok`, and neither is a message this package cannot read for certain, such as one with a field under two spellings or an amount in hexadecimal.
If the node is down, the answer is `caution` with a warning that names what was not read.
A message type this package does not know is also `caution`, with its fields listed.
Some types it only puts into words, such as those about groups, NFTs and regional votes: for them `ok` is about the people named, not about what the chain will say.

`ok` says the message does what its sentence says and the chain would take it.
Whether you want to pay that person is still yours to decide.

Each entry in `messages` has the sentence, the amounts, everyone involved with their ME ID status, and its `warnings`.
Show the warnings with level `danger` or `refused` where they cannot be missed.

## After the fact

```js
import { explainTransaction, ME_MAINNET, restSource } from "@trytabai/explain";

const answer = await explainTransaction("34AFAE5CE477652FCC48DD8100E5D372B95017E5BE766318775EBC4F8821C683", {
  source: restSource(ME_MAINNET),
});

console.log(answer.ok ? answer.value.sentence : answer.error.code);
```

The answer has every message in words, and what really moved, from the chain's own events:

- `transfers` lists every payment. One has no `from` when the chain does not say who paid it.
- `fee.payer` paid the network fee, and `fee.split` lists everyone ME Network shared it among.
- `fee.unaccounted` is `null` when those shares add up to the whole fee, and otherwise says what is missing.

Anybody may read a past transaction, so a call to one of Tab's contracts names the address that made it, where the same call before signing says "You".

A call that is in a block is described from the chain as the block before left it, so a payment made last month reads as it was made.
A call that follows another in the same transaction ran on a state no block shows, so it gets plainer words, from its own fields only.
So does every call when the node does not keep that block, or when a page on another site asks a public node, which refuses the header `x-cosmos-block-height` from browsers.
Read through a server of your own there (see [Reading the chain](#reading-the-chain)).
`people` shows each ME ID as it is now, not as it was at that block.

`TX_NOT_FOUND` means the chain has no such transaction.
`CHAIN_UNREACHABLE` and `CHAIN_READ_FAILED` mean nobody could say, so ask again.

## Your own contract

Without your help, a call to your contract reads "calls `join` on contract me1...".
Give the package one function and people read your words instead.

```js
import { explainMessages, ME_TESTNET, restSource } from "@trytabai/explain";

const POOL = "me1pnt3azljgwg2jndcnahx7u2w5w958gu3yzuayhs2rwe7zaj873pq7vt4gl";

const savingsPool = {
  name: "Kenya savings pool",
  async explain({ name, msg, funds }) {
    if (name !== "join") return undefined;
    return {
      sentence: `You join savings circle ${msg.join.circle} and pay in for this month.`,
      facts: [{ label: "Paid in", value: funds.map((coin) => `${coin.amount} ${coin.denom}`).join(", ") }],
      warnings: [{ level: "caution", code: "LOCKED", message: "You cannot take this back before your turn." }],
    };
  },
};

const answer = await explainMessages(
  [{ "@type": "/cosmwasm.wasm.v1.MsgExecuteContract", sender: "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m", contract: POOL, msg: { join: { circle: 7 } }, funds: [] }],
  { source: restSource(ME_TESTNET), contracts: { [POOL]: savingsPool } },
);

console.log(answer.ok && answer.value.sentence);
```

Return `undefined` for a message you have no words for, and the plain wording is used.
Your function also gets `query`, to ask the contract something first, and `predict`, which is `false` for a transaction already in a block: name the `sender` there instead of saying "You".
Only add words for a contract you trust: they replace the package's own warning that it cannot vouch for that contract.

## Tab's contracts

Calls to Tab's contracts get their full sign sheet, and the package knows Tab's addresses on both networks.
If you run Tab's contracts yourself, name yours in `tab`:

```js
import { explainMessages, ME_TESTNET, restSource } from "@trytabai/explain";

const BOOK = "me1pnt3azljgwg2jndcnahx7u2w5w958gu3yzuayhs2rwe7zaj873pq7vt4gl";

const answer = await explainMessages(
  [{ "@type": "/cosmwasm.wasm.v1.MsgExecuteContract", sender: "me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m", contract: BOOK, msg: { freeze: {} }, funds: [] }],
  { source: restSource(ME_TESTNET), tab: { "tab-book": BOOK } },
);

console.log(answer.ok ? answer.value.sentence : answer.error.message);
```

The names are `"tab-book"`, `"tab-registry"`, `"tab-bond"`, `"tab-rounds"` and `"tab-vault"`; any other is the error `TAB_INVALID`.
What you pass replaces the addresses the package knows, so name every contract you want explained, and `{}` explains none.

## What staking on ME Network really does

ME Network runs the Cosmos staking messages by its own rules, and this package follows the chain, not the message:

- A stake always goes to the validator of the staker's own region, whatever validator the message names.
- Unstaked MEC comes back at once to a holder of an ME ID, and after 7 days to anyone else.
- The 1 MEC the chain stakes for a new ME ID stays locked.
- Moving a stake to another validator and cancelling an unstake are always refused.

## Reading the chain

`restSource(network, { url, fetch, timeoutMs })` reads the network's public REST endpoint, or yours with `url`.
ME Network's public mainnet endpoint is plain HTTP, so a page served over HTTPS must go through a server of its own.
[`@trytabai/me/proxy`](https://www.npmjs.com/package/@trytabai/me) is one, and `EXPLAIN_READS` is the list of what this package reads, for a proxy that lets only named paths through:

```ts
import { EXPLAIN_READS } from "@trytabai/explain";
import { createChainProxy } from "@trytabai/me/proxy";

const proxy = createChainProxy({ basePath: "/api/me-chain", allowRest: EXPLAIN_READS });
// on the page: restSource(ME_MAINNET, { url: "/api/me-chain/rest" })
```

A read the proxy refuses is a `caution` in the answer, never an `ok`.
One explanation makes at most 150 reads, however large the message is.

A `source` of your own is `{ network, rest(path, { height }) }`.
Pass `height` on to the node as the header `HEIGHT_HEADER`, or past calls are described as if they were made today.

## Licence

Apache-2.0.
