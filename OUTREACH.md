# Outreach

Tab is live on ME Network mainnet, and the next step is people outside the team using it with real money.
This page says who has tried Tab so far, who we are reaching next, what we offer them, and how every result can be checked on chain.

## Where we are

Emad and Arham test every release on testnet and mainnet.
Beyond us, seven testers from a community of blockchain testers have used Tab so far, most of them on testnet and one on mainnet with real funds.
Their replies have been positive, they found use cases we had not planned for, and their reports changed the product.
Changes that came out of testing include:

- Inside ME Pass, the header no longer sits under the phone's status bar, and Tab's menu and Exit sit next to ME Pass's own buttons.
- Grey example numbers in forms were read as real values (an agent's spending cap), so every placeholder is now words.
- Connect is easier to find, the network switch sits in the footer, and short notices say what is happening while a transaction confirms.
- A visitor without a wallet can now look around a live account and try paying a bill.
- ME Pass signs on mainnet only, so on testnet it used to show a misleading Register step; it now shows the person's mainnet ME ID and a switch to mainnet.
- Every wallet button used to show Connecting while only one wallet was connecting; now only that one does.

Some of the fixes were deeper in the code:

- ME Pass returns the signed transaction instead of a transaction hash, and can answer the same request up to three times. Tab now checks that the signed bytes are exactly the call it asked for, then broadcasts them once.
- Keplr reports newer, EVM-style ME accounts as standard keys, so Tab now signs with the key type the account really uses.
- Payouts claimed from a large round did not show on a member's Receipts page. Receipts now read them from the indexer, with a fallback to the chain.

Nobody else has been contacted yet.
That changes today.

## What we are starting today

Outreach starts on X ([@TryTabAI](https://x.com/TryTabAI)) and Telegram, with the people already on Meta Earth and ME Network, before we move to other communities and regions.

- **Testers.** We ask people to use Tab on testnet and then on mainnet, the way a real owner would, and to send a short report of what worked and what did not.
- **Rewards.** Testers are paid for useful reports from funds we have set aside, through Tab's own community rounds, so every reward is itself an on-chain payment anyone can check.
- **Citations.** Once a tester agrees, we cite their report in this repository with what it changed.
- **Builders.** We give builders with an API, a bot or a data feed a reason to try billing on Tab: we fund their first Bond and our agent calls their service on credit. The npm package [`@trytabai/sdk`](https://www.npmjs.com/package/@trytabai/sdk), its MCP server and CLI, and the source-available code are there to start from.

Bringing in the first users costs us money at the start, and we expect that.
Real people using Tab, and telling us where it falls short, is worth more to us right now than what it costs.

## Who we are reaching

| Group | What we offer | What it proves |
|---|---|---|
| ME Network communities, one region at a time | A thank-you round for their most active helpers: the organiser sends the list, Tab's AI drafts the split, the organisers approve it on their phones, and the contract pays each verified ME ID directly | Real people paid on mainnet, each one a verified human |
| Builders with an API, a bot or a data feed | Help registering their service, their first Bond paid by us, and calls from our agent on credit, settled in MEC | The first services on Tab that the team does not own |
| People who already use ME Pass | Open Tab in ME Pass, register, add an agent with a small cap and settle one tab | The first owners outside the team |
| Testers | Paid tasks on testnet and mainnet, rewarded through a round | Reports from real use, cited with permission |
| The Meta Earth team | Run one reward that is paid by hand today as an on-chain round, as a pilot | That Tab fits how the network already works |

## How one community round runs

1. The organiser shares the list: an ME Pass address for each person, what they did, and their region.
2. We agree the pool and who approves it. The organiser is always one of the approvers.
3. Tab drafts the split with a reason for every line and flags anyone without an ME ID, and the approvers check it and sign on their phones.
4. The contract reads each person's ME ID again as it pays, and skips anyone who is no longer eligible, with the reason on chain.
5. We share the transaction, and the round is added to the run records.

## Budget

We pay for the first rounds and the first Bonds ourselves, in real MEC and USDT.

| Item | Amount |
|---|---|
| Community and tester rounds | Set per round, and published with its transaction |
| First Bond for each outside service | 0.25 MEC each, returned after the notice period if they leave |
| Agent calls to outside services | Small amounts per call, settled on time like any other tab |

## Our rules

- Every user is a real person with their own ME ID. We never count our own wallets as users.
- Nobody sends us money, a recovery phrase or a private key. Taking part costs nothing.
- Every payment is on chain and linked, so anyone can check it.
- We ask before we name a person or a community anywhere, and we cite a report only with its author's permission.

## Next steps

| Step | Status |
|---|---|
| Testing by the team and a first group of testers | Done |
| Outreach on X and Telegram, starting with Meta Earth and ME Network | Starting 21 December 2026 |
| First tester round with rewards | Planned |
| First outside owner on mainnet, beyond the testers | Planned |
| First outside service with a Bond | Planned |
| First community round | Planned |

## What we measure

- Owners with a verified ME ID who are not on the team.
- Services registered by other people, and the calls they were paid for.
- People paid through rounds, by region.
- Tabs settled on time.
- Tester reports, and what each one changed.
