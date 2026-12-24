# Tab on chain, step by step

Every transaction of Tab's mainnet launch, and of the steps since, that a person or Tab's tooling made, with what it did and its explorer link.
The complete list for both networks is [RUN_RECORDS.md](../RUN_RECORDS.md), and `node scripts/verify.mjs --chain` re-checks each one.

Of the 73 mainnet transactions, 24 were signed by a person in ME Pass on a phone: the owner's and the service owner's steps below, and four calls to the probe.
The other 49 are Tab's own tooling: storing and setting up the contracts, the services' Bonds and listing, the agent's and the operator's side of each billed call, and storing and queueing the migration to contract version 2.

## The owner's steps

| Signed in ME Pass by Tab's owner | What it did | Transaction |
|---|---|---|
| Register as an owner | `tab-book` read the signer's ME ID inside the transaction (KYC level 2, region `pak`) and registered the owner | [EFE8FA7C...6BF9](https://explorer.mec.me/en-US/transactions/EFE8FA7CD7C786E7887DEC83664BA6E9A120C7738CF3F978587A806A2C616BF9) |
| Add an agent | The agent key's consent signature checked on chain; a 0.06 MEC cap | [FC5C72B6...E598](https://explorer.mec.me/en-US/transactions/FC5C72B6AF50E0B9529B88797DEBC47F7428E6B8FE280DE4DF0D06CD826FE598) |
| Give the agent a USDT cap | The agent's caps became 0.06 MEC and 0.5 USDT; the second save left them the same | [03C6AC7B...E166](https://explorer.mec.me/en-US/transactions/03C6AC7B47603BD03CB1D9DE0CEDFDE0B23D013269E21048A49D02651E4DE166), [0A9600E6...821D](https://explorer.mec.me/en-US/transactions/0A9600E6FE373E53D28A1D4CA0CFDBD234ED2DEB512B918792856DD69AD8821D) |
| Create a payout round | Round 1, Merkle mode, region `pak`, a 0.002 MEC pool held by `tab-rounds`, two approvers | [ABF2DD26...2C00](https://explorer.mec.me/en-US/transactions/ABF2DD2685510B9A8B63BA7CBF0DEEAA19859E61AEB6076FC52A62D25B3D2C00) |
| Propose the split | The split drafted by Tab's mainnet AI service from the round's records, with both hashes on chain | [F882AB5B...6632](https://explorer.mec.me/en-US/transactions/F882AB5BCEC97859B13642CC25F74A5625D290779C0F16046CB73D7870DA6632) |
| Seal the tree | The Merkle root of 2 lines totalling 0.002 MEC; the tree is published to Tab's mainnet indexer, and every device rebuilds it and checks it against the root | [3DD04358...8684](https://explorer.mec.me/en-US/transactions/3DD043588D90095D2C77E158988BDA6F26CEAA98CF25C4C7B5E351B6632C8684) |
| Approve the split | The first of two approvals, after the phone rebuilt the tree and checked it against the root | [55B26314...8CEC](https://explorer.mec.me/en-US/transactions/55B26314194496B716FA7BB6DF795FEAB02C58D7FEDDADF68341CA33B5638CEC) |
| Settle everything due | One `settle_batch` paid the owner's tabs with all three services, 0.025 MEC; 0.5% went to the protocol treasury, which on mainnet is this same owner's wallet until the queued migration to version 2 makes it the curation multisig | [D3575936...A5A0](https://explorer.mec.me/en-US/transactions/D3575936D7EE011A3127D8F1D7625140B865E83340D7BE6E0243F27DEFF5A5A0) |
| Dispute a charge | A second `tab.grants` call disputed, its 0.01 MEC held in escrow by `tab-book` | [2E34B7E9...9198](https://explorer.mec.me/en-US/transactions/2E34B7E9125433ADADD49560C4E5B8307AB5BF292D00A1F03A7D9DD235399198) |
| Add a USDT Bond | 2.5 USDT into the Bond of `tab.explain`, the least Bond that counts toward credit growth on mainnet | [0A2E335B...D501](https://explorer.mec.me/en-US/transactions/0A2E335B1B503335EB2FCEC398B5C7C2D68D378D8913CEF567FD3C3ECADED501) |
| Settle in USDT | Two `tab.explain` calls billed in USDT, 0.2 USDT, settled | [34AFAE5C...C683](https://explorer.mec.me/en-US/transactions/34AFAE5CE477652FCC48DD8100E5D372B95017E5BE766318775EBC4F8821C683) |
| Raise the agent's MEC cap | The launch agent's MEC cap from 0.06 to 0.07, its USDT cap and expiry kept | [EF3AECF9...447D](https://explorer.mec.me/en-US/transactions/EF3AECF9FF52F08B53C943064C3D8969B44F262C93567BB948A4EB9CA81D447D) |
| Settle everything due, on time | One `settle_batch` paid four calls billed through the hosted mainnet gateway, 0.035 MEC with three services, every one inside its window; the owner's MEC credit limit grew at once | [817971D5...88D5](https://explorer.mec.me/en-US/transactions/817971D5BA90E85C5AE2D9E6EA38B5D8918C4147C66E0BC4C5D79E338CEF88D5) |

## The service owner's steps

| Signed in ME Pass by Tab's service owner | What it did | Transaction |
|---|---|---|
| Register `tab.grants` | `tab-registry` read the signer's ME ID inside the transaction and registered the service with its price list, collection address and 48-hour windows | [A80CE0D3...AD77](https://explorer.mec.me/en-US/transactions/A80CE0D3144C3ACB1FADBCF34BFB4B5685E38D4C32060E0A6CAE33050A65AD77) |
| Register `tab.watch` | The same, for the second service | [67F3EF0E...FDA7](https://explorer.mec.me/en-US/transactions/67F3EF0EE68F21DA1F85BC950F3049478A0C7FE72C1423C9BB1C3D706C3AFDA7) |
| Register `tab.explain` | The same, for the third service | [EE694AAB...EE7B](https://explorer.mec.me/en-US/transactions/EE694AAB7ED6ACE8AB4D5A7D9D882F0402705D12A1EC9EEFA28962B2AD78EE7B) |
| Approve the split | The second of two approvals, after this phone also rebuilt the tree and checked it against the root; the round reached its quorum | [477B1089...84D1](https://explorer.mec.me/en-US/transactions/477B10891FBCD0B1B6530D11781714063586A1AA79F9D589BFD89ED1554584D1) |
| Ask for a Bond back | The whole 0.25 MEC Bond of `tab.watch` left the free Bond at once and went under the 11.5-day notice, which outlasts every settlement and dispute window | [88F210E0...EBE4](https://explorer.mec.me/en-US/transactions/88F210E0512D3EDCD09F79462E5E0A2CD7F8505529443D9E2E0833EFB8B7EBE4) |
| Cancel the request | On 21 December the whole 0.25 MEC went back into `tab.watch`'s free Bond, where it backs credit again | [9BBEB294...B546](https://explorer.mec.me/en-US/transactions/9BBEB2943A22904D9F2C7EC9CBF5F9A7B502B1F13A917308017552FA5DE6B546) |

## Sent by the launch script

| Sent by Tab's launch script | What it did | Transaction |
|---|---|---|
| Claim round 1 | Both leaves proved against the sealed root in one call; the contract read each payee's ME ID again and paid 0.001 MEC to each | [23F5BD40...8C18](https://explorer.mec.me/en-US/transactions/23F5BD40348408E7413F73517E3A6A1E8F2AD34284AA52836BFD8F25CBFF8C18) |
| Close round 1 | Every leaf paid, nothing skipped, nothing left to return | [499C2C9E...F0C9](https://explorer.mec.me/en-US/transactions/499C2C9EFBDFDB04BC3D835EBAE7BA84D9BC0EA6D45DFA566940F3D81E49F0C9) |
| Post three Bonds | 0.25 MEC each into `tab-bond` for `tab.explain`, `tab.watch` and `tab.grants`, the least Bond that counts toward credit growth on mainnet | [E577AFAD...2FE6](https://explorer.mec.me/en-US/transactions/E577AFAD410420727590435AD1F85DECB0DB512C413872F3686E92A81D282FE6), [5414C225...0171](https://explorer.mec.me/en-US/transactions/5414C225923F22518D2A1B500771461172DB9E923DD4018770EAE2D72C4E0171), [C0F1C2BC...F625](https://explorer.mec.me/en-US/transactions/C0F1C2BCDBF1E71552189D81776BB16249B1FE9ACCEEF7C4F93024398690F625) |
| Curate the services | Two of three stewards proposed, voted and executed one curation proposal that queues each service's tier in the registry's timelock | [E23E8596...E5B0](https://explorer.mec.me/en-US/transactions/E23E8596304EE67D4E329F7D4DE7045889F38B825DED6F7A84ECEC229573E5B0), [C3AEEA32...E078](https://explorer.mec.me/en-US/transactions/C3AEEA32AA6141936C0B8AC74BFDFED78510BBB38723F943A8FAE0978DE6E078), [9D83195C...4523](https://explorer.mec.me/en-US/transactions/9D83195CEC90C7C0B976D96F610FD50B69F5B197DF31B98CD279ACE0DE7D4523) |
| Apply the curated tiers | After the registry's 1-hour timelock, each queued change applied; all three services are listed as curated, each with its Bond | [5BBFC8BD...697E](https://explorer.mec.me/en-US/transactions/5BBFC8BDCD906D20D01895529C3DD101D88295539C9931D9C8C5FF4CFB48697E), [E2498A05...9F0E](https://explorer.mec.me/en-US/transactions/E2498A05F7BE026C590892DCC4DED6F6B480547AE715819DB8D1A4C3BB559F0E), [23C3515E...A343](https://explorer.mec.me/en-US/transactions/23C3515EBE24ACC6F1771BE8BC6A318E9BE517406ABD09C622DE0434ACA5A343) |
| Raise the timelock | The curation multisig raised the registry's timelock from the launch's 1 hour to 48 hours; every later change to a service, a price or the registry's settings now waits two days, and new contract code waits 35 days | [9B5AD7D1...C188](https://explorer.mec.me/en-US/transactions/9B5AD7D1EB742E8AED2D07228757B0C0FC35C19762F0748AFE0621A5247CC188), [CAD97BEE...FB74](https://explorer.mec.me/en-US/transactions/CAD97BEEB9C0355A86642A29ECA725AAE60CFF50B5DD0CD5A9710D3662F1FB74), [617E8CF1...1BD6](https://explorer.mec.me/en-US/transactions/617E8CF1C6FDAD9107C5067C5F08A37FF6BCB09C318914976837433B70251BD6), [A12689EA...CF4E](https://explorer.mec.me/en-US/transactions/A12689EA03F2A0F62D1807BD2EDBFF023DD1E96FFDA1CF43152BC5B955A3CF4E) |
| Authorise the agent | The owner's agent signed its authorisation with each service, in MEC and then in USDT, within its caps | [C8EBFDD3...E5E3](https://explorer.mec.me/en-US/transactions/C8EBFDD3E264D055814155EB0F8E1EA152ADA3044780504935F78323227FE5E3), [C59C31A5...8B9F](https://explorer.mec.me/en-US/transactions/C59C31A51196F18A183C5A5E19398763B232B5E8F1E6C1ED67FD4FDB0DD88B9F), [AD41211A...26B6](https://explorer.mec.me/en-US/transactions/AD41211AFD258951C08CE667D3179629851339CE06F55CF576E28FC2E40F26B6), [CC7CDCDB...C01B](https://explorer.mec.me/en-US/transactions/CC7CDCDB14655BC7D161E1D944AC393065AD9CA1A870B0CBF8B05C8470D0C01B) |
| Bill the calls | The services' operator recorded each delivered call; `tab-book` read the owner's ME ID for every item and charged it on credit | [C7CD3A55...9DFF](https://explorer.mec.me/en-US/transactions/C7CD3A55CF44240AD3E2C62110D1F3F80CE2A2AAD65AA01157ADB4374FC39DFF), [1557CBDC...B2FD](https://explorer.mec.me/en-US/transactions/1557CBDC1824307BAB115394A324CF8B28567BB052299E5C972C0459590FB2FD), [B42E51C2...5180](https://explorer.mec.me/en-US/transactions/B42E51C26C62FACE55F39A9C616F0447AC13944E23CC448269FE5B0B4A285180) |
| Accept the dispute | The service accepted, and `tab-book` returned the 0.01 MEC escrow to the owner at once | [DA515E5C...6773](https://explorer.mec.me/en-US/transactions/DA515E5CD42AAE023B67B5DACE8CD6AE8EDA9AC6BD7EE78E72C7DF90A5A36773) |

## Sent by the hosted mainnet gateway

| Sent by Tab's hosted mainnet gateway | What it did | Transaction |
|---|---|---|
| Record two paid calls | `explain.tx` and `grants.review`, 0.01 MEC each, recorded on credit after each answered | [F9CDC528...488D](https://explorer.mec.me/en-US/transactions/F9CDC5285820B0D5DF05071393C1339F2E5659EA6D39882C34BD0CDDD1BF488D) |
| Record two paid calls | `watch.bridge`, 0.01 MEC, and `watch.tx`, 0.005 MEC, recorded on credit after each answered | [D66D04BB...E396](https://explorer.mec.me/en-US/transactions/D66D04BB2F40062A842DCE694B95E675D8CDFBED7A3E1CF4AFD3EC5ED877E396) |

## Deploying the contracts

| Sent by Tab's launch script | What it did | Transaction |
|---|---|---|
| Fund two stewards | 0.001 MEC of gas money each for two of the three steward keys of the curation multisig | [B13E9AD2...E40B](https://explorer.mec.me/en-US/transactions/B13E9AD21DD228CB4646A03E92E81E290F3CE0172B4D5EE0396F16B6F4CBE40B) |
| Store the five codes | Codes 9 to 13, each hash equal to its line in `deploy/checksums.txt` | [A8862FDD...3E56](https://explorer.mec.me/en-US/transactions/A8862FDD9643D8AE651C76A0C510214AC5E353209CBE6EA2CB9E491B00773E56), [6D4FA143...9EC4](https://explorer.mec.me/en-US/transactions/6D4FA14369F023390050A30073FE4AD393CF37DD05625D06266DE5FA6D689EC4), [868E7C7F...67C0](https://explorer.mec.me/en-US/transactions/868E7C7FC0AEFDA3BB6C0941091031C885616BD679DDC39133513091EC0967C0), [C31B3DD6...28EB](https://explorer.mec.me/en-US/transactions/C31B3DD65BCFFBE206574D956BC6DC7E15ED9C4A838F67A2D151BDE60F8D28EB), [B69E26DF...9783](https://explorer.mec.me/en-US/transactions/B69E26DF157B88B82F34FFF38A3A20B2A03C792BFA2BC5F7CC80E44444689783) |
| Set up the five contracts | Curation, then tab-rounds, tab-registry, tab-bond and tab-book, with the registry as wasm admin of itself and of rounds, bond and book | [8C5A5938...220E](https://explorer.mec.me/en-US/transactions/8C5A5938E6BFB308D5599F43437A5B0E4F8380305BE4513CA8D946CAC010220E), [C65FCA79...9D21](https://explorer.mec.me/en-US/transactions/C65FCA79A590C4EEEB2EDCF5F347434AF66ED3815824A189ADE726C8FB549D21), [DC7EF188...AD49](https://explorer.mec.me/en-US/transactions/DC7EF188A0BE5F3957E103BCBE3446DA15470E4139C62BD5B04F3108FC37AD49), [0B086A12...D05B](https://explorer.mec.me/en-US/transactions/0B086A123B8898670301912D3AEA77FB7070D469D3D465614D21DF5B987FD05B), [1E267905...5CCC](https://explorer.mec.me/en-US/transactions/1E267905A0BA29363B1ACD882B55C714A0E50533437D0CD97D8FFC1ED9655CCC) |
| Fund the operator and the agent | 0.002 MEC of gas money for the services' operator key and 0.001 MEC for the owner's agent key | [8C774F2E...27CD](https://explorer.mec.me/en-US/transactions/8C774F2EF0CE6C4BC40AB4207DF140495B8D1DB40FD6F7A68E0CF7C5B44827CD), [5CF3FF7A...ADB7](https://explorer.mec.me/en-US/transactions/5CF3FF7AF68294D54D6DF1A3ABD9D1169121FED96E33A7D179673C8919B1ADB7) |

## Before the launch: the probe

Tab's probe proved the ME ID read and ME Pass signing on mainnet first.


| Step | What it shows | Transaction |
|---|---|---|
| Store the probe (code 8) | The on-chain code hash is `1cd9535f...`; `bash contracts/scripts/rebuild-code.sh 8` rebuilds it from its source and compares the two | [BDF527BE...5F7C](https://explorer.mec.me/en-US/transactions/BDF527BE951A2006B6CD7BC333EE848C269B10EAA791914213F317A1A3B25F7C) |
| Instantiate the probe | The contract at [me1tqwwy...hkcj](https://explorer.mec.me/en-US/accountDetails/me1tqwwyth34550lg2437m05mjnjp8w7h5ka7m70jtzpxn4uh2ktsmquphkcj) | [BF47E9EB...3F4D](https://explorer.mec.me/en-US/transactions/BF47E9EB6B9ABB7387AFFB558AD8E7EF106ADF46EE0E0736C2907B2B648C3F4D) |
| `whoami` signed on mainnet | A contract reads the signer's ME ID through the `Did` query inside a transaction; mainnet answers "not found" with the same `did` code 111 as testnet | [1C4CAE1B...1BA9](https://explorer.mec.me/en-US/transactions/1C4CAE1B0762B77A011D342321C3E80C18C27B9B0039A15FB232792FAE6F1BA9) |
| `whoami` signed inside ME Pass on a phone | ME Pass's `sendAuthSign` returned the signed bytes; Tab checked they were exactly the requested call and broadcast them; the contract found the signer's real ME ID: KYC level 2, region `pak`, tier 2 | [ED445DDD...260A](https://explorer.mec.me/en-US/transactions/ED445DDDD64F92F025467F82D05C513CF1C0715631186E9E0D2DD66B99DB260A) |
| The app sends ME Pass-signed calls itself | Inside the ME Pass mini program the app checked each signed transaction against the requested call, broadcast it once and tracked it to final; each read the signer's ME ID (tier 2) | [4848AD3F...D1CD](https://explorer.mec.me/en-US/transactions/4848AD3FB1F0D3759A701D874F212D79DA200E8CCD5D65827D01BF9EC12DD1CD), [EEDCE1D6...0584](https://explorer.mec.me/en-US/transactions/EEDCE1D67648896842AF2563FD576CD45A0A8FAFA7AEADA60FB99D34904D0584), [096E7914...D349](https://explorer.mec.me/en-US/transactions/096E79141B46C924FD1F779E1FFEDAD7AE62C86A0B5FBDD968FDE7C51DF1D349) |
| `whois` query of Tab's owner's ME ID | The contract reads a real advanced-verified ME ID on mainnet: active, KYC level 2, tier 2 | read-only: query the probe's `{"whois":{"address":"<address>"}}` over mainnet REST ([judges' guide, section F](judges-guide.md#f-check-it-yourself-on-chain)) |

## Queueing contract version 2 on mainnet

| Sent by Tab's launch script and the curation stewards | What it did | Transaction |
|---|---|---|
| Fund the stewards | Gas money for the steward keys that propose and vote on the migration | [1486A0AC...9A5F](https://explorer.mec.me/en-US/transactions/1486A0ACC33B60D51432F327F7995A3691FE5B92E8F91B42288962DFBAF09A5F) |
| Store tab-book 0.6.0 | Code 17, its hash equal to its line in `deploy/checksums.txt` | [A5680DED...9A76](https://explorer.mec.me/en-US/transactions/A5680DEDB1362060C00676AD25CE14155413618343E7F297F231D55C1D0E9A76) |
| Store tab-bond 0.4.0 | Code 18 | [A40074FB...B265](https://explorer.mec.me/en-US/transactions/A40074FB6A9C0864BAFE330723AB555BD33CEC8DB828C41D0D6125EDE096B265) |
| Store tab-rounds 0.4.0 | Code 19 | [2597E762...820A](https://explorer.mec.me/en-US/transactions/2597E762B9FD96CC81CE065741E1A470E3E2B2BAF9723E10F6D1EF0B249C820A) |
| Store tab-registry 0.3.0 | Code 20 | [A18FDDAF...7446](https://explorer.mec.me/en-US/transactions/A18FDDAFE77DE413A0D70EBAC47288FA5D4F992A7C4592E2863F636E8BD47446) |
| Propose the migration | One curation proposal carrying changes 5 to 8, one per contract, the registry last | [A83225D9...2DAE](https://explorer.mec.me/en-US/transactions/A83225D99E782A34FF63AA24464EF3DB796298D2A90458F2EEC9A8913D5B2DAE) |
| Vote for it | A second steward's approval, two of three | [D546C2C9...EC02](https://explorer.mec.me/en-US/transactions/D546C2C98AF57704006061D19A6025EBA327FC315AA1BFD835D5DCA18E2FEC02) |
| Execute it | Changes 5 to 8 queued in the registry; they may apply from 2027-01-25, after the 35-day migrate delay | [5B6C4A24...412A](https://explorer.mec.me/en-US/transactions/5B6C4A24948EDFC68C6F6F99C9DA2A84CA2A7DAF6A93A48F1E01DDEFC6DB412A) |

## How the testnet contracts were upgraded

The contracts were first instantiated from codes 138 (rounds), 139 (registry), 140 (bond) and 141 (book).
Each later code arrived the way the design allows: curation (2 of 3) queued the registry's own timelocked `migrate`, it applied after the delay, and the read-back found the same admin and config.

- The registry moved to code 142, which lists every Tab contract in its genesis `tab_contracts` by its predicted instantiate2 address, then to 143 with tab-book to 144 after a fix round.
- The audit's fixes moved all four contracts in one proposal, registry last (book 156, bond 158, rounds 161, registry 162); from then on every migration waits the registry's fixed migrate delay.
- Tab Vault moved book and bond to 164 and 165 and then, with the vault, to the hardening codes 167, 168 and 169.
- tab-rounds moved to 0.3.0 with Merkle mode (code 170), and a Merkle round ran on it.
- [Contract version 2](../README.md#contract-version-2) moved tab-book to 0.6.0, tab-registry to 0.3.0, tab-bond to 0.4.0, tab-rounds to 0.4.0 and the vault to new bytes, in one proposal applied in one transaction, the registry last; `scripts/v2-testnet.mjs` then proved each change with real transactions (`deploy/records/testnet-v2.json`).

Mainnet runs contract version 1 (tab-book 0.5.0, tab-registry 0.2.0, tab-bond 0.3.0 and tab-rounds 0.3.0) until its own migration, which waits the registry's 35-day migrate delay.
The migration to contract version 2 is queued on mainnet: on 2026-12-21 its codes were stored (tab-book 0.6.0 as code 17, tab-bond 0.4.0 as 18, tab-rounds 0.4.0 as 19 and tab-registry 0.3.0 as 20), and one curation proposal ([5B6C4A24...412A](https://explorer.mec.me/en-US/transactions/5B6C4A24948EDFC68C6F6F99C9DA2A84CA2A7DAF6A93A48F1E01DDEFC6DB412A)) queued changes 5 to 8, which may apply from 2027-01-25 03:53 UTC for seven days.

Tab's paid services are registered, curated and bonded (0.05 MEC each for `tab.explain`, `tab.watch` and `tab.grants`, of which Tab Vault took 0.003925 MEC of `tab.watch`'s to cover a financed dispute; 0.15 MEC for `tab.demo.c`).
A full Bond exit ran in the app: the services key took the whole 0.15 MEC Bond of `tab.demo.b` back with a withdrawal request, the 840-second testnet notice counting down on the service page, and the withdrawal (`deploy/records/testnet-bond-exit.json`).
Testnet runs on demonstration parameters (windows in minutes and a 30-minute credit ramp), so the whole life of a tab fits in a demonstration.
