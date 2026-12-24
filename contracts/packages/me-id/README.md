# me-id

Read a person's ME ID on chain, from a CosmWasm contract on ME Network.

ME Network gives each verified person one ME ID, with a KYC level and a region.
A contract can read it live, in the transaction it is running, with one query.
This crate sends that query and reads the answer strictly, so your contract can ask "is this a verified person, and which one?" without a server, an oracle or a signed message.

It is open source under Apache-2.0.

## Use it

```toml
[dependencies]
me-id = "0.1.0"
```

```rust
use cosmwasm_std::{DepsMut, Empty, Env, MessageInfo, Response, StdError, StdResult};
use me_id::{lookup, Lookup};

pub fn execute(deps: DepsMut, _env: Env, info: MessageInfo, _msg: Empty) -> StdResult<Response> {
    // An error here means "could not tell", never "no ME ID": let it stop the transaction.
    let found = lookup(&deps.querier, info.sender.as_str())
        .map_err(|e| StdError::generic_err(e.to_string()))?;

    let Lookup::Found(id) = found else {
        return Err(StdError::generic_err("this needs an ME ID"));
    };
    if !id.active || id.kyc_level < 1 {
        return Err(StdError::generic_err("this needs an active, verified ME ID"));
    }

    // Store what a person did under `id.did`, not under their address.
    Ok(Response::new().add_attribute("did", id.did))
}
```

A whole contract built on it, one vote per person with a KYC level and a region, is in [`starters/me-id-gate`](https://github.com/EmadQureshiKhi/Tab/tree/main/starters/me-id-gate).

## What it reads

`lookup` answers `Lookup::Found(MeId)` with:

| Field | What it is |
|---|---|
| `did` | The ME ID number, for example `2612120000001`: one per person, and the right key for your state |
| `address` | The main address the ME ID is bound to, always the one you asked about |
| `active` | `false` when the ME ID is suspended |
| `kyc_level` | 0 to 5; 0 is not verified |
| `region_id` | For example `ken`, `nga` or `me_earth`; can be empty |
| `sub_account` | The EVM-form address bound to the same ME ID, or empty |

`MeIdCache` keeps the answers of one execute, for a batch that meets the same person twice.
`MeId::tier` is how [Tab](https://github.com/EmadQureshiKhi/Tab) sorts people (refused, verified, credit); use `active` and `kyc_level` for a rule of your own.

## The three outcomes

| Outcome | What happened | What to do |
|---|---|---|
| `Ok(Lookup::Found(id))` | The chain named this address as the main address of an ME ID | Check `active`, `kyc_level` and, if it matters, `region_id` |
| `Ok(Lookup::NotFound)` | The chain said this address has no ME ID (its error `codespace: did, code: 111`) | Refuse, or treat as an unverified visitor |
| `Err(MeIdError)` | Any other error, or an answer that cannot be read exactly: an unknown status or level, an empty field, a record for another address | Return the error so that the transaction fails |

The last row is the one to get right.
An outage or a changed format says nothing about the person.
A contract that reads it as "no ME ID" turns real people away, or skips their payout, without anyone noticing.

## Traps

- **Read it live, every time.**
  A level can rise and an ME ID can be suspended or moved to a new address, so never store a level or a status and trust it later.
  `MeIdCache` is for one execute; never save it.
- **Key by `did`, not by address.**
  A person can make any number of addresses, and can move their ME ID to a new one.
  The number stays the same.
- **Main address only.**
  The chain finds an ME ID by its main address.
  The EVM-form sub-account of the same person answers "not found", so ask people to use their main address.
- **Pass a validated address.**
  Use `info.sender`, or `deps.api.addr_validate` on input: the record must name exactly the address you asked about.
- **Never use the record's public key.**
  The chain's record has a `pubkey` field, and this crate leaves it out on purpose.
  On testnet, ME IDs from the faucet carry the issuer's key there, not the holder's, so checking a signature against it proves nothing.
- **Mind empty attributes.**
  ME Hub fails a transaction whose contract emits an empty attribute value, and `region_id` and `sub_account` can be empty.
- **No floats.**
  ME Hub refuses a contract with any float instruction.
  In your own message types leave out `f32` and `f64`, and also `#[serde(untagged)]` and `#[serde(flatten)]`, which pull float code in without showing it.
  This crate has none.

## Versions

| | Proven with |
|---|---|
| Chain | ME Hub v2.0.20, mainnet (`me-chain`) and testnet (`mechain_400-1`), wasmd 0.43.0 and wasmvm 1.4.1 |
| CosmWasm | `cosmwasm-std` 1.5.8 with the `stargate` feature; any later 1.5 is accepted |
| Rust | 1.81.0; newer compilers emit instructions ME Hub's wasmvm rejects |

Leave the `cosmwasm_1_5` feature of `cosmwasm-std` off: the chain supports features up to `cosmwasm_1_4`.

Rust 1.81's cargo picks the newest version of every crate, including ones that need a newer compiler.
If a fresh project does not build, let a newer cargo choose versions once, then keep the `Cargo.lock` it writes:

```sh
CARGO_RESOLVER_INCOMPATIBLE_RUST_VERSIONS=fallback cargo +stable generate-lockfile
```

## Test a contract that uses it

[`me-testing`](https://crates.io/crates/me-testing) is a cw-multi-test chain that answers this query as ME Hub does, with people covering each case: two levels, a suspended ID, another region, a sub-account, no ID, and a read that fails.

## Who uses it

Tab's contracts read every person's ME ID through this crate on mainnet and testnet.
The source is in [Tab's repository](https://github.com/EmadQureshiKhi/Tab/tree/main/contracts/packages/me-id).
Tab as a whole is source-available under its own licence; this crate is Apache-2.0.
