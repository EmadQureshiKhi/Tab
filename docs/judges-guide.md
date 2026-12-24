# Judges' guide

This guide shows every part of Tab as "do X, see Y" steps, then maps each judging criterion to evidence in the repository and on chain.
The README's short version is in [README.md](../README.md#judges-guide).

## Look around first, no wallet needed

Open https://tabai.tech/home.
With no wallet connected, Home, Charges, Agents and Identity show Tab's own testnet account, read from the chain as you watch, and a banner says so.
Owners on mainnet are real people, so mainnet shows no one's account: its Home shows what Tab has done there so far in totals (calls billed, MEC and USDT settled, disputes, rounds), and points to this example and to the [run records](https://tabai.tech/records).

1. **Home**: the credit limit, what is owed and the agents, for a verified test ME ID.
   Press *Try paying a bill*: the sheet shows a real bill this account has already paid, as it stood before, with its amount in words and the verified person who receives it; with no wallet nothing can be sent.
2. **Charges**: every call the agents were billed for, with the disputed and refunded ones.
   Press *Try a dispute* to read what disputing a charge puts in escrow, and what happens if the service stays silent.
3. **Agents**: open one to see its spending against each cap, and press *Freeze all my agents*.
   The sheet is built from the live chain for this account, as its owner would read it.
4. **Identity**: the ME ID card the contracts read: KYC level, region and Tab's tier.

## Five minutes first

1. Read the pitch and "How it works" in the [README](../README.md).
2. Open the README's [Where Tab runs](../README.md#where-tab-runs) tables and [RUN_RECORDS.md](../RUN_RECORDS.md): every contract and transaction, per network, with explorer links.
3. Run `node scripts/verify.mjs --chain` on a full clone: it reads every deployed contract's code hash, admin and config back from chain and checks every recorded transaction, and needs only Node 22, git and the full history (each code is checked against its recorded line of `deploy/checksums.txt`), no key and nothing installed.
   The mainnet node is one plain-HTTP address and each read is retried for about a minute; if a check still fails with HTTP 0, the node did not answer, so run the command again.
4. In the run records, open "register_owner owner-a" and the refused "register_owner refused without an ME ID": the contract read ME ID inside each transaction, and accepted one and refused the other.
   The whole end-to-end run is there, among 470 testnet transactions: owners, agents, metered calls, a 402 and prepay, settlement, both dispute endings, delinquency and its clearing, a payout round, credit growth and the registry's timelocked upgrade.
5. Read `contracts/packages/me-id/src` for the on-chain `Did` query, and `contracts/INTERFACES.md` for who may send what.
6. Open the README's [Mainnet](../README.md#mainnet-me-chain) section: Tab's five contracts live on mainnet at contract version 1, the owner's steps signed in ME Pass on a phone (register, add an agent, open a payout round, propose, seal and approve its split), and the service owner's (register three services, give the round its second approval), each reading a real KYC level 2 ME ID inside the transaction.
   Round 1 then paid both of its lines in MEC and closed.
   The owner then settled three services' tabs in one transaction, had a disputed charge refunded, and settled in USDT, and the service owner asked for one service's Bond back under its notice, all on mainnet.
   On 21 December the service owner cancelled that request, four more paid calls were settled on time in one transaction, and the owner's MEC credit limit grew.
7. Read the README's [Contract version 2](../README.md#contract-version-2): what version 2 changes, from the cover pool to split disputes, which testnet runs and mainnet runs after its migration; section [G](#g-contract-version-2-on-testnet) below checks it on chain.
8. Skim the docs' [Status](https://docs.tabai.tech/status) page for where each part runs.

## Where to try it

- Hosted app (testnet and mainnet; the network switch is at the top on a desktop and in the footer on a phone): https://tabai.tech
- Hosted docs: https://docs.tabai.tech
- Hosted gateways with Tab's paid services: testnet https://tab-gateway-636748575515.asia-southeast1.run.app and mainnet https://tab-gateway-mainnet-636748575515.asia-southeast1.run.app (each `/services` is the directory an agent uses)
- Every hosted URL, the indexer, keeper and AI service included, is in the README's [Hosted](../README.md#hosted) table.
- Locally: follow [Quick start](../README.md#quick-start) and the docs' [Getting started](https://docs.tabai.tech/getting-started); the app runs on http://localhost:44000 and the docs on http://localhost:44002.
- Contract addresses for `.env` are in the README's [testnet](../README.md#testnet-mechain_400-1) table and `deploy/records/testnet-contracts.json`; the app already knows them.

A wallet on ME Network testnet (`mechain_400-1`) is needed to sign: the Meta Earth Wallet extension, or Keplr (the app suggests the chain).
On mainnet, MEC comes from the ME Transactions peer-to-peer market inside ME Pass, and USDT is bridged from BNB Smart Chain through the Meta Earth Bridge (https://bridge.mec.me), the same routes any ME Pass holder uses.

### Judge wallets: sign without your own ME ID

Two ready testnet wallets, "judge 1" and "judge 2", each already hold a verified test ME ID (KYC level 2) and test MEC, so you can try every owner step without the faucet or an ME ID of your own.
Each has already signed a `whoami` on Tab's probe that read its ME ID inside the transaction (`deploy/records/testnet-judges.json`).
Their recovery phrases are in the submission folder (`judge-wallets.txt`), never in this repository; they hold only testnet MEC, which has no value.

1. Install Keplr or the Meta Earth Wallet extension in a desktop browser, and import one phrase as a new wallet.
2. Open https://tabai.tech, choose **Testnet** in the footer, and connect.
   In Keplr, keep the address style Tab suggests (EVM-style), which is the address that holds the ME ID: judge 1 is `me1rxtnxuz4lcg6cgksv9j9nta6fvv6yphmdh654n`, judge 2 is `me1esx8dqyznysgru6rc5as9hcgvyd6dc2yyqpa2q`.
3. Follow section A below from the identity card: the card reads the wallet's ME ID on chain, and every step is explained before you sign.

If two judges use the same wallet, the second sees the first one's owner record and agents; use the other wallet for a fresh start.
Inside ME Pass the app runs as a mini program and signs on mainnet; ask the team for experience access ([Wallets and ME Pass](https://docs.tabai.tech/concepts/wallets)).
Owner and service steps need an ME ID on that address; without one you still see the identity card refuse it, which is itself a step below.

## A. The owner in the web app

On the hosted app.
Already on chain from the team's keys ([run records](../RUN_RECORDS.md#testnet-mechain_400-1)): "register_owner owner-a", "add_agent a1" and four more, "settle tab.demo.a", "settle_batch owner-a b and c", "revoke_agent a2".

1. Do: open `/connect`; see: the signers this browser has, in preference order (ME Pass inside its app, then the extension, then Keplr), and the network.
2. Do: connect; see: your address in the masthead and the status bar with the latest block.
3. Do: open `/identity`; see: your ME ID read live, for example "Verified human, KYC level 2, region ME Earth (me_earth)", with your tier.
4. Do: the same with an address that has no ME ID; see: the exact refusal ("This address has no ME ID; use your main ME Pass address"), and no register button.
5. Do: press "Register as an owner"; see: the explain sheet with one sentence of what happens, who pays the fee and the message hash, then the transaction moving from pending to included to final with its hash.
6. Do: on a computer, after `pnpm install && pnpm build` in a checkout, run `node packages/sdk/bin/tab.mjs agent new --owner-did <your DID> --network testnet` (see [B](#b-the-agent-through-mcp)); paste its output into `/agents/new`, name the agent and set a cap; see: the key checked against its address, then `add_agent` explained with the cap and expiry.
7. Do: tick gas sponsorship on a wallet that supports it (Keplr); see: a second, separate sheet for the fee grant, which pays only for contract calls.
8. Do: open `/home`; see: tier, credit limit, headroom per denom, open tabs per service and your agents.
9. Do: open `/charges` after the agent has made calls; see: every delivery in plain words, with a "Dispute this charge" button while its window is open.
10. Do: open `/settle` for a tab and press settle; see: the deliveries paid, the protocol fee as a rate, and each recipient with their ME ID status, KYC level and region, before you sign.
    The sheet adds one paragraph labelled as AI-written, shown only when it explains the same message hash and the explainer's check finds no number it did not already state; the check is on the figures, not on the wording.
11. Do: on `/home`, press "Settle everything due"; see: one `settle_batch` for every tab with something due, carrying exactly one coin per denom.
12. Do: open the agent's page and revoke it; see: `revoke_agent` explained; the agent's next call is refused (`agent_revoked`).
13. Do: freeze from `/home`; see: every agent stopped at once; only you can unfreeze.

## B. The agent through MCP

Before you start: the owner is registered at KYC level 2 (credit starts there); Tab's paid services (`tab.explain`, `tab.watch`, `tab.demo.c`, `tab.grants`; see the README's [Paid services](../README.md#paid-services)) are already registered, curated and bonded on testnet, and the hosted gateway serves them, so set `TAB_SERVICE_DIRECTORY=https://tab-gateway-636748575515.asia-southeast1.run.app/services` (or run the gateway locally, see [C](#c-a-service)).
The steps run the SDK from a checkout after `pnpm install && pnpm build`; `npx -y @trytabai/sdk` in place of `node packages/sdk/bin/tab.mjs` runs the same commands from npm.
Already on chain: the end-to-end run ran this journey with `scripts/demo-agent.mjs` as agent a1 of owner-a; its calls were recorded by the gateway's operator key and its prepay was sent from [agent a1](https://www.explorer-testnet.me/en-US/accountDetails/me15mq92jfqa2d0gp578aed2wpjrdpnw006q4cl7n).

1. Do: `pnpm build`, then `node packages/sdk/bin/tab.mjs agent new --owner-did <DID> --network testnet`; see: the key written to a mode 600 file and the address, public key and consent printed (the key itself never is).
2. Do: as the owner, add the agent in the app (step A.6) with a cap above your credit limit; see: `add_agent` final.
   The cap must sit above the credit limit, or the cap binds first and calls end in a 403 (`CAP_EXCEEDED`) instead of the 402 in step 8.
3. Do: `node packages/sdk/bin/tab.mjs connect --client claude-code` and `doctor`; see: the MCP entry written with only the key file's path, and each check (network, contracts, registration, gas, authorisations) passing or naming its fix.
4. Do: first call `tab_call` on a service the agent has not authorised; see: `AUTHORISATION_MISSING` with a `fix` field naming the exact command, for example `tab authorise tab.explain --denom umec --max <cap> --expiry 30d`.
   Then run `node packages/sdk/bin/tab.mjs authorise <service> --max <base units>` for each service (the agent needs a little MEC or a fee grant for gas); see: the owner's cap and the person's limit shown first, then one `authorise` each; `doctor` now lists the authorisations.
5. Do: ask the model to call `tab_discover`; see: the registered services with their on-chain prices and Bonds.
6. Do: ask it to explain a transaction with `tab.explain` (`explain.tx` and a hash from the run records), check an address with `tab.demo.c` (`meid.lookup`) or review an agent key's permissions with `tab.grants` (`grants.review`) through `tab_call`; see: each result returned first, with the charge, the open amount and the headroom; within about ten seconds a `record_deliveries` transaction appears for the gateway's operator.
7. Do: ask for `tab_status`; see: the owner's ME ID, tier, limit, open amount and headroom read from chain.
8. Do: keep calling until credit is full; see: `LIMIT_EXCEEDED` with the required and available amounts; with `TAB_PREPAY_MAX_BASE_UNITS` set, a `prepay` transaction and the call served with a `prepay` block instead.
9. Do: ask for `tab_settle` with `mode: "link"`; see: a link to the app's settle screen for the owner.
10. Do: run `node scripts/demo-agent.mjs`; see: the whole journey run end to end, stopping loudly on any unexpected answer.

## C. A service

Already on chain ([run records](../RUN_RECORDS.md#testnet-mechain_400-1)): the demo services' "register tab.demo.a" to "c", "bond" for each, the curated tier through curation ("curate demo services") and the Bonds topped up to 0.15 MEC each ("bond top-up"); then "register tab.explain", "tab.watch" and "tab.grants" with their Bonds and one curation proposal for their tier, "pause tab.demo.a, tab.demo.b" through curation and the timelock, and one paid call per tool settled by owner-a (`deploy/records/testnet-services*.json`).
A Bond taken back end to end is on chain too (`deploy/records/testnet-bond-exit.json`): on `/services/tab.demo.b` the services key requested the whole 0.15 MEC Bond, the page counted down the 840-second notice, and the withdrawal landed once it ended; the page now shows the Bond taken back in full.

1. Do: open Services, press "Register a service", give a service id, price list, collection address and windows; see: `register_service` explained, and the service listed with its owner's ME ID.
2. Do: post a Bond from the service's page; see: `deposit` explained, and the Bond shown with what it lets customers draw.
3. Do: run `pnpm --filter @tabai/services start` and `pnpm --filter @tabai/gateway start` with the operator key; see: `GET http://127.0.0.1:44010/services` listing each endpoint, and `/status` showing the queue.
4. Do: call a tool without a signed claim; see: the refusal (`METERING_CLAIM_MISSING`), and nothing charged.
5. Do: on the service's page, use "Change this service" and "Queue new prices"; see: one `queue_change` with `set_prices` explained, the change pending with the time it can apply (120 seconds on testnet), "Cancel a queued change" until then, and once applied, a claim signed at the old price refused at record (`price_changed_mid_call`).
   Collection addresses, windows and the operator are queued the same way.
6. Do: as the service's owner, on its page under Bond, use "Take the Bond back" (an amount, or the whole free Bond); see: `request_withdraw` explained, then the amount leaving with the date it can be withdrawn and a countdown; once the notice has run (840 seconds on testnet, 11.5 days on mainnet), "Withdraw" pays it to the owner and the page shows the Bond taken back.

## D. A payout round

Already on chain ([run records](../RUN_RECORDS.md#testnet-mechain_400-1)): "create_round", "propose_split", "gas append_lines 5", "seal_split", "approve_split approver-1" and "approver-2", "gas pay 5" (one `multi_send` to five verified payees) and "close_round".
The hosted AI service drafted mainnet round 1's split; in step 2 it runs live for you, proposes each line with a reason, and flags any payee without an active ME ID in the round's region before anyone approves.

1. Do: open `/rounds/new`, set the region, minimum KYC level, two or three approvers, the quorum, `approve_by`, `pay_by` and the refund address, and fund the pool; see: `create_round` explained with every approver's ME ID.
2. Do: on the round's page, paste task records (CSV) and ask for a draft; see: the AI's lines, with any payee who has no active ME ID, is in another region or is below the level flagged and left out, and the total checked against the pool.
3. Do: propose, fill and seal; see: `propose_split`, `append_lines` and `seal_split` in order, and the split hash.
4. Do: approve at `/rounds/<id>/approve` from each approver's wallet; see: the split hash on the sheet, and approvals counted until quorum.
5. Do: pay (anyone may, and the keeper does); see: `multi_send` payouts on the explorer, each line paid or skipped with its reason (`no_id`, `inactive`, `region`, `kyc`).
6. Do: close; see: `tab_round_closed` with what returned to the refund address; paid plus skipped plus refunded equals the pool.
7. Do: open `/receipts/<payee address>`; see: the payment and the round it came from.

A Merkle-mode round is also on chain (`deploy/records/testnet-merkle-round.json`, rows marked (testnet-merkle-round) in the [run records](../RUN_RECORDS.md#testnet-mechain_400-1)), on tab-rounds 0.3.0 (code 170):
round 5 in `me_earth` with `min_kyc` 2 and a 0.005 MEC pool; a tree of four roster payees at 0.001 MEC built with `@tabai/shared` and its root sealed (`seal_tree`); the tree published to the hosted indexer (`GET /rounds/5/tree`); approver-1's approval, then approver-2's approval and one `claim` of all four leaves with proofs in the same transaction, paying three and skipping payee-1 (KYC level 1) for `kyc`; and `close_round` after `pay_by`, returning 0.002 MEC to the creator.
The query `{"claims":{"round_id":5}}` on tab-rounds shows each leaf's state.
In the app, `/receipts/me1ryw4t6uvu896ayykggsa3pmle0rct4gqpj2tpc` (owner-b) shows round 5's leaf paid with its claim transaction, and `/receipts/me1cnccjxcyc88rkxllta63kxn5qpykm36uxzpz5n` (payee-1) shows its leaf skipped for `kyc`.

## E. Disputes, every ending

Already on chain ([run records](../RUN_RECORDS.md#testnet-mechain_400-1)): "open_dispute accepted" then "accept_dispute" (refunded), and "open_dispute contested", "contest_dispute" and "resolve_expired released" (the owner stayed silent, so the escrow went to the service).
Escalation and curation rulings also ran on testnet once each way (refund and release), recorded in `deploy/records/testnet-escalation.json`.

1. Do: on `/charges`, press "Dispute this charge" inside the window and give a reason; see: the amount paid into escrow, and the charge out of what is due.
2. Do: as the service, accept it on the service's page; see: the escrow refunded to the owner (`tab_dispute_accepted`).
3. Do: on another charge, contest it as the service; see: it contested, and the owner offered "Escalate to curation".
4. Do: escalate; see: it waiting for curation, which rules through its 2 of 3 multisig (`rule_dispute`).
5. Do: let a deadline pass and let the keeper run; see: `resolve_expired` applying the default: a silent service refunds the owner, a silent owner releases to the service, and a silent curation splits the escrow in half on testnet's contract version 2 (it refunds the owner on mainnet's version 1).
   On version 2 the sheet says what curation's silence does before you escalate, and a refund gives the agent its spending back.
6. Do: try to dispute a charge past its window, or a seventeenth on one tab; see: the button disabled with its reason, or the sheet warning that the contract will refuse it.
   A dispute above 20% of the person's unsettled charges (testnet; 30% on mainnet) is refused by the contract itself.

## F. Check it yourself on chain

- A contract query: `GET <REST>/cosmwasm/wasm/v1/contract/<address>/smart/<base64 of the query JSON>`, for example `{"config":{}}` on any Tab contract.
  On the testnet probe, base64 of `{"whois":{"address":"me1..."}}` returns the parsed ME ID and tier exactly as a contract sees it.
  The mainnet probe `me1tqwwyth34550lg2437m05mjnjp8w7h5ka7m70jtzpxn4uh2ktsmquphkcj` answers the same query.
- A code hash: `GET <REST>/cosmwasm/wasm/v1/code/<code id>` and compare `data_hash` (upper case) with `deploy/checksums.txt` (lower case): the testnet registry's current code 237 matches `tab_registry.wasm`, and mainnet's code 11 matches the line at the commit its record names (`built_from`).
  For the probe or an earlier code it lists, `bash contracts/scripts/rebuild-code.sh 8` (or that code's id) rebuilds it from its source and compares it with the chain.
- A contract's history: `GET <REST>/cosmwasm/wasm/v1/contract/<address>/history` shows the registry's init at code 139 and its migrations, each made by the registry itself.
- Owner-a's credit limit: query tab-book with `{"credit_limit":{"did":"2612138641529","denom":"umec"}}`; it read 0.1425 MEC before the growth run and 0.4125 MEC after (`deploy/records/testnet-credit-growth.json`); later settlements move the live answer.
- An ME ID: `GET <REST>/metaearth/did/did?address=<address>`.
- Rebuild the wasm yourself: `contracts/scripts/build-in-docker.sh --check` gives the same bytes on any host.
- Testnet REST is https://beta-hub-1317.explorer-testnet.me; mainnet REST is http://118.175.0.247:11317.

## G. Contract version 2 on testnet

Testnet runs contract version 2 (tab-book 0.6.0, tab-registry 0.3.0, tab-bond 0.4.0 and tab-rounds 0.4.0), and mainnet runs version 1 until its migration ([Contract version 2](../README.md#contract-version-2)).
Already on chain: the upgrade, one curation proposal applied in one transaction after the 1,800-second migrate delay (`deploy/records/testnet-contracts.json`), and `scripts/v2-testnet.mjs`, which proved each change with real transactions (`deploy/records/testnet-v2.json`, rows marked (testnet-v2) in the [run records](../RUN_RECORDS.md#testnet-mechain_400-1)).

1. Do: read a contract's version with `GET <REST>/cosmwasm/wasm/v1/contract/<address>/raw/Y29udHJhY3RfaW5mbw%3D%3D` (base64 of `contract_info`, URL-encoded); see: in `data`, base64 of `{"contract":"tab-book","version":"0.6.0"}` for testnet's tab-book and of version `0.5.0` for mainnet's.
2. Do: query testnet's tab-book with `{"cover_pool":{"denom":"umec"}}` and `{"config":{}}`; see: what the cover pool holds, `cover_share_bps` 5000 (half of each fee) and the curation multisig as the `treasury`.
3. Do: query the testnet registry with `{"config":{}}`; see: `min_timelock_secs` 60, the floor no `set_timelock` can go below; the run's `set_timelock` under it is in the run records, refused on chain.
4. Do: in the app, add or edit an agent and choose "Only the services I list"; see: `add_agent` or `update_agent` explained with the services; then `tab authorise` of another service is refused with the owner's `tab agent update` line.
5. Do: `node packages/sdk/bin/tab.mjs status --agent <me1..> --did <DID> --asset mechain_400-1:umec --service tab.explain`; see: the book's version, the agent's services and whether a call to `tab.explain` would be served now, with every reason it would not and the fix for each.
6. Do: open Services on testnet, then a curated service's page; see: the cover pool on Services, and on the service's page, for its operator or owner, the tabs left unpaid with a claim for each.
7. Do: in the run records, open the run's "claim_cover owner-b", then "settle owner-b covered tab", "resolve_expired split" and "open_dispute refused in the cooldown"; see: the pool paying a curated service for a delinquent tab, the settlement paying the pool back first (`tab_cover_refilled`), an escalated dispute split 50/50 (`tab_dispute_refunded` for half), and a dispute refused while the person's lost-dispute cooldown runs.

## Criteria and evidence

### Technical (30)

| Claim | Evidence |
|---|---|
| Every contract entry point is tested, with each failure it names | `contracts/contracts/*/src` and their tests; `cargo +1.81.0 test --workspace` |
| tab-book holds its invariants under random operation sequences | tab-book's randomised invariant runs |
| The credit limit is pure, integer, and agrees across languages | `contracts/packages/tab-limit` (property tests, 106 golden vectors) and its TypeScript port in `packages/chain/src/limit` held to the same vectors |
| The tests behave like ME Network | `contracts/packages/tab-testing`: the chain's exact ME ID error texts, `multi_send`, blocked module accounts, wasmd 0.43 event rules |
| Builds are reproducible | `contracts/scripts/build.sh` and `deploy/checksums.txt`; CI rebuilds and checks them in pinned Linux on every push to main and every pull request (`contracts-reproducible`) |
| One transaction pipeline for both ME key styles | `packages/chain/src/tx` (`MeSigningClient`), live testnet checks in `packages/chain/test/live` |
| Nothing off chain is trusted for money | Gateway, indexer, keeper and AI service each re-checked by the contract (see the README's architecture tables) |
| Quality gates | `pnpm verify` (keyless): build, typecheck, lint, every test, the contract tests, the chain read-back and the run records |
| The deployment is what the repository builds | `pnpm verify:chain`: testnet's live codes (137 and the version 2 codes 237, 234, 233, 235 and 236) match today's `deploy/checksums.txt`, mainnet's codes 9 to 13 match the line at the commit each was built from, `contracts/scripts/rebuild-code.sh <code id>` rebuilds the probe (testnet 136, mainnet 8) and the earlier codes it lists from their source, and admins and configs match `deploy/records/`; the upgrade history is below the table |
| Gas measured on chain | `record_deliveries` 1 / 20 / 50 items: 413,587 / 2,319,461 / 5,355,577; `settle` 553,311; `settle_batch` of 5: 1,095,324; `append_lines` of 5: 405,149; `pay` of 5: 335,227 (`gas` in `deploy/records/testnet-e2e.json`) |

Every testnet upgrade went through curation and the registry's timelock, all in the [run records](../RUN_RECORDS.md#testnet-mechain_400-1): the registry migrated itself and tab-book in place ("migrate check"), then moved to codes 142 and 143 with tab-book to 144 ("upgrade tab-registry"); the audit's fixes moved all four contracts to codes 156, 158, 161 and 162; the hardening round moved tab-book, tab-bond and the vault to 167, 168 and 169; tab-rounds moved to 0.3.0 with Merkle mode (code 170); and contract version 2 moved all five in one proposal and one apply, the registry last.

### Use of ME Network (25)

| ME capability | How Tab uses it | Where |
|---|---|---|
| ME ID (`/metaearth.did.Query/Did`) | Read on chain in every identity-gated message; tiers from KYC level; region for rounds | `contracts/packages/me-id`, [ME ID and tiers](../apps/docs/content/docs/concepts/me-id-tiers.mdx) |
| `multi_send` | Round payouts in one bank `MsgMultiSend` per chunk | `contracts/packages/tab-types`, `contracts/contracts/tab-rounds` |
| Feegrant | Owners sponsor agents' gas, contract calls only | `packages/chain/src/feegrant.ts`, the add-agent screen |
| ME Pass, the extension, Keplr | One signer adapter for all of them, both key styles; inside ME Pass the app runs as a mini program, checks the signed bytes `sendAuthSign` returns and broadcasts them once | `apps/app/src/signer`, [Wallets and ME Pass](../apps/docs/content/docs/concepts/wallets.mdx) |
| MEC and USDT | The only money: `umec` and `uusdt` bank coins, no wrapped tokens | Every contract |
| ME chain rules | Fee floor, empty-attribute rule, float refusal, blocked module accounts, EVM-style key types | `contracts/README.md`, `tools/hand-tests/RESULTS.md` |

On chain ([run records](../RUN_RECORDS.md#testnet-mechain_400-1)): `register_owner` for three verified owners and refused for a wallet with no ME ID, `add_agent` with each agent's signed consent, `record_deliveries` re-reading each owner's ME ID, `create_round` and `append_lines` reading every approver and payee, and `pay` re-reading five payees before one `multi_send`.

### Product value (20)

| Claim | Evidence |
|---|---|
| Agents buy without holding money or the owner's key | The MCP server and SDK (`packages/sdk`), `SKILL.md` |
| Services get paid across many agents with one settlement | `settle` and `settle_batch` in tab-book; the settle screen; on chain "settle tab.demo.a" and "settle_batch owner-a b and c" |
| Credit tied to a person, not a key | Delinquency follows the DID; on chain "mark_delinquent owner-b", then "record b1 while delinquent" and "record b2 while delinquent" both refused, then "settle clears delinquency" and "record b2 after clearing" |
| A verified person below credit level can still buy | On chain "record c1 on credit" refused for a level-1 person, then "prepay c1" |
| Community rewards stop being sent by hand | Rounds: AI draft, quorum approval, identity-gated `multi_send` |
| A business model | A protocol fee on settled and prepaid volume paid by services, half of it kept in the cover pool on contract version 2; rounds free for communities |

### Innovation (15)

| Claim | Evidence |
|---|---|
| Agent-signed claims verified on chain with rising nonces | `tab_types::claim`, reject codes 11 to 15 |
| A recomputable credit limit with anti-collusion bounds | `tab-limit`: three counterparties, 25% concentration, 95% Bond cap, age ramp, on-time only; on chain owner-a's limit rose from 0.1425 to 0.4125 MEC over the 30-minute ramp, first held by 95% of the Bonds and then by baseline plus growth, each snapshot recomputed in TypeScript and matching the book (`deploy/records/testnet-credit-growth.json`) |
| Disputes with escrow where a silent service refunds the payer, and a silent curation refunds (version 1) or splits the escrow (version 2) | tab-book disputes, [Disputes](../apps/docs/content/docs/concepts/disputes.mdx) |
| A cover pool, filled from fees and never from Bonds, that pays a curated service for a tab its person left unpaid, which the person still owes | tab-book's `claim_cover` (contract version 2), `tab-book/tests/cover.rs`, the version 2 run on testnet |
| Payouts that reach only verified people of one region | tab-rounds' re-read of every payee at `pay` |
| An AI that drafts but never decides | `apps/ai` checks every address, ME ID and the total in code, and the amounts themselves when the rule is equal shares; the creator compares each amount with that person's records beside it; approvers sign the split hash |

### UX (10)

| Claim | Evidence |
|---|---|
| Read before you sign | The explain sheet (`packages/explain`, `apps/app/components/app/sign-sheet.tsx`), with an AI-written paragraph only when every number in it already stands in the explanation |
| Each recipient's ME ID shown before paying | The settle and round sheets |
| Transactions tracked to final | `apps/app/src/tx/tracker.ts` |
| One-line agent start | `npx -y @trytabai/sdk mcp`, or `node packages/sdk/bin/tab.mjs mcp` from a built checkout |
| Mobile first | Every screen at 375 px; the same build detects the ME Pass container to run as a mini program |

## ME access methods

The full list is in the README's [Built on Meta Earth](../README.md#built-on-meta-earth): the CosmWasm `Did` query, the `multi_send` custom message, REST ME ID and transaction reads, CometBFT RPC and websocket, the feegrant module, the ME Pass JSBridge, the Meta Earth Wallet extension, Keplr, and the explorers.

## Run records

[RUN_RECORDS.md](../RUN_RECORDS.md) is generated from `deploy/records/*.json` and lists all 543 transactions, 470 on testnet and 73 on mainnet (store, instantiate, upgrade and every product step), with explorer links; `pnpm verify:chain` checks each one on chain.
The mainnet rows are the probe's store, instantiate and `whoami`, the four `whoami` transactions signed in ME Pass on a phone, the launch's deploy batch (the stewards' gas money, five stores and five instantiations), the owner's registration and agent, round 1 from creation to its claim and close, the three services registered, bonded and curated, the agent's authorisations, metered calls, `settle_batch` and refunded dispute, the agent's USDT cap, the USDT Bond and settlement, the Bond exit request, the registry's timelock raised to 48 hours, the migration to contract version 2 queued (the stewards' gas money, four code stores, and the curation proposal, vote and execution), and on 21 December the Bond request cancelled, the agent's MEC cap raised, four calls recorded by the hosted gateway and their on-time settlement.
The app shows the same list at `/records`.

## Status

The docs' [Status](https://docs.tabai.tech/status) page shows where each part runs: the contracts on testnet and on mainnet, the signers (ME Pass in-app signing, Keplr, and fee sponsorship per signer), the testnet settings (minutes instead of days), the parameters, and the phase-two vault on testnet.
