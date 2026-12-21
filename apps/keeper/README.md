# @tabai/keeper

The permissionless keeper for Tab on ME Network.
Every action it takes is open to anyone; this process is one outsider that makes the calls so deadlines hold without the parties having to.
It runs hosted against both networks: testnet and mainnet (https://tab-keeper-mainnet-636748575515.asia-southeast1.run.app).

On each tick it reads the head, takes candidates from the indexer's keeper feeds, judges each one against the chain's latest state by the chain's own clock, simulates it, and sends what simulates clean from one key, one transaction at a time:

- `resolve_expired` for a dispute still open, contested or escalated whose deadline has passed (on tab-book 0.6.0 an escalated one ends split 50/50, and a split one is left alone);
- only with `KEEPER_DELEGATED_SETTLE=1`: a settlement for each person who gave the keeper's address a settlement grant (authz on tab-book, see the delegated settlement docs page), of their own tabs whose oldest delivery is within `KEEPER_DELEGATED_SETTLE_MARGIN_SECS` of its `settle_by`, only what fits in the grant's budget left, sent as `MsgExec` so the person pays and the keeper pays only the fee;
- `mark_delinquent` for a tab whose oldest unsettled `open` delivery is past its own `settle_by`;
- `pay` for an approved lines-mode round before `pay_by`, in chunks of up to 50 lines, halving a refused chunk down to one line, and `pay_lines` for the pending lines after a line that cannot be paid on its own (it leaves the cursor where it is);
- `claim` for an approved Merkle-mode round before `pay_by` (see below);
- `close_round` before `pay_by` only once every line or leaf is paid (never with a skipped one, whose payee keeps the chance of a later `pay_lines` or `claim`), from `approve_by` without quorum, and from `pay_by` in any case;
- with `TAB_VAULT_ADDRESS` (Tab Vault, phase two, testnet): `retry_vault_hook` for a payment tab-book holds after a failed vault hook, `process_queue`, `pay_service`, `recover_dispute`, `write_down`, and tab-bond's `release_vaults` once a replaced vault owes nothing;
- `refresh_limit` only when worth a fee: the book's full recomputation is above the cached limit by at least `KEEPER_REFRESH_MIN_GAIN_BPS` of it, or the person's open total is within `KEEPER_REFRESH_HEADROOM_MARGIN_BPS` of the cached limit (so a stale cache never blocks a call a refresh would allow), and at most once per person and denom per `KEEPER_REFRESH_MIN_INTERVAL_SECS`.

## Merkle-mode rounds

The chain holds only a Merkle round's root, so the leaves come from the tree the indexer stores (`GET /rounds/:id/tree`).
The keeper does not depend on the indexer for safety: it rebuilds the tree from the document's lines, in the tree version the round sealed (version 2 from tab-rounds 0.4.0), and uses it only when the rebuilt root, line count, total and split version equal the chain round's; its claims then carry that version's proofs.
Which leaves are paid or skipped comes from the contract's `claims` query, never from the index.
Pending leaves are claimed in batches of up to 50.
A refused batch is split in halves down to single leaves, so one bad leaf (an unreadable ME ID, a blocked account, a DID already paid at another leaf) never holds up the others; a leaf refused on its own is reported with the contract's reason.
Skipped leaves (the payee may qualify later) and leaves refused on their own are claimed again at most once per `KEEPER_CLAIM_RETRY_SECS` of block time.

## Halts and pauses

A gap of more than ten minutes between consecutive blocks is a halt.
Halts are found from block times, so a keeper that was itself down during one still finds it.
After a halt the keeper skips a delinquency mark until one settlement window (that delivery's own) has passed since the chain resumed; anyone else may still mark.
While no block arrives for `KEEPER_STALL_SECS`, the health output says "ME Network paused", names the upgrade plan when there is one, and nothing is sent.

## Sending

Every action is simulated before it is sent.
A broadcast is sent once; if its outcome is unknown it is looked up by hash, and every other send waits until it is found, until the account's sequence moves past it, or until `KEEPER_PENDING_HOLD_SECS` pass.
It is never sent again as it was: the next tick judges the action again from chain state.

## Commands

```bash
pnpm --filter @tabai/keeper once     # one tick, the report on stdout
pnpm --filter @tabai/keeper serve    # tick every KEEPER_TICK_MS; health on KEEPER_PORT (44030)
pnpm --filter @tabai/keeper test
```

## HTTP

| Route | Guard | Answers |
| --- | --- | --- |
| `GET /health` (also `/healthz`) | none | chain state, head and its age, halts, signer address, pending broadcast, last tick summary |
| `GET /report` | none | the last tick's full report |
| `POST /tick` | `KEEPER_SHARED_SECRET` as `Authorization: Bearer <secret>` or `X-Keeper-Secret` | one tick now |

## Environment

| Variable | Purpose |
| --- | --- |
| `ME_CHAIN_ID`, `ME_RPC_URL`, `ME_REST_URL` | the network and optional endpoint overrides |
| `TAB_BOOK_ADDRESS` | required; `TAB_ROUNDS_ADDRESS` enables round payouts and closes |
| `INDEXER_API_URL` | the read API whose `/keeper/*` feeds name the candidates |
| `KEEPER_MNEMONIC_FILE`, `KEEPER_MNEMONIC` or `KEEPER_PRIVATE_KEY` | the one signing key (exactly one); without it nothing is simulated or sent |
| `KEEPER_BROADCAST` | `0` simulates and sends nothing; defaults to `1` when a key is set |
| `KEEPER_HOST`, `KEEPER_PORT` | where the health surface listens (127.0.0.1:44030) |
| `KEEPER_SHARED_SECRET` | guards `POST /tick` |
| `KEEPER_TICK_MS` | between ticks (30000) |
| `KEEPER_STALL_SECS` | wall-clock seconds without a block before the chain is reported paused (60) |
| `KEEPER_HALT_GAP_SECS`, `KEEPER_HALT_LOOKBACK_SECS` | what counts as a halt (600) and how far back one matters (86400) |
| `KEEPER_MAX_SENDS`, `KEEPER_MAX_REFRESHES` | per-tick caps (20 and 5) |
| `KEEPER_REFRESH_MIN_GAIN_BPS`, `KEEPER_REFRESH_HEADROOM_MARGIN_BPS`, `KEEPER_REFRESH_MIN_INTERVAL_SECS` | when a refresh is worth sending: a gain of 100 bps, an open total within 1000 bps of the cached limit, at most every 300 s per person |
| `KEEPER_PENDING_HOLD_SECS` | how long an unknown broadcast holds every other send (600) |
| `KEEPER_CLAIM_RETRY_SECS` | least block time between two claims of one skipped or refused Merkle leaf (1800) |
| `KEEPER_FEE_BUDGET_UMEC_PER_DAY` | the most the keeper's key may pay in fees per UTC day, read back from chain; required to broadcast on mainnet, and past it nothing is signed |
| `TAB_VAULT_ADDRESS`, `TAB_BOND_ADDRESS` | optional; the vault address enables the vault stage, and the bond address its `release_vaults` |
| `KEEPER_VAULT_RETRY_INTERVAL_SECS` | least block time between two retries of one held vault hook (600) |
| `KEEPER_DELEGATED_SETTLE`, `KEEPER_DELEGATED_SETTLE_MARGIN_SECS` | `1` turns on delegated settlement (off by default; needs the key); settle a granted tab once its oldest delivery is within 120 s of `settle_by` |
