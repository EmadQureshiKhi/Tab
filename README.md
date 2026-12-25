<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/hero-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/hero-light.png">
    <img src="assets/readme/hero-light.png" alt="Tab: post-paid billing and a credit line for AI agents, owned by a verified human's ME ID" width="960">
  </picture>
</p>

<p align="center">
  <a href="https://tabai.tech"><img alt="Website" src="https://img.shields.io/badge/website-tabai.tech-0B6B62?style=flat-square"></a>
  <a href="https://docs.tabai.tech"><img alt="Docs" src="https://img.shields.io/badge/docs-docs.tabai.tech-0B6B62?style=flat-square"></a>
  <a href="https://youtu.be/lwX9l4uvg4c"><img alt="Demo video" src="https://img.shields.io/badge/demo-video-FF0000?style=flat-square&logo=youtube&logoColor=white"></a>
  <a href="https://x.com/TryTabAI"><img alt="X: @TryTabAI" src="https://img.shields.io/badge/@TryTabAI-000000?style=flat-square&logo=x&logoColor=white"></a>
</p>

<p align="center">
  <a href="#where-tab-runs"><img alt="ME Network mainnet and testnet" src="https://img.shields.io/badge/ME%20Network-mainnet%20%2B%20testnet-0B6B62?style=flat-square"></a>
  <a href="contracts/"><img alt="CosmWasm 1.5, Rust 1.81" src="https://img.shields.io/badge/CosmWasm%201.5-Rust%201.81-B7410E?style=flat-square&logo=rust&logoColor=white"></a>
  <a href="SECURITY.md#coverage"><img alt="Contract line coverage 98.4%" src="https://img.shields.io/badge/contract%20coverage-98.4%25-2E7D32?style=flat-square"></a>
  <a href="SECURITY.md"><img alt="Kani: 10 proofs" src="https://img.shields.io/badge/Kani-10%20proofs-2E7D32?style=flat-square"></a>
  <a href="SECURITY.md#verifying-the-deployed-code"><img alt="Reproducible wasm" src="https://img.shields.io/badge/wasm-reproducible-2E7D32?style=flat-square"></a>
  <a href="docs/on-chain.md"><img alt="73 mainnet transactions" src="https://img.shields.io/badge/mainnet-73%20transactions-0B6B62?style=flat-square"></a>
  <a href="LICENSE"><img alt="Licence: PolyForm Noncommercial 1.0.0" src="https://img.shields.io/badge/licence-PolyForm%20Noncommercial-43434E?style=flat-square"></a>
</p>

<p align="center">
  <a href="https://tabai.tech"><b>Open the app</b></a> ·
  <a href="https://docs.tabai.tech"><b>Read the docs</b></a> ·
  <a href="https://youtu.be/lwX9l4uvg4c"><b>Watch the demo</b></a> ·
  <a href="docs/judges-guide.md"><b>Judges' guide</b></a> ·
  <a href="RUN_RECORDS.md"><b>Run records</b></a> ·
  <a href="OUTREACH.md"><b>Outreach</b></a>
</p>

---

**Tab is post-paid billing and a credit line for AI agents on ME Network.**
Services bill agents per call after they deliver, at a price fixed on chain.
The verified person behind the agents settles later, in MEC or USDT, and their credit grows only with on-time payment.

> Agents buy now and their person pays later, on the one chain where every tab belongs to a verified human and every payout reaches only verified humans.

**HARBOR 2026 track: AI and Trust** (verifiable identity and AI agents).
Tab also fits On-chain Finance (an on-chain credit application) and Consumer Apps and Payments (payments and splitting); every track is judged on the same criteria.

The agent never holds the person's money or main key.
It signs each metering claim with a capped, revocable key of its own and buys on credit, so it holds no spending money, only a little gas (or none when its owner sponsors it).
Each payment is the person's to sign after reading what it does, unless they let the agent or a delegate pay within limits they set.

### Live on mainnet

Tab's five contracts run on ME Network mainnet as codes 9 to 13, each equal to the reproducible build of this repository at the commit it was built from; mainnet runs contract version 1, and testnet runs [contract version 2](#contract-version-2).
On mainnet, the two of us signed 24 transactions with our own ME ID keys, in ME Pass on our phones, with real MEC and USDT: registering, adding an agent, settling, disputing a charge, and creating and approving a payout round ([each step](docs/on-chain.md)).
The rest of the 543 recorded transactions on both networks came from Tab's own tooling: deployment, the end-to-end run and the tests that were meant to be refused ([run records](RUN_RECORDS.md)).

It is a beta, and these are its limits today:

- **Few people so far.** The launch was a live test by the two founders: one owner, one service owner, a round that paid the two of us 0.001 MEC each, and six calls billed by the launch script.
  Since then seven testers from outside the team have used Tab, one of them on mainnet, and outreach to more people starts on 21 December 2026 ([Outreach](OUTREACH.md)).
- **The limits are small.** A person can owe at most 0.05 MEC or 0.5 USDT at the start.
  Growth by paying on time has been shown on testnet (0.1425 to 0.4125 MEC) and on mainnet, where an owner's limit grew after one on-time settlement on 21 December 2026 ([817971D5...88D5](https://explorer.mec.me/en-US/transactions/817971D5BA90E85C5AE2D9E6EA38B5D8918C4147C66E0BC4C5D79E338CEF88D5)).
- **A Bond caps credit, it does not insure it.** On mainnet today, if a person never pays, the service carries that tab and the team covers the first outside services; [contract version 2](#contract-version-2), which testnet runs, adds a cover pool that pays the service on chain, and mainnet takes it at its migration.
- **The services, the stewards and the fee address are the team's.** The [roadmap](#roadmap) says how each is handed over.
  The protocol fee goes to a team address because that is where the team's promise to the first outside services is paid from: an unpaid tab is made good from those fees first.
  Version 2 does that job on chain: half of each fee stays in the cover pool, and its migration makes the curation multisig the treasury.

### Try it in two minutes

1. Open https://tabai.tech/home with no wallet: Home, Charges, Agents and Identity show Tab's own testnet account, read live from the chain, and *Try paying a bill* and *Try a dispute* open the sheet a person reads before they sign.
   Inside ME Pass Tab runs as a mini program (ask the team for experience access).
2. Want to sign, with no ME ID of your own?
   Two testnet judge wallets with verified test ME IDs and test MEC ship in the submission folder ([how to use them](docs/judges-guide.md#judge-wallets-sign-without-your-own-me-id)).
3. Run `node scripts/verify.mjs --chain` on a full clone: it reads every deployed code hash, admin and config back from chain and checks all 543 recorded transactions, and needs only Node 22, git and the full history, no key and nothing installed.
   The mainnet node is one plain-HTTP address and each read is retried for about a minute; if a check still fails with HTTP 0, the node did not answer, so run the command again.
4. [Watch the demo](https://youtu.be/lwX9l4uvg4c), then follow the [judges' guide](docs/judges-guide.md).

## Contents

- [Why Tab](#why-tab) and [how it differs](#how-tab-differs)
- [Use cases](#use-cases)
- [How it works](#how-it-works)
- [Where Tab runs](#where-tab-runs)
- [Contract version 2](#contract-version-2)
- [Paid services](#paid-services)
- [Security](#security)
- [Architecture](#architecture)
- [Built on Meta Earth](#built-on-meta-earth)
- [Quick start](#quick-start)
- [Judges' guide](#judges-guide)
- [Run records](#run-records)
- [Roadmap](#roadmap) and [outreach](OUTREACH.md)
- [Team](#team)
- [Licence](#licence)

## Why Tab

| Today | With Tab |
|---|---|
| An agent must hold a funded wallet, or pay every call up front | The agent buys on credit with a capped key; it holds no spending money, only a little gas of its own, or none if its owner sponsors it |
| A service either trusts an anonymous key or refuses it | Every tab belongs to a verified human, whose ME ID is read on chain when the call is recorded |
| Many small payments, each with its own fee and signature | One tab per service, person and coin, settled in one message |
| A wrong charge is lost | Inside the window the person disputes it; a service that does not answer refunds it |
| Community rewards are sent by hand | Payout rounds pay only active ME IDs of the right region, in one `multi_send` per chunk |

A verified ME ID proves a real person, not that they will pay: only KYC level 2 or above opens credit at all, and it starts at 0.05 MEC (or 0.5 USDT), growing only with on-time settlements to bonded services over a 30-day ramp, up to 1 MEC (10 USDT).

### How Tab differs

| Another way to pay for agents | What it leaves open | What Tab does |
|---|---|---|
| Give the agent a funded wallet with a spending cap | Money sits with the agent before any work is done, and a wrong charge is gone | The agent holds no spending money; the person pays after delivery, and can dispute a charge first |
| Pay for each call as it happens | One payment, fee and signature per call, and the agent still needs a balance | Calls go on one tab per service, and one message settles them all |
| Borrow from a lending pool and repay | Someone must fund the pool, and a loan says nothing about what was bought | No lender and no interest: the credit is the service's own, one signed claim per call, with the price fixed on chain |
| An invoice between companies | Contracts, accounts and credit checks before the first call | A verified ME ID is enough to start, with a small limit that grows by paying on time |

A prefunded key can stop an agent from overspending.
It cannot say who is behind the agent, carry what they owe to their next key, or give a refund.

## Use cases

| Who | What they do with Tab |
|---|---|
| A person who runs agents | Gives agents paid tools without funding them, under one limit, with one place to stop them |
| A builder with an API, an MCP server, a model or a data feed | Gets paid per call by verified humans' agents, with disputes and credit handled by the contract |
| A community on ME Network | Pays its helpers each month: an AI drafts the split, organisers approve it, the contract pays verified members of the region |
| Infrastructure on ME Network | Charges per request for node access, indexing or data, and reuses Tab's ME ID, signing and explaining libraries |

[More use cases](https://docs.tabai.tech/use-cases), group by group, are in the docs, and every word Tab uses is in the [glossary](https://docs.tabai.tech/glossary).

## How it works

<p align="center">
  <img src="assets/readme/pipeline.png" alt="One paid call, from request to settlement: an agent signs a claim and calls a service through its gateway; tab-book records the delivery on ME Network after re-checking every item and reading the person's ME ID; the person reads the explanation, then settles, and their credit grows with on-time payment. Disputes go to escrow and curation rules." width="960">
</p>

- **Owner.** A person registers once from the main address that holds their ME ID; the contract reads that ME ID on chain in the same transaction.
  They name the agents they run (each agent signs its consent), give each agent a spending cap per coin and an expiry, and can revoke an agent or freeze everything at once; on contract version 2 they can also list the services each agent may use.
- **Agents.** An agent authorises the services it will use, each up to a maximum, then calls them.
  Every call carries a claim the agent signed over the exact service, tool, units, price, time and nonce (and, on version 2, the exact request); the contract verifies that signature on chain before it records the charge.
- **Services.** A service registers with a price list, collection addresses and its settlement and dispute windows, and posts a Bond, which sets how much credit its users can draw.
  The Bond is a limit, not an insurance: it never pays a service that was not paid, and on version 2 the cover pool does ([Contract version 2](#contract-version-2)).
  Its gateway serves the call first, then records the deliveries in batches with `record_deliveries`.
- **Settle.** Anyone may settle a person's tab at any time, in one message that pays the service, the protocol fee and any financed part at once (on version 2, the cover pool first, if it paid part of the tab).
  A settlement inside the window counts toward credit; a delivery left past its window can be marked delinquent by anyone, and then no agent that person runs can be charged until it is paid.
- **Disputes.** Inside the dispute window the owner flags one specific charge and its amount goes to escrow.
  The service accepts (refund) or contests; the owner may escalate to the curation multisig; whoever stays silent past a deadline loses: a silent service refunds the payer, an owner who does not escalate a contest lets the service keep it, and a silent curation refunds the payer on version 1 and splits the escrow in half on version 2.
- **Rounds, the second use of the same rail.** Reading a verified person inside a contract works for paying people out as well as for billing them, so a community can pay its helpers with it.
  An AI suggests a split from task records, code checks every address, ME ID and the total, the creator compares each amount with the records beside it, a quorum of verified approvers approves that exact split by its hash, and the contract pays only active ME IDs of the round's region.
  The creator chooses the approvers and may be one of them, so a quorum shows that these named, verified people agreed, not that they are independent; in mainnet round 1 the two approvers were also the two payees, both of the team.
  Merkle mode lets a round pay thousands of payees, each claiming with a proof.
  The AI never decides who is paid, and the contract never judges whether the work was real.

A person can also let a spare key or a keeper pay their tabs from their balance, within a budget ([Delegated settlement](https://docs.tabai.tech/concepts/delegated-settlement)).

## Where Tab runs

### Mainnet (`me-chain`)

Tab is live on ME Network mainnet: five contracts, stored and set up on 2026-12-15 by one batch approved by its id, each code hash equal to its line in `deploy/checksums.txt` at the commit it was built from (`built_from`).
The launch then ran end to end with real money: an owner registered and added an agent, three services were registered, bonded and listed, calls were billed on credit and settled in MEC and in USDT, a charge was disputed and refunded, and a payout round was created, approved and paid.
Each person's step was signed in ME Pass on a phone.

**[Every mainnet step, with its explorer link](docs/on-chain.md)**

| Contract | Code | Address |
|---|---|---|
| `tab-book` | 13 | [`me1n04g2lhfenrrt60qycxr34xewhlpkh74kqekn5fzcjvfqhu6wz8qzhvg2h`](https://explorer.mec.me/en-US/accountDetails/me1n04g2lhfenrrt60qycxr34xewhlpkh74kqekn5fzcjvfqhu6wz8qzhvg2h) |
| `tab-registry` | 11 | [`me1a0spdqcdwt03n3559g9xv29ca04hrf7jk6crwdxaa9magchrlrmsedzyl4`](https://explorer.mec.me/en-US/accountDetails/me1a0spdqcdwt03n3559g9xv29ca04hrf7jk6crwdxaa9magchrlrmsedzyl4) |
| `tab-bond` | 12 | [`me1zfu2z7vazsx07kaq3skl6ndzr46c8y7rutcj348fh6tal96m2xaqggegap`](https://explorer.mec.me/en-US/accountDetails/me1zfu2z7vazsx07kaq3skl6ndzr46c8y7rutcj348fh6tal96m2xaqggegap) |
| `tab-rounds` | 10 | [`me1j2s09ukrw3fvxdqv566dr33gyusqqlrthjmlmmwk657szdkrsgpqvfky72`](https://explorer.mec.me/en-US/accountDetails/me1j2s09ukrw3fvxdqv566dr33gyusqqlrthjmlmmwk657szdkrsgpqvfky72) |
| curation (2 of 3 stewards) | 9 | [`me1rhms9lwr29hxu9u8nxw7s0gtfnjqrzdldda69yjvgt253axjc9fsrarp3x`](https://explorer.mec.me/en-US/accountDetails/me1rhms9lwr29hxu9u8nxw7s0gtfnjqrzdldda69yjvgt253axjc9fsrarp3x) |
| `tab-probe` | 8 | [`me1tqwwyth34550lg2437m05mjnjp8w7h5ka7m70jtzpxn4uh2ktsmquphkcj`](https://explorer.mec.me/en-US/accountDetails/me1tqwwyth34550lg2437m05mjnjp8w7h5ka7m70jtzpxn4uh2ktsmquphkcj) |

These codes are contract version 1 (tab-book 0.5.0, tab-registry 0.2.0, tab-bond 0.3.0 and tab-rounds 0.3.0).
Mainnet moves to [contract version 2](#contract-version-2) through the registry's `migrate` change, which waits the registry's 35-day migrate delay.
The migration to contract version 2 is queued on mainnet: on 2026-12-21 its codes were stored (tab-book 0.6.0 as code 17, tab-bond 0.4.0 as 18, tab-rounds 0.4.0 as 19 and tab-registry 0.3.0 as 20), and one curation proposal ([5B6C4A24...412A](https://explorer.mec.me/en-US/transactions/5B6C4A24948EDFC68C6F6F99C9DA2A84CA2A7DAF6A93A48F1E01DDEFC6DB412A)) queued changes 5 to 8, which may apply from 2027-01-25 03:53 UTC for seven days.

The registry is the wasm admin of itself, tab-book, tab-bond and tab-rounds, so an upgrade goes through the curation multisig and the registry's timelock; curation has no admin, and the probe's admin is the deployer key.

**Two waits keep every change public.**
Every change to a registered service or to the registry's own settings, a service owner's new prices as much as curation pausing a service, setting a tier, replacing the stewards or adjusting the wait itself, is queued on chain and applies only after the registry's timelock, 48 hours on mainnet.
So anyone who relies on Tab sees each change coming and has two days to react before it lands, and curation can still tune that wait as the network grows, each adjustment announced 48 hours ahead like any other change.
From version 2 the wait never goes below a floor that no timelock change can lower: one day on mainnet after its migration.
New contract code waits longer: 35 days, fixed when the contracts were created and longer than every exit, so every person and service can settle, withdraw and leave before an upgrade runs.
Only new registry code could change that delay or the floor, and it waits the same 35 days.
From version 2 curation can also change the terms of every tab through the timelock, without new code: the fee up to 5%, the credit limits, the claim age and the dispute windows.
On both versions it can cancel any queued change at once, a service owner's included.

Every mainnet batch is printed with its id before it is sent, and `deploy/probe.mjs` and `deploy/mainnet.mjs` send only with `--approved-batch <id>` from the owner; `pnpm verify:chain` re-checks every mainnet transaction and code hash.

<details>
<summary><b>Mainnet parameters</b> (<code>deploy/lib/params.mjs</code>, chosen with the 90-day stress model in <code>apps/sim</code>)</summary>

| Parameter | Mainnet value |
|---|---|
| Settlement and dispute windows of Tab's services | 48 hours each |
| Dispute response, escalation, ruling | 36 hours, 72 hours, 96 hours |
| Bond withdrawal notice | 11.5 days: the longest settlement window (72 hours) plus a dispute's response, escalation and ruling windows (36, 72 and 96 hours), so owners can always settle or see a dispute through before a service leaves |
| Credit baseline and ceiling | 0.05 MEC to 1 MEC; 0.5 USDT to 10 USDT |
| Least Bond for a service's settlements to count toward credit growth | 0.25 MEC or 2.5 USDT |
| Disputes | at most 30% of a person's due at once, 16 open per tab |
| Protocol fee | 0.5% |
| Registry timelock | 1 hour at launch, then 48 hours through a queued change |
| Migrate delay | 35 days, longer than every exit; only new registry code, after this same wait, could change it, and `renounce_upgrades` ends upgrades for good |
| Version 2 terms, from mainnet's migration | Half of each protocol fee kept in the cover pool, a 30-day lost-dispute cooldown, a 72-hour Bond credit grace and a 24-hour timelock floor ([Contract version 2](#contract-version-2)) |

`pnpm --filter @tabai/sim sim run mainnet-usdt` (or `mainnet-mec`, `testnet`) replays these parameters against 90 days of everyday use and attack.

</details>

### Testnet (`mechain_400-1`)

The whole product runs on ME Network testnet: every contract at [contract version 2](#contract-version-2), Tab's paid services, the hosted back end and the web app.
Each live Tab contract's code hash equals its line in `deploy/checksums.txt`, every earlier code's record names the commit whose `deploy/checksums.txt` lists it (`built_from`), and `contracts/scripts/rebuild-code.sh <code id>` rebuilds the probe and the earlier codes it lists from their own source and compares them with the chain (see [SECURITY.md](SECURITY.md#reproducible-per-commit)).
The registry is the wasm admin of itself, tab-book, tab-bond, tab-rounds and tab-vault, curation has no admin, the probe's admin is the deployer key, and curation is a 2 of 3 multisig of three steward keys.

| Contract | Code id | Address |
|---|---|---|
| curation (cw3-fixed-multisig, 2 of 3) | 137 | [`me12hysak0t6jrsc0435ppg75fx2y3zuzvyq8sfkzwsvdsf6kh3gpdq5n7ql6`](https://www.explorer-testnet.me/en-US/accountDetails/me12hysak0t6jrsc0435ppg75fx2y3zuzvyq8sfkzwsvdsf6kh3gpdq5n7ql6) |
| tab-registry 0.3.0 | 237 | [`me1ux0xwdm4sfalv4437dvwezjjtrpsfftz8c2fpu8cjenjxq6yk3tqvzp0e0`](https://www.explorer-testnet.me/en-US/accountDetails/me1ux0xwdm4sfalv4437dvwezjjtrpsfftz8c2fpu8cjenjxq6yk3tqvzp0e0) |
| tab-bond 0.4.0 | 234 | [`me165mtzdh6j3p43dutrj24qhre6hyfaskctyal8n5zut652hfkudvq2n9n8j`](https://www.explorer-testnet.me/en-US/accountDetails/me165mtzdh6j3p43dutrj24qhre6hyfaskctyal8n5zut652hfkudvq2n9n8j) |
| tab-book 0.6.0 | 233 | [`me1mmcu5h7zfg9e7ptzqh8hfvaphr95etlr07cfqjt8jattjpklfpts8wfccq`](https://www.explorer-testnet.me/en-US/accountDetails/me1mmcu5h7zfg9e7ptzqh8hfvaphr95etlr07cfqjt8jattjpklfpts8wfccq) |
| tab-rounds 0.4.0 (Merkle mode) | 235 | [`me1jpgttdy94c097zw7t6wvweagldueuajfall2x8dq08dcww4fkefs8494dw`](https://www.explorer-testnet.me/en-US/accountDetails/me1jpgttdy94c097zw7t6wvweagldueuajfall2x8dq08dcww4fkefs8494dw) |
| tab-vault (phase two) | 236 | [`me1q0vu4nz5jd3p5gahhtn7mjr20awwy26utz9qt22fgnv9na8ec5nseyfpzd`](https://www.explorer-testnet.me/en-US/accountDetails/me1q0vu4nz5jd3p5gahhtn7mjr20awwy26utz9qt22fgnv9na8ec5nseyfpzd) |
| tab-probe | 136 | [`me1yg603fzc5cfhw5qhudzfzqddlux6qx2eckmvfjr80fkzn8t2cjcssjep5z`](https://www.explorer-testnet.me/en-US/accountDetails/me1yg603fzc5cfhw5qhudzfzqddlux6qx2eckmvfjr80fkzn8t2cjcssjep5z) |

Every address, code id, parameter and transaction is in `deploy/records/testnet-contracts.json`, and every transaction is listed in [RUN_RECORDS.md](RUN_RECORDS.md).

Gas was measured on the end-to-end run's own transactions, on contract version 1: `record_deliveries` of 1, 20 and 50 items at 413,587, 2,319,461 and 5,355,577 gas, `settle` 553,311, `settle_batch` of 5 tabs 1,095,324, and a `whoami` that finds an ME ID 179,329.
A batch of 50 deliveries costs about 107,000 gas per item against about 414,000 for one alone, which is why the gateway records in batches; the full table is on the docs' [Deploy](https://docs.tabai.tech/operations/deploy#measured-gas) page.

### Hosted

| Part | Testnet | Mainnet |
|---|---|---|
| Web app and ME Pass mini program | https://tabai.tech | the same, by its network switch |
| Docs | https://docs.tabai.tech | the same |
| Gateway with Tab's paid services | [tab-gateway](https://tab-gateway-636748575515.asia-southeast1.run.app/services) | [tab-gateway-mainnet](https://tab-gateway-mainnet-636748575515.asia-southeast1.run.app/services) |
| Indexer read API | [tab-indexer](https://tab-indexer-636748575515.asia-southeast1.run.app/health) | [tab-indexer-mainnet](https://tab-indexer-mainnet-636748575515.asia-southeast1.run.app/health) |
| Keeper | [tab-keeper](https://tab-keeper-636748575515.asia-southeast1.run.app/health) | [tab-keeper-mainnet](https://tab-keeper-mainnet-636748575515.asia-southeast1.run.app/health) |
| AI service (Claude) | [tab-ai](https://tab-ai-636748575515.asia-southeast1.run.app/health) | [tab-ai-mainnet](https://tab-ai-mainnet-636748575515.asia-southeast1.run.app/health) |

The back end runs on Google Cloud Run in asia-southeast1, one set against the testnet contracts and one against the mainnet contracts; `deploy/hosting/gcp.json` and `deploy/hosting/vercel-projects.json` hold every URL.
The mainnet gateway and keeper each sign with their own key under a hard daily fee budget of 0.01 MEC, read back from the chain: past it they refuse to sign.
Inside ME Pass, Tab opens as a mini program with its own Exit control, menu and network marker ([Wallets and ME Pass](https://docs.tabai.tech/concepts/wallets)).

## Contract version 2

Contract version 2 is tab-book 0.6.0, tab-registry 0.3.0, tab-bond 0.4.0 and tab-rounds 0.4.0, with new bytes for tab-vault at its same version.
Testnet runs it: one curation proposal moved the whole set through the registry's 1,800-second migrate delay and applied it in one transaction, the registry last, and `node scripts/v2-testnet.mjs` then proved each change with real transactions (`deploy/records/testnet-v2.json`).
Mainnet runs version 1 until its own migration, which waits the registry's 35-day migrate delay, longer than every exit, so every person and service can settle, withdraw and leave first.

| What changes | The rule, as the contracts enforce it |
|---|---|
| A cover pool | Half of every protocol fee stays in tab-book's cover pool, and anyone may add to it; the operator or owner of a curated service claims from it for a tab marked delinquent, never for a service the person owns, for the overdue deliveries no one can dispute any more, up to the tier-two baseline per tab (0.05 MEC or 0.5 USDT on mainnet's terms) and reading at most 1,000 deliveries; the person still owes the tab, stays blocked and repays the pool first, with no fee on that part |
| The fee and the treasury | The fee stays 0.5% of the service's share: half stays in the cover pool and the rest goes to the treasury, which the migration makes the curation multisig on both networks |
| Prepaid credit | Gone: every delivery is owed in full, a dispute escrows the whole delivery, and `return_credit` is removed |
| Refunds | A refund gives the agent that made the delivery its spending back in the same transaction |
| Curation's silence | An escalated dispute that curation lets expire is split 50/50, the odd base unit to the payer and the fee on the service's half only; a financed delivery is still refunded in full |
| A lost dispute | Takes away the rule that a tab with no open dispute may always open one, for 30 days (600 seconds on testnet); the cap on a person's disputes applies as always |
| Credit growth | Counted per service owner, by ME ID: each owner's services count once, and a service the person owns never counts |
| A Bond withdrawal request | Keeps counting toward its users' credit for the Bond's credit grace, 72 hours (300 seconds on testnet), shorter than the notice |
| An agent's services | The owner may list 1 to 32 services an agent may use, or `*` for any; the agent cannot authorise any other, and nothing is recorded through an authorisation the list leaves out |
| Revoking and freezing | A call served before the agent was revoked or the owner froze is still billed while its claim is within the 300-second claim age, which can never be set above one hour |
| Claims bound to their request | A claim may carry the hash of its exact HTTP request (`tab-on-me/claim/v2`), which the gateway checks and the book stores; clients choose the claim version from the version the book reports, and `tab_call` calls once more with a plain claim if a service refuses a bound one |
| An unreadable ME ID | `record_deliveries` refuses only that owner's items (reject code 24) and records the rest |
| The registry's timelock | Never below a floor that no timelock change can lower: 24 hours on mainnet after its migration, 60 seconds on testnet |
| tab-book's terms | Curation changes them through the timelock with `set_book_terms`, without a code upgrade, with the fee capped at 5% (500 bps) and the claim age at one hour |
| A new vault | Waits at least the migrate delay before it can be accepted, as long as new code would |
| Round funders | A round records up to 50 contributors, and each gets back its pro rata share of what is not paid at close |
| Merkle trees | A version 2 tree commits to the sum under every node, so the leaves that can be claimed never add up to more than the sealed total |
| Explain sheets | Each sheet reads the contract's version on chain and explains by that version's rules |

Every client (the SDK and MCP server, the CLI, the gateway, the app, the keeper, the indexer and the explain sheets) reads each contract's version from its cw2 record and follows that version's rules, so one build serves both networks.
The docs' [Contract version 2](https://docs.tabai.tech/contracts/version-2) page has every rule and the terms on each network.
What version 2 leaves out, and why, with the plan for version 3, is in [docs/contract-version-2.md](docs/contract-version-2.md).

These are the beta's known points, and what version 2 changes for each:

| On mainnet today (version 1) | Version 2 (testnet now, mainnet after its migration) |
|---|---|
| One verified person, Arham Khan of the team, owns all three mainnet services, so each can be run, tested and exited with real money while the beta lasts | Credit growth counts three different service owners, not three different services, and never a service the person owns; services pass to separate verified owners and outside builders as they register their own |
| The three stewards of the 2 of 3 curation multisig are the team's keys | Stewards from outside the team join by a curation handover through the registry's timelock, which needs no upgrade |
| The protocol fee goes to a team address, set when the contract was created, so the fees can make good an unpaid tab for the first outside services at once | Half of each fee stays in the cover pool and the rest goes to the curation multisig, which the migration makes the treasury; from then on the treasury changes through the timelock instead of an upgrade |
| A refunded charge still counts toward the agent's cap; the app shows the owner how much and raises the cap by exactly that in one signature | A refund gives the agent its spending back in the same transaction |
| When a person never pays, the service carries that tab: at most one person's limit, which starts at 0.05 MEC or 0.5 USDT, and that person's credit stops everywhere until they pay | The cover pool pays a curated service for the overdue part of a delinquent tab, up to the tier-two baseline per tab; the person still owes the tab, stays blocked until it is paid, and repays the pool first |

Until mainnet runs version 2, the team does the cover pool's job by hand for the first outside services: a tab still unpaid after its settlement window is made good from the protocol fees collected, and from the team's own funds where those fall short, up to one person's starting limit (0.05 MEC or 0.5 USDT) per tab.

## Paid services

Tab runs paid services of its own that any agent can pay for per call, through the same gateway, claims and `record_deliveries` as any other service: `tab.explain`, `tab.watch` and `tab.grants` on mainnet and testnet, and `tab.demo.c` on testnet.
Each reads ME Network read-only (testnet or mainnet, `"network"` in the call) and is usable from the MCP tools (`tab_discover`, then `tab_call`).

| Service id | What it answers | Tools and price per call |
|---|---|---|
| `tab.explain` | What a transaction did or will do, in plain words: each message, who receives what, the ME ID status of the people involved, the fee and how ME Network split it; before signing, whether the chain would refuse it; an optional AI summary, shown only when every number in it already stands in the explanation | `explain.tx` 0.01 MEC, `explain.msgs` 0.01 MEC |
| `tab.watch` | Where a transaction stands, an address's balances and latest activity, and transfers over ME Network's bridge to and from BNB Smart Chain and Tron | `watch.tx` 0.005 MEC, `watch.address` 0.005 MEC, `watch.bridge` 0.01 MEC |
| `tab.demo.c` (testnet) | Whether an address is a verified human: active ME ID, KYC level, region and the tier Tab gives it, for one address or up to 20; never names or other personal data | `meid.lookup` 0.02 MEC |
| `tab.grants` | Every standing permission an address has given or holds: authz grants and fee allowances with their limits, expiries and risk, and the services a Tab agent key lets bill it | `grants.review` 0.01 MEC |

`watch.bridge` reads mainnet's bridge (`"network": "mainnet"`), where it was checked against live transfers; the testnet bridge lists no tokens.
Every registration, Bond and paid call behind them is in `deploy/records/`.

## Security

Only the contracts hold or move money, and they were built to be checked.
The full record, with every finding and its fix, is [SECURITY.md](SECURITY.md).

- **Reviewed and fixed.** An internal audit with a funds-exit matrix over every state, four reviews of Tab Vault, a review of Merkle rounds, a hardening round and a review of contract version 2 and its upgrade; every finding was reproduced by a failing test first, then fixed, except two accepted with their reasoning (F6 and R-4 in [SECURITY.md](SECURITY.md#reviews-and-findings)).
- **No locked funds.** Settling, refunds, Bond withdrawals and round refunds never read ME ID or depend on an off-chain party, so money can always leave the way it should.
- **Proofs and tests.** 847 contract tests on contract version 2 with randomised runs on tab-book, 98.4% line coverage of the four Tab contracts, the probe and their crates (the nine crates in SECURITY.md; CI measures the whole workspace and fails under 95%), 10 Kani proofs on the arithmetic under the credit formula, and mutation testing run by hand with the commands in [SECURITY.md](SECURITY.md#mutation-testing).
- **Reproducible bytes.** `contracts/scripts/build.sh` gives the same wasm on macOS and Linux, `scripts/verify-onchain-code.mjs` checks every stored code against its recorded hash, and `contracts/scripts/rebuild-code.sh <code id>` rebuilds the earlier codes it lists from their source.
- **Slow, visible upgrades.** Upgrades pass curation (2 of 3) and the registry's timelock, then wait a fixed migrate delay of 35 days, longer than every exit; `renounce_upgrades` ends upgrades for good.
  This is about new code; from version 2 tab-book's terms change through the shorter timelock.
  On version 1 one change is quicker: curation can give the Bonds a vault after 23 days, twice the withdrawal notice, so an owner who sees the proposal has time to take their Bond out first ([Bond](https://docs.tabai.tech/services/bond)); version 2 makes a vault wait at least the migrate delay, so nothing that can take from a Bond arrives sooner than new code could.
- **Private by default.** Tab reads only whether an ME ID is active, its KYC level and its region, never a name or a document, and the app carries no analytics or trackers ([Privacy](https://docs.tabai.tech/privacy)).
- **Supply chain.** cargo-audit and cargo-deny, `forbid(unsafe_code)` in every Tab crate, and CI rebuilds and checks the contracts on every push to main and every pull request.

## Architecture

<p align="center">
  <img src="assets/readme/repository.png" alt="What is in the repository: apps (web app and ME Pass mini program, gateway and services, indexer, keeper, AI, docs and simulation) import the TypeScript packages (chain, sdk, explain, shared), which execute and query the Rust contracts (tab-book, tab-registry, tab-bond, tab-rounds, tab-vault, plus tab-limit and me-id)." width="960">
</p>

<details>
<summary><b>Contracts</b> (<code>contracts/</code>, CosmWasm, Rust 1.81.0)</summary>

| Contract | Holds | Trusts |
|---|---|---|
| `tab-registry` | Services, price lists, collection addresses, windows, tier and pause, all behind one timelocked change queue; it is the wasm admin of itself, tab-book, tab-bond, tab-rounds and tab-vault and migrates them through the same queue, and from version 2 it changes tab-book's terms through it too | The ME ID read for service owners; curation (a contract) for tiers, pauses and config |
| `tab-bond` | Service Bonds with notice-period withdrawals; only the vault (phase two, set in two steps) may take from them, to cover a realised loss on what it advanced | The registry for services and curation |
| `tab-book` | Owners, agents, caps, authorisations, delegates, deliveries, tabs, settlement, credit limits, delinquency, prepay, disputes and, from version 2, the cover pool | The ME ID read, the registry's prices, the bond's free Bonds; nothing off chain |
| `tab-rounds` | Community payout rounds: pool and, from version 2, each contribution to it, split or Merkle root, approvals, payouts and returns | The ME ID read for creators, approvers and every payee |
| `tab-vault` | Phase two, on testnet: lenders' shares, advances to curated services on signed, undisputed and unpaid deliveries, the redemption queue and realised losses | tab-book's tabs and `due`, the bond's free Bonds, the registry's curation |
| `tab-probe` | Live ME ID reads and gas measurements, on testnet and mainnet | Nothing |
| curation | The stock `cw3-fixed-multisig` 1.1.2 (2 of 3), built from crates.io in `contracts/curation` | Its members |

Shared crates: `tab-types` (every message, event and reject code), `me-id` (the on-chain ME ID read), `tab-limit` (the pure integer credit limit with golden vectors), `tab-merkle` (round trees) and `me-testing` (a test chain that behaves like ME Network; `tab-testing` fills in Tab's message type).
The full interface is [contracts/INTERFACES.md](contracts/INTERFACES.md); every event is in [contracts/EVENTS.md](contracts/EVENTS.md).

</details>

<details>
<summary><b>Off-chain parts</b>: none is trusted for money</summary>

| Part | What it does | Why it cannot move money wrongly |
|---|---|---|
| `apps/gateway` | Meters every service in `apps/services/services.json` behind one port: checks the agent's signed claim and live headroom before serving, then batches `record_deliveries`; answers a 402 with a prepay offer when credit is full | The contract re-checks every item (signature, nonce, price, cap, authorisation, limit) and skips any that fails |
| `apps/services` | Tab's own paid services: transaction explainer, transaction and bridge watcher, ME ID check (testnet), authorisation reviewer | They only read the chain and answer calls |
| `apps/indexer` | Folds every Tab event into Postgres and serves a public data API and webhooks; serves a credit figure only when its TypeScript port of the limit matches the contract's own query at the same height | Read only |
| `apps/keeper` | Sends the permissionless calls that keep deadlines: `resolve_expired`, `mark_delinquent`, round `pay` and `close_round`, `refresh_limit`; pauses its delinquency marks after a chain halt | Each call is open to anyone and re-judged on chain |
| `apps/ai` | Drafts a round's split from a task-record CSV with Claude, then checks in code that the amounts are whole and add up to the pool, that each address is in the records and listed once, and each payee's ME ID; the amounts themselves are for people to judge; a one-paragraph summary for the sign sheet, shown only when every number in it already stands in the explanation | Its output is a proposal the creator reviews; approvers sign the exact hash; the contract re-reads every payee |
| `apps/app` | The mobile-first web app and ME Pass mini program, with the explain-before-you-sign sheet before every signature | The person signs in their own wallet |
| `packages/sdk` (`@trytabai/sdk` on npm) | The `tab` CLI, payouts to a list of verified people, billing from your own server, the MCP server, and the data API's client | The agent's key is capped and revocable, and it is never the owner's key |
| `packages/me` (`@trytabai/me`) | ME Pass, the Meta Earth extension and Keplr behind one interface, and the mainnet proxy a website needs | It asks the person's own wallet; it holds no key |
| `packages/explain` (`@trytabai/explain`) | The deterministic explainer behind the sheet: every execute message of the contracts in plain words, with each recipient's ME ID | It renders; it signs nothing |

</details>

<p align="center">
  <img src="assets/readme/tree.png" alt="The repository, annotated: contracts (banded, the only code that holds or moves money), packages, apps, deploy with checksums and records, scripts, RUN_RECORDS.md, SECURITY.md and AGENTS.md." width="960">
</p>

## Built on Meta Earth

Every ME feature Tab touches has a job.

- **ME ID, read on chain.** The contracts send a Stargate query to `/metaearth.did.Query/Did` through `deps.querier.raw_query`, with the protobuf request `QueryDid { string address = 1; }` written by hand.
  `codespace: did, code: 111` means no ME ID, and any other error aborts the transaction instead of guessing; on contract version 2, `record_deliveries` refuses only that owner's items instead (reject code 24) and records the rest.
  Tiers come from that live read: no ID, inactive or level 0 is tier 0 (refused); KYC level 1 is tier 1 (payouts, and prepaid calls paid through `prepay` and checked by the gateway; no credit); level 2 and above is tier 2 (credit).
  It is never read in `settle`, `settle_batch`, `prepay`, revoking, freezing, disputes, any refund or the cover pool, so paying and getting money back always work.
  A suspended or restricted ME ID stops new spending at once, because the next charge and the next limit refresh read it again, but it never traps anyone in a debt or a dispute.
  `DidInfo.pubkey` is never used, and a sub-account address is refused: identity is the main address only.
- **`multi_send`.** Round payouts leave as ME's custom `multi_send` message, one bank `MsgMultiSend` with the contract as its single input; Tab validates every output first, drops zeros, merges duplicates, refuses the 23 blocked module accounts and chunks to `max_chunk`.
- **ME Pass.** Tab runs inside ME Pass as a mini program; its JSBridge `sendAuthSign` returns the signed bytes, and Tab checks them against the call it asked for before it broadcasts them once.
- **Both ME key styles.** Standard secp256k1 and the EVM-style ethsecp256k1 keys of newer wallets, whose transactions carry `/ethermint.crypto.v1.ethsecp256k1.PubKey` through Tab's own `MeSigningClient`; signers are ME Pass, the Meta Earth Wallet extension, Keplr, and cosmjs keys for agents, services and the keeper.
- **Feegrant.** An owner can sponsor an agent's gas with an allowance that pays only for `/cosmwasm.wasm.v1.MsgExecuteContract`; the contracts never depend on sponsorship.
- **MEC and USDT.** Every amount is a native bank coin: `umec` (MEC, 8 decimals) and `uusdt` (USDT, 6 decimals, mainnet); one credit limit per coin, no conversion and no oracle.
- **Chain rules respected.** The 10,000 umec fee floor and the live minimum gas price, wasmd 0.43's refusal of empty event attributes (Tab writes `none`), ME's refusal of float instructions in wasm, and the bank's refusal to pay module accounts.
- **Mainnet.** All of the above runs on ME Network mainnet as well as testnet: Tab's contracts are live there, and owners sign in ME Pass on their phones with real MEC and USDT.

<details>
<summary><b>ME access methods</b>: every interface Tab calls, and where</summary>

| Method | Where Tab uses it |
|---|---|
| CosmWasm Stargate query `/metaearth.did.Query/Did` | `contracts/packages/me-id`, from tab-registry, tab-book, tab-rounds and tab-probe |
| ME custom message `multi_send` (bank `MsgMultiSend`) | `tab-rounds` payouts, `tab-probe` gas tests (`contracts/packages/tab-types`) |
| REST `GET /metaearth/did/did?address=` | The app's identity card and explain sheet, the AI drafter's payee checks, `tab_status`, the ME ID check service (`packages/chain/src/me-id.ts`) |
| REST bank, auth, feegrant and tx reads | Transaction tracking (pending, included, final) in the app; balances and accounts in the chain layer |
| CometBFT RPC: `abci_query`, `broadcast_tx_sync`, `tx`, `tx_search` and the websocket | Contract queries and broadcasts (`packages/chain`), the indexer's bounded searches and live feed |
| Feegrant module (`MsgGrantAllowance`, `MsgRevokeAllowance`) | Gas sponsorship (`packages/chain/src/feegrant.ts`, the add-agent screen) |
| Authz module (`MsgGrant`, `MsgExec`, `MsgRevoke`) | Delegated settlement (`packages/chain/src/delegated-settle.ts`) |
| ME Pass JSBridge: `getUserInfo`, `sendAuthSign`, `openLink`, `closeMiniApp` | The `mepass` signer (`packages/me/src/mepass/wallet.ts`), which checks the signed transaction (`packages/chain/src/tx/signed-parts.ts`) and broadcasts it |
| Meta Earth Wallet extension: `connect`, `requestTransaction` | The `mewallet` signer (`packages/me/src/extension.ts`) |
| Keplr `experimentalSuggestChain` | The `keplr` signer (`packages/me/src/keplr.ts`) |
| Explorers `www.explorer-testnet.me` and `explorer.mec.me` | Every transaction link in the app, the run records and the deploy records |

| | Testnet | Mainnet |
|---|---|---|
| Chain id | `mechain_400-1` | `me-chain` |
| RPC | https://beta-hub-26657.explorer-testnet.me | http://118.175.0.247:16657 |
| REST | https://beta-hub-1317.explorer-testnet.me | http://118.175.0.247:11317 |
| Explorer | https://www.explorer-testnet.me | https://explorer.mec.me |
| Coins | `umec` | `umec`, `uusdt` |

Mainnet RPC and REST are plain HTTP on a bare IP, so the app reaches them through its own allowlisted proxy (`/api/chain/mainnet/rest` and `/api/chain/mainnet/rpc`).

</details>

## Quick start

Requirements: Node.js 22.11 or later, pnpm 9.15.3 (`corepack enable`), and for the contracts Rust 1.81.0 with the `wasm32-unknown-unknown` target (pinned in `contracts/rust-toolchain.toml`).
Docker is optional, for the local Postgres in `docker-compose.yml`.

```bash
pnpm install
pnpm build
pnpm test
pnpm verify        # keyless: build, typecheck, lint, every test, contract tests, the chain read-back and the run records
```

`pnpm verify` needs no key: it rebuilds and tests everything, runs the contract tests when Rust 1.81.0 is installed, reads every deployed contract's code hash, admin and config back from chain and compares them with `deploy/checksums.txt` and `deploy/records/`, and checks that every transaction in `RUN_RECORDS.md` exists and succeeded (or failed, where it was meant to be refused).

### Build on ME Network with the open kit

These parts have nothing to do with agents unless you want them to, and they are open source under Apache-2.0.
[The open kit](https://docs.tabai.tech/kit) says which one does what.

| You want to | Use |
|---|---|
| Take payments on your website, by use or by the month | [Pay with Tab](https://docs.tabai.tech/kit/pay-with-tab), in `@trytabai/sdk` |
| Connect ME Pass, the Meta Earth extension or Keplr to a website | [`@trytabai/me`](packages/me/README.md) |
| Show people what a transaction does before they sign it | [`@trytabai/explain`](packages/explain/README.md) |
| Pay a list of verified people, or bill your API by the call | [`@trytabai/sdk`](packages/sdk/README.md) |
| Read what happened on Tab, or be told of it | [The data API](https://docs.tabai.tech/kit/data-api) and [webhooks](https://docs.tabai.tech/kit/webhooks) |
| Read an ME ID in your own contract, and test it | [`me-id`](contracts/packages/me-id/README.md) and [`me-testing`](contracts/packages/me-testing/README.md) |
| Start from a project that runs | [`starters/`](starters/README.md) |

### Give an agent a tab (MCP)

The SDK is on npm as `@trytabai/sdk`, and its command is `tab`: `npm install @trytabai/sdk` installs it, and `npx -y @trytabai/sdk <command>` runs any command below without installing.
From this checkout, after `pnpm install && pnpm build`, the same commands run as `node packages/sdk/bin/tab.mjs`:

```bash
node packages/sdk/bin/tab.mjs agent connect --name "Research bot"   # prints a code its owner approves in the app
node packages/sdk/bin/tab.mjs connect --client claude-code     # or claude-desktop, cursor, windsurf
node packages/sdk/bin/tab.mjs authorise tab.explain --max <base units> --expiry 30d
node packages/sdk/bin/tab.mjs doctor
node packages/sdk/bin/tab.mjs mcp                              # the MCP server
```

`agent connect` writes the agent's own key to a mode 600 file, prints a code and waits until its owner has opened it in the app, seen every term and approved.
On mainnet, until it runs contract version 2, `agent new --owner-did <the owner's ME ID> --network mainnet` prints the address, public key and signed consent for the owner to paste into the app instead.
`authorise` lets one service bill the agent up to a maximum until an expiry (`--denom` picks the coin, `--dry-run` sends nothing, `--revoke <service>` ends it).
On contract version 2 the owner can also limit the agent to a list of services, in the app or with `tab agent update <agent> --services <id,id>` signed with the owner's own key; `tab status --service <id>` says whether a call to a service would be served now and why not, and `tab cover` reads the cover pool.
The four tools are `tab_discover`, `tab_status`, `tab_call` and `tab_settle`; [SKILL.md](SKILL.md) is the agent's guide to them, and [AGENTS.md](AGENTS.md) and [llms.txt](llms.txt) describe Tab for models.
`npx -y @trytabai/sdk mcp` runs the same MCP server from npm.

### Bill your own API

One function bills calls from your own Node server ([`starters/bill-an-api`](starters/bill-an-api/README.md)).
Four steps put an existing HTTP API on Tab with no change to its code; the [full guide](https://docs.tabai.tech/services/bill-your-api) has every field.

1. **Register it** in the app under Services: an id, a price per call, and the address that gets paid.
2. **Post a Bond**, so your callers can buy on credit: a person's limit is capped at 95% of the free Bonds of the services they use, and on mainnet only a Bond of at least 0.25 MEC (or 2.5 USDT) lets their on-time payments grow it; you can take it back.
3. **Describe it** in a services file: `{"serviceId": "my.api", "port": 8080, "tools": [{"tool": "lookup", "unitPrice": "500000", ...}]}`.
4. **Run the gateway** in front of it: `GATEWAY_SERVICES_FILE=my-services.json pnpm --filter @tabai/gateway start`.

Your API keeps its code: the gateway checks each agent's signed claim and the person's limit, calls your API, and bills the call only if it answered.

<details>
<summary><b>Contracts</b>: test, lint and build the wasm</summary>

From `contracts/`:

```bash
cargo +1.81.0 test --workspace
cargo +1.81.0 clippy --workspace --all-targets -- -D warnings
./scripts/build.sh                     # optimised wasm, float check, cosmwasm-check, deploy/checksums.txt
./scripts/build-in-docker.sh --check   # the same bytes from a pinned Linux build
```

</details>

<details>
<summary><b>Run every piece locally</b></summary>

Copy `.env.example` to `.env`, fill the contract addresses from the [testnet table](#testnet-mechain_400-1), and export it into the shell (`set -a; . ./.env; set +a`).
Each service reads only its own variables; every name is declared in `.env.example`, and signing keys are always named by a prefix and a mode 600 file (`<PREFIX>_MNEMONIC_FILE`).
The docs' [Getting started](https://docs.tabai.tech/getting-started#run-every-part) page gives the start command of every part (Postgres, indexer, services, gateway, keeper, AI service, app and docs) and the [port table](https://docs.tabai.tech/getting-started#ports): the app on 44000, the docs on 44002, the gateway on 44010, the indexer on 44020 and Postgres on 44050.

</details>

Deploying to testnet, the end-to-end run and the upgrade path are on the docs' [Deploy](https://docs.tabai.tech/operations/deploy) page.

## Judges' guide

[docs/judges-guide.md](docs/judges-guide.md) walks through every part of Tab as "do this, see that", and maps [each criterion to its evidence](docs/judges-guide.md#criteria-and-evidence).
It starts with a tour that needs no wallet, and says how to use the two [testnet judge wallets](docs/judges-guide.md#judge-wallets-sign-without-your-own-me-id) in the submission folder.

## Run records

[RUN_RECORDS.md](RUN_RECORDS.md) lists every recorded transaction, 470 on testnet and 73 on mainnet (24 of the mainnet ones signed by the two of us in ME Pass), with explorer links, and the app shows the same list at `/records`.
It is generated from `deploy/records/*.json` by `pnpm run-records`, and `pnpm verify:chain` re-checks each one on chain.
What the mainnet ones did is in [Tab on chain](docs/on-chain.md).

## Roadmap

Tab runs on mainnet as a beta, so every part is watched with real money before it opens wider.

**Next**

- Outreach from 21 December 2026, on X and Telegram, starting with Meta Earth and ME Network: testers rewarded through Tab rounds, builders whose first Bond we fund, and community rounds ([OUTREACH.md](OUTREACH.md)).
- Mainnet's move to [contract version 2](#contract-version-2), queued through curation and applying from 2027-01-25, after the 35-day migrate delay.
- The public release of the ME Pass mini program, so anyone opens Tab from ME Pass.
- The first services run by other builders, listed and bonded like Tab's own.
- A community payout round every month, starting with one region's helpers.
- [Pay with Tab](https://docs.tabai.tech/kit/pay-with-tab) on mainnet, once contract version 2 applies there, and after it signing in to a website with an ME ID alone.

**Infrastructure**

- Code verification for any contract on ME Network, with the same rebuild-and-compare Tab runs on its own.
- Payment links for shops and creators that have no website of their own, settled in MEC or USDT.
- Bridge tracking with receipts, grown from `tab.watch`.

**Credit and the vault**

- A payment history other apps can read, tied to a person's ME ID.
- Tab Vault stays on testnet until it has depositors of its own, then opens on mainnet with small limits.

**Trust**

- An audit by an outside firm, after the internal one, before any limit is raised.
- A wider group approving services, with stewards from outside the team.

**Contract version 3**

- An owner moves to a new main address that holds the same ME ID: the current address signs the move, the new one signs its consent, the book checks the ME ID live, and the move waits a period in which the guardian can cancel it, while every tab, agent and settlement record stays with the ME ID; a lost main key gets a move led by the guardian, with a longer wait ([the plan](docs/contract-version-2.md#the-plan-for-contract-version-3)).

<p align="center">
  <a href="https://tabai.tech"><img alt="Tab: post paid billing and credit facility for agents" src="apps/app/public/og.jpg" width="760"></a>
</p>

## Team

Built by **Emad Qureshi** and **Arham Khan**.
Follow Tab on X: [@TryTabAI](https://x.com/TryTabAI).

## Licence

**The open kit is open source** under the [Apache License 2.0](packages/sdk/LICENSE): use it in anything, commercial or not, and keep the notice.
It is `packages/sdk`, `packages/me`, `packages/explain`, `packages/chain` and `packages/shared`, `contracts/packages/me-id` and `contracts/packages/me-testing`, and everything in `starters/`; each has its own `LICENSE` file.
Using Tab's contracts, data API or services from your own code needs no licence from us.

Everything else, which is Tab's contracts, app and services, is free to read, study and use for any non-commercial purpose under the [PolyForm Noncommercial License 1.0.0](LICENSE): learning, research, personal projects, hackathon entries, teaching and work by non-profits.
Every copy or derived work of it must keep the licence and its notice line, which credits Tab: `Required Notice: Copyright 2026 Emad Qureshi and Arham Khan (https://github.com/EmadQureshiKhi/Tab)`.
Commercial use, such as a paid product or service built on that code or running it in production with real funds for a business, needs our written permission: open an issue on this repository or message [@TryTabAI](https://x.com/TryTabAI) on X.
We are glad when builders learn from Tab; if its code helps your project, a "Built with Tab" link is appreciated.
Fonts and third-party packages keep their own licences.

---

All work in this repository was done during the hackathon period, 17 November 2026 to 21 December 2026.
