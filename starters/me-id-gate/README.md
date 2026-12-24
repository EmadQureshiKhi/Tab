# me-id-gate

A poll where each verified person votes once.

It is a starter for anything on ME Network that is for real people, once each: a vote, a claim, a ticket, a sign-up.
The contract reads the voter's ME ID on chain, in the same transaction as the vote, so there is no server to run and no list to keep.

| File | What is in it |
|---|---|
| [`src/gate.rs`](src/gate.rs) | Who may pass: an active ME ID, a lowest KYC level, and a region if you want one. Copy this file into your own contract |
| [`src/lib.rs`](src/lib.rs) | The poll: one vote per person |
| [`src/msg.rs`](src/msg.rs) | The messages |
| [`tests/poll.rs`](tests/poll.rs) | Every case above on a test chain, including someone who moves their ME ID |

## Try it

```sh
cargo test
./build.sh    # artifacts/me_id_gate.wasm
```

Rust 1.81.0 is needed, and `build.sh` also needs node 20 or newer.
[Starters](https://github.com/EmadQureshiKhi/Tab/tree/main/starters#copy-one) has the two lines to change when you copy this folder out of the repository, and how to put it on testnet.

## One person, one vote

Votes are stored under the voter's ME ID number (the DID), not under their address.
An address is cheap: one person can make a thousand.
An ME ID is one per person, and when they move it to a new address the number stays the same, so the new address cannot vote again.
Stored by address, moving an ME ID would give a second vote; `tests/poll.rs` has that case.

## Three answers, not two

Reading an ME ID ends in one of three ways, and the gate keeps them apart.

| The chain says | The gate |
|---|---|
| Here is the ME ID | Checks that it is active, its level and its region, and names what is missing |
| There is none for this address | Refuses |
| Something else: an error, or an answer that cannot be read | Fails with that error. It says nothing about the person, so it is never taken for "no ME ID" |

A person acts from the main address of their ME ID.
The EVM-form address of the same person reads as having none.

## The messages

```json
{"question": "Tea or coffee?", "options": ["Tea", "Coffee"],
 "gate": {"min_kyc": 2, "region": "me_earth"}, "closes_at": 1830297600}
```

starts a poll.
Leave `region` out to let every region in.

| Message | What it does |
|---|---|
| `{"vote": {"option": 1}}` | Votes for the second option |
| `{"eligible": {"address": "me1..."}}` (query) | Whether this address could vote now, and why not: ask it before asking anyone to sign |
| `{"poll": {}}` (query) | The question, the rule and the count |
| `{"vote": {"did": "..."}}` (query) | What a person chose |

Votes are public, as everything on chain is.

## On testnet

[`me12m5rk3z8sz8gnjyxwhh40jqkf92keflzyqusvydq29slghhdwnlq2k4ktf`](https://www.explorer-testnet.me/en-US/accountDetails/me12m5rk3z8sz8gnjyxwhh40jqkf92keflzyqusvydq29slghhdwnlq2k4ktf) is this contract, code 245, for people at KYC level 2 in region `me_earth`.

| Transaction | What happened |
|---|---|
| [Vote](https://www.explorer-testnet.me/en-US/transactions/EB0D8A02CA6047CDBBA5710F29C2CFD5F8F7B35439DE2943BA48B78A605E85CA) | A person at level 2 votes |
| [Vote again](https://www.explorer-testnet.me/en-US/transactions/5B6DFCC92F927556594AC4EE3B82676C756094569787DD3EEB1BD268420DA7EA) | Refused: `ME ID 2612137813938 has already voted` |
| [Vote at level 1](https://www.explorer-testnet.me/en-US/transactions/EA94048480AC1C2D22956C699A9251998D74D582CEDA8B28E46285BF323AD4DF) | Refused: `ME ID 2612133955489 is at KYC level 1, and this needs level 2` |
| [Vote with no ME ID](https://www.explorer-testnet.me/en-US/transactions/7D8A7610AF0CC753F18B7034E6177D8B83961E2A053AF9C63442411EAD4681FC) | Refused: `me1yxsg...fxkf2 has no ME ID` |

The poll is open until the end of 2027: with a level 2 test ME ID from the faucet you can vote in it.
A vote used 183,351 gas.

## Make it yours

- **Another action.**
  Replace `Vote` with your own, keep the call to `gate.admit`, and keep the DID as the key.
- **Another rule.**
  `admit` returns the whole ME ID, so a rule of your own goes at its end.
- **More than once.**
  Store a time or a count under the DID instead of only that someone came.

It is open source under Apache-2.0; see `LICENSE` and `NOTICE`.
