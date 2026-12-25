# @trytabai/sdk

Payouts to verified people and post-paid billing on ME Network, as a CLI, a TypeScript library and an MCP server.

- **Pay a list of people.** A [payout round](#pay-people-in-a-round) takes a CSV, pays only addresses with an active, verified ME ID, and moves nothing until the approvers you name have approved exactly that list.
- **Bill for calls.** An agent or an app calls your service and gets the result first; the charge lands on its person's tab, keyed to their verified ME ID, and is settled later in MEC or USDT. [Your own server](#bill-for-calls-from-your-own-server) needs one function.
- **Take payments on a website.** A [Pay with Tab button](#pay-with-tab-on-your-website): a customer approves your site once, and your server charges what they use, or a fixed amount each month.
- **Give an agent a tab.** The [MCP server](#the-mcp-server-for-an-agent) lets an agent find priced services, call them and see what its person owes.

It runs on ME Network testnet and mainnet.

[Website](https://tabai.tech) · [Docs](https://docs.tabai.tech) · [Source](https://github.com/EmadQureshiKhi/Tab) · [X: @TryTabAI](https://x.com/TryTabAI)

## Install

```bash
npm install @trytabai/sdk
```

It needs Node 22.11 or later.
The package's command is `tab`: `npm install -g @trytabai/sdk` puts it on your path, and `npx -y @trytabai/sdk <command>` runs it without installing anything.

There is nothing to configure first.
The package knows Tab's contracts on both networks and their public endpoints, and uses testnet until you say otherwise with `--network mainnet` or `ME_CHAIN_ID=me-chain`.
Reading needs no key, so this works at once:

```bash
npx -y @trytabai/sdk round status 1 --network mainnet   # a real round, read from the chain
```

Commands that send are dry runs until you add `--broadcast`, and take a key only as the path of a file (mode 600) holding its mnemonic.

## Pay people in a round

You need a CSV with one line per person: their main ME Pass address, the amount in coins, and a note if you like.

```csv
address,amount,note
me1...,1.25,Bug 41
me1...,0.5,Translation
```

```bash
# Who would be paid, and who would not and why, by their live ME IDs. Sends nothing.
tab round check --csv payouts.csv --region me_earth

# Create the round, fund it and seal the list. Safe to run again: it carries on where it stopped.
tab round create --csv payouts.csv --title "December bounties" --purpose "Fixes merged in December" \
  --region me_earth --approvers me1...,me1... --key-file creator.mnemonic --broadcast

# Each approver, with their own key. The list is rebuilt and refused if it is not the one on chain.
tab round approve 7 --tree tab-round-7-split-1-tree-1415a344.json --csv payouts.csv --key-file approver.mnemonic --broadcast

# Pay everyone, or let each person claim their own line. Then return what is left.
tab round claim 7 --tree tab-round-7-split-1-tree-1415a344.json --key-file any.mnemonic --broadcast
tab round close 7 --key-file any.mnemonic --broadcast
```

`tab round create` prints the round's number and the name of its tree file, which holds every address and amount and is what approvers and payees need.
The tree file has only a hash of each note, so send your approvers the CSV as well, privately: `approve --csv` holds every line of it against the tree and shows them who is paid and what for.
A round needs 2 to 9 approvers with their own ME IDs and at least two approvals.
On testnet the [faucet](https://www.mec.me/en-US/faucet) gives MEC and a test ME ID, always in the region `me_earth`; on mainnet a country has its three letters, such as `ken`, and `check` names the network's regions when yours is not one.
Someone whose ME ID does not qualify stops the creation by default; `--skips leave-out` creates the round without them, and `--skips keep` keeps those who could still qualify before they are paid.
`create` keeps a record beside the CSV, `payouts.testnet.round.json`, with the hash of each transaction before it is sent.
If the machine stops halfway, the same command finds out what landed and sends only the rest, so a round is never created or paid for twice.
Give the whole command again: the record must pay exactly the list you name on the terms you name, or `create` stops and says what differs.
`--state <file>` alone carries on with the record as it stands.
Keep that file until the round is closed.
`create` also stops when you already have an open round with the same title, purpose, region and coin; `--another` says this is a second one.

From a back end, the whole of it, from the list to the end:

```ts
import { chainConfig, createRoundsClient, fileRoundStore, keySigner, loadKey, MeChainClient, MeSigningClient, payoutsFrom, readTreeFile, type Result } from "@trytabai/sdk";

const must = <T>(result: Result<T>): T => {
  if (!result.ok) throw new Error(`${result.error.code}: ${result.error.message}`);
  return result.value;
};

const chain = must(await MeChainClient.connect(must(chainConfig("testnet"))));
const signedBy = async (mnemonicFile: string) => must(createRoundsClient({ chain, signing: new MeSigningClient(chain, keySigner(must(await loadKey({ mnemonicFile })))) }));

const rules = { region: "me_earth", minKyc: 1 };
const payouts = must(payoutsFrom([{ address: "me1...", amount: "1.25", note: "Bug 41" }]));

// The creator checks the list, then creates the round and puts the pool in.
const creator = await signedBy("creator.mnemonic");
const { skipped } = must(await creator.check(payouts, rules));
for (const person of skipped) console.log(`${person.payout.address} would not be paid: ${person.words}`);

const day = 86_400;
const now = Math.floor(Date.now() / 1000);
const { roundId, treeFile } = must(
  await creator.create(
    { payouts, ...rules, title: "December bounties", purpose: "Fixes merged in December", approvers: ["me1...", "me1..."], quorum: 2, approveBy: now + 3 * day, payBy: now + 6 * day },
    { store: fileRoundStore("december.round.json") },
  ),
);

// Each approver does this on their own machine, with the tree file and the list you sent them.
const tree = must(await readTreeFile(treeFile));
for (const keyFile of ["approver-1.mnemonic", "approver-2.mnemonic"]) {
  const approver = await signedBy(keyFile);
  must(await approver.approve(roundId, tree, { list: payouts }));
}

// Then anyone can pay everybody and close the round.
const { paid } = must(await creator.claim(roundId, tree));
must(await creator.close(roundId));
console.log(`round ${roundId} paid ${paid.length}`);
```

`tree` is what `readTreeFile(path)` gives, not the path, and `list` is what `payoutsFrom` or `readPayoutCsv` gives.
The client also has `plan(round)`, `review(id, tree, { list })`, `planClaim(id, tree)`, `status(id)` and `cancel(id)`; each call reads the chain first and reports what is already done instead of repeating it.
`claim(id, tree, { payee })` pays one person, and `close` waits for the payout deadline while somebody is unpaid.
The client uses Tab's own contract, and reads no environment variable: `TAB_ROUNDS_ADDRESS` is for the `tab` command, and `createRoundsClient({ chain, contract, signing })` names another one here.
Give every round its own store file: it is what makes `create` safe to call again, and it refuses to carry on if that file pays anything but the list you pass.
`onRecord`, beside `store`, is told the whole record before anything is sent.
The [`pay-a-community`](https://github.com/EmadQureshiKhi/Tab/tree/main/starters/pay-a-community) starter is a whole project around this, to copy.

## Bill for calls from your own server

Register your service once, with its prices and an operator key, in the [Tab app](https://tabai.tech), and deposit a Bond: the credit people get with you rests on it.
Send the operator a little MEC, since it pays the network fee of recording calls.
This is then the whole server:

```js
import { createServer } from "node:http";
import { connectMeService, expressTabPostPaid } from "@trytabai/sdk";

const service = await connectMeService({
  serviceId: "acme.weather",
  network: "testnet",
  key: { mnemonicFile: "operator.mnemonic" },
  // The tool a request uses, by its name in your price list: POST /meter/forecast uses "forecast".
  toolOf: (request) => new URL(request.url).pathname.split("/").pop(),
  onCharge: ({ agent, tool, amount, txHash }) => console.log(`charged ${amount} umec for ${tool} to ${agent}: ${txHash}`),
  onRefused: ({ agent = "somebody", quote, error }) => console.log(`refused ${quote.tool} to ${agent}: ${error.code}: ${error.message}`),
});
if (!service.ok) throw new Error(service.error.message);

const billed = expressTabPostPaid(service.value.plugin);
const server = createServer((request, response) =>
  billed(request, response, () => response.end(JSON.stringify({ forecast: "sunny" }))),
).listen(8080);

// Stop taking calls, then wait until the last ones are recorded.
process.once("SIGTERM", () => server.close(() => service.value.drained().then(() => process.exit(0))));
```

An agent's `tab_call` sends `POST <endpoint>/meter/<tool>`, so answer there and any MCP client can use you.
With Express it is `app.post("/meter/:tool", expressTabPostPaid(service.value.plugin), handler)`; `honoTabPostPaid` and `withTabPostPaid` (Next.js) take the same plugin.
The [`bill-an-api`](https://github.com/EmadQureshiKhi/Tab/tree/main/starters/bill-an-api) starter is this as a project to copy, with tests.
Its two scripts do the rest from code: one registers the service and posts the Bond, the other is your first customer, from registering to a paid call and its settlement.

What it does for you:

- **It checks before it serves.** Before your handler runs, it verifies the caller's signed claim and reads, live, everything the chain will check when the call is recorded.
  A call that would not be billed is refused with the reason, and a caller out of credit gets a `402` with the amount and what is left.
- **Prices are read from the registry.** A tool with no price there is refused, never given away.
  Return `undefined` from `toolOf` only for a route that is meant to be free.
- **It tells you of every call.** `onCharge` gets each charge once it is in a block, and `onRefused` each call that was refused, with the reason; `onRefused` may return a `Response` to send instead of the default one.
  A request that does not say whose agent it is has no `agent` there.
  `onLimitExceeded`, when you give it, gets the callers who are out of credit in its place.
- **Each claim pays for one call**, and calls made at once are recorded together, in the order they were signed.
- **It refuses to start** when the key is not the service's operator, or the service, the coin or the prices are missing.

What to know before you run it:

- Run one process per operator key: the calls being served are counted in memory, and a key can have one transaction on its way at a time.
  Two processes never bill a call twice, but they can each serve one that only one of them can bill.
- By default a response waits until its charge is recorded, so it can carry the charge and refuse a caller who ran out in between.
  On testnet that took 15 to 25 seconds when we measured it.
  With `release: "before-metering"` it leaves at once and is billed as soon as it starts, `onMeteringFailed` tells you of a charge that did not go through, and `gatherMs: 5000` puts more calls into each transaction.
- Checking a call takes two rounds of reads, and one more for an agent's first, before it is served or refused.
  The public testnet node takes about 0.4 seconds for one and over a second to open a connection, so a busy service wants a node close to it (`rpcUrl`, `restUrl`).
- The operator pays the network fee of every transaction, at least 10,000 umec each, with up to 50 calls in one.
  Keep some MEC on that key: when nothing can be recorded, calls are refused for a minute at a time rather than given away.
- A claim lasts five minutes on chain, and is taken up to one minute after it was signed, so every call has three and a half minutes for its work.
  One that takes longer may no longer be billable: its answer is then replaced by a refusal, or under `before-metering` reported to `onMeteringFailed`.
  Read the request's body before the adapter, with `express.json()` in front of it for example, so a slow upload does not use up that time.
- While a slow call runs, later calls by the same agent wait for it to be recorded first.
- Hanging up does not cancel a call: your handler goes on, its price stays held, and what it answers is billed unless a later call by the same agent was recorded first.
- A failed response (a status of 400 or more) is not billed.
- Your server offers no prepaid calls.
  A person whose ME ID is at KYC level 1 gets no credit, so their agents are refused with a `402`, unless their tab with you already holds prepaid credit.

`tabPostPaid`, `createMeAdmission` and `createMeTabBookClient` are the parts `connectMeService` joins, for a server that needs them apart.
`tabPostPaid` without an `admission` serves every caller and records what it can.

## Pay with Tab on your website

A customer approves your site once, in the Tab app, and from then on your server charges them, up to what they allowed and without asking again.
You need a registered service with its prices and a Bond, as above, and a secret of your own (`openssl rand -hex 32`).

```js
import { createTabConnect, expressConnect } from "@trytabai/sdk/connect";

const connected = await createTabConnect({
  serviceId: "acme.posters",
  network: "testnet",
  key: { mnemonicFile: "operator.mnemonic" },
  secret: process.env.CONNECT_SECRET,        // every customer's key is made from it: never change it
  siteUrl: "https://posters.example",
  usage: { cap: "0.5", denom: "umec", lasts: "90d" },
  plans: { pro: { tool: "pro", denom: "umec", every: "month", payments: 12 } },
});
if (!connected.ok) throw new Error(connected.error.message);
const tab = connected.value;

// After your sessions. `id` is your own for the customer and never changes; `account` is what they see in Tab, and only they can have it.
app.use(expressConnect(tab, { customerOf: (request) => request.user && { id: request.user.id, account: request.user.confirmedEmail } }));

await tab.charge(user.id, { tool: "poster", id: order.id });   // by use: once for each id
await tab.subscription(user.id, "pro");                        // a plan: have they paid for now; charges the period that is due
await tab.owed(user.id);                                       // what this customer has yet to settle with you, and by when
```

On the page:

```html
<script type="module" src="/tab/button.js"></script>
<pay-with-tab></pay-with-tab>
<pay-with-tab plan="pro"></pay-with-tab>
```

`import "@trytabai/sdk/button"` registers the same element from a bundle, `PayWithTab` from `@trytabai/sdk/react` is it for React, and `connectHandler` serves the addresses for anything that speaks `Request` and `Response`.
The [guide](https://docs.tabai.tech/kit/pay-with-tab) has every call, state and setting, and what to know before you open it to people; [`pay-with-tab`](https://github.com/EmadQureshiKhi/Tab/tree/main/starters/pay-with-tab) is a small shop to copy.

It runs on testnet, and on mainnet from contract version 2 on, where it is for services that Tab's curation has reviewed.

## The MCP server for an agent

One line runs it over stdio:

```bash
npx -y @trytabai/sdk mcp
```

`tab mcp --http` serves the same four tools over streamable HTTP on 127.0.0.1:44014, for testing; with an agent key configured it refuses any non-loopback address.

The tools read the chain directly: `tab_discover` reads tab-registry and tab-bond, `tab_status` reads tab-book and the owner's ME ID (status, KYC level, region, tier, disputes, delinquency, the book's version as `bookVersion`, the agent's services list as `agentInfo.services`, and with `serviceId` a `check` of whether a call would be served), `tab_call` signs each claim with the agent's key at the registry price, and `tab_settle` pays from the agent's key when it holds enough, or returns a link to the owner's settle screen in the web app.
On tab-book 0.6.0, `tab_call` binds each claim to its request, calls once more with a plain claim when a service refuses the bound one, and answers `SERVICE_NOT_ALLOWED` with the owner's `tab agent update` line when the owner's services list leaves the service out.
There is no fifth tool: an agent cannot dispute, approve a round, or act with the owner's key, and a key that is a registered owner's main address is refused.

Setup for one agent, whose owner has registered in the [Tab app](https://tabai.tech/agents) with the address that holds their ME ID.
Use the `tab` of a global install, so the path `tab connect` writes into the client's config stays where it is (`npx` keeps its copy in a cache that can be cleared):

```bash
tab agent connect --name "Research bot"   # key in ~/.tab/keys, mode 600; prints a code the owner approves in the app (mainnet also needs --services)
tab connect --client claude-code   # writes the mcpServers entry; the key appears only as its file's path
tab authorise tab.explain --max <base units> --expiry 30d   # lets one service bill the agent up to a maximum
tab doctor                         # checks the key, the network, the contracts and the agent's registration
```

`tab agent connect` names the key file it wrote, and the next commands take it as `TAB_AGENT_MNEMONIC_FILE`.
Agent keys are kept in `~/.tab/keys`, outside any project, so that they are never committed with one; `--out` puts one elsewhere and warns when git could pick it up.

It waits until the owner has opened the code in the app and approved, with the cap and the end date they choose ([consent and claims](https://docs.tabai.tech/agents/consent)).
The agent then needs a little MEC for its network fees, sent to it or paid by its owner.
On mainnet, until it runs contract version 2, `tab agent new --owner-did <the owner's ME ID> --network mainnet` prints an address, a public key and a consent for the owner to paste into the app instead.
`TAB_SERVICE_DIRECTORY` tells it where services are called ([the format](https://docs.tabai.tech/agents/mcp#where-services-are-called)).
What is owed is paid with `tab settle --key-file <the owner's key file> --broadcast` from the owner's balance, with `tab settle --service <id> --broadcast` from the agent's, or in the app.
Every command is in the [CLI reference](https://docs.tabai.tech/agents/cli).

## Read Tab's data

Everything Tab's contracts record is readable without a key, over HTTP and from any web page: services, people, tabs, deliveries, settlements, disputes and payout rounds.
`GET /v1` on the API is a page that lists every route with an example, and `/v1/openapi.json` describes them for a tool or another language.

```ts
import { createTabApi } from "@trytabai/sdk";

const api = createTabApi({ network: "testnet" });   // or "mainnet", or { baseUrl } for a deployment of your own
const rounds = await api.listRounds({ status: "closed", limit: 20 });
if (!rounds.ok) throw new Error(rounds.error.message);
for (const round of rounds.value.data) console.log(round.roundId, round.title);
```

There is one method per route, named as in the OpenAPI document, taking its parameters in one object.
Amounts are decimal strings in base units, a list's `nextCursor` is the next page's `after`, and `index.height` says how far the chain had been read.
Nothing here throws: every call answers `{ ok: true, value }` or `{ ok: false, error }`, and `error.retryable` says whether asking again may help.
The answers' types are under `TabApi`, for example `TabApi.Settlement`.

`api.events` goes through everything that happened, oldest first, and then waits for more:

```ts
for await (const next of api.events({ after: await load(), types: ["round.*"], onCursor: save })) {
  if (!next.ok) throw new Error(next.error.message);
  await handle(next.value);   // { id, type: "round.closed", data: { ... }, txHash, height, ... }
}
```

`onCursor` gets the place reached once everything before it was handled: save it, pass it as `after` when you start again, and you miss nothing.
If your process dies between handling an event and saving the place, that event comes once more with the same `id`.

## Get told: webhooks

Tab can send the same events to an endpoint of yours.
A subscription belongs to an ME address with a part in Tab: a service's owner or operator, a registered owner, an agent, or a round's creator or approver.
It is made by a signed text, so it costs nothing and nothing goes on chain:

```bash
tab webhook add https://example.com/tab --types round.*,settlement.recorded --key-file ./owner.mnemonic
tab webhook list --key-file ./owner.mnemonic      # each with its state, and why one is paused
tab webhook test <id> --key-file ./owner.mnemonic
tab webhook rotate <id> --key-file ./owner.mnemonic   # a new secret; the old one works for another day
tab webhook remove <id> --key-file ./owner.mnemonic
```

`add` prints the signing secret once.
From code, `createTabWebhooks({ network, key })` does the same with `add`, `list`, `test`, `rotate` and `remove`.

The endpoint must be https on port 443, and it answers one challenge before anything is sent to it:

```ts
import { createServer } from "node:http";
import { tabWebhookChallenge, verifyTabWebhook } from "@trytabai/sdk";

createServer(async (request, response) => {
  try {
    const chunks = [];
    let size = 0;
    for await (const chunk of request) {
      size += chunk.length;
      if (size > 1_000_000) return response.destroy();   // no message is that large
      chunks.push(chunk);
    }
    const body = Buffer.concat(chunks);                  // the body as it arrived, not parsed JSON

    const challenge = tabWebhookChallenge(body);
    if (challenge !== undefined) return response.end(challenge);

    const message = verifyTabWebhook(body, request.headers, process.env.TAB_WEBHOOK_SECRET);
    if (!message.ok) return response.writeHead(400).end();
    await queue(message.value);                          // your own queue; skip an id you already have
    response.writeHead(204).end();
  } catch {
    response.writeHead(500).end();                       // cut off, or your queue failed: Tab sends it again
  }
}).listen(8080);
```

Answer 2xx within five seconds; anything else is tried again with growing waits for a day, and then the webhook is paused with its reason in `tab webhook list`.
A `tab webhook test <id>` that is taken starts it again from where it stopped, so nothing is lost.
Messages come in order, and rarely one comes twice, always with the same `id`.
Limits are computed again all the time, so `credit.limit_set` is sent only when the limit or the tier changed.
A message your endpoint can never handle should be answered 2xx too, because the ones after it wait for it.
They follow the [Standard Webhooks](https://www.standardwebhooks.com) specification, so any of its libraries can check them in place of `verifyTabWebhook`.

## What the package exports

Everything but Pay with Tab is exported from the package root, and the ME Network chain layer ships inside the package.

- Rounds: `createRoundsClient`, `readPayoutCsv` and `payoutsFrom`, `fileRoundStore`, `checkTree`, and `TAB_DEPLOYMENTS`, Tab's contracts on each network.
- ME Network: `connectMeService` and its parts `createMeAdmission` and `createMeTabBookClient`, `createMeClaimSigner` and `createMeClaimVerifier`, `createMeStrategy`, `createMePrepayPayer` and `createMePrepayVerifier`, plus the key loaders and clients a `tab.config` needs; the signer binds a claim to its request only when the book's cw2 version takes it (tab-book 0.6.0 on), read and cached by `createBookVersionReader`.
- HTTP: the `Tab-*` header contract (the only parser and formatter for it), the post-paid 402 client `createTab402Client`, and the claim-signer seam.
- Pay with Tab: `createTabConnect`, `connectHandler` and `expressConnect` from `@trytabai/sdk/connect`, the element from `@trytabai/sdk/button`, and `PayWithTab` from `@trytabai/sdk/react`.
- Server: `tabPostPaid`, which meters a delivery after the response exists and can ask a `CallAdmission` before the work, with Hono, Express and Next.js adapters over the `TabBookClient` seam.
- Proxy: `createTabProxy`, which forwards a request upstream under the metering plugin and runs hooks around it.
- x402: the offer a credit refusal can carry and the prepay proof that pays it, with the `PrepayPayer` and `PrepayVerifier` seams.
- Payments: the `PaymentStrategy` seam, the strategy registry, the `tab.config` loader and the auto-settle policy.
- MCP: `createTabToolset` and the four tools `tab_discover`, `tab_status`, `tab_call` and `tab_settle`, which never throw and answer `{ ok: false, error: { category, code, message } }` on failure.
- Data API: `createTabApi`, `createTabWebhooks`, `verifyTabWebhook` and `tabWebhookChallenge`; `signWebhookRequest` signs a subscription request for a client of your own.
- CLI: `runCli`, behind the `tab` executable with `round`, `mcp`, `agent connect`, `agent new`, `agent update`, `connect`, `authorise`, `doctor`, `status`, `settle`, `cover`, `delegate`, `webhook` and `key`.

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

The `tab` command and the MCP server read these from the environment, and each has a default or is asked for by name.
**`connectMeService` and `createRoundsClient` do not**: in code, the network, the endpoints and the contracts are arguments, and without them it is Tab's own contracts whatever the environment says.
For others, give `contracts: { book, registry }` to `connectMeService` and `contract` to `createRoundsClient`.

- `ME_CHAIN_ID`, `ME_RPC_URL`, `ME_REST_URL`: the network, testnet by default, and its endpoints.
- `TAB_BOOK_ADDRESS`, `TAB_REGISTRY_ADDRESS`, `TAB_BOND_ADDRESS`, `TAB_ROUNDS_ADDRESS`: other contracts than Tab's own.
  They belong together, so once one names a contract that is not Tab's, the others are no longer filled in for you.
- `TAB_OWNER_MNEMONIC_FILE` (mode 600): your own key, for the commands a person signs, such as `tab round`; `--key-file` names one for a single command.
- `TAB_AGENT_MNEMONIC_FILE` (mode 600; or `TAB_AGENT_MNEMONIC`, `TAB_AGENT_PRIVATE_KEY`): the agent's own key, loaded only when needed: to sign, to derive the agent's address when `TAB_AGENT_ADDRESS` is unset, and by `tab doctor` to check it.
- `TAB_AGENT_FEE_GRANTER`: the owner who sponsors the agent's gas, if any.
- `TAB_SERVICE_DIRECTORY`: where services are called, a JSON file or a gateway's `/services` URL, such as Tab's hosted testnet gateway at `https://tab-gateway-636748575515.asia-southeast1.run.app/services`; the chain records no URL.
- `TAB_PREPAY_MAX_BASE_UNITS`: prepay one call on a 402 up to this much; unset never prepays.
- `NEXT_PUBLIC_APP_URL`: the web app, for the owner's settle link.
- `INDEXER_API_URL`: the data API `tab webhook` and `tab doctor` ask; without it `tab webhook` asks Tab's own on the network.
- `TAB_AUTO_SETTLE_AT`, `TAB_OWNER_DID`, `TAB_AGENT_ADDRESS`: optional.
- `TAB_CONFIG`: the path of a `tab.config.mjs` (or `.ts`) that declares service endpoints and factories for a claim signer, a prepay payer and payment strategies.
  It is code and runs beside the agent's key, so it loads only when you name it here, never because it is in the working directory.

## Development

From a checkout of the repository, after `pnpm install && pnpm build`:

```bash
pnpm --filter @trytabai/sdk build
pnpm --filter @trytabai/sdk test
node packages/sdk/bin/tab.mjs mcp   # the same server, from the checkout
```

## Licence

Apache-2.0, for this package: use it in anything, commercial or not, and keep the notice.
The rest of Tab's repository is source-available under [its own licence](https://github.com/EmadQureshiKhi/Tab#licence).
