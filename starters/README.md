# Starters

Small projects for ME Network, each a folder you can copy out and make your own.

| Starter | What it is |
|---|---|
| [`bill-an-api`](bill-an-api/README.md) | JavaScript: an API that verified people pay for by the call, after they get the answer |
| [`pay-with-tab`](pay-with-tab/README.md) | JavaScript: a small web shop with a Pay with Tab button, charged by use or by the month |
| [`pay-a-community`](pay-a-community/README.md) | JavaScript: shares a pool among the people who helped, once the approvers agree |
| [`me-id-gate`](me-id-gate/README.md) | A contract: something only verified people can do, once each: a poll that reads the voter's ME ID |
| [`payment-history`](payment-history/README.md) | A contract: a decision made from how someone has paid before: a deposit that is smaller for people who pay on time |

They are examples: they have tests and have run on testnet, and they have not had a security review.

The JavaScript ones need Node 22.11 or later and nothing else: copy the folder, then `npm install` and `npm test`.
Each README says how to run it.

## The contracts

Each contract is a cargo workspace of its own, with its own `Cargo.lock`, tests, and a `build.sh` that makes a file ME Hub accepts.
They read ME IDs with [`me-id`](https://crates.io/crates/me-id) and test on [`me-testing`](https://crates.io/crates/me-testing), a chain in a test that behaves like ME Network.

### Copy one

```sh
cp -r starters/me-id-gate ~/my-gate && cd ~/my-gate
```

In this repository they use the two crates from the folder next door, by `path`.
In your copy, name the published versions instead, in `Cargo.toml`:

```toml
[dependencies]
me-id = "0.1.0"

[dev-dependencies]
me-testing = "0.1.0"
```

Then:

```sh
rustup toolchain install 1.81.0 --target wasm32-unknown-unknown --component clippy,rustfmt --profile minimal
cargo test     # also updates Cargo.lock for the two crates
./build.sh     # artifacts/<name>.wasm
```

Keep `Cargo.lock`.
Rust 1.81's cargo picks the newest version of every crate it has no lock for, and some of those need a newer compiler.

### Put it on testnet

Any CosmWasm tool can store the file, for example [`@cosmjs/cosmwasm-stargate`](https://www.npmjs.com/package/@cosmjs/cosmwasm-stargate).

| | Testnet |
|---|---|
| Chain ID | `mechain_400-1` |
| RPC | `https://beta-hub-26657.explorer-testnet.me` |
| REST | `https://beta-hub-1317.explorer-testnet.me` |
| Address prefix | `me` |
| Gas price | 0.02 `umec`, and at least 10,000 `umec` for a transaction |
| MEC for fees, and a test ME ID | The [faucet](https://www.mec.me/en-US/faucet) |

Anyone may store a contract there.
Storing the larger of the two starters took 8.6 million gas, about 0.0022 MEC.

## Licence

The starters are open source under Apache-2.0: use them in anything, and keep the notice.
Tab as a whole is source-available under its own licence.
