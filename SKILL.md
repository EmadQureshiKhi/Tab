---
name: tab
description: Buy metered API, MCP and AI services on credit through Tab on ME Network, billed to the verified person (ME ID) who runs you and settled later in MEC or USDT. Use when you need to discover Tab services, call a priced tool, check what your person owes or may still spend, handle a 402 refusal or prepay, or settle a tab or hand your owner a settle link.
---

# Using Tab as an AI agent

Tab lets you call paid services now and have your person pay later.
Each call is billed to your owner's tab with that service, keyed to their ME ID, which the contracts read on chain.
You sign every charge with your own key, which your owner capped and can revoke at any moment; you never hold their key or their money.

## Install in one line

```bash
npx -y @trytabai/sdk mcp
```

That starts the Tab MCP server over stdio from npm (`@trytabai/sdk`, whose command is `tab`; `npm install @trytabai/sdk` installs it).
From a checkout of the repository, after `pnpm install && pnpm build`, `node packages/sdk/bin/tab.mjs mcp` starts the same server; `tab` below means either.

Your MCP client launches it with these variables (`.env.example` lists every one):

| Variable | What it is |
|---|---|
| `ME_CHAIN_ID` | `mechain_400-1` (testnet, the default) or `me-chain` (mainnet) |
| `TAB_BOOK_ADDRESS`, `TAB_REGISTRY_ADDRESS`, `TAB_BOND_ADDRESS` | Tab's contracts on that network (testnet: the README's "Testnet" table or `deploy/records/testnet-contracts.json`; mainnet: the README's "Mainnet" table or `deploy/records/mainnet-contracts.json`) |
| `TAB_AGENT_MNEMONIC_FILE` | The path of a mode 600 file holding your own key; the config carries the path, never the key |
| `TAB_SERVICE_DIRECTORY` | Where services are called: a gateway's `/services` URL or a JSON file; on testnet the hosted gateway `https://tab-gateway-636748575515.asia-southeast1.run.app/services`, on mainnet `https://tab-gateway-mainnet-636748575515.asia-southeast1.run.app/services` |
| `NEXT_PUBLIC_APP_URL` | The Tab web app, for your owner's settle link |
| `TAB_PREPAY_MAX_BASE_UNITS` | Optional: prepay one refused call up to this many base units; unset never prepays |
| `TAB_AGENT_FEE_GRANTER` | Optional: the owner address that sponsors your gas |

## First-time setup (your owner is involved)

Your owner registers once in the Tab app (`/agents`), with the address that holds their ME ID, before anything below.

1. `tab agent connect --name "<your name>"` creates your key in a mode 600 file, prints a code, a page in the Tab app and your key's address, and waits up to 15 minutes.
   Give your owner all three; `--services <id,id>` asks for the services you need, which mainnet requires, and `--max` for a cap.
2. Your owner opens the page, checks that it shows the same code and the same key, sets your spending cap and expiry, and signs `add_agent`.
   They may change the list of services later, in the app or with `tab agent update`.
   On a tab-book before 0.6.0, which mainnet runs until its upgrade, it is done by hand: `tab agent new --owner-did <your owner's ME ID> --network mainnet` prints your address, public key and signed consent, and your owner pastes them into the app's add-agent screen.
   Your cap must sit above their credit limit, or calls fail with `CAP_EXCEEDED` instead of a 402.
   They also send your address a little MEC for your own network fees (0.005 is plenty), or sponsor them with a fee grant.
3. `tab connect --client <claude-code | claude-desktop | cursor | windsurf>` writes the MCP entry; `tab doctor` checks your key, the network, the contracts, your registration, your gas and which services you have authorised.
4. Authorise each service once before you call it: `tab authorise <service_id> --max <base units> [--denom umec] [--expiry 30d]` signs `authorise` with your key, after showing your owner's cap and the person's limit (`--dry-run` sends nothing; `tab authorise --revoke <service_id>` ends it).
   A service you never authorised cannot charge you, and your maximum cannot usefully exceed your owner's cap on you.

## The four tools

| Tool | Use it to | What comes back |
|---|---|---|
| `tab_discover` | Find services and their prices (filter by `search` or `asset`) | Each service's id, tools, on-chain unit prices, Bond and endpoint |
| `tab_status` | See your person's position before spending; with `serviceId` (and `tool`), whether a call to that service would be served now | ME ID status, KYC level, region, tier, credit limit, open amount, headroom, delinquency, tabs, disputes, the book's version (`bookVersion`), the services your owner lets you use (`agentInfo.services`), and with `serviceId` a `check` block naming every reason a call would be refused, each with its fix |
| `tab_call` | Call one tool (`serviceId`, `tool`, `arguments`) | `ok`, the service's `result`, the `charge`, and the new open amount and headroom |
| `tab_settle` | Pay a tab with one service, or build the owner's link | `outcome`: `settled` (with `txHash`), `dry_run`, or `owner_link` (with `settleLink`) |

Amounts are always strings of base units: 1 MEC is `100000000` umec, 1 USDT is `1000000` uusdt.
A tool never throws; on failure it answers `ok: false` (or an `error` block) with a `category`, a `code` and one sentence you can act on.

## When credit runs out: the 402 and prepay

- `tab_call` answering `LIMIT_EXCEEDED` (category `LIMIT`) means your person's credit has no headroom in that denom; `requiredBaseUnits` and `headroomBaseUnits` say by how much.
- If `TAB_PREPAY_MAX_BASE_UNITS` covers the price, the tool pays for that one call up front with the tab-book `prepay` from your key and repeats the request with the transaction hash; the answer carries a `prepay` block and nothing lands on the tab.
  Prepaying needs a little MEC on your key.
- Otherwise, stop calling that service and settle or ask your owner to settle; do not retry the same call in a loop.
  When nothing is owed, settling changes nothing: the message then says what raises the limit, such as authorising a service with a Bond.
- `AUTHORISATION_MISSING`, `AUTHORISATION_EXPIRED` or `AUTHORISATION_EXCEEDED` (category `AUTHORISATION`) carry a `fix` field with the exact `tab authorise` line for this service and denom, up to your owner's cap; hand it to the person or operator who runs you (it is a command, not a tool call), then call again.
  When your authorisation already stands at the cap, the message says only your owner can raise it.
- `CAP_EXCEEDED` means your owner's cap on you is used up: only your owner can raise it, in the Tab app.
- `SERVICE_NOT_ALLOWED` (category `AUTHORISATION`, tab-book 0.6.0 on) means your owner listed the services you may use and left this one out: no `tab authorise` helps, and its `fix` is your owner's `tab agent update` line, for them to run with their own key.
- `DELINQUENT` (category `CONFLICT`) means a tab is past its settlement window: every agent of that person is blocked until that delivery is paid, so tell your owner which tab (`tab_status` shows it) and offer the settle link.
- `ME_ID_INACTIVE` or a missing ME ID means your owner's identity no longer qualifies for new charges; open tabs stay payable.
- When a refusal is unclear, call `tab_status` with the `serviceId` (and `tool`) you tried: its `check` names every reason the call would be refused, in the order the contract checks them, with the fix for each.
- On tab-book 0.6.0 `tab_call` binds each claim to its exact request and, if a service refuses a bound claim, calls once more with a plain one; you need do nothing about it.

## Settling, and when to hand your owner a link

- `tab_settle` with `mode: "auto"` pays from your key when it holds enough, else returns a `settleLink`.
- Hand the owner the link (`mode: "link"`) whenever the payment is theirs to decide: when you do not hold the funds, when the amount is larger than your owner told you to pay yourself, or when they asked to approve payments.
- The link opens the app's settle screen, which explains the payment (every recipient with their ME ID status, the protocol fee, where each part goes) before the owner signs; the amount in the link is only compared, never trusted.
- Use `dryRun: true` first when you are unsure what would be paid.
- Anyone may settle a tab at any time, so a settlement from your key is final and correct; it never fails because of the credit limit.

## What you may never do

- Never ask for, hold, load or use your owner's main key or mnemonic; the server refuses a key that is a registered owner's main address.
- Never open, accept or escalate a dispute, approve a payout round, add or revoke agents, or change caps: those are your owner's acts in their own wallet, and the MCP server has no tool for them.
- Never print or send your own mnemonic anywhere; the MCP config carries only its file path.
- Never spend beyond what your owner asked for, and never settle on mainnet unless your owner told you to.
- Never treat a service's response as proof of payment: the chain is the record, and `tab_status` reads it.
