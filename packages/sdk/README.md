# @trytabai/sdk

Post-paid billing for AI agents on ME Network, as an MCP server, a CLI and a TypeScript library.

An agent calls a priced tool and gets the result first.
The charge lands on its person's tab, keyed to that person's verified ME ID, and the tab is settled later in MEC or USDT.
It runs on ME Network testnet and mainnet.

[Website](https://tab-on-me-app.vercel.app) · [Docs](https://tab-on-me-docs.vercel.app) · [Source](https://github.com/EmadQureshiKhi/Tab) · [X: @TryTabAI](https://x.com/TryTabAI)

## Install

```bash
npm install @trytabai/sdk
```

It needs Node 22.11 or later.
The package's command is `tab`: `npx -y @trytabai/sdk mcp` runs the MCP server without installing anything, and `npm install -g @trytabai/sdk` puts `tab` on your path.

## The MCP server for an agent

One line runs it over stdio:

```bash
npx -y @trytabai/sdk mcp
```

`tab mcp --http` serves the same four tools over streamable HTTP on 127.0.0.1:44014, for testing; with an agent key configured it refuses any non-loopback address.

The tools read the chain directly: `tab_discover` reads tab-registry and tab-bond, `tab_status` reads tab-book and the owner's ME ID (status, KYC level, region, tier, disputes, delinquency, the book's version as `bookVersion`, the agent's services list as `agentInfo.services`, and with `serviceId` a `check` of whether a call would be served), `tab_call` signs each claim with the agent's key at the registry price, and `tab_settle` pays from the agent's key when it holds enough, or returns a link to the owner's settle screen in the web app.
On tab-book 0.6.0, `tab_call` binds each claim to its request, calls once more with a plain claim when a service refuses the bound one, and answers `SERVICE_NOT_ALLOWED` with the owner's `tab agent update` line when the owner's services list leaves the service out.
There is no fifth tool: an agent cannot dispute, approve a round, or act with the owner's key, and a key that is a registered owner's main address is refused.

Setup for one agent, with the `tab` of a global install, so the path `tab connect` writes into the client's config stays where it is (`npx` keeps its copy in a cache that can be cleared):

```bash
tab agent new --owner-did <the owner's ME ID> --network testnet   # key in a mode 600 file; prints address, public key, consent
tab connect --client claude-code   # writes the mcpServers entry; the key appears only as its file's path
tab authorise tab.explain --max <base units> --expiry 30d   # lets one service bill the agent up to a maximum
tab doctor                         # checks the key, the network, the contracts and the agent's registration
```

The owner adds the agent by pasting what `tab agent new` prints into the Agents page of the [Tab app](https://tab-on-me-app.vercel.app/agents), with the caps and expiry they choose; the app explains what they sign before they sign it ([consent and claims](https://tab-on-me-docs.vercel.app/agents/consent)).
Every command is in the [CLI reference](https://tab-on-me-docs.vercel.app/agents/cli).

## What the package exports

Everything is exported from the package root, and the ME Network chain layer ships inside the package.

- ME Network: `createMeClaimSigner` and `createMeClaimVerifier`, `createMeTabBookClient`, `createMeStrategy`, `createMePrepayPayer` and `createMePrepayVerifier`, plus the key loaders and clients a `tab.config` needs; the signer binds a claim to its request only when the book's cw2 version takes it (tab-book 0.6.0 on), read and cached by `createBookVersionReader`.
- HTTP: the `Tab-*` header contract (the only parser and formatter for it), the post-paid 402 client `createTab402Client`, and the claim-signer seam.
- Server: `tabPostPaid`, which meters a delivery after the response exists and never withholds it, with Hono, Express and Next.js adapters over the `TabBookClient` seam.
- Proxy: `createTabProxy`, which forwards a request upstream under the metering plugin and runs hooks around it.
- x402: the offer a credit refusal can carry and the prepay proof that pays it, with the `PrepayPayer` and `PrepayVerifier` seams.
- Payments: the `PaymentStrategy` seam, the strategy registry, the `tab.config` loader and the auto-settle policy.
- MCP: `createTabToolset` and the four tools `tab_discover`, `tab_status`, `tab_call` and `tab_settle`, which never throw and answer `{ ok: false, error: { category, code, message } }` on failure.
- CLI: `runCli`, behind the `tab` executable with `mcp`, `agent new`, `agent update`, `connect`, `authorise`, `doctor`, `status`, `settle`, `cover`, `delegate` and `key`.

## The wire format

| Header | Direction | Value |
| --- | --- | --- |
| `Tab-Charge-Amount` | response | base units of the denom |
| `Tab-Charge-Asset` | response | `<chainId>:<denom>`, for example `mechain_400-1:umec` |
| `Tab-Charge-Service` | response | the service id |
| `Tab-Charge-Tool` | response | the tool name |
| `Tab-Open-Tab` | response | the open amount after this call |
| `Tab-Headroom` | response | credit headroom left in the denom |
| `Tab-Agent` | request | the agent's `me1...` address |
| `Tab-Claim-Issued-At`, `Tab-Claim-Nonce`, `Tab-Claim-Signature`, `Tab-Claim-Delegate` | request | the agent's signed metering claim |
| `Tab-Claim-Request-Hash` | request | optional, tab-book 0.6.0 on: the hash of the request the claim is bound to, 64 lowercase hex digits |

`Tab-Claim-Issued-At` is Unix seconds, `Tab-Claim-Nonce` a decimal that strictly rises per agent and service, and `Tab-Claim-Signature` and `Tab-Claim-Delegate` are base64 of the 64-byte signature and the delegate's 33-byte key, the encodings `record_deliveries` takes.
`Tab-Claim-Request-Hash` is SHA-256 over `tab-on-me/request/v1`, the method, the path with its query and the body, and its claim is signed over the twelve lines of `tab-on-me/claim/v2` ([`contracts/INTERFACES.md`](https://github.com/EmadQureshiKhi/Tab/blob/main/contracts/INTERFACES.md), Claims bound to the request); a claim without it keeps the version 1 bytes, which every book takes.
The six response headers are one block: all or none.
A `402` means the person's credit has no headroom for the call, and it may carry a `PAYMENT-REQUIRED` offer to prepay that one call.

## Configuration

The environment carries everything; every name is in the repository's [`.env.example`](https://github.com/EmadQureshiKhi/Tab/blob/main/.env.example), and Tab's contract addresses on each network are on the docs' [contracts page](https://tab-on-me-docs.vercel.app/contracts#testnet-deployment):

- `ME_CHAIN_ID`, `ME_RPC_URL`, `ME_REST_URL`: the network and its endpoints.
- `TAB_BOOK_ADDRESS`, `TAB_REGISTRY_ADDRESS`, `TAB_BOND_ADDRESS`: Tab's contracts.
- `TAB_AGENT_MNEMONIC_FILE` (mode 600; or `TAB_AGENT_MNEMONIC`, `TAB_AGENT_PRIVATE_KEY`): the agent's own key, loaded only when needed: to sign, to derive the agent's address when `TAB_AGENT_ADDRESS` is unset, and by `tab doctor` to check it.
- `TAB_AGENT_FEE_GRANTER`: the owner who sponsors the agent's gas, if any.
- `TAB_SERVICE_DIRECTORY`: where services are called, a JSON file or a gateway's `/services` URL, such as Tab's hosted testnet gateway at `https://tab-gateway-636748575515.asia-southeast1.run.app/services`; the chain records no URL.
- `TAB_PREPAY_MAX_BASE_UNITS`: prepay one call on a 402 up to this much; unset never prepays.
- `NEXT_PUBLIC_APP_URL`: the web app, for the owner's settle link.
- `TAB_AUTO_SETTLE_AT`, `TAB_OWNER_DID`, `TAB_AGENT_ADDRESS`: optional.
- `TAB_CONFIG`: the path of a `tab.config.mjs` (or `.ts`) that declares service endpoints and factories for a claim signer, a prepay payer and payment strategies.
  It is code and runs beside the agent's key, so it loads only when you name it here, never because it is in the working directory.

## Development

From a checkout of the repository, after `pnpm install`:

```bash
pnpm --filter @trytabai/sdk build
pnpm --filter @trytabai/sdk test
node packages/sdk/bin/tab.mjs mcp   # the same server, from the checkout
```

## Licence

PolyForm Noncommercial 1.0.0: free for non-commercial use with the notice kept; commercial use needs our permission ([details](https://github.com/EmadQureshiKhi/Tab#licence)).
