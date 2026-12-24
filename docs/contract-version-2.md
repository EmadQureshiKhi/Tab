# Contract version 2

Contract version 2 is tab-book 0.6.0, tab-registry 0.3.0, tab-bond 0.4.0 and tab-rounds 0.4.0, with new bytes for tab-vault at its same version.
This page says what it changes, where it runs, how it was proven, what it leaves out and what comes next.
Every rule, with the terms on each network, is on the docs' [Contract version 2](https://docs.tabai.tech/contracts/version-2) page.

## Where it runs

- **Testnet** runs it: tab-book code 233, tab-bond 234, tab-rounds 235, tab-vault 236 and tab-registry 237, moved in one curation proposal through the registry's 1,800-second migrate delay and applied in one transaction, the registry last.
- **Mainnet** has it stored and queued: tab-book code 17, tab-bond 18, tab-rounds 19 and tab-registry 20, with changes 5 to 8 queued by one curation proposal ([5B6C4A24...412A](https://explorer.mec.me/en-US/transactions/5B6C4A24948EDFC68C6F6F99C9DA2A84CA2A7DAF6A93A48F1E01DDEFC6DB412A)).
  They may apply from 2027-01-25 03:53 UTC for seven days, after the registry's 35-day migrate delay, which is longer than every exit, so every person and service can settle, withdraw and leave first.
  Until then mainnet runs contract version 1.
- Every client (the SDK and MCP server, the CLI, the gateway, the app, the explain sheets, the keeper, the indexer and the AI drafter) reads each contract's version from its cw2 record and follows that version's rules, so one build serves both networks.

## What it changes

- **A cover pool.** Half of every protocol fee stays in tab-book's cover pool, and anyone may add to it.
  The operator or owner of a curated service claims from it for a tab marked delinquent, never for a service the person owns, up to the tier-two baseline per tab; the person still owes the tab and repays the pool first, with no fee on that part.
- **The treasury.** The rest of the fee goes to the curation multisig, which the migration makes the treasury in place of, on mainnet, a team member's own wallet; it changes later only through the registry's queue.
- **Prepaid credit is gone.** Every delivery is owed in full, and `return_credit` is removed.
- **Refunds.** A refund gives the agent that made the delivery its spending back.
- **Curation's silence.** An escalated dispute that curation lets expire is split 50/50; a financed delivery is still refunded in full.
- **A lost dispute.** Takes away the always-allowed first dispute on a tab for 30 days (600 seconds on testnet).
- **Credit growth.** Counted per service owner, by ME ID, and never from a service the person owns.
- **A Bond withdrawal request.** Keeps counting toward its users' credit for a 72-hour grace (300 seconds on testnet), shorter than the notice.
- **An agent's services.** The owner may list the services an agent may use; the agent cannot authorise any other.
- **Revoking and freezing.** A call served before the moment is still billed while its claim is within the claim age, which can never be set above one hour.
- **Claims bound to their request.** A claim may carry the hash of its exact HTTP request, which the gateway checks and the book stores.
- **An unreadable ME ID.** `record_deliveries` refuses only that owner's items (reject code 24) and records the rest.
- **The registry's timelock.** No timelock change goes below a floor: 24 hours on mainnet after its migration, 60 seconds on testnet.
- **tab-book's terms.** Curation changes them through the timelock, without a code upgrade, with the fee capped at 5% and the claim age at one hour: on mainnet, the terms every tab runs on can then change once the timelock has passed (48 hours today, never under its floor) instead of 35 days.
- **A new vault.** Waits at least the migrate delay before it can be accepted.
- **Round funders.** Up to 50 contributors per round, each repaid pro rata from what the round does not pay.
- **Merkle trees.** A version 2 tree commits to the sum under every node, so the claimable leaves never add up to more than the sealed total.

## How it was proven

- **Contract tests.** 847 pass with `cargo +1.81.0 test --workspace`, including a test that fails on the old code for each change and each review finding.
- **An independent review** of the whole change found no critical, high or medium issue and two low ones, both fixed before the code reached any chain ([SECURITY.md](../SECURITY.md#contract-version-2-review)).
- **Simulated against live state.** Before anything was sent, each new code was stored and migrated in a simulation against the live contracts on testnet, the launch rehearsal set and mainnet.
- **On testnet with real transactions.** `node scripts/v2-testnet.mjs` proved every change in 94 recorded transactions (`deploy/records/testnet-v2.json`), from the timelock floor's refusal to a cover claim repaid first and a round's pro rata return.
- **On chain, checked.** `pnpm verify:chain` checks every code, configuration and recorded transaction on both networks, mainnet's queued upgrade included.

## What it leaves out

- **Moving an owner to a new main address** is not in version 2.
  tab-book keys a person's tabs, agents, history and credit by their ME ID, with the main address as an index, so the move itself is small; but it changes who may act for an owner, the guardian's powers and a consent format, so it gets its own version and its own review.
  It is planned for contract version 3, below.
- **The limit with three counterparties** stays at most four times the baseline (0.2 MEC or 2 USDT on mainnet's terms), and version 2 keeps this on purpose.
  The concentration cap holds a limit to at most four times the baseline plus what the counterparties beyond the three largest add, so three service owners acting together can raise a person's limit to at most four times the baseline, and anything above that, up to the ceiling (1 MEC or 10 USDT), has to be earned from on-time settlements with more independent service owners.
  As more services register under their own owners, honest people reach those counterparties by using Tab, while a ring stays capped.

## The plan for contract version 3

- **An owner moves to a new main address that holds the same ME ID.**
  The current main address signs the move and the new address signs its consent over the chain, the book and the ME ID, as an agent's consent is signed today; the book reads the new address's ME ID live and requires the same ME ID; the move takes effect after a waiting period in which the guardian can cancel it, and every tab, agent and settlement record stays with the ME ID.
  A lost main key is the harder case: a move led by the guardian with the new address's consent and a longer wait.
- **Mainnet runs version 2 first.** Its migration applies in its window from 2027-01-25, and version 3 follows the same path: contract tests with a failing test for each change, an independent review, simulation against live state, a proven testnet run, then a queued mainnet migration behind the 35-day delay.
