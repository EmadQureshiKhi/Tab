# Tab contracts

CosmWasm contracts and shared crates for Tab on ME Network.

| Path | What it is |
|---|---|
| `packages/tab-types` | Every contract interface (messages, responses, claim format, events, reject codes, blocked accounts) and ME Network's `multi_send` custom message |
| `packages/me-id` | Reads a person's ME ID on chain through the `/metaearth.did.Query/Did` Stargate query, with a tier and a per-execute cache |
| `packages/tab-merkle` | Merkle payout trees of tab-rounds' Merkle mode (leaf, node and padding hashes, proofs, the tree split hash) with golden vectors; a crate of its own so that only tab-rounds links it |
| `packages/tab-limit` | The pure, integer-only credit limit, with property tests and golden vectors for other implementations |
| `packages/tab-testing` | Test-only cw-multi-test harness that behaves like ME Network for ME ID reads, `multi_send`, blocked accounts and event rules |
| `contracts/tab-probe` | Live ME ID reads and gas measurements |
| `contracts/tab-registry` | Services, prices, collections, windows, tier and pause behind one timelocked change queue; migrates the Tab contracts it administers |
| `contracts/tab-bond` | Service Bonds: deposits, notice-period withdrawals, vault takes and the two-step (replaceable) vault |
| `contracts/tab-book` | Owners, agents with signed consent, authorisations, metered deliveries with agent-signed claims, settlement, prepay, the credit limit, delinquency and disputes |
| `contracts/tab-vault` | Phase two, on testnet: lenders' shares (cw20), advances paid through tab-book, repayment through tab-book's hooks, losses covered from holdback and the Bond, a pro rata redemption queue |
| `contracts/tab-rounds` | Community payout rounds: drafted splits approved by a quorum of verified approvers, paid to active ME IDs of the round's region in `multi_send`, or (Merkle mode, 0.3.0) up to 65,536 payees claiming with proofs |
| `curation/` | A workspace of its own that builds the stock cw3-fixed-multisig 1.1.2 (curation) from crates.io |
| `tools/schema` | One small bin per interface that writes its JSON schema |
| `schema/<contract>/` | Generated JSON schemas (tracked), the input for TypeScript clients |
| `INTERFACES.md` | Who may send each message, what it reads, what funds it takes |
| `EVENTS.md` | Every event and attribute (generated from `tab_types::events`) |
| `scripts/build.sh`, `scripts/build-in-docker.sh`, `scripts/schema.sh` | Release build with checks, the same build in a pinned Linux image; schema generation |

## Commands

Run from `contracts/`.

```sh
cargo +1.81.0 test --workspace                                  # unit, property and multi-tests
cargo +1.81.0 clippy --workspace --all-targets -- -D warnings
cargo +1.81.0 fmt --check
./scripts/build.sh                                              # artifacts/*.wasm and ../deploy/checksums.txt
./scripts/build-in-docker.sh --check                            # the same build in pinned Linux, compared with ../deploy/checksums.txt
./scripts/build.test.sh                                         # the build helpers: rustc wrapper, checksum lines, tools lookup
./scripts/schema.sh                                             # regenerate schema/ (CI: ./scripts/schema.sh --check)
TAB_TYPES_WRITE_GOLDEN=1 cargo +1.81.0 test -p tab-types --test golden   # claims.json and EVENTS.md, after an intended change
TAB_LIMIT_WRITE_GOLDEN=1 cargo +1.81.0 test -p tab-limit --test golden   # vectors.json, after an intended change
PROPTEST_CASES=50000 cargo +1.81.0 test --release -p tab-limit --test properties
```

`build.sh` takes `ARTIFACTS_DIR` and `CHECKSUMS_FILE`, so a check build can go to a scratch place without touching the deployed artifact or the tracked checksums.
It rewrites only the checksum lines of the artifacts it built and keeps every other line, sorted by artifact name; `build.sh --prune` (after a full build) drops the lines of artifacts no longer built.
Testnet scripts live in `../deploy` (see the end of this file).

## Toolchain and versions

- Rust 1.81.0 only, pinned in `rust-toolchain.toml`: newer compilers emit bulk-memory and reference-types instructions that ME Hub's wasmvm 1.4.1 rejects.
- `cosmwasm-std =1.5.8` with feature `stargate` and `cosmwasm-schema =1.5.8`; never enable `cosmwasm_1_5`, because the chain (wasmd 0.43.0) advertises capabilities only up to `cosmwasm_1_4`.
- `cw-storage-plus 1.2.0`, `cw2 1.1.2`, `cw-utils 1.0.3`, `thiserror 1`, `schemars 0.8`, `serde 1`, `sha2 0.10`, `ripemd 0.1`; tests use `cw-multi-test 1.2.0`, `proptest 1.8.0` and `k256 0.13`.
- `Cargo.lock` is tracked and pins transitive crates that would otherwise need a newer compiler: `getrandom 0.3.3`, `wasi 0.14.2`, `base64ct 1.7.3`, `zeroize 1.8.2`.
- A plain `cargo +1.81.0 update` breaks the lockfile again, because cargo 1.81 does not resolve by `rust-version`.
  To refresh it, resolve with a newer cargo honouring `rust-version = "1.81"`, then re-apply the two pins:

```sh
CARGO_RESOLVER_INCOMPATIBLE_RUST_VERSIONS=fallback cargo +stable generate-lockfile
cargo +1.81.0 update -p getrandom@0.3.4 --precise 0.3.3
cargo +1.81.0 update -p wasi@0.14.7+wasi-0.2.4 --precise 0.14.2+wasi-0.2.4
cargo +1.81.0 fetch   # must succeed
```

## Build recipe and traps

`scripts/build.sh` builds each contract with `RUSTFLAGS="-C link-arg=-s --remap-path-prefix=..."` through `scripts/rustc-wrapper.sh`, runs `scripts/wasm-opt.sh -Oz --signext-lowering`, fails on any `f32.` or `f64.` instruction or any host path left in the artifact, runs `cosmwasm-check 1.5.8` with `--available-capabilities iterator,staking,stargate,cosmwasm_1_1,cosmwasm_1_2,cosmwasm_1_3,cosmwasm_1_4`, and writes SHA-256 sums to `../deploy/checksums.txt`.

- `cosmwasm-check` is installed per repo: `cargo +1.81.0 install --locked --root <repo>/.tools cosmwasm-check --version 1.5.8`.
  The scripts look in the checkout's own `.tools/` first, then, from a linked git worktree, in the main checkout's, where they also install `wasm-opt`.
- `scripts/wasm-opt.sh` is binaryen 132.0.0 from npm: binaryen compiled to wasm and run by node 20 or newer, installed into `.tools/` on first use and checked against pinned SHA-256 sums.
  Never use a native `wasm-opt`: its output varies by version and platform, and Homebrew's binaryen 133 aborts in its `constraint-analysis` pass under `-Oz` on these modules.
- ME Hub refuses any wasm containing a float instruction, and serde can pull one in silently.
  `#[serde(untagged)]`, `#[serde(flatten)]` and any visitor that keeps serde's default `visit_*` methods while being driven by `deserialize_any` link the formatter of serde's `Unexpected` error, which formats floats.
  `me-id` therefore reads enum values with a hand-written visitor that overrides every method the JSON reader can call.
  The float gate in `build.sh` catches a regression; the fix is in the Rust code, never in the gate.
- Paths inside the wasm: third-party crates appear under `/cargo/registry/src/index.crates.io-6f17d22bba15001f/`, the standard library under `/rustc/eeb90cda1969383f56a2637cbd3037bdf598841c/` (sometimes as bare `library/...`) and its vendored allocator under `/rust/deps/`; our own sources appear as `/src/contracts/...` or bare `packages/...`.

### Reproducible builds

The same source gives the same bytes on macOS arm64, Linux arm64 and Linux x86_64.
CI's `contracts-reproducible` job runs `scripts/build-in-docker.sh --check --platform linux/amd64` and fails on any difference from `deploy/checksums.txt`, so those sums are what every host builds and what deployed code hashes are checked against.
Reproducible means per commit: the contracts share crates, so a shared-crate change gives every contract built with it new bytes.
Each stored code therefore records `built_from`, the commit whose `deploy/checksums.txt` first lists its hash, and `scripts/verify-onchain-code.mjs` checks it against that commit; the live codes must also equal today's sums (`SECURITY.md`, "Reproducible per commit", shows how to rebuild a given commit).

- Why builds used to differ: cargo mixes each dependency's `-C metadata` into a crate's own, and build scripts and proc macros are compiled for the build host, so the host triple reached every wasm32 crate that uses a derive or has a build script.
  rustc derives symbol hashes, item order and `TypeId` values from that metadata, so the raw wasm already differed between hosts (same size, other bytes) before `wasm-opt` ran.
- `scripts/rustc-wrapper.sh` (cargo's `RUSTC_WRAPPER`) replaces that value on wasm32 compiles with a hash of the package name and version, crate name, crate types and enabled cfgs; nothing else in any compile changes.
- cargo does not rebuild when only `RUSTC_WRAPPER` changes, so `build.sh` keeps its own target dir, `target/wasm/<wrapper hash>/`, which plain `cargo` builds never share.
- `build.sh` also remaps the repo to `/src`, `CARGO_HOME` to `/cargo` and the toolchain to `/toolchain`, clears caller overrides such as `RUSTC`, `CARGO_ENCODED_RUSTFLAGS` and `CARGO_PROFILE_*`, sets `CARGO_INCREMENTAL=0`, and fails if the repo, `CARGO_HOME`, the toolchain or `$HOME` appears in an artifact.
  Nothing in the build reads the clock, so `SOURCE_DATE_EPOCH` plays no part.
- Cargo config files still apply to a native build (for example a `[profile.release]` in `~/.cargo/config.toml`); CI's Linux build is the arbiter.
- `scripts/build-in-docker.sh` uses node 20.20.2 on Debian bookworm pinned by digest, rustup 1.29.3 pinned by SHA-256, Rust 1.81.0, cosmwasm-check 1.5.8 and the same `wasm-opt.sh`.
  The repo is mounted read-only, and the container runs as the calling user with `DOCKER_CPUS` CPUs (default 2).
  Without `--check` it writes `artifacts/` and `../deploy/checksums.txt` as `build.sh` does, `--prune` included.
  On an Apple silicon Mac with 2 CPUs, `--platform linux/amd64` runs under emulation: the first image build took about 17 minutes (11 of them compiling cosmwasm-check) and each contract build about 5; natively on arm64 the image takes about 6 minutes and a build under 2.
- A full run (no contract names) also builds the curation multisig, the stock cw3-fixed-multisig 1.1.2 from crates.io, into `artifacts/cw3_fixed_multisig.wasm` through the same wrapper, target dir and remaps.
  It comes from `curation/`, whose `[profile.release]` and every `Cargo.lock` package must match this workspace's (`build.sh` checks both, then builds `--locked --offline`); after `Cargo.lock` changes, regenerate it as `curation/Cargo.toml` says.
  Being upstream source built with our toolchain, its hash differs from upstream release artifacts.
- When `--check` fails after a contract change, run `build.sh` on any host and commit `deploy/checksums.txt`; when it lists an artifact that is no longer built, run `build.sh --prune`.
  With no source change, something made the build host-dependent again: compare the raw wasm in `target/wasm/<wrapper hash>/wasm32-unknown-unknown/release/` from two hosts before changing anything.

## Reading ME ID (`me-id`)

- The request is protobuf `QueryDid { string address = 1; }`, written by hand as `0x0a`, a varint length and the address bytes, and sent with `deps.querier.raw_query` as a Stargate query to `/metaearth.did.Query/Did`.
- wasmd returns the proto-JSON document itself, for example `{"info":{"did":"1000000000001","address":"me1...","pubkey":"...","status":"DID_STATUS_ACTIVE","regionId":"me_earth","kycLevel":"KYC_LEVEL_TWO","sub_account":"me1..."}}`; protobuf bytes are accepted as a fallback only when the answer starts with `0x0a`.
- Outcomes:
  - a readable record that names the queried address is `Lookup::Found(MeId)`;
  - a record that names the queried address as its `sub_account` is `Lookup::NotFound` (not a main address);
  - the error text `codespace: did, code: 111`, exactly after trimming, is `Lookup::NotFound`;
  - everything else aborts with a `MeIdError`: any other error text, an unknown or missing status or KYC level, an empty `did` or `address`, or a record for another address.
- Status and level map only the values in me-hub v2.0.20 `proto/metaearth/did/did.proto`: `DID_STATUS_INACTIVE`/`DID_STATUS_ACTIVE` (0, 1) and `KYC_LEVEL_NONE` to `KYC_LEVEL_FIVE` (0 to 5).
- Tiers: no ID, inactive or KYC level 0 is tier 0; level 1 is tier 1; levels 2 to 5 are tier 2.
- Levels rise as well as fall (a level-1 ID can be upgraded to level 2 on the same DID), so a tier always comes from a live read in the current transaction.
  `MeIdCache` only stops one execute from reading the same address twice; never persist it.
- Pass validated, normalised addresses: the record must name exactly the queried string.
- `DidInfo.pubkey` is deliberately not exposed: on testnet, faucet-issued IDs carry the issuer's key there, not the holder's account key, so it must never be used to verify a signature or derive an address.

## `multi_send` (`tab-types`)

- The JSON shape is taken from `app/keepers/wasm_me_msg.go` at me-hub v2.0.20: `{"multi_send":{"amount":[{"denom","amount"}],"output":[{"address","amount":[{"denom","amount"}]}]}}`.
  Both `amount` fields are coin lists.
- The chain turns it into one bank `MsgMultiSend` with the contract as its single input; an empty `output` list is a no-op.
- A bad output (invalid address, blocked module account, zero coin, input not equal to outputs) fails the whole message and the transaction, so `tab_types::multi_send` validates the denom and address of every line (zero amounts included), refuses blocked module accounts, then drops zero amounts, merges duplicates per denom, chunks to `max_chunk` outputs (start at `DEFAULT_MAX_CHUNK = 100`) and sets each message's `amount` to the exact sum.

## Credit limit (`tab-limit`)

- `limit = min(ceiling, baseline + growth, concentration-capped value, 95% of counterparty Bonds)`, all integer, every division rounding down, in a fixed order documented in `src/lib.rs`.
- Growth counts only settlements in the denom, with curated and bonded services, paid on time, with a delivery strictly before the settlement; weight ramps from 0.25x to 1.00x over 30 steps.
- Growth starts only when at least 3 counterparties each reach `min_counterparty_contribution` of weighted on-time volume (default 10% of the baseline), so a two-party ring plus a dust third cannot grow a limit.
- Each counterparty's growth is capped at its own free Bond in the denom (zero without one), so services bonded with dust add dust whatever Bonds the person's other services hold; `credit_limit_detail` also returns, per counterparty, the Bond the limit relies on, which tab-book keeps with its cache.
- The concentration cap is the smallest of its at most four closed-form candidates; the tests prove that equal to the fixed point (the first feasible candidate).
- Baseline and ceiling come from the tier (`terms_for_tier`: tiers 0 and 1 get nothing).
- The ramp length is a parameter (`ramp_secs`, a positive multiple of 30): 30 days in production, 30 minutes on testnet; the answers are identical step for step.
- `credit_limit` refuses rather than truncates: more than 512 records, a 33rd contributing counterparty (which can appear by time alone, as a dust record's weight rises), a service listed twice in the Bonds of the denom, a bad ramp, or a growth factor above 10000 (`validate_params` checks the last two at configuration time).
- Callers that must never fail use `credit_limit_or_zero`, or keep their previous cached value; settlement never propagates a `LimitError`.
- Intermediates are 256-bit, so the function is total for every 128-bit input it accepts.
- Property tests: the limit never exceeds the Bond cap or the ceiling, a settlement never lowers it, a later evaluation never lowers it, record order does not matter, the integer result never exceeds the exact rational result, wide and long inputs (up to 40 services, dust amounts, histories near 512) refuse only as documented, a repeated Bond is always refused, each counterparty adds at most its own Bond, raising a Bond never lowers the limit, and keeping the Bonds the limit relies on keeps it (up to the bond cap of what is left).
- `golden/vectors.json` holds 106 cases and an age-weight table, every integer a decimal string; the test fails if the file drifts from the code.

## Test harness (`tab-testing`)

```rust
let mut chain = tab_testing::MeChain::new();          // App with the ME modules and a funded cast
let code = chain.app.store_code(Box::new(my_contract()));
chain.dids.deactivate(&chain.people.level_two);       // change an ME ID mid-test
chain.dids.set_level(&chain.people.level_one, 2);     // or upgrade one
assert_eq!(chain.dids.reads_of(&chain.people.level_two), 1);
```

- The people cover level 2 (with a bound sub-account), a second level 2, level 1, inactive, wrong region (`nga` against home `ken`), no ID, the sub-account itself, and an address whose read fails with `codespace: undefined, code: 1`.
- `DidStargate` answers from a shared `DidTable` with the chain's exact texts; its request decoder is independent of `me-id`, and mixed-case addresses are invalid as on chain.
- `CheckedWasm` fails any contract call whose events wasmd 0.43 would refuse (empty attribute values, custom event types of two characters or fewer), sub-messages included; `me_app` always uses it, so no test can skip the rule.
- `MeBank` refuses to pay ME's blocked module accounts, and `MeMsgModule` executes `MeMsg::MultiSend` as bank sends after the bank's checks (sum, positive sorted coins, valid normalised addresses, no blocked recipient).
- `MeApi` uses `me` bech32 addresses, 20 bytes for accounts and 32 for contracts, and refuses non-normalised input as the chain does.
- The harness differs from the chain in one way: a non-whitelisted Stargate path is a system error on chain but a contract error here.

## `tab-probe`

| Message | What it does |
|---|---|
| `whoami {}` | Reads the sender's ME ID and emits `found`, `did`, `active`, `kyc_level`, `region`, `sub_account`, `main` and `tier` (`none` for an empty value); no ID succeeds with `tier=0`, any other read error aborts |
| `whois {address}` (query) | The parsed lookup and tier |
| `did_raw {address}` (query) | The chain's raw answer or its error text verbatim; the address is not validated, so invalid input shows the chain's own error |
| `verify_sig {pubkey, digest, signature}` | One `secp256k1_verify`; fails unless valid |
| `multi_send {outputs}` | One `MeMsg::MultiSend` paying up to 250 outputs from exactly the one coin attached |
| `limit_bench {records}` | One credit-limit computation over up to 512 synthetic records held in memory |
| `limit_bench_storage {records}` | Makes the stored synthetic history exactly that long, reads it all back from storage and computes the limit, as tab-book does |

## Testnet scripts (`../deploy`)

```sh
cd deploy && pnpm install --ignore-workspace
node keygen.mjs                          # prints the deployer address; reuses keys/testnet-deployer.mnemonic, never overwrites
node did-check.mjs --network testnet     # keyless ME ID checks and a tx-lookup preflight, writes records/testnet-did-check.json
node probe.mjs --network testnet         # stops if the balance is zero; otherwise store, instantiate, whoami, did_raw, gas tests
node probe.mjs --network testnet --supersede-reason "<why>"   # store a changed artifact beside the old one
node whoami.mjs --network testnet --role owner-a --fund 1000000   # a found ME ID read with a testnet key that holds an ME ID
node simulate.mjs --network testnet --as <address> --contract <address> --msg '<json>'   # keyless simulation as any address with an on-chain key
```

- These run on testnet; `probe.mjs` reaches mainnet only with an approved batch id (`--approved-batch <id>`), and the mainnet launch has its own `mainnet.mjs` with the same rule.
- Every transaction is simulated, paid at the node's live minimum gas price with 30% headroom and never under 10,000 umec, broadcast once and then polled by hash.
  If the broadcast call fails without a clear answer, the script looks the transaction up by sender and sequence rather than sending it again.
- Mnemonics are read from git-ignored `keys/` and never printed.
