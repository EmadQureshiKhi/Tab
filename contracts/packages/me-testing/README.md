# me-testing

A test chain for CosmWasm contracts on ME Network.

It is a [cw-multi-test](https://crates.io/crates/cw-multi-test) 1.2 app that behaves like ME Hub where a stock one does not: it answers the ME ID query, uses `me1...` addresses, refuses the payments and events the chain refuses, and runs ME's `multi_send`.
It comes with people who cover each identity case, so a test for "this person is suspended" is one line.

It is open source under Apache-2.0, and for tests only: add it under `[dev-dependencies]`.

```toml
[dev-dependencies]
me-testing = "0.1.0"
```

## A test

```rust
use cosmwasm_std::{Binary, Deps, DepsMut, Empty, Env, MessageInfo, Response, StdError, StdResult};
use me_id::{lookup, Lookup};
use me_testing::cw_multi_test::{ContractWrapper, Executor};
use me_testing::MeChain;

// The contract: it lets in people with an active ME ID.
fn instantiate(_: DepsMut, _: Env, _: MessageInfo, _: Empty) -> StdResult<Response> {
    Ok(Response::new())
}
fn execute(deps: DepsMut, _: Env, info: MessageInfo, _: Empty) -> StdResult<Response> {
    let found = lookup(&deps.querier, info.sender.as_str())
        .map_err(|e| StdError::generic_err(e.to_string()))?;
    match found {
        Lookup::Found(id) if id.active => Ok(Response::new().add_attribute("did", id.did)),
        _ => Err(StdError::generic_err("this needs an active ME ID")),
    }
}
fn query(_: Deps, _: Env, _: Empty) -> StdResult<Binary> {
    Ok(Binary::default())
}

// The chain, with the contract on it.
let mut chain: MeChain = MeChain::new();
let code = chain.app.store_code(Box::new(ContractWrapper::new(execute, instantiate, query)));
let alice = chain.people.level_two.clone();
let door = chain
    .app
    .instantiate_contract(code, alice.clone(), &Empty {}, &[], "door", None)
    .unwrap();

// Alice has an ME ID, so she gets in. Then it is suspended, and she does not.
assert!(chain.app.execute_contract(alice.clone(), door.clone(), &Empty {}, &[]).is_ok());
chain.dids.deactivate(&alice);
assert!(chain.app.execute_contract(alice, door.clone(), &Empty {}, &[]).is_err());

// Someone with no ME ID never gets in.
let stranger = chain.people.no_id.clone();
assert!(chain.app.execute_contract(stranger, door, &Empty {}, &[]).is_err());
```

`me_id` is [`me-id`](https://crates.io/crates/me-id), the crate that reads an ME ID from a contract.
Any other reader works too: the chain answers the query itself.

## The people

`chain.people` holds one address for each case, each with 1,000 MEC:

| Person | Their ME ID |
|---|---|
| `level_two`, `level_two_b` | Active, KYC level 2, region `ken` |
| `level_one` | Active, KYC level 1, region `ken` |
| `wrong_region` | Active, KYC level 2, region `nga` |
| `inactive` | KYC level 2, suspended |
| `sub_account` | The EVM-form address of `level_two`: "not found", as on chain |
| `no_id` | None: "not found" |
| `query_error` | The read fails with another error; a contract should stop, not take it for "no ME ID" |

`chain.account("name")` makes another address, with no ME ID until you give it one.
`chain.dids` is the table the chain answers from, and a test can change it at any point:

```rust
use me_testing::{DidRecord, MeChain, UMEC};

let mut chain: MeChain = MeChain::new();
let alice = chain.people.level_one.clone();
chain.dids.set_level(&alice, 2); // she is verified further
chain.dids.deactivate(&alice); // she is suspended

// She moves her ME ID, the same number, to a new address.
let new_address = chain.account("alice-new");
chain.dids.not_found(&alice);
chain.dids.found(&new_address, DidRecord::active("2612120000003", 1, "ken"));

chain.dids.fail(&alice, "codespace: sdk, code: 11"); // reading her ME ID now fails
assert_eq!(chain.dids.reads_of(&alice), 0); // how often a contract asked

chain.fund(&new_address, 5_000, "uusdt");
assert_eq!(chain.balance(&new_address, "uusdt"), 5_000);
assert_eq!(chain.balance(&new_address, UMEC), 0);
chain.advance(3_600); // an hour, in blocks of five seconds
```

## What it copies from the chain

- **The ME ID query**, `/metaearth.did.Query/Did`: the same JSON in the same field order, `codespace: did, code: 111` for an address with no ME ID, and `codespace: undefined, code: 1` for an invalid one.
  The request is decoded here by its own code, so a mistake in the bytes your contract sends shows up as a failed read.
- **Addresses**: bech32 with the prefix `me`, 20 bytes for people and 32 for contracts, and `addr_validate` refuses an address that is not in its normal lowercase form.
- **Who can be paid**: the bank refuses an address that is empty, has a wrong checksum or has another prefix, and it refuses ME Hub's 23 module accounts.
  The transaction fails, as on chain; a stock cw-multi-test pays any text at all, and the money is then in nobody's account.
  If your contract pays an address someone typed in, test both cases; `BLOCKED_MODULE_ACCOUNTS` has the module accounts' names.
- **Event rules**: wasmd 0.43 fails the whole transaction for an empty attribute value or a custom event type of two characters or fewer.
  A stock cw-multi-test 1.2 lets empty values and two-character types pass, so the mistake first shows on chain.
- **`multi_send`**, below.

## Paying many people at once

ME Hub has one custom message for contracts, a bank multi-send: one message, many recipients.
Write a type for it in your contract, and name that type on the chain.
Only the JSON matters, here as on ME Hub.

```rust
use cosmwasm_schema::cw_serde;
use cosmwasm_std::{coins, Coin, CosmosMsg, CustomMsg};
use me_testing::cw_multi_test::Executor;
use me_testing::{MeChain, MEC, UMEC};

#[cw_serde]
enum MeMsg {
    MultiSend {
        /// What leaves the contract: the sum of the outputs.
        amount: Vec<Coin>,
        output: Vec<Output>,
    },
}
#[cw_serde]
struct Output {
    address: String,
    amount: Vec<Coin>,
}
impl CustomMsg for MeMsg {}

// A contract returns `Response<MeMsg>` with this message; here a person sends it.
let mut chain = MeChain::<MeMsg>::new();
let (from, a, b) = (chain.people.level_two.clone(), chain.account("a"), chain.account("b"));
let pay = |to: &cosmwasm_std::Addr, amount| Output {
    address: to.to_string(),
    amount: coins(amount, UMEC),
};
let message = MeMsg::MultiSend {
    amount: coins(3 * MEC, UMEC),
    output: vec![pay(&a, MEC), pay(&b, 2 * MEC)],
};
chain.app.execute(from, CosmosMsg::Custom(message)).unwrap();
assert_eq!(chain.balance(&b, UMEC), 2 * MEC);
```

One bad output fails the whole message, as it does on the chain: an invalid or blocked address, a zero amount, coins that are not sorted by denom, or an `amount` that is not the exact sum.
A contract that returns a plain `Response` can run on the same chain with `ContractWrapper::new_with_empty`.

## Where it differs from the chain

- Gas and fees are not modelled.
- Staking is not ME Hub's.
  The chain has staking rules of its own, by region and ME ID, and `chain.app` runs cw-multi-test's stock staking module in their place, so a test of a contract that stakes says nothing about the chain.
- An address in capitals (`ME1...`) is refused as a recipient, in a bank send and in `multi_send`.
  ME Hub reads it as the same address in lowercase and pays it.
  `addr_validate` refuses it in both places, so a contract that validates what it is given never gets that far.
- The refusal of a recipient starts as on chain, with `invalid to address` or `invalid output address`, but the reason after that is not word for word the chain's.
- When one contract's query to another fails, the caller sees the full error text here.
  On chain it sees only a code, for example `codespace: wasm, code: 9`, so never decide anything by that text.
- ME Hub lets contracts run two more Stargate queries, both about staking (`/metaearth.wstaking.Query/Region` and `/metaearth.wstaking.Query/FixedDepositForSctPrompt`).
  They are refused here.
- A Stargate query that is not on ME Hub's list is a contract error here and a system error on chain.
  Both are errors to a contract that uses `?`.
- Stargate messages are not run.
- What ME Hub checks when you upload, such as float instructions, needs the compiled contract: see [`starters/me-id-gate/build.sh`](https://github.com/EmadQureshiKhi/Tab/blob/main/starters/me-id-gate/build.sh).

## Versions

It copies ME Hub v2.0.20 (wasmd 0.43.0), the version mainnet and testnet run.
It is built on cw-multi-test 1.2.0, re-exported as `me_testing::cw_multi_test` so that your tests use the same one, and is tested with cosmwasm-std 1.5.8 and Rust 1.81.0.
Rust 1.81's cargo picks the newest version of every crate, including ones that need a newer compiler: the [`me-id` README](https://crates.io/crates/me-id) has the one command that fixes a fresh project.

Tab's own contracts run every test on this chain.
The source is in [Tab's repository](https://github.com/EmadQureshiKhi/Tab/tree/main/contracts/packages/me-testing).
Tab as a whole is source-available under its own licence; this crate is Apache-2.0.
