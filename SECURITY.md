# Security

This page explains how to report a vulnerability in Tab, how anyone can check that the contracts on chain are built from this source, which reviews the contracts have had and what each found, and what automated analysis the contracts go through.

## Reporting a vulnerability

Please report a vulnerability privately through GitHub's private vulnerability reporting: open the repository's **Security** tab and choose **Report a vulnerability**.
That creates a private security advisory that only the maintainers can see.
Please do not open a public issue, pull request or discussion for a suspected vulnerability.

A useful report names the contract or package, the message or function, the state needed to reach the problem, and what an attacker gains or what breaks.
A failing test against `tab_testing::me_app` or a testnet transaction hash is the most helpful proof.
Deployments are listed in `deploy/records/`: every Tab contract on testnet, and on mainnet the probe (code 8) and the five launch contracts (codes 9 to 13).

## Verifying the deployed code

The verification below is the CosmWasm equivalent of a block explorer's source verification: anyone can rebuild the contracts from this repository and compare the bytes with the code stored on chain.

### Where the stored code is

ME Network's explorers ([mainnet](https://explorer.mec.me), [testnet](https://www.explorer-testnet.me)) show each contract's details and stored bytecode.
The check below ties those bytes to this source, the same way the [cosmwasm-verify](https://github.com/CosmWasm/cosmwasm-verify) tool works: rebuild in a pinned container and compare the SHA-256 with the stored code.

### The method

1. **Reproducible build.**
   `contracts/scripts/build.sh` builds every contract with Rust 1.81.0, a pinned wasm-opt and fixed path remaps, so the bytes do not depend on the machine.
   `contracts/scripts/build-in-docker.sh --check` runs the same build in a pinned Linux image and fails unless every artifact matches `deploy/checksums.txt` byte for byte.
   CI rebuilds and checks them on every push to `main` and every pull request (the `contracts-reproducible` job).
   On 2026-12-14 `build-in-docker.sh --check` reproduced every hash `deploy/checksums.txt` listed that day from that day's source in both `linux/arm64` and `linux/amd64` ("every artifact matches deploy/checksums.txt").
2. **On-chain hash, by recorded sum.**
   wasmd stores the SHA-256 of every uploaded code as `data_hash`, readable at `/cosmwasm/wasm/v1/code/{code_id}` on any REST endpoint.
   Every code that `deploy/records/` names (the live codes, the codes a migration superseded and every probe code) records `built_from`, the commit whose `deploy/checksums.txt` lists its hash.
   `scripts/verify-onchain-code.mjs` reads each code back and checks that its `data_hash` equals the hash its record keeps, that `deploy/checksums.txt` at its `built_from` commit lists that hash for its artifact, and that the commit is in the clone and an ancestor of `HEAD`.
   A live code of a Tab contract or of curation (`codes` in `deploy/records/<network>-contracts.json`) must also equal today's `deploy/checksums.txt`, so the deployment runs the code of this commit, unless curation has queued its migration to today's code (`queued_upgrades`, while the migrate delay runs), in which case the queued code is checked against its own commit too.
3. **Deployed contracts.**
   `pnpm verify:chain` runs step 2 and also reads every deployed contract back: its code id, admin, creator and configuration against `deploy/records/`, and every recorded transaction.

Commands, from a clone with Node 22 and Docker:

```sh
bash contracts/scripts/build-in-docker.sh --check   # rebuild; must equal deploy/checksums.txt
node scripts/verify-onchain-code.mjs                # every stored code against those hashes
pnpm verify:chain                                   # plus every contract and transaction read back
```

After a local build, `node scripts/verify-onchain-code.mjs --artifacts contracts/artifacts` also hashes the built files in the same run.
The verifier reads old commits with `git show`, so it needs the full history: a shallow clone fails with a message saying so (`git fetch --unshallow`).

### Reproducible per commit

The build is reproducible: the same source gives the same bytes on every host.
The contracts share crates (`tab-types`, `me-id`, `tab-limit` and others), so a change to a shared crate changes the bytes of every contract built with it, even one whose own source did not change.
The contracts testnet runs today are contract version 2, built from this checkout.
Mainnet's contracts run contract version 1, built from the source of commit `b0a0ceb`; `deploy/checksums.txt` lists them and CI's reproducible build job checks that build. The codes a migration replaced, with the probe, come from earlier source too: the probe on testnet (code 136) and on mainnet (code 8) holds `1cd9535f...`, while today's `deploy/checksums.txt` lists `03d2a3bc...` for `tab_probe.wasm`.

To rebuild what testnet runs today, use this checkout (`contracts/scripts/build.sh`, or `contracts/scripts/build-in-docker.sh --check` as above), and for what mainnet runs, the same build at commit `b0a0ceb`.
To rebuild an earlier code, name its code id:

```sh
bash contracts/scripts/rebuild-code.sh 8        # the probe on mainnet
bash contracts/scripts/rebuild-code.sh --list   # every earlier code, its network, contract and SHA-256
```

The script takes that build's complete source from the git tag `contract-sources` (one folder per build), builds it with the build script it carries, and compares the result with the recorded hash and with the code stored on chain.
On 2026-12-20 it gave the on-chain bytes for all 15 earlier codes: the probe (mainnet 8, testnet 136) and testnet codes 138 to 144, 156, 158, 161 and 164 to 166.
A build needs the tools `build.sh` names (Rust 1.81.0, `cosmwasm-check` 1.5.8, binaryen from npm), which it installs or explains on first run.

How the records name a build:

- `built_from` is the earliest commit whose `deploy/checksums.txt` lists the code's hash for its artifact; `node scripts/verify-onchain-code.mjs --built-from <artifact> <sha256>` prints it.
- `deploy.mjs`, `upgrade.mjs` and `probe.mjs` record it when they store a code and refuse an artifact whose checksum is not committed yet, and a superseded code keeps its `built_from`.
- Probe codes 134 and 135 on testnet were stored before the reproducible build, so their records say `reproducible: false`; each is compared with the hash its record kept.

### Result on 2026-12-21

`node scripts/verify-onchain-code.mjs` matched 37 of 37 codes, 27 on testnet and 10 on mainnet (the probe, the five launch codes and the four version 2 codes stored for the queued migration), each against its recorded `deploy/checksums.txt`, and every live code also against today's:

| Code | Contract | SHA-256 (first 16) | Rebuild it from |
| ---: | --- | --- | --- |
| 137 (testnet), 9 (mainnet) | curation (cw3-fixed-multisig 1.1.2) | `1d6ca40f2918cb1e` | this checkout |
| 170 (testnet), 10 (mainnet) | tab-rounds 0.3.0 | `a866a256b133867c` | commit `b0a0ceb` |
| 162 (testnet), 11 (mainnet) | tab-registry 0.2.0 | `53db594d63f81e98` | commit `b0a0ceb` |
| 168 (testnet), 12 (mainnet) | tab-bond 0.3.0 | `378f41d72bc7ea90` | commit `b0a0ceb` |
| 167 (testnet), 13 (mainnet) | tab-book 0.5.0 | `964d413c362a9a71` | commit `b0a0ceb` |
| 169 | tab-vault | `b2b106554983d1d3` | commit `b0a0ceb` |
| 136 (testnet), 8 (mainnet) | tab-probe | `1cd9535f8f8e9bbf` | `rebuild-code.sh 136` or `8` |
| 139, 142, 143 | tab-registry, superseded | `1a5d5fde...`, `29c1f6d7...`, `f67d8ddc...` | `rebuild-code.sh` with the code id |
| 141, 144, 156, 164 | tab-book, superseded | `1a9907f7...`, `042e5e80...`, `057034f1...`, `a37a2b50...` | `rebuild-code.sh` with the code id |
| 140, 158, 165 | tab-bond, superseded | `20c8b625...`, `d2800e58...`, `4c138c09...` | `rebuild-code.sh` with the code id |
| 138, 161 | tab-rounds, superseded | `9ea3a5b2...`, `130eff72...` | `rebuild-code.sh` with the code id |
| 166 | tab-vault, superseded | `9b013b2b...` | `rebuild-code.sh` with the code id |
| 134, 135 | tab-probe, superseded | `fbd46514...`, `b81af09f...` | stored before the reproducible build: checked against the hash each record kept |

`pnpm verify:chain` passed every check on 2026-12-21, after testnet's migration to contract version 2 and mainnet's queueing of it: all 543 recorded transactions (470 on testnet, 73 on mainnet), and every contract's code, admin and configuration on both networks, with mainnet's queued upgrade read back.
Testnet then ran contract version 2, and mainnet contract version 1 with the version 2 codes stored and their migration queued.

### Contract version 2 codes

Today's `deploy/checksums.txt` lists contract version 2, which testnet runs and mainnet has stored for its queued migration, each rebuilt from this checkout:

| Code | Contract | SHA-256 (first 16) |
| ---: | --- | --- |
| 233 (testnet), 17 (mainnet, queued) | tab-book 0.6.0 | `956ff6731604b7a3` |
| 237 (testnet), 20 (mainnet, queued) | tab-registry 0.3.0 | `53b6cb4aabff038c` |
| 234 (testnet), 18 (mainnet, queued) | tab-bond 0.4.0 | `8a7109dc973c7c95` |
| 235 (testnet), 19 (mainnet, queued) | tab-rounds 0.4.0 | `56e70f907533a0e6` |
| 236 | tab-vault | `fdcb456e9204d7bd` |

Testnet's codes 162 and 167 to 170 are superseded by these, keep their `built_from` commits, and build from commit `b0a0ceb` like mainnet's.
Mainnet's codes 10 to 13 move to the same hashes when its migration applies, after the registry's 35-day migrate delay.
The migration to contract version 2 is queued on mainnet: on 2026-12-21 its codes were stored (tab-book 0.6.0 as code 17, tab-bond 0.4.0 as 18, tab-rounds 0.4.0 as 19 and tab-registry 0.3.0 as 20), and one curation proposal ([5B6C4A24...412A](https://explorer.mec.me/en-US/transactions/5B6C4A24948EDFC68C6F6F99C9DA2A84CA2A7DAF6A93A48F1E01DDEFC6DB412A)) queued changes 5 to 8, which may apply from 2027-01-25 03:53 UTC for seven days.

## Automated analysis of the contracts

The results below were measured on macOS arm64, over the contract workspace in `contracts/` (Rust 1.81.0 unless stated), on the dates given.
CI runs the tests, cargo-audit, cargo-deny, coverage, Kani and the reproducible build on every push to `main` and every pull request (`.github/workflows/ci.yml`).

### Tests

On 2026-12-21 `cargo +1.81.0 test --workspace` on the contract version 2 source ran 847 tests (doc-tests included), all passing: unit tests, multi-contract tests on `tab_testing::me_app` (which refuses any event wasmd 0.43 would refuse), the funds-exit matrix, the vault, Merkle and contract version 2 review tests, the cover pool, dispute endings and terms changes, upgrades from the version 1 layouts on chain, randomised invariant runs, property tests and golden vectors shared with the TypeScript packages.
One more is marked `#[ignore]`: R-4 in `tests-integration/tests/vault_review.rs`, a residual risk accepted with its argument (see [Reviews and findings](#reviews-and-findings)).
On 2026-12-24 the test chain became a crate of its own, `packages/me-testing`, with tests of its own, and the same command ran 862 tests, all passing; no contract's bytes changed.

### Supply chain

| Tool | Command (from `contracts/`) | Result |
| --- | --- | --- |
| cargo-audit 0.22.2, RustSec database of 1,691 advisories (checked 2026-12-24) | `cargo audit -D warnings`, then the same with `--file` for `curation/Cargo.lock` and the two starters' lockfiles | Pass for all four lockfiles (137, 82, 90 and 90 crates), with the 4 documented exceptions below |
| cargo-deny 0.20.2 (checked 2026-12-24) | `cargo deny --locked check`, then the same with `--manifest-path` for `curation/Cargo.toml` and the two starters' manifests | advisories, bans, licenses and sources all ok for all four; 7, 5, 5 and 5 duplicate-version warnings |

The policy is in `contracts/deny.toml` (allowed licences, crates.io as the only source, no wildcard versions) and `contracts/.cargo/audit.toml`.
Contract version 2 adds no crate to either contract lockfile; only the versions of Tab's own crates moved.
`packages/me-testing` adds itself and nothing from outside, and the starters' lockfiles hold the same versions as the workspace's.
None of the four advisories in the lockfile reaches a contract: three crates are absent from every contract's wasm32 dependency tree (`cargo tree --target wasm32-unknown-unknown`), and the fourth appears there only as a compile-time proc-macro.

| Advisory | Crate | Why it does not reach a contract |
| --- | --- | --- |
| RUSTSEC-2026-0387 | crypto-bigint 0.5.5 | Comes in through k256, used off-chain only: by cosmwasm-crypto for cosmwasm-std's mock API in tests, and by our tests to sign claims |
| RUSTSEC-2026-0620, RUSTSEC-2024-0344 | curve25519-dalek 3.2.0 | Used by cosmwasm-crypto through ed25519-zebra, off-chain only |
| RUSTSEC-2024-0388 (unmaintained) | derivative 2.2.0 | A compile-time proc-macro of cosmwasm-std; no code of it ships |

Signature checks in the contracts call the chain's own `secp256k1_verify` through the CosmWasm API, so no signature code is compiled into a contract.
cosmwasm-std stays pinned at 1.5.8 because that is the version proven against ME Hub's wasmd 0.43.0 and wasmvm 1.4.1.
The duplicate versions come from the same pinned line (two generations of some RustCrypto crates, `bech32`, `itertools` and `syn`).

### No unsafe code

Every library and binary crate of the workspace (21 crate roots, the curation build included) carries `#![forbid(unsafe_code)]`.
Apart from those attributes, `grep -rnw unsafe --include='*.rs' contracts` finds nothing, test files included.

### Coverage

Measured on 2026-12-21 on the contract version 2 source with cargo-llvm-cov 0.9.1 over the whole workspace, so code exercised by the multi-contract tests counts; the table gives the nine crates of the four Tab contracts both networks run and the probe.
Line, region and function coverage use Rust 1.81.0 with `llvm-tools-preview`.
Branch coverage needs a nightly compiler (`--branch`), so it was measured with nightly-2026-08-21, the toolchain Kani 0.68.0 installs; the contracts themselves are only ever built with 1.81.0.

| Crate | Lines (1.81.0) | Regions (1.81.0) | Functions (1.81.0) | Branches (nightly) |
| --- | ---: | ---: | ---: | ---: |
| tab-book | 98.55% (4356/4420) | 85.26% | 94.03% | 96.21% (558/580) |
| tab-registry | 98.42% (1741/1769) | 88.61% | 92.31% | 93.69% (193/206) |
| tab-rounds | 99.09% (1530/1544) | 87.91% | 93.10% | 98.11% (208/212) |
| tab-bond | 97.89% (1113/1137) | 83.19% | 90.67% | 88.19% (127/144) |
| tab-probe | 97.35% (331/340) | 88.46% | 100.00% | 100.00% (12/12) |
| tab-limit | 99.51% (203/204) | 99.26% | 96.15% | 100.00% (44/44) |
| tab-types | 98.59% (1673/1697) | 95.55% | 95.88% | 80.41% (156/194) |
| me-id | 96.27% (851/884) | 91.20% | 93.52% | 87.50% (70/80) |
| tab-merkle | 100.00% (584/584) | 97.47% | 100.00% | 100.00% (38/38) |
| **All of the above** | **98.43% (12382/12579)** | **88.11%** | **94.33%** | **93.11% (1406/1510)** |

The test harness (`me-testing`, `tab-testing`, `tests-integration`) and the schema tool are left out of the totals; over the whole workspace, which is what CI measures against its 95% floor, line coverage is 96.29% (17041/17698, measured on 2026-12-24).
tab-vault, phase two on testnet, measures 93.30% of lines (2466/2643) and 83.10% of branches (241/290).

```sh
cd contracts
cargo +1.81.0 llvm-cov --workspace --locked --summary-only
cargo +nightly llvm-cov --workspace --locked --branch --summary-only
```

### Mutation testing

cargo-mutants 27.1.0 changes the code one operator at a time and runs the tests against each change; these runs are local, on 2026-12-14, on tab-book 0.3.0 and 0.4.0 and tab-registry 0.2.0, and the code contract version 2 adds is held by the tests named on this page and the version 2 review's probes.
The first run, on the contracts before the 2026-12-14 fixes (tab-book 0.3.0), covered the money logic: `tab-limit` (the credit limit), tab-book's `settlement.rs`, `disputes.rs`, `credit.rs` and `metering.rs`, all of `tab-bond`, and the payout functions of `tab-rounds` (`pay`, `pay_lines`, `process_line`, the skip rules, `close_round`, `cancel_round`, `fund` and the remainder).

| Result | Mutants |
| --- | ---: |
| Caught by a failing test | 478 |
| Timed out (the mutant stops a loop from advancing, so the test never ends) | 10 |
| Did not compile | 87 |
| Missed | 11 |
| **Total** | **586** |

New tests in `contracts/contracts/tab-book/tests/boundaries.rs` now catch 5 of the 11 missed mutants: which settlements keep a counterparty (late ones and same-second ones do not), the last second a dispute may open, a batch of exactly 20 settlements, and the range named when financing runs past the last delivery.
The other 6 are equivalent code or second guards:

- four in `concentration_capped` (tab-limit), which change the early exit of its candidate search; the function always returns its smallest candidate, which is what the mutants return (a short proof is in `packages/tab-limit/src/tests.rs`, with an exhaustive check on a small domain and 20,000 random cases), so they are equivalent;
- one in tab-bond's `withdraw`, which drops a second guard (a withdrawal notice is set exactly while an amount is pending);
- one in tab-book's settlement, in the defensive branch for a settled service missing from the person's counterparty list.

```sh
cd contracts
cargo mutants -f packages/tab-limit/src/lib.rs -f contracts/tab-book/src/settlement.rs \
  -f contracts/tab-book/src/disputes.rs -f contracts/tab-book/src/credit.rs \
  -f contracts/tab-book/src/metering.rs -f contracts/tab-bond/src/contract.rs \
  -f contracts/tab-rounds/src/contract.rs \
  --re 'tab-limit|tab-book|tab-bond|tab-rounds/src/contract.rs:.*in (pay|pay_lines|process_line|skip_reason|payout_skip_reason|settle_remainder|finish_payout|close_round|require_pay_window|fund|cancel_round)\b'
```

A second run covered the code those fixes changed most, on tab-book 0.4.0 and tab-registry 0.2.0:

| Scope | Tested | Caught | Missed | Did not compile |
| --- | ---: | ---: | ---: | ---: |
| tab-registry `migrate`, `queue_change`, `apply_change`, `plan_config_change` and `renounce_plan`, tested with the registry's and the integration tests | 36 of 36 | 35 | 0 | 1 |
| tab-book `disputes.rs` and the start of `settlement.rs` | 93 of 207 | 78 | 0 | 15 |

The one registry mutant that first survived (a migrate message of exactly the largest allowed size being refused) is caught by a new test in `contracts/contracts/tab-registry/tests/changes.rs`.
This run took all 77 mutants of `disputes.rs` and the first 16 of `settlement.rs`; the first run took the whole of `settlement.rs` on 0.3.0.

### Formal verification

[Kani](https://github.com/model-checking/kani) 0.68.0 (CBMC 6.11.0) checks the harnesses in `contracts/packages/tab-limit/src/proofs.rs` for every value of their symbolic inputs: no panic, no arithmetic overflow, and each stated property.
The harnesses compile only under `cfg(kani)`, so no contract build sees them (the artifacts still match `deploy/checksums.txt`).
`cargo kani -p tab-limit` verified all ten in 175 to 242 seconds, build included, depending on load ("10 successfully verified harnesses, 0 failures").
CI runs the same harnesses on every push to `main` and every pull request.
Contract version 2 leaves every function they prove as it was, byte for byte: `age_weight_bps`, `ramp_step_secs`, `default_min_contribution`, `terms_for_tier` and `bond_cap`; it changes how `tab-limit` groups counterparties, which the unit, property and golden tests hold.

Proved:

| Harness | Property, for all inputs in scope | Time |
| --- | --- | ---: |
| `age_weight_is_within_the_ramp` | The age weight is between 2500 and 10000 basis points for every settlement time, evaluation time and step | 2 s |
| `age_weight_end_points` | 2500 at or before settlement, exactly 10000 from 30 whole steps on | 45 s |
| `age_weight_is_monotonic_in_evaluation_time_production_step`, `_testnet_step` | A later evaluation never weighs less, at the 86,400 s and 60 s steps | 6 s, 4 s |
| `age_weight_is_monotonic_in_age_production_step`, `_testnet_step` | An older settlement never weighs less, at the same two steps | 3 s, 3 s |
| `ramp_step_accepts_exactly_positive_multiples_of_thirty` | The ramp is accepted exactly when it is a positive multiple of 30, and then divides evenly | 106 s |
| `default_min_contribution_is_a_tenth_rounded_down` | 10% of any 128-bit baseline, rounded down | 5 s |
| `tier_terms` | Tiers 0 and 1 get no credit; tier 2 and above get the tier-two terms | 3 s |
| `bond_cap_one_bond_is_strictly_below_the_bond` | For one Bond of any 128-bit amount the cap is at most the Bond, and strictly below it when positive | 12 s |

These properties divide 256-bit values built from symbolic inputs, which suits randomised and exhaustive tests better than a solver, so tests hold them:

| Property | Held by |
| --- | --- |
| Age-weight monotonicity at any step | `tab-limit/tests/age_weight.rs`: 20,000 random cases per property |
| Bond cap over many Bonds | `tab-limit/tests/bond_cap.rs`: up to 32 Bonds of any 128-bit amounts, 5,000 cases per property: exact 95% floor, strictly below a positive sum, monotonic in each Bond, other denoms ignored, a repeated service refused |
| Concentration cap over many counterparties | `tab-limit/tests/properties.rs`, `golden.rs` |
| `credit_limit` over many counterparties | `tab-limit/tests/properties.rs`: never above the Bond cap or the ceiling, never lowered by a settlement or a later evaluation, order-independent, never above the exact rational result |
| tab-book's `fee_of` at any rate | `tab-book/src/fee_tests.rs`: every rate from 0 to 10000 on ten key amounts, eight rates on 36 edge amounts, ten rates on 20,000 random amounts each across all 128 bits, and no fee when the treasury cannot be paid; floor division checked by multiplication only |

```sh
cargo install --locked kani-verifier --version 0.68.0 && cargo kani setup
cd contracts
cargo kani -p tab-limit
```

## Reviews and findings

Each finding below is pinned by a test in `contracts/` that failed before its fix; F6 and R-4 keep tests that record the accepted behaviour.
An audit by an outside firm is the next step on the roadmap, before any limit is raised.

### Internal audit (2026-12-14)

A full audit of the registry, bond, book and rounds built the funds-exit matrix in `tests-integration/tests/funds_exit.rs`, which drives every holding a Tab contract keeps to its exit.
It found nothing critical or high and no way for an outsider to take funds.

| Finding | What it was | Fix |
| --- | --- | --- |
| F1 (medium) | `settle` accepted more than the due and booked the surplus as credit with no refund path | `settle` takes exactly the due; tab-book 0.6.0 keeps no prepaid credit at all, and its migration is refused while any tab holds some (none does on any network) |
| F2 (medium) | A raced or repeated `settle` turned the payer's money into forced credit | The same exact-due rule: the second settle is refused instead of overpaying |
| F3 (medium) | One base unit of credit made the next delivery partly credit-paid, and such a delivery could not be disputed | The credit-paid part of a delivery can be disputed; since tab-book 0.6.0 no delivery is paid from credit, and a dispute escrows the whole delivery |
| F4 (medium, vault) | A failing vault could lock Bond exits, financed settlement and financed dispute escrow | Vault hooks run as sub-messages with a reply; a failed hook's payment is held and sent again with `retry_vault_hook`; a vault can be replaced |
| F5 (medium, needs 2 of 3 stewards) | A migration could land before exits finished | A migrate delay fixed at instantiation that no change lowers, every exit sized under it, and a one-way `renounce_upgrades` |
| F6 (low) | A plain bank send to a Tab contract is stranded | Documented and deliberately not swept; Tab's own client refuses to build such a send |
| F7 (medium, vault) | A vault could take settlements it never financed | `set_financed` carries the vault's payment, at least half of the face it finances |
| L1 (low) | No fallback when the treasury or a round's `refund_to` cannot be paid | The fee is waived when the treasury cannot be paid, and a round's remainder goes to its creator when `refund_to` cannot be |

### Tab Vault reviews

Tab Vault (phase two, on testnet) went through four review rounds; every property they settled is pinned by a test in `tests-integration/tests/vault_review.rs`.

- H-1 (a replaced vault lost the repayments of what it financed) is fixed: each tab records the vault that financed it, and a replaced vault stays on a retiring list until it is repaid.
- M-1 to M-3 (write-downs dated behind an old prepaid delivery, a lender leaving at par before a foreseeable loss, a hostile vault reverting a person's settlement by retrying its own hook) are fixed.
- L-2 (a deposit held across one settlement taking its discount) is closed by the minimum hold, L-3 (a huge `required_bond` answer holding every Bond) is fixed, and L-1 (the 5% per-person cap passed through a deposit around one advance) now waits out the minimum hold.
- R-1 to R-3, R-5, T-1, T-2 and U-1 from the re-review and the final check are fixed.
- R-4, what remains of L-1 once the hold has passed, is accepted with its argument, kept as an ignored test: the cap is read when an advance is made, no later rule can hold it without blocking lenders' exits, and the service's Bond takes any loss on that advance before a lender's share price moves.

### Merkle rounds review

The review of tab-rounds' Merkle mode found no forged claim, no overpayment and no trapped pool.
MR-1 (an address at two leaves could be paid twice if its ME ID changed) is fixed: each round records the addresses it has paid.
MR-3 (the TypeScript tree builder accepted lone surrogate characters) is fixed: the builder refuses them.

### Hardening round

Before contract version 1's last codes (tab-book 13 on mainnet and 167 on testnet, tab-bond 12 and 168, tab-vault 169 on testnet), a last round capped each counterparty's growth at its own free Bond and added a minimum Bond, made settlement grants pay only the granter's own tabs (`settle_own`, `settle_batch_own`), simplified the concentration cap to the minimum of its candidates (proven equal to the earlier search), and made tab-bond check its slowest exit against the registry's migrate delay; [Credit: Bonds and collusion](#credit-bonds-and-collusion) gives the detail and the tests.

### Contract version 2 review

An independent review of contract version 2 (tab-book 0.6.0, tab-registry 0.3.0, tab-bond 0.4.0 and tab-rounds 0.4.0, and the upgrade from the versions on chain) wrote its probes as tests (`tab-book/tests/review_v2.rs`, `tab-rounds/tests/review_v2.rs`, `tests-integration/tests/review_v2.rs`); two of them failed and are the findings below.

| Finding | What it was | Fix |
| --- | --- | --- |
| L1 (low) | `claim_cover` paid a curated service the delinquent person owns, so a person could draw on the cover pool, which other people's fees fill, for their own unpaid tab | `claim_cover` refuses a service whose registry `owner_did` is the tab's DID (`cover_own_service`); found and fixed before the code reached any chain |
| L2 (low) | tab-book's migration from 0.5.0 kept a vault proposal made under 0.5.0's shorter wait, so that vault could be accepted before the registry's migrate delay had passed since its proposal | The migration from 0.5.0 drops a waiting vault proposal (`dropped_vault_proposal`), as tab-bond's migration to 0.4.0 does; found and fixed before the code reached any chain |

## Security design

The points below are enforced in the contracts; `contracts/INTERFACES.md` gives the full rules, and the tests named here exercise them.

### Curation: 2 of 3, behind a timelock

- Curation is a stock cw3-fixed-multisig 1.1.2 with three steward keys and a threshold of two (`deploy/records/testnet-curation.json` and `deploy/records/mainnet-curation.json`; `pnpm verify:chain` reads the voters and threshold back from chain).
- Every change curation makes through the registry (tiers, pausing a service, the timelock itself, the maximum settlement window, handing curation over, the list of Tab contracts, every migration and renouncing upgrades, and from version 2 tab-book's terms) is queued and waits the timelock in force when it was queued: 48 hours in production, 120 seconds on testnet.
  Cancelling is the exception: curation may cancel any queued change at once, one a service's owner queued included.
  On mainnet the registry started at a 1-hour timelock for the launch, and a queued change raised it to 48 hours on 2026-12-16 (the `harden` batch in `deploy/records/mainnet-launch.json`); migrations wait the longer migrate delay below in any case.
  From tab-registry 0.3.0 (contract version 2) the timelock never goes below a floor fixed by its migration, which no `set_timelock` can lower: one day on mainnet, 60 seconds on testnet (`tab-registry/tests/curation.rs`, `the_timelock_never_goes_below_its_floor`).
  From the same version curation can change the economics of every tab without new code, once the timelock has passed: the protocol fee up to 5%, the credit limits, the claim age up to one hour and the dispute windows (`set_book_terms`).
  On version 1, which mainnet runs until its queued migration applies, those terms change only by a migration.
  No change has an emergency path that skips the timelock.
  The point is that nothing changes by surprise: every change is public on chain for the whole wait, so anyone who relies on Tab can react before it applies, and curation can tune the wait itself only through the same public queue, from version 2 never below its floor.
- A queued change applies only within 7 days of its due time and then expires, so no change can be held armed and fired at will.
- A handover to new curation retires everything the old curation queued, and curation can only be handed to a contract (`tab-registry/tests/curation.rs`).
- Curation rules escalated disputes, and only within the ruling window; a silent curation means a refund to the payer, and from tab-book 0.6.0 half the escrow back to the payer and half to the service (a financed delivery is still refunded in full).

### Upgrades

- The registry is the wasm admin of itself and of every Tab contract; nothing else can migrate them (`tests-integration/tests/migrations.rs`, `nothing_else_can_migrate_a_tab_contract`).
- A migration is a registry change that waits the longer of the timelock and the registry's migrate delay, so every upgrade is public long before it can apply.
  The code id must name stored code when the change is queued, so anyone can fetch its hash and check it against a rebuild of the proposed source first.
- The migrate delay is fixed when the registry is instantiated and the registry's code has no message that lowers it, so lowering the timelock first never shortens a migration: 35 days on mainnet, 1,800 seconds on testnet.
  A migration of the registry itself could bring code that changes the delay or the timelock's floor; it waits the delay in force like any other, so the guarantee is 35 days of public notice on mainnet before these rules can change, not that they never can.
  Every exit (a Bond's notice, a dispute's windows, a round's deadlines) fits under it (the bond and the book refuse, at instantiation, a notice or dispute windows that do not; the bond counts its slowest exit, twice the notice plus one second while the vault does not answer), so anyone who starts leaving when a migration is queued is out before it can land (`tests-integration/tests/migrations.rs`, `every_exit_fits_under_the_migrate_delay`; `funds_exit.rs`, `finding_f5_a_migration_outruns_the_bond_exit`).
- `renounce_upgrades` is a one-way switch: once applied (through curation and the timelock), it clears the wasm admin of the registry and of every listed Tab contract and refuses every migration from then on, including one queued earlier, so the contracts become immutable for good (`finding_f5_renouncing_upgrades_freezes_every_contract_and_exits_still_work`).
  It is refused while a listed contract has any other admin (`renouncing_upgrades_is_refused_while_a_listed_contract_has_another_admin`).
- Each contract's own `migrate` accepts only state stored under its own cw2 name at the same or an older version.
- On testnet every Tab contract has been migrated this way, through the multisig and the timelock or the migrate delay; the superseded codes stay on chain and are verified above.

### Getting money out

`contracts/tests-integration/tests/funds_exit.rs` drives every place a Tab contract holds coins to its exit on the deployed set of contracts.
The bar it tests is that every holding of a person or service has an exit that needs nobody's cooperation and no governance action, and that the exit still works when an ME ID read fails or the ID is gone, curation never acts, a counterparty never answers, a service is paused, a contract has been migrated, deadlines have passed, or an amount is one base unit or near the top of `u128`.

| Holding | Exit, as tested |
| --- | --- |
| A service's Bond, free or pending withdrawal | The owner's key alone, after the notice, also while paused, after a bond migration, and when ME ID reads fail |
| Dispute escrow | Refunded when the service or curation stays silent past its deadline (silence favours the payer; from tab-book 0.6.0 a silent curation splits it in half), released to the service when the owner walks away after a contest, also across a book migration |
| The cover pool (tab-book 0.6.0) | Leaves only as cover the operator or owner of a curated service claims for a tab marked delinquent: open, unfinanced, overdue deliveries that no one can dispute any more, at most the tier-two baseline per tab; the person still owes it and pays the pool back first (`tests/cover.rs`) |
| A settlement or a batch | Passes straight through to the service, the treasury and any financing in the same message; `settle` takes exactly the due, so nothing is left behind and a raced settle is refused instead of overpaying |
| A prepayment | Forwarded at once; the book holds nothing of it but, from tab-book 0.6.0, the cover pool's share of its fee |
| A payout round's pool | Returned when approvers never act, after quorum when a payee's ID read fails, and across a rounds migration: to each contributor in proportion to what it added for a round created from tab-rounds 0.4.0 on, the creator's share to its `refund_to`; all to `refund_to` for an older round; `paid + skipped + refunded = pool` once a round ends |

- Settling, prepaying, revoking, freezing, disputing and every refund never read ME ID (`tests-integration/tests/guards.rs`, `settling_works_when_the_id_lapses_the_owner_freezes_or_curation_pauses_the_service`).
- Settlement never fails because of the credit limit (`settling_never_fails_because_the_limit_refuses_its_input`).
- If the treasury cannot be paid (a blocked module account or a Tab contract), the fee is waived and the payment goes through.
- Every message that takes no funds refuses attached coins, and `settle_batch` refuses any coin it does not owe.
- No payment goes to one of the bank's blocked module accounts or back into a Tab contract.
- A plain bank send to a Tab contract (not the funds of one of its messages) belongs to nothing the contract tracks, so it is not recoverable: there is deliberately no sweep, because a governance message moving "untracked" coins could touch user funds if it ever miscounted (`finding_f6_stray_bank_sends_are_stranded`).
  Tab's own client refuses to build one: `@tabai/chain` rejects any `MsgSend` or `MsgMultiSend` that would pay a Tab contract, and no Tab tool sends one.
- A failing vault (phase two, on testnet) cannot lock an exit: tab-book calls the vault's hooks as sub-messages with a reply, so a failed hook leaves the payment held in tab-book, the settlement or dispute goes through, and `retry_vault_hook` sends the held payment later; a Bond still leaves when the vault does not answer (that slowest exit, twice the notice plus one second, fits under the migrate delay), and curation can replace or remove a vault (F4: `finding_f4_a_failing_vault_locks_bond_exits`, `finding_f4_a_failing_vault_stops_financed_settlement`, `finding_f4_a_failing_vault_locks_financed_escrow`).
- A vault takes only settlements it financed: `set_financed` carries the vault's payment to the service, at least half of the face value it finances (F7: `finding_f7_a_vault_takes_settlements_it_never_financed`).

### Credit: Bonds and collusion

Two fixes in tab-book 0.5.0 (mainnet code 13, and testnet code 167 before version 2) and `tab-limit`, kept in 0.6.0, each proven by tests that fail when the fix is reverted:

- **A ring of services bonded with dust no longer grows a limit on an honest service's Bond.**
  Before, the Bond cap summed every counterparty's free Bond and a record counted as bonded when its service's free Bond was above zero, so four curated services bonded with one base unit each grew a person's limit past twice the baseline, all of it spendable at an honest service whose Bond it borrowed.
  Now each counterparty adds at most its own free Bond to growth, and a record counts as bonded only when the service held at least the denom's `min_bond` (fixed at instantiation; a quarter of the tier-2 ceiling in production) when it was paid.
  The cached limit records the Bond its growth relied on and is recomputed at delivery once any of it is withdrawn, so a ring cannot grow on real Bonds, ask for them back and spend the stale limit.
  Tests: `tests-integration/tests/collusion.rs` (`a_ring_with_dust_bonds_never_grows_on_an_honest_services_bond`, `a_ring_grows_at_most_by_its_own_bonds_and_loses_it_when_they_leave`), `tab-book/tests/settlement.rs` (`a_settlement_is_bonded_only_at_the_minimum_bond`), and `tab-limit` unit and property tests (`each_counterparty_adds_at_most_its_own_bond`, `the_bonds_used_keep_the_limit`).
  The bound: a ring that posts real Bonds takes, per ID, at most its own Bonds plus the baseline, and curation, which decides whose Bonds count, is the defence against rings with many IDs.
- **What curation still has to stop.**
  On contract version 1, which mainnet runs, the contract does not compare the person who settles with the people who own the services they settle with.
  So a person who owns, or agrees with the owners of, several curated and bonded services can raise their own limit by buying from them and paying on time, at the cost of the 0.5% protocol fee and the Bonds locked, up to the tier's ceiling (1 MEC or 10 USDT on mainnet).
  What they then leave unpaid is the loss of whichever service served them last: a Bond caps credit and pays nobody back.
  Contract version 2 counts each service owner once, by ME ID, and never a service the person owns (`tests-integration/tests/collusion.rs`, `four_services_of_one_owner_grow_nothing_and_three_owners_do`, `the_persons_own_services_never_grow_their_credit`; `tab-limit`'s `the_persons_own_services_never_count`), so such a ring needs three different verified owners, each with curated and bonded services.
  Agreeing with them is what curation, which lists every service that counts, is there to stop ([Contract version 2](README.md#contract-version-2)), and `apps/sim` measures what rings take under each Bond size ([Parameters](https://docs.tabai.tech/operations/parameters)).
- **The cover pool pays at most what a person was allowed to owe** (tab-book 0.6.0).
  A person who colludes with a service can make the pool pay that service for deliveries the person never pays: at most the tier-two baseline per tab, never more than the person's open total, which the limit bounded, and only for overdue deliveries past their dispute window and not financed.
  `claim_cover` pays only a service whose registry tier is curated when it claims (paused or not), so a service a person registers for themselves never draws on the pool; with a curated service in on it and no history, the person's limit is the baseline (0.05 MEC or 0.5 USDT on mainnet), which is then what one level-2 ME ID can take from the pool.
  The person stays delinquent, every agent blocked, until they pay the pool back, and no Bond is taken (`tab-book/tests/collusion.rs`, `a_ring_takes_from_the_cover_pool_at_most_what_the_person_could_owe`; `tab-book/tests/cover.rs`, `only_a_curated_service_may_claim_and_a_paused_one_may`).
- **A settlement grant pays only the granter's own tabs.**
  Before, a delegate holding an authz grant for `settle` could spend the granter's budget on anyone's tab, because anyone may settle any tab.
  Now Tab grants only `settle_own` and `settle_batch_own`, which tab-book refuses for any DID that is not the sender's own registered owner DID; plain `settle` stays open to anyone paying with their own money.
  Grants made before 0.5.0 are marked legacy by the app and the CLI and never used.
  Tests: `tab-book/tests/settlement.rs` (`settle_own_pays_only_the_senders_own_tab`, `settle_batch_own_refuses_a_batch_with_anyone_elses_tab`) and `@tabai/chain`'s `delegated-settle.test.mjs`.
  On testnet a person granted a delegate 0.015 MEC for `settle_own` and `settle_batch_own`, the delegate settled that person's own tab from the person's balance, and the person revoked the grant, on the same tab-book bytes that run on mainnet (`deploy/records/testnet-rehearsal-launch.json`; the transaction links are on the docs' [Delegated settlement](https://docs.tabai.tech/concepts/delegated-settlement) page).

### Arithmetic

- No floats: the build fails if a float instruction reaches an artifact.
- Overflow checks stay on in release builds (`overflow-checks = true`), and money arithmetic uses checked or 256-bit intermediates.
- The credit limit is a pure function (`packages/tab-limit`) that anyone can recompute from published history; its rounding always goes down.

## Repeating this work

Every finding, its fix and its test are in this repository, so anyone can repeat the audit, the reviews and the measurements on this page.
