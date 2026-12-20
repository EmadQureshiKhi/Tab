<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/readme/hero-dark.png">
    <source media="(prefers-color-scheme: light)" srcset="assets/readme/hero-light.png">
    <img src="assets/readme/hero-light.png" alt="Tab: post-paid billing and a credit line for AI agents, owned by a verified human's ME ID" width="960">
  </picture>
</p>

<p align="center">
  <a href="https://tab-on-me-app.vercel.app"><img alt="Website" src="https://img.shields.io/badge/website-tab--on--me--app-0B6B62?style=flat-square"></a>
  <a href="https://tab-on-me-docs.vercel.app"><img alt="Docs" src="https://img.shields.io/badge/docs-tab--on--me--docs-0B6B62?style=flat-square"></a>
  <a href="https://youtu.be/REPLACE_WITH_DEMO_VIDEO"><img alt="Demo video" src="https://img.shields.io/badge/demo-video-FF0000?style=flat-square&logo=youtube&logoColor=white"></a>
  <a href="https://x.com/TryTabAI"><img alt="X: @TryTabAI" src="https://img.shields.io/badge/@TryTabAI-000000?style=flat-square&logo=x&logoColor=white"></a>
</p>

<p align="center">
  <a href="#where-tab-runs"><img alt="ME Network mainnet and testnet" src="https://img.shields.io/badge/ME%20Network-mainnet%20%2B%20testnet-0B6B62?style=flat-square"></a>
  <a href="contracts/"><img alt="CosmWasm 1.5, Rust 1.81" src="https://img.shields.io/badge/CosmWasm%201.5-Rust%201.81-B7410E?style=flat-square&logo=rust&logoColor=white"></a>
  <a href="SECURITY.md#coverage"><img alt="Contract line coverage 98.3%" src="https://img.shields.io/badge/contract%20coverage-98.3%25-2E7D32?style=flat-square"></a>
  <a href="SECURITY.md"><img alt="Kani: 10 proofs" src="https://img.shields.io/badge/Kani-10%20proofs-2E7D32?style=flat-square"></a>
  <a href="SECURITY.md#verifying-the-deployed-code"><img alt="Reproducible wasm" src="https://img.shields.io/badge/wasm-reproducible-2E7D32?style=flat-square"></a>
  <a href="RUN_RECORDS.md"><img alt="427 on-chain transactions" src="https://img.shields.io/badge/run%20records-427%20transactions-0B6B62?style=flat-square"></a>
  <a href="LICENSE"><img alt="MIT licence" src="https://img.shields.io/badge/licence-MIT-43434E?style=flat-square"></a>
</p>

<p align="center">
  <a href="https://tab-on-me-app.vercel.app"><b>Open the app</b></a> ·
  <a href="https://tab-on-me-docs.vercel.app"><b>Read the docs</b></a> ·
  <a href="https://youtu.be/REPLACE_WITH_DEMO_VIDEO"><b>Watch the demo</b></a> ·
  <a href="docs/judges-guide.md"><b>Judges' guide</b></a> ·
  <a href="RUN_RECORDS.md"><b>Run records</b></a>
</p>

---

**Tab is post-paid billing and a credit line for AI agents on ME Network.**
Services bill agents per call after they deliver, at a price fixed on chain.
The verified person behind the agents settles later, in MEC or USDT, and their credit grows only with on-time payment.

> Agents buy now and their person pays later, on the one chain where every payer is a verified human and every payout reaches only verified humans.

**HARBOR 2026 track: AI and Trust** (verifiable identity and AI agents).
Tab also fits On-chain Finance (an on-chain credit application) and Consumer Apps and Payments (payments and splitting); every track is judged on the same criteria.

The agent never holds the person's money or main key.
It signs each metering claim with a capped, revocable key of its own, needs no balance because it buys on credit, and a human signs every payment after reading what it does.

### Live on mainnet

Tab's five contracts (tab-book, tab-registry, tab-bond, tab-rounds and the curation multisig) run on ME Network mainnet as codes 9 to 13, stored on 2026-12-15, each code hash equal to the reproducible build of this repository ([the mainnet tables](#mainnet-me-chain)).
Tab's owner and service owner signed every human step of the launch in ME Pass on two phones, with real MEC and USDT: an owner and an agent registered, three services registered, a Merkle payout round from its creation to its two approvals, one `settle_batch` across three services, a disputed charge refunded, a USDT Bond and a USDT settlement, and a Bond withdrawal request.
All 60 mainnet transactions and 367 testnet transactions are in [RUN_RECORDS.md](RUN_RECORDS.md), each with its explorer link.

### Try it in two minutes

1. Open https://tab-on-me-app.vercel.app/home with no wallet: Home, Charges, Agents and Identity show Tab's own testnet account, read live from the chain, and every button opens the sheet its owner would read before signing.
   Inside ME Pass Tab runs as a mini program (ask the team for experience access).
2. Want to sign, with no ME ID of your own?
   Two testnet judge wallets with verified test ME IDs and test MEC ship in the submission folder ([how to use them](docs/judges-guide.md#judge-wallets-sign-without-your-own-me-id)).
3. Run `node scripts/verify.mjs --chain` on a full clone: it reads every deployed code hash, admin and config back from chain and checks all 427 recorded transactions, and needs only Node 22, git and the full history, no key and nothing installed.
4. [Watch the demo](https://youtu.be/REPLACE_WITH_DEMO_VIDEO), then follow the [judges' guide](docs/judges-guide.md).

## Contents

- [Why Tab](#why-tab)
- [Use cases](#use-cases)
- [How it works](#how-it-works)
- [Where Tab runs](#where-tab-runs)
- [Paid services](#paid-services)
- [Security](#security)
- [Architecture](#architecture)
- [Built on Meta Earth](#built-on-meta-earth)
- [Quick start](#quick-start)
- [Judges' guide](#judges-guide)
- [Run records](#run-records)
- [Roadmap](#roadmap)
- [Team](#team)
- [Licence](#licence)

## Why Tab

| Today | With Tab |
|---|---|
| An agent must hold a funded wallet, or pay every call up front | The agent buys on credit with a capped key; it holds nothing |
| A service either trusts an anonymous key or refuses it | Every payer is a verified human, read from their ME ID on chain in the same transaction |
| Many small payments, each with its own fee and signature | One tab per service, person and coin, settled in one message |
| A wrong charge is lost | Inside the window the person disputes it; silence favours the payer |
| Community rewards are sent by hand | Payout rounds pay only active ME IDs of the right region, in one `multi_send` per chunk |

A verified ME ID proves a real person, not that they will pay: only KYC level 2 opens credit at all, and it starts at 0.05 MEC (or 0.5 USDT), growing only with on-time settlements to bonded services over a 30-day ramp, up to 1 MEC (10 USDT).

## Use cases

Tab is one set of rails (serve now, a verified person pays later) that the Meta Earth community can put to work in several ways.

**For a person who runs agents**

- Give a coding, research or trading-desk agent paid tools (an explainer, a watcher, a data API) without funding its wallet: it buys on credit under a cap, and the person settles the tab once a day, once a week or when the app asks.
- Run several agents under one identity: one tab per service, one limit, one dispute window, and one place to revoke an agent or freeze everything.
- Let a spare key or a keeper pay the tabs within a budget through delegated settlement, so a business runs agents for a whole team and settles from one treasury.

**For a builder: an API, an MCP server, a model, a data feed**

- Get paid per call by agents that hold no balance: add the server plugin or put the API behind the gateway, publish a price list on chain, serve first, bill after.
- Sell to verified humans only, with a credit limit the service never had to underwrite, and a Bond that lets its customers draw more credit as they pay on time.
- Dispute handling the service never has to build: escrow, windows and curation rulings live in the contract.
- Subscriptions and metered access: a feed billed per request, a tool billed per use, a report billed per page, each on the same tab.

**For communities on ME Network**

- Monthly rewards to a region's helpers and volunteers: an AI drafts the split from the task records, the organisers approve the exact hash, and the contract pays only active ME IDs of that region in one transaction.
- Bounties and prize payouts to verified winners, with the approvals on chain and nothing sent by hand.
- Ambassador and referral programmes paid per region, with Merkle rounds for thousands of payees who each claim with a proof.

**For infrastructure on ME Network**

- Charge per request for node access, indexing, storage or a data feed, with no accounts and no prepaid plans.
- Read a person's ME ID inside any CosmWasm contract with Tab's `me-id` crate.
- Sign for both kinds of ME wallet, standard and EVM-style, with one library (`packages/chain`).
- Show any ME Network transaction in plain words in a wallet or an explorer (`packages/explain`).
- Test any contract against `me_app`, a Rust test chain that keeps ME Network's own rules (`tab-testing`).

**For ME Network itself**

- A portable credit history: on-time settlements build a limit anyone can recompute from public history, tied to the person's ME ID rather than to a key.
- Every payer and every payee is a verified human, read on chain inside the transaction, so agent commerce on ME Network stays inside the identity model Meta Earth built.
- MEC and USDT as the money of agent commerce: settlements, Bonds, escrow and rewards all move in ME Network's native coins.
- Explain before you sign: Tab's explainer and its `tab.explain` service turn any ME Network transaction into plain words, for people and agents alike.

Beyond these: pay-per-use compute and storage, agent-to-agent markets where one agent's service is another agent's tab, cover pools backed by service Bonds, regional treasuries that pay stipends through rounds, and any product that needs "serve now, a verified person pays later" on ME Network.
Each one is a service registration and a price list away.

## How it works

<p align="center">
  <img src="assets/readme/pipeline.png" alt="One paid call, from request to settlement: an agent signs a claim and calls a service through its gateway; tab-book records the delivery on ME Network after re-checking every item and reading the person's ME ID; the person reads the explanation, then settles, and their credit grows with on-time payment. Disputes go to escrow and curation rules." width="960">
</p>

- **Owner.** A person registers once from the main address that holds their ME ID; the contract reads that ME ID on chain in the same transaction.
  They name the agents they run (each agent signs its consent), give each agent a spending cap per coin and an expiry, and can revoke an agent or freeze everything at once.
- **Agents.** An agent authorises the services it will use, each up to a maximum, then calls them.
  Every call carries a claim the agent signed over the exact service, tool, units, price, time and nonce; the contract verifies that signature on chain before it records the charge.
- **Services.** A service registers with a price list, collection addresses and its settlement and dispute windows, and posts a Bond so the people who use it can draw on credit.
  Its gateway serves the call first, then records the deliveries in batches with `record_deliveries`.
- **Settle.** Anyone may settle a person's tab at any time, in one message that pays the service, the protocol fee and any financed part at once.
  A settlement inside the window counts toward credit; a delivery left past its window can be marked delinquent by anyone, which blocks that person's credit for every agent they run until it is paid.
- **Disputes.** Inside the dispute window the owner flags one specific charge and its amount goes to escrow.
  The service accepts (refund) or contests; the owner may escalate to the curation multisig; whoever stays silent past a deadline loses, and silence favours the payer.
- **Rounds.** The same rails run community payout rounds.
  An AI drafts a split from task records, code checks every line, a quorum of verified approvers approves that exact split by its hash, and the contract pays only active ME IDs of the round's region.
  Merkle mode lets a round pay thousands of payees, each claiming with a proof.
  The AI never decides who is paid, and the contract never judges whether the work was real.

<details>
<summary><b>Delegated settlement</b>: let a spare key or a keeper pay your tabs from your balance</summary>

A person can let another address (a spare key, a keeper, a service they trust) settle their tabs without holding their key.
The permission is the chain's own authz module with wasm's `ContractExecutionAuthorization`: it covers only Tab's tab-book, lets through only `settle_own` and `settle_batch_own` (which tab-book refuses for any tab but the person's own), has a budget that each settlement reduces, and has an expiry.
The delegate sends `MsgExec`, so tab-book records the person as the payer and the coins leave their balance; the delegate pays only the network fee.
Grant and revoke from the identity page (Keplr), or with `tab delegate grant|revoke|list`; a delegate settles with `tab settle --as <owner>`, and the keeper does it with `KEEPER_DELEGATED_SETTLE=1`.
On testnet a person granted a delegate 0.015 MEC for `settle_own` and `settle_batch_own` ([067DD32A...27D4](https://www.explorer-testnet.me/en-US/transactions/067DD32AAC8A67C5D31FF71DB46D720BA44390438273E8A8B8E300B6B1D627D4)), the delegate settled that person's own tab from the person's balance ([C13AC2C2...A7C4](https://www.explorer-testnet.me/en-US/transactions/C13AC2C22039E573EC4725C7A141F83FEDC78710ADF9CCABC47DBC2537DFA7C4)), and the person revoked the grant ([97F9C2A8...4E8D](https://www.explorer-testnet.me/en-US/transactions/97F9C2A85F89E497EDAE6B914E482B812DAD33F893028360F0FBCF706E704E8D)), on the same tab-book bytes that run on mainnet.
A settle above the budget, a message that is not a settlement and a settle after the revoke were each refused on chain (`deploy/records/testnet-delegated-settlement.json`).

</details>

## Where Tab runs

### Mainnet (`me-chain`)

Tab is live on ME Network mainnet.
Its five contracts were stored and instantiated on 2026-12-15 by one batch approved by its id before it was sent, each code hash equal to its line in `deploy/checksums.txt`, the reproducible build of this repository.
Tab's owner then registered, added an agent and opened a payout round from a phone, signing every step inside the ME Pass mini program with real MEC.
Tab's service owner registered three paid services and gave the round its second approval from another phone, also in ME Pass.
Round 1 then paid both of its lines on mainnet and closed.
The owner then ran Tab end to end with real money: an agent billed on credit by three services, every tab settled in one transaction, a charge disputed and refunded, and a USDT Bond and a USDT settlement.

| Contract | Code | Address |
|---|---|---|
| `tab-book` | 13 | [`me1n04g2lhfenrrt60qycxr34xewhlpkh74kqekn5fzcjvfqhu6wz8qzhvg2h`](https://explorer.mec.me/en-US/accountDetails/me1n04g2lhfenrrt60qycxr34xewhlpkh74kqekn5fzcjvfqhu6wz8qzhvg2h) |
| `tab-registry` | 11 | [`me1a0spdqcdwt03n3559g9xv29ca04hrf7jk6crwdxaa9magchrlrmsedzyl4`](https://explorer.mec.me/en-US/accountDetails/me1a0spdqcdwt03n3559g9xv29ca04hrf7jk6crwdxaa9magchrlrmsedzyl4) |
| `tab-bond` | 12 | [`me1zfu2z7vazsx07kaq3skl6ndzr46c8y7rutcj348fh6tal96m2xaqggegap`](https://explorer.mec.me/en-US/accountDetails/me1zfu2z7vazsx07kaq3skl6ndzr46c8y7rutcj348fh6tal96m2xaqggegap) |
| `tab-rounds` | 10 | [`me1j2s09ukrw3fvxdqv566dr33gyusqqlrthjmlmmwk657szdkrsgpqvfky72`](https://explorer.mec.me/en-US/accountDetails/me1j2s09ukrw3fvxdqv566dr33gyusqqlrthjmlmmwk657szdkrsgpqvfky72) |
| curation (2 of 3 stewards) | 9 | [`me1rhms9lwr29hxu9u8nxw7s0gtfnjqrzdldda69yjvgt253axjc9fsrarp3x`](https://explorer.mec.me/en-US/accountDetails/me1rhms9lwr29hxu9u8nxw7s0gtfnjqrzdldda69yjvgt253axjc9fsrarp3x) |
| `tab-probe` | 8 | [`me1tqwwyth34550lg2437m05mjnjp8w7h5ka7m70jtzpxn4uh2ktsmquphkcj`](https://explorer.mec.me/en-US/accountDetails/me1tqwwyth34550lg2437m05mjnjp8w7h5ka7m70jtzpxn4uh2ktsmquphkcj) |

The registry is the wasm admin of every Tab contract and itself, so an upgrade goes through the curation multisig and the registry's timelock.

| Signed in ME Pass by Tab's owner | What it did | Transaction |
|---|---|---|
| Register as an owner | `tab-book` read the signer's ME ID inside the transaction (KYC level 2, region `pak`) and registered the owner | [EFE8FA7C...6BF9](https://explorer.mec.me/en-US/transactions/EFE8FA7CD7C786E7887DEC83664BA6E9A120C7738CF3F978587A806A2C616BF9) |
| Add an agent | The agent key's consent signature checked on chain; a 0.06 MEC cap | [FC5C72B6...E598](https://explorer.mec.me/en-US/transactions/FC5C72B6AF50E0B9529B88797DEBC47F7428E6B8FE280DE4DF0D06CD826FE598) |
| Give the agent a USDT cap | The agent's caps became 0.06 MEC and 0.5 USDT; the second save left them the same | [03C6AC7B...E166](https://explorer.mec.me/en-US/transactions/03C6AC7B47603BD03CB1D9DE0CEDFDE0B23D013269E21048A49D02651E4DE166), [0A9600E6...821D](https://explorer.mec.me/en-US/transactions/0A9600E6FE373E53D28A1D4CA0CFDBD234ED2DEB512B918792856DD69AD8821D) |
| Create a payout round | Round 1, Merkle mode, region `pak`, a 0.002 MEC pool held by `tab-rounds`, two approvers | [ABF2DD26...2C00](https://explorer.mec.me/en-US/transactions/ABF2DD2685510B9A8B63BA7CBF0DEEAA19859E61AEB6076FC52A62D25B3D2C00) |
| Propose the split | The split drafted by Tab's mainnet AI service from the round's records, with both hashes on chain | [F882AB5B...6632](https://explorer.mec.me/en-US/transactions/F882AB5BCEC97859B13642CC25F74A5625D290779C0F16046CB73D7870DA6632) |
| Seal the tree | The Merkle root of 2 lines totalling 0.002 MEC; the tree is published to Tab's mainnet indexer, and every device rebuilds it and checks it against the root | [3DD04358...8684](https://explorer.mec.me/en-US/transactions/3DD043588D90095D2C77E158988BDA6F26CEAA98CF25C4C7B5E351B6632C8684) |
| Approve the split | The first of two approvals, after the phone rebuilt the tree and checked it against the root | [55B26314...8CEC](https://explorer.mec.me/en-US/transactions/55B26314194496B716FA7BB6DF795FEAB02C58D7FEDDADF68341CA33B5638CEC) |
| Settle everything due | One `settle_batch` paid the owner's tabs with all three services, 0.025 MEC; 0.5% went to the protocol treasury | [D3575936...A5A0](https://explorer.mec.me/en-US/transactions/D3575936D7EE011A3127D8F1D7625140B865E83340D7BE6E0243F27DEFF5A5A0) |
| Dispute a charge | A second `tab.grants` call disputed, its 0.01 MEC held in escrow by `tab-book` | [2E34B7E9...9198](https://explorer.mec.me/en-US/transactions/2E34B7E9125433ADADD49560C4E5B8307AB5BF292D00A1F03A7D9DD235399198) |
| Add a USDT Bond | 2.5 USDT into the Bond of `tab.explain`, the mainnet minimum | [0A2E335B...D501](https://explorer.mec.me/en-US/transactions/0A2E335B1B503335EB2FCEC398B5C7C2D68D378D8913CEF567FD3C3ECADED501) |
| Settle in USDT | Two `tab.explain` calls billed in USDT, 0.2 USDT, settled | [34AFAE5C...C683](https://explorer.mec.me/en-US/transactions/34AFAE5CE477652FCC48DD8100E5D372B95017E5BE766318775EBC4F8821C683) |

| Signed in ME Pass by Tab's service owner | What it did | Transaction |
|---|---|---|
| Register `tab.grants` | `tab-registry` read the signer's ME ID inside the transaction and registered the service with its price list, collection address and 48-hour windows | [A80CE0D3...AD77](https://explorer.mec.me/en-US/transactions/A80CE0D3144C3ACB1FADBCF34BFB4B5685E38D4C32060E0A6CAE33050A65AD77) |
| Register `tab.watch` | The same, for the second service | [67F3EF0E...FDA7](https://explorer.mec.me/en-US/transactions/67F3EF0EE68F21DA1F85BC950F3049478A0C7FE72C1423C9BB1C3D706C3AFDA7) |
| Register `tab.explain` | The same, for the third service | [EE694AAB...EE7B](https://explorer.mec.me/en-US/transactions/EE694AAB7ED6ACE8AB4D5A7D9D882F0402705D12A1EC9EEFA28962B2AD78EE7B) |
| Approve the split | The second of two approvals, after this phone also rebuilt the tree and checked it against the root; the round reached its quorum | [477B1089...84D1](https://explorer.mec.me/en-US/transactions/477B10891FBCD0B1B6530D11781714063586A1AA79F9D589BFD89ED1554584D1) |
| Ask for a Bond back | The whole 0.25 MEC Bond of `tab.watch` left the free Bond at once and went under the 11.5-day notice, which outlasts every settlement and dispute window; it can be withdrawn from 2026-12-27 12:05 UTC | [88F210E0...EBE4](https://explorer.mec.me/en-US/transactions/88F210E0512D3EDCD09F79462E5E0A2CD7F8505529443D9E2E0833EFB8B7EBE4) |

| Sent by Tab's launch script | What it did | Transaction |
|---|---|---|
| Claim round 1 | Both leaves proved against the sealed root in one call; the contract read each payee's ME ID again and paid 0.001 MEC to each | [23F5BD40...8C18](https://explorer.mec.me/en-US/transactions/23F5BD40348408E7413F73517E3A6A1E8F2AD34284AA52836BFD8F25CBFF8C18) |
| Close round 1 | Every leaf paid, nothing skipped, nothing left to return | [499C2C9E...F0C9](https://explorer.mec.me/en-US/transactions/499C2C9EFBDFDB04BC3D835EBAE7BA84D9BC0EA6D45DFA566940F3D81E49F0C9) |
| Post three Bonds | 0.25 MEC each into `tab-bond` for `tab.explain`, `tab.watch` and `tab.grants`, the mainnet minimum | [E577AFAD...2FE6](https://explorer.mec.me/en-US/transactions/E577AFAD410420727590435AD1F85DECB0DB512C413872F3686E92A81D282FE6), [5414C225...0171](https://explorer.mec.me/en-US/transactions/5414C225923F22518D2A1B500771461172DB9E923DD4018770EAE2D72C4E0171), [C0F1C2BC...F625](https://explorer.mec.me/en-US/transactions/C0F1C2BCDBF1E71552189D81776BB16249B1FE9ACCEEF7C4F93024398690F625) |
| Curate the services | Two of three stewards proposed, voted and executed one curation proposal that queues each service's tier in the registry's timelock | [E23E8596...E5B0](https://explorer.mec.me/en-US/transactions/E23E8596304EE67D4E329F7D4DE7045889F38B825DED6F7A84ECEC229573E5B0), [C3AEEA32...E078](https://explorer.mec.me/en-US/transactions/C3AEEA32AA6141936C0B8AC74BFDFED78510BBB38723F943A8FAE0978DE6E078), [9D83195C...4523](https://explorer.mec.me/en-US/transactions/9D83195CEC90C7C0B976D96F610FD50B69F5B197DF31B98CD279ACE0DE7D4523) |
| Apply the curated tiers | After the registry's 1-hour timelock, each queued change applied; all three services are listed as curated, each with its Bond | [5BBFC8BD...697E](https://explorer.mec.me/en-US/transactions/5BBFC8BDCD906D20D01895529C3DD101D88295539C9931D9C8C5FF4CFB48697E), [E2498A05...9F0E](https://explorer.mec.me/en-US/transactions/E2498A05F7BE026C590892DCC4DED6F6B480547AE715819DB8D1A4C3BB559F0E), [23C3515E...A343](https://explorer.mec.me/en-US/transactions/23C3515EBE24ACC6F1771BE8BC6A318E9BE517406ABD09C622DE0434ACA5A343) |
| Raise the timelock | The curation multisig raised the registry's timelock from the launch's 1 hour to 48 hours; every later change to a service, a price or a contract now waits two days | [9B5AD7D1...C188](https://explorer.mec.me/en-US/transactions/9B5AD7D1EB742E8AED2D07228757B0C0FC35C19762F0748AFE0621A5247CC188), [CAD97BEE...FB74](https://explorer.mec.me/en-US/transactions/CAD97BEEB9C0355A86642A29ECA725AAE60CFF50B5DD0CD5A9710D3662F1FB74), [617E8CF1...1BD6](https://explorer.mec.me/en-US/transactions/617E8CF1C6FDAD9107C5067C5F08A37FF6BCB09C318914976837433B70251BD6), [A12689EA...CF4E](https://explorer.mec.me/en-US/transactions/A12689EA03F2A0F62D1807BD2EDBFF023DD1E96FFDA1CF43152BC5B955A3CF4E) |
| Authorise the agent | The owner's agent signed its authorisation with each service, in MEC and then in USDT, within its caps | [C8EBFDD3...E5E3](https://explorer.mec.me/en-US/transactions/C8EBFDD3E264D055814155EB0F8E1EA152ADA3044780504935F78323227FE5E3), [C59C31A5...8B9F](https://explorer.mec.me/en-US/transactions/C59C31A51196F18A183C5A5E19398763B232B5E8F1E6C1ED67FD4FDB0DD88B9F), [AD41211A...26B6](https://explorer.mec.me/en-US/transactions/AD41211AFD258951C08CE667D3179629851339CE06F55CF576E28FC2E40F26B6), [CC7CDCDB...C01B](https://explorer.mec.me/en-US/transactions/CC7CDCDB14655BC7D161E1D944AC393065AD9CA1A870B0CBF8B05C8470D0C01B) |
| Bill the calls | The services' operator recorded each delivered call; `tab-book` read the owner's ME ID for every item and charged it on credit | [C7CD3A55...9DFF](https://explorer.mec.me/en-US/transactions/C7CD3A55CF44240AD3E2C62110D1F3F80CE2A2AAD65AA01157ADB4374FC39DFF), [1557CBDC...B2FD](https://explorer.mec.me/en-US/transactions/1557CBDC1824307BAB115394A324CF8B28567BB052299E5C972C0459590FB2FD), [B42E51C2...5180](https://explorer.mec.me/en-US/transactions/B42E51C26C62FACE55F39A9C616F0447AC13944E23CC448269FE5B0B4A285180) |
| Accept the dispute | The service accepted, and `tab-book` returned the 0.01 MEC escrow to the owner at once | [DA515E5C...6773](https://explorer.mec.me/en-US/transactions/DA515E5CD42AAE023B67B5DACE8CD6AE8EDA9AC6BD7EE78E72C7DF90A5A36773) |

Every launch transaction, scripted or signed in ME Pass, is in [RUN_RECORDS.md](RUN_RECORDS.md#mainnet-me-chain), each with its explorer link.
Before the launch, Tab's probe proved the ME ID read and ME Pass signing on mainnet:

| Step | What it shows | Transaction |
|---|---|---|
| Store the probe (code 8) | The on-chain code hash is `1cd9535f...`; `bash contracts/scripts/rebuild-code.sh 8` rebuilds it from its source and compares the two | [BDF527BE...5F7C](https://explorer.mec.me/en-US/transactions/BDF527BE951A2006B6CD7BC333EE848C269B10EAA791914213F317A1A3B25F7C) |
| Instantiate the probe | The contract at [me1tqwwy...hkcj](https://explorer.mec.me/en-US/accountDetails/me1tqwwyth34550lg2437m05mjnjp8w7h5ka7m70jtzpxn4uh2ktsmquphkcj) | [BF47E9EB...3F4D](https://explorer.mec.me/en-US/transactions/BF47E9EB6B9ABB7387AFFB558AD8E7EF106ADF46EE0E0736C2907B2B648C3F4D) |
| `whoami` signed on mainnet | A contract reads the signer's ME ID through the `Did` query inside a transaction; mainnet answers "not found" with the same `did` code 111 as testnet | [1C4CAE1B...1BA9](https://explorer.mec.me/en-US/transactions/1C4CAE1B0762B77A011D342321C3E80C18C27B9B0039A15FB232792FAE6F1BA9) |
| `whoami` signed inside ME Pass on a phone | ME Pass's `sendAuthSign` returned the signed bytes; Tab checked they were exactly the requested call and broadcast them; the contract found the signer's real ME ID: KYC level 2, region `pak`, tier 2 | [ED445DDD...260A](https://explorer.mec.me/en-US/transactions/ED445DDDD64F92F025467F82D05C513CF1C0715631186E9E0D2DD66B99DB260A) |
| The app sends ME Pass-signed calls itself | Inside the ME Pass mini program the app checked each signed transaction against the requested call, broadcast it once and tracked it to final; each read the signer's ME ID (tier 2) | [4848AD3F...D1CD](https://explorer.mec.me/en-US/transactions/4848AD3FB1F0D3759A701D874F212D79DA200E8CCD5D65827D01BF9EC12DD1CD), [EEDCE1D6...0584](https://explorer.mec.me/en-US/transactions/EEDCE1D67648896842AF2563FD576CD45A0A8FAFA7AEADA60FB99D34904D0584), [096E7914...D349](https://explorer.mec.me/en-US/transactions/096E79141B46C924FD1F779E1FFEDAD7AE62C86A0B5FBDD968FDE7C51DF1D349) |
| `whois` query of Tab's owner's ME ID | The contract reads a real advanced-verified ME ID on mainnet: active, KYC level 2, tier 2 | read-only: query the probe's `{"whois":{"address":"<address>"}}` over mainnet REST ([judges' guide, section F](docs/judges-guide.md#f-check-it-yourself-on-chain)) |

Every mainnet batch is printed with its id before it is sent, and `deploy/probe.mjs` and `deploy/mainnet.mjs` send only with `--approved-batch <id>` from the owner; `pnpm verify:chain` re-checks every mainnet transaction and code hash.

<details>
<summary><b>Mainnet parameters</b> (<code>deploy/lib/params.mjs</code>, chosen with the 90-day stress model in <code>apps/sim</code>)</summary>

| Parameter | Mainnet value |
|---|---|
| Settlement and dispute windows of Tab's services | 48 hours each |
| Dispute response, escalation, ruling | 36 hours, 72 hours, 96 hours |
| Bond withdrawal notice | 11.5 days: the longest settlement window plus every dispute window, so owners can always settle or dispute before a service leaves |
| Credit baseline and ceiling | 0.05 MEC to 1 MEC; 0.5 USDT to 10 USDT |
| Minimum Bond per service | 0.25 MEC or 2.5 USDT |
| Disputes | at most 30% of a person's due at once, 16 open per tab |
| Protocol fee | 0.5% |
| Registry timelock | 1 hour at launch, then 48 hours through a queued change |
| Migrate delay | 35 days, longer than every exit; it cannot be lowered, and `renounce_upgrades` ends upgrades for good |

`pnpm --filter @tabai/sim sim run mainnet-usdt` (or `mainnet-mec`, `testnet`) replays these parameters against 90 days of everyday use and attack.

</details>

### Testnet (`mechain_400-1`)

The whole product runs on ME Network testnet: every contract, Tab's paid services, the hosted back end and the web app.
Each live Tab contract's code hash equals its line in `deploy/checksums.txt`, and `contracts/scripts/rebuild-code.sh <code id>` rebuilds the probe and every earlier code from its own source and compares it with the chain (see [SECURITY.md](SECURITY.md#reproducible-per-commit)).
The registry is the wasm admin of every Tab contract and of itself, and curation is a 2 of 3 multisig of three steward keys.

| Contract | Code id | Address |
|---|---|---|
| curation (cw3-fixed-multisig, 2 of 3) | 137 | [`me12hysak0t6jrsc0435ppg75fx2y3zuzvyq8sfkzwsvdsf6kh3gpdq5n7ql6`](https://www.explorer-testnet.me/en-US/accountDetails/me12hysak0t6jrsc0435ppg75fx2y3zuzvyq8sfkzwsvdsf6kh3gpdq5n7ql6) |
| tab-registry | 162 | [`me1ux0xwdm4sfalv4437dvwezjjtrpsfftz8c2fpu8cjenjxq6yk3tqvzp0e0`](https://www.explorer-testnet.me/en-US/accountDetails/me1ux0xwdm4sfalv4437dvwezjjtrpsfftz8c2fpu8cjenjxq6yk3tqvzp0e0) |
| tab-bond | 168 | [`me165mtzdh6j3p43dutrj24qhre6hyfaskctyal8n5zut652hfkudvq2n9n8j`](https://www.explorer-testnet.me/en-US/accountDetails/me165mtzdh6j3p43dutrj24qhre6hyfaskctyal8n5zut652hfkudvq2n9n8j) |
| tab-book | 167 | [`me1mmcu5h7zfg9e7ptzqh8hfvaphr95etlr07cfqjt8jattjpklfpts8wfccq`](https://www.explorer-testnet.me/en-US/accountDetails/me1mmcu5h7zfg9e7ptzqh8hfvaphr95etlr07cfqjt8jattjpklfpts8wfccq) |
| tab-rounds (Merkle mode) | 170 | [`me1jpgttdy94c097zw7t6wvweagldueuajfall2x8dq08dcww4fkefs8494dw`](https://www.explorer-testnet.me/en-US/accountDetails/me1jpgttdy94c097zw7t6wvweagldueuajfall2x8dq08dcww4fkefs8494dw) |
| tab-vault (phase two) | 169 | [`me1q0vu4nz5jd3p5gahhtn7mjr20awwy26utz9qt22fgnv9na8ec5nseyfpzd`](https://www.explorer-testnet.me/en-US/accountDetails/me1q0vu4nz5jd3p5gahhtn7mjr20awwy26utz9qt22fgnv9na8ec5nseyfpzd) |
| tab-probe | 136 | [`me1yg603fzc5cfhw5qhudzfzqddlux6qx2eckmvfjr80fkzn8t2cjcssjep5z`](https://www.explorer-testnet.me/en-US/accountDetails/me1yg603fzc5cfhw5qhudzfzqddlux6qx2eckmvfjr80fkzn8t2cjcssjep5z) |

Every address, code id, parameter and transaction is in `deploy/records/testnet-contracts.json`, and every transaction is listed in [RUN_RECORDS.md](RUN_RECORDS.md).

<details>
<summary><b>How the testnet contracts were upgraded</b>: every move through curation and the timelock</summary>

The contracts were first instantiated from codes 138 (rounds), 139 (registry), 140 (bond) and 141 (book).
Each later code arrived the way the design allows: curation (2 of 3) queued the registry's own timelocked `migrate`, it applied after the delay, and the read-back found the same admin and config.

- The registry moved to code 142, which lists every Tab contract in its genesis `tab_contracts` by its predicted instantiate2 address, then to 143 with tab-book to 144 after a fix round.
- The audit's fixes moved all four contracts in one proposal, registry last (book 156, bond 158, rounds 161, registry 162); from then on every migration waits the registry's fixed migrate delay.
- Tab Vault moved book and bond to 164 and 165 and then, with the vault, to the hardening codes 167, 168 and 169.
- tab-rounds moved to 0.3.0 with Merkle mode (code 170), and a Merkle round ran on it.

Tab's paid services are registered, curated and bonded (0.05 MEC each for `tab.explain`, `tab.watch` and `tab.grants`; 0.15 MEC for `tab.demo.c`).
A full Bond exit ran in the app: the services key took the whole 0.15 MEC Bond of `tab.demo.b` back with a withdrawal request, the 840-second testnet notice counting down on the service page, and the withdrawal (`deploy/records/testnet-bond-exit.json`).
Testnet runs on demonstration parameters (windows in minutes and a 30-minute credit ramp), so the whole life of a tab fits in a demonstration.

</details>

Gas was measured on the end-to-end run's own transactions: `record_deliveries` of 1, 20 and 50 items at 413,587, 2,319,461 and 5,355,577 gas, `settle` 553,311, `settle_batch` of 5 tabs 1,095,324, and a `whoami` that finds an ME ID 179,329.
A batch of 50 deliveries costs about 107,000 gas per item against about 414,000 for one alone, which is why the gateway records in batches; the full table is on the docs' [Deploy](https://tab-on-me-docs.vercel.app/operations/deploy#measured-gas) page.

### Hosted

| Part | Where |
|---|---|
| Web app and ME Pass mini program | https://tab-on-me-app.vercel.app |
| Docs | https://tab-on-me-docs.vercel.app |
| Gateway with Tab's paid services, testnet | https://tab-gateway-636748575515.asia-southeast1.run.app (`/services`, `/health`) |
| Gateway with Tab's paid services, mainnet | https://tab-gateway-mainnet-636748575515.asia-southeast1.run.app (`/services`, `/health`) |
| Indexer read API, testnet | https://tab-indexer-636748575515.asia-southeast1.run.app (`/health`) |
| Indexer read API, mainnet | https://tab-indexer-mainnet-636748575515.asia-southeast1.run.app (`/health`) |
| Keeper, testnet | https://tab-keeper-636748575515.asia-southeast1.run.app (`/health`) |
| Keeper, mainnet | https://tab-keeper-mainnet-636748575515.asia-southeast1.run.app (`/health`) |
| AI service (Claude), testnet | https://tab-ai-636748575515.asia-southeast1.run.app (`/health`) |
| AI service (Claude), mainnet | https://tab-ai-mainnet-636748575515.asia-southeast1.run.app (`/health`) |

The back end runs on Google Cloud Run in asia-southeast1, one set against the testnet contracts and one against the mainnet contracts; `deploy/hosting/gcp.json` and `deploy/hosting/vercel-projects.json` hold every URL.
The mainnet gateway and keeper each sign with their own key under a hard daily fee budget of 0.01 MEC, read back from the chain: past it they refuse to sign.
Inside ME Pass, Tab opens as a mini program with its own Exit control, menu and network marker ([Wallets and ME Pass](https://tab-on-me-docs.vercel.app/concepts/wallets)).

## Paid services

Tab runs paid services of its own that any agent can pay for per call, through the same gateway, claims and `record_deliveries` as any other service: `tab.explain`, `tab.watch` and `tab.grants` on mainnet and testnet, and `tab.demo.c` on testnet.
Each reads ME Network read-only (testnet or mainnet, `"network"` in the call) and is usable from the MCP tools (`tab_discover`, then `tab_call`).

| Service id | What it answers | Tools and price per call |
|---|---|---|
| `tab.explain` | What a transaction did or will do, in plain words: each message, who receives what, the ME ID status of the people involved, the fee and how ME Network split it; before signing, whether the chain would refuse it; an optional AI summary, checked so it never states a number the explanation does not | `explain.tx` 0.01 MEC, `explain.msgs` 0.01 MEC |
| `tab.watch` | Where a transaction stands, an address's balances and latest activity, and transfers over ME Network's bridge to and from BNB Smart Chain and Tron | `watch.tx` 0.005 MEC, `watch.address` 0.005 MEC, `watch.bridge` 0.01 MEC |
| `tab.demo.c` (testnet) | Whether an address is a verified human: active ME ID, KYC level, region and the tier Tab gives it, for one address or up to 20; never names or other personal data | `meid.lookup` 0.02 MEC |
| `tab.grants` | Every standing permission an address has given or holds: authz grants and fee allowances with their limits, expiries and risk, and the services a Tab agent key lets bill it | `grants.review` 0.01 MEC |

`watch.bridge` reads mainnet's bridge (`"network": "mainnet"`), where it was checked against live transfers; the testnet bridge lists no tokens.
Records: `deploy/records/testnet-services.json` (registration, Bonds, curation) and `deploy/records/testnet-services-calls.json` (one paid call per tool, the gateway's `record_deliveries`, and the settlement).
On mainnet: `deploy/records/mainnet-launch.json` (registrations, Bonds and curation in its services batch; the agent's paid calls, settlement and dispute in its owner and usdt batches).

## Security

Only the contracts hold or move money, and they were built to be checked.
The full record, with every finding and its fix, is [SECURITY.md](SECURITY.md).

- **Audited and fixed.** An internal audit with a funds-exit matrix over every state, four reviews of Tab Vault, a review of Merkle rounds and a hardening round; every finding was reproduced by a failing test first, then fixed.
- **No locked funds.** Settling, refunds, Bond withdrawals and round refunds never read ME ID or depend on an off-chain party, so money can always leave the way it should.
- **Proofs and tests.** 10 Kani proofs on the credit formula, mutation testing, and about 98% line coverage of the core contract crates, with randomised invariant runs on tab-book.
- **Reproducible bytes.** `scripts/build.sh` gives the same wasm on macOS and Linux, `scripts/verify-onchain-code.mjs` checks every stored code against its recorded hash, and `scripts/rebuild-code.sh <code id>` rebuilds any earlier code from its source.
- **Slow, visible upgrades.** Upgrades pass curation (2 of 3) and the registry's timelock, then wait a fixed migrate delay longer than every exit; `renounce_upgrades` ends upgrades for good.
- **Private by default.** Tab reads only whether an ME ID is active, its KYC level and its region, never a name or a document, and the app carries no analytics or trackers ([Privacy](https://tab-on-me-docs.vercel.app/privacy)).
- **Supply chain.** cargo-audit and cargo-deny, `forbid(unsafe_code)` in every Tab crate, and CI rebuilds and checks the contracts on every push.

## Architecture

<p align="center">
  <img src="assets/readme/repository.png" alt="What is in the repository: apps (web app and ME Pass mini program, gateway and services, indexer, keeper, AI, docs and simulation) import the TypeScript packages (chain, sdk, explain, shared), which execute and query the Rust contracts (tab-book, tab-registry, tab-bond, tab-rounds, tab-vault, plus tab-limit and me-id)." width="960">
</p>

<details>
<summary><b>Contracts</b> (<code>contracts/</code>, CosmWasm, Rust 1.81.0)</summary>

| Contract | Holds | Trusts |
|---|---|---|
| `tab-registry` | Services, price lists, collection addresses, windows, tier and pause, all behind one timelocked change queue; it is the wasm admin of every Tab contract and migrates them through the same queue | The ME ID read for service owners; curation (a contract) for tiers, pauses and config |
| `tab-bond` | Service Bonds with notice-period withdrawals; only the vault (phase two, set in two steps) may take from them, to cover a realised loss on what it advanced | The registry for services and curation |
| `tab-book` | Owners, agents, caps, authorisations, delegates, deliveries, tabs, settlement, credit limits, delinquency, prepay and disputes | The ME ID read, the registry's prices, the bond's free Bonds; nothing off chain |
| `tab-rounds` | Community payout rounds: pool, split or Merkle root, approvals, payouts and refunds | The ME ID read for creators, approvers and every payee |
| `tab-vault` | Phase two, on testnet: lenders' shares, advances to curated services on approved, unpaid deliveries, the redemption queue and realised losses | tab-book's tabs and `due`, the bond's free Bonds, the registry's curation |
| `tab-probe` | Live ME ID reads and gas measurements, on testnet and mainnet | Nothing |
| curation | The stock `cw3-fixed-multisig` 1.1.2 (2 of 3), built from crates.io in `contracts/curation` | Its members |

Shared crates: `tab-types` (every message, event and reject code), `me-id` (the on-chain ME ID read), `tab-limit` (the pure integer credit limit with golden vectors), `tab-merkle` (round trees) and `tab-testing` (a harness that behaves like ME Network).
The full interface is [contracts/INTERFACES.md](contracts/INTERFACES.md); every event is in [contracts/EVENTS.md](contracts/EVENTS.md).

</details>

<details>
<summary><b>Off-chain parts</b>: none is trusted for money</summary>

| Part | What it does | Why it cannot move money wrongly |
|---|---|---|
| `apps/gateway` | Meters every service in `apps/services/services.json` behind one port: checks the agent's signed claim and live headroom before serving, then batches `record_deliveries`; answers a 402 with a prepay offer when credit is full | The contract re-checks every item (signature, nonce, price, cap, authorisation, limit) and skips any that fails |
| `apps/services` | Tab's own paid services: transaction explainer, transaction and bridge watcher, ME ID check (testnet), authorisation reviewer | They only read the chain and answer calls |
| `apps/indexer` | Folds every Tab event into Postgres and serves a read API; serves a credit figure only when its TypeScript port of the limit matches the contract's own query at the same height | Read only |
| `apps/keeper` | Sends the permissionless calls that keep deadlines: `resolve_expired`, `mark_delinquent`, round `pay` and `close_round`, `refresh_limit`; pauses its delinquency marks after a chain halt | Each call is open to anyone and re-judged on chain |
| `apps/ai` | Drafts a round's split from a task-record CSV with Claude, then checks every line in code (integers, exact pool total, addresses, duplicates, each payee's ME ID); a one-paragraph summary for the sign sheet, shown only after the explainer's own check accepts it | Its output is a proposal the creator reviews; approvers sign the exact hash; the contract re-reads every payee |
| `apps/app` | The mobile-first web app and ME Pass mini program, with the explain-before-you-sign sheet before every signature | The person signs in their own wallet |
| `packages/sdk` | The MCP server, the `tab` CLI, the 402 client and the server plugin | The agent's key is capped and revocable, and it is never the owner's key |
| `packages/explain` | The deterministic explainer behind the sheet: every execute message of the contracts in plain words, with each recipient's ME ID | It renders; it signs nothing |

</details>

<p align="center">
  <img src="assets/readme/tree.png" alt="The repository, annotated: contracts (banded, the only code that holds or moves money), packages, apps, deploy with checksums and records, scripts, RUN_RECORDS.md, SECURITY.md and AGENTS.md." width="960">
</p>

## Built on Meta Earth

Every ME feature Tab touches has a job.

- **ME ID, read on chain.** The contracts send a Stargate query to `/metaearth.did.Query/Did` through `deps.querier.raw_query`, with the protobuf request `QueryDid { string address = 1; }` written by hand.
  `codespace: did, code: 111` means no ME ID, and any other error aborts the transaction instead of guessing.
  Tiers come from that live read: no ID, inactive or level 0 is tier 0 (refused); KYC level 1 is tier 1 (prepaid calls and payouts, no credit); level 2 and above is tier 2 (credit).
  It is never read in `settle`, `settle_batch`, `prepay`, revoking, freezing, disputes or any refund, so paying and getting money back always work.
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
| ME Pass JSBridge: `getUserInfo`, `sendAuthSign`, `openLink`, `closeMiniApp` | The `mepass` signer (`apps/app/src/signer/mepass.ts`), which checks the signed transaction (`packages/chain/src/tx/signed-parts.ts`) and broadcasts it |
| Meta Earth Wallet extension: `connect`, `requestTransaction` | The `mewallet` signer (`apps/app/src/signer/mewallet.ts`) |
| Keplr `experimentalSuggestChain` | The `keplr` signer (`apps/app/src/signer/keplr.ts`) |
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

### Give an agent a tab (MCP)

```bash
node packages/sdk/bin/tab.mjs agent new --owner-did <the owner's ME ID> --network testnet
node packages/sdk/bin/tab.mjs connect --client claude-code     # or claude-desktop, cursor, windsurf
node packages/sdk/bin/tab.mjs authorise tab.explain --max <base units> --expiry 30d
node packages/sdk/bin/tab.mjs doctor
node packages/sdk/bin/tab.mjs mcp                              # the MCP server
```

`agent new` writes the agent's own key to a mode 600 file and prints its address, public key and signed consent, which the owner pastes into the app's add-agent screen.
`authorise` lets one service bill the agent up to a maximum until an expiry (`--denom` picks the coin, `--dry-run` sends nothing, `--revoke <service>` ends it).
The four tools are `tab_discover`, `tab_status`, `tab_call` and `tab_settle`; [SKILL.md](SKILL.md) is the agent's guide to them, and [AGENTS.md](AGENTS.md) and [llms.txt](llms.txt) describe Tab for models.
The SDK runs from this checkout; pack it and `npx -y --package=./tabai-sdk-0.1.0.tgz tab mcp` runs the same server from the tarball.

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
The docs' [Getting started](https://tab-on-me-docs.vercel.app/getting-started#run-every-part) page gives the start command of every part (Postgres, indexer, services, gateway, keeper, AI service, app and docs) and the [port table](https://tab-on-me-docs.vercel.app/getting-started#ports): the app on 44000, the docs on 44002, the gateway on 44010, the indexer on 44020 and Postgres on 44050.

</details>

<details>
<summary><b>Deploy and run on testnet</b></summary>

```bash
cd deploy && pnpm install --ignore-workspace         # the deploy tooling is a standalone package
node deploy.mjs --network testnet --dry-run          # what would be stored, instantiated and changed
node deploy.mjs --network testnet                    # store, instantiate (instantiate2, fixed salts), list the Tab contracts, read back
node deploy.mjs --network testnet --services         # register, bond and curate the services in apps/services/services.json
node upgrade.mjs --network testnet --contract tab-registry --reason "<why>"   # new code through curation and the timelock
cd .. && node scripts/e2e-testnet.mjs                # the whole end-to-end run
node scripts/credit-growth-testnet.mjs               # on-time settlements raising the limit through the ramp
node scripts/services-testnet.mjs                    # one paid call per tool of Tab's services, then a settlement
```

Each script records every transaction in `deploy/records/` and never sends one twice.

</details>

## Judges' guide

The long form, with every screen and transaction to expect, is [docs/judges-guide.md](docs/judges-guide.md).

No ME ID of your own?
The submission folder holds two ready testnet judge wallets with verified test ME IDs and test MEC ([how to use them](docs/judges-guide.md#judge-wallets-sign-without-your-own-me-id)).

1. **Open the app** at https://tab-on-me-app.vercel.app/home with no wallet to look around a live testnet account; then connect a testnet wallet and open *Your ME ID*: your ME ID is read live from chain.
2. **Register and add an agent**: read the sheet before signing, then watch the transaction move from pending to included to final.
3. **Charges and settlement**: `/home` and `/charges` show the credit limit, headroom per coin, open tabs and every delivery in plain words; *Settle everything due* pays them in one `settle_batch`.
4. **Run the agent**: `node scripts/demo-agent.mjs` drives the MCP agent through discovery, calls on credit, a 402 with a prepay offer, and settlement.
5. **A payout round**: `/rounds/new` creates a round, the AI drafts a split, approvers approve its hash, and the contract pays only verified payees of the round's region.
6. **Inside ME Pass**: open Tab as a mini program (ask the team for experience access), then *Test this wallet* signs a mainnet `whoami` that reads your ME ID inside the transaction.

The judges' guide maps each criterion to its evidence in the repository and on chain ([Criteria and evidence](docs/judges-guide.md#criteria-and-evidence)): the contracts, tests, proofs and reproducible builds for Technical; the on-chain `Did` read, `multi_send`, feegrant, authz and the ME Pass mini program for Use of ME Network; post-paid metering, settle by anyone and community rounds for Product value; agent-signed claims, the recomputable credit limit, escrowed disputes and Merkle rounds for Innovation; and the explain sheet, tracking to final and the mobile-first screens for UX.

## Run records

[RUN_RECORDS.md](RUN_RECORDS.md) lists every contract and transaction Tab's tooling made, per network, with explorer links: 367 on testnet and 60 on mainnet, each re-checked on chain by `pnpm verify:chain`.
It is generated from `deploy/records/*.json` by `pnpm run-records`, and the app shows the same records at `/records`.
On testnet the records cover every deployment and upgrade, the whole end-to-end run (owners, agents, metered calls to a 402 and a prepay, `settle` and `settle_batch`, every dispute ending, a revoked agent, delinquency and its clearing, prepaid calls for a level-1 person, payout rounds in both modes and region refusals), credit growth from 0.1425 to 0.4125 MEC, Tab's paid services, delegated settlement, Keplr signing from an EVM-style address, the Bond exit and Tab Vault's run.
On mainnet they cover the probe, four ME Pass-signed `whoami` calls, the deploy batch, the owner's registration and agent, the three services, round 1 from creation to close, the `settle_batch`, the refunded dispute, the USDT Bond and settlement, the Bond exit request and the registry's timelock raised to 48 hours (`deploy/records/mainnet-launch.json`).

## Roadmap

Tab runs on mainnet as a beta: small limits, three services of its own and a team-run curation, so every part is watched with real money before it opens wider.

**Next**

- The public release of the ME Pass mini program, so anyone opens Tab from ME Pass.
- The first services run by other builders, listed and bonded like Tab's own.
- A community payout round every month, starting with one region's helpers.
- The developer kit as published packages, so a builder adds Tab with one install.

**Infrastructure**

- A public data API over tabs, rounds, Bonds and credit limits.
- Code verification for any contract on ME Network, with the same rebuild-and-compare Tab runs on its own.
- Payment links and subscriptions for shops and creators, settled in MEC or USDT.
- Bridge tracking with receipts, grown from `tab.watch`.

**Credit and the vault**

- A payment history other apps can read, tied to a person's ME ID.
- Tab Vault stays on testnet until it has depositors of its own, then opens on mainnet with small limits.

**Trust**

- An audit by an outside firm, after the internal one, before any limit is raised.
- A wider group approving services, with stewards from outside the team.

### The next contract version

These are known points of the beta, each with its fix planned.
Changing a contract on mainnet takes 35 days by design, longer than every exit, so nobody is caught by an upgrade; the contract changes below therefore ship together in one version.

| In the beta today | What changes |
|---|---|
| One verified person, Arham Khan of the team, owns all three mainnet services, so each can be run, tested and exited with real money while the beta lasts | Services pass to separate verified owners and outside builders, and credit growth counts three different owners, not three different services |
| The three stewards of the 2 of 3 curation multisig are the team's keys | Stewards from outside the team join, by a curation handover through the registry's timelock, which needs no upgrade |
| The protocol fee is paid to a team member's address, fixed when the contract was created | The fee goes to the curation multisig, and its address changes through the timelock instead of an upgrade |
| A refunded charge still counts toward the agent's cap; the app shows the owner how much and raises the cap by exactly that in one signature | A refund gives the cap back in the same transaction |
| When a person never pays, the service carries that tab: at most one person's limit, which starts at 0.05 MEC or 0.5 USDT, and that person's credit stops everywhere until they pay | Part of the protocol fee fills a cover pool, and the contract repays the service from it automatically; the person still owes the tab, and stays blocked until it is paid |

Until the cover pool ships, the team does its job by hand for the first outside services: a tab still unpaid after its settlement window is made good from the protocol fees collected, and from the team's own funds where those fall short, up to one person's starting limit (0.05 MEC or 0.5 USDT) per tab.

## Team

Built by **Emad Qureshi** and **Arham Khan**.
Follow Tab on X: [@TryTabAI](https://x.com/TryTabAI).

## Licence

MIT, see [LICENSE](LICENSE).
