# payment-history

A deposit that is smaller for people who pay on time.

Think of a tool library: everyone leaves a deposit, and someone with a good payment history leaves less, or none.
The history comes from [Tab](https://github.com/EmadQureshiKhi/Tab), where services deliver first and people pay later.
Tab's book on ME Network records each payment and whether it was on time, under the person's ME ID, and any contract can read it.

| File | What is in it |
|---|---|
| [`src/standing.rs`](src/standing.rs) | Reads the history and judges it. Copy this file into your own contract |
| [`src/lib.rs`](src/lib.rs) | The deposit desk: sets the deposit, takes it and gives it back |
| [`src/msg.rs`](src/msg.rs) | The messages |
| [`tests/deposits.rs`](tests/deposits.rs) | The desk on a test chain, with a stand-in for the book (`tests/book`) |

## Try it

```sh
cargo test
./build.sh    # artifacts/payment_history.wasm
```

Rust 1.81.0 is needed, and `build.sh` also needs node 20 or newer.
[Starters](https://github.com/EmadQureshiKhi/Tab/tree/main/starters#copy-one) has the two lines to change when you copy this folder out of the repository, and how to put it on testnet.

## What makes a history good

You set two numbers: `streak`, how many of the latest payments must all have been on time, and `min_total`, what they must add up to.
An old lapse is forgiven after a streak of payments on time; a recent one is not.

| Standing | What was found | Deposit |
|---|---|---|
| `good` | The latest payments meet both numbers and nothing is overdue | `reduced`, which can be zero |
| `no_history` | No payment that counts | `full` |
| `too_little` | Payments that count, but fewer or smaller than you ask for | `full` |
| `paid_late` | One of the latest payments was late | `full` |
| `delinquent` | A tab is overdue now | `full` |
| `unreadable` | The book gave no answer this contract can read | `full` |

`good` is the only way to the smaller deposit.
A missing history and an unreadable one are both answers of their own, and the person is still served, at the full deposit.

A payment counts when it went to a service that Tab's curators approved, that had a Bond at stake, and that is not the person's own.
Without that rule, two friends could write each other a good history for the price of the fees.

## Two versions of the book

| | Mainnet | Testnet |
|---|---|---|
| Book | `me1n04g2lhfenrrt60qycxr34xewhlpkh74kqekn5fzcjvfqhu6wz8qzhvg2h` | `me1mmcu5h7zfg9e7ptzqh8hfvaphr95etlr07cfqjt8jattjpklfpts8wfccq` |
| Version when this was written | 1 (tab-book 0.5.0) | 2 (tab-book 0.6.0) |
| Denoms | `umec`, `uusdt` | `umec` |

Version 2 added fields to both answers, among them who owns the service that was paid.
This contract reads both, because its response types name only the fields it uses and ignore the rest.
That is why they are plain structs: `#[cw_serde]` would refuse the first field it does not know, and the contract would stop working the day the book gains one.
On version 1 the owner is not named, so there the approved services and their Bonds are the whole guard against people paying themselves.

## Good to know

- **A contract cannot tell one query error from another.**
  The chain replaces the text with a code, so "this person is not registered" and "the book is broken" look the same.
  The contract asks for the payments first, because for someone unknown those are an empty list and not an error.
- **Overdue is what the book has marked.**
  A tab past its date counts as overdue once someone has marked it on Tab, which Tab's keeper does on a schedule.
- **The book lists the oldest payment first**, 100 at a time, and keeps the last 512 for each person and denom.
  This contract reads to the end, at most six pages, so a long history costs more gas.
- **The history belongs to the person.**
  It is kept under the ME ID number, so it follows them to a new address, and so does the one deposit they may have here.
- **Nobody can hold a deposit for ever.**
  The desk can return one at any time; after `hold_secs` anyone can, and the money always goes to the person who paid it.

## The messages

```json
{"book": "me1mmcu5h7zfg9e7ptzqh8hfvaphr95etlr07cfqjt8jattjpklfpts8wfccq", "denom": "umec",
 "full": "100000", "reduced": "10000",
 "policy": {"streak": 2, "min_total": "1000000"}, "hold_secs": 600}
```

opens a desk; whoever sends it is the desk.

| Message | What it does |
|---|---|
| `{"quote": {"address": "me1..."}}` (query) | The deposit this address would pay now, and why |
| `{"place_deposit": {}}` | Takes exactly that deposit, quoted again in the same transaction |
| `{"return_deposit": {"did": "..."}}` | Sends a deposit back to whoever paid it |
| `{"deposit": {"did": "..."}}`, `{"config": {}}` (queries) | The deposit held for a person, and the settings |

## On testnet

[`me1autn6v8tk5za5jy9c72stpa68uhntmv057parjq7y6c99xwqv22q2kyupl`](https://www.explorer-testnet.me/en-US/accountDetails/me1autn6v8tk5za5jy9c72stpa68uhntmv057parjq7y6c99xwqv22q2kyupl) is this contract, code 246, with the settings above.

| Transaction | What happened |
|---|---|
| [Smaller deposit](https://www.explorer-testnet.me/en-US/transactions/EE85AF30C838CDDF6418FB667B80F78EF8CF65F76343D811B93C8D78D91DD472) | A person whose last two payments were on time leaves 10,000 `umec` |
| [Smaller deposit, no history](https://www.explorer-testnet.me/en-US/transactions/5B6B5FDB9D4D8E74442EFD611F9780419FE3B4BA1A4738113A7A5D5952BA2A32) | Refused: `send exactly 100000umec: the payment history reads NoHistory` |
| [Full deposit](https://www.explorer-testnet.me/en-US/transactions/D6635B70985F99476D23C386CBECBAB447356A64C908E350E65056AF8B62EB74) | The same person leaves 100,000 `umec` |
| [No ME ID](https://www.explorer-testnet.me/en-US/transactions/29B1515D7F9386C5063A65094EA7E56ADA94D6FD8D54D3C4B5055B58D35DD4AB) | Refused: `me1yxsg...fxkf2 has no active ME ID with a KYC level` |
| [Returned by the desk](https://www.explorer-testnet.me/en-US/transactions/89FFCB6F35E6635A376E2E66154DAC820552F3F608651C26D7EB6B268123DD0B) | The desk sends the first deposit back |
| [Returned by someone else](https://www.explorer-testnet.me/en-US/transactions/6269567867B39B7C745AE3AD479BE7C36BEBA73E01A9A4BF5E880D590748A982) | Once the hold is over, a stranger sends the second one back to its payer |

[A second desk](https://www.explorer-testnet.me/en-US/accountDetails/me18tlwrnj22dtu24xwvmkujsw0tcvdtfrzasxvz9h47yx2e503l0eq9h89xj) asks for a streak of three.
The first person paid late before those two payments, so there [the smaller deposit is refused](https://www.explorer-testnet.me/en-US/transactions/CD9D856E8624D6D37AB1453CA11206B7AB0E2799F37588951787277DCE7ECE91): `the payment history reads PaidLate`.

[A third desk](https://www.explorer-testnet.me/en-US/accountDetails/me1djxkcpdj3zng8hxushhpf84qk73vtt6jq39k84vuf3sq4fz0stdq4hnhhm) reads a testnet book that still runs version 1.
The payments there went to services with no Bond at the time, so its quotes read `no_history`, not `unreadable`.

Leaving a deposit used 338,535 gas with a history of four payments.

## Make it yours

- **Another decision.**
  `standing` gives you the verdict; what follows from it can be a limit, a price, a place in a queue.
- **Another rule.**
  `counts` says which payments matter, and `read` what they must show.
  Each record also has `settled_at`, so a rule can ask for recent payments.
- **Not the whole decision.**
  A history says how someone paid small tabs before, and promises nothing about a large sum now.
  Keep what you risk on it in proportion.

It is open source under Apache-2.0; see `LICENSE` and `NOTICE`.
