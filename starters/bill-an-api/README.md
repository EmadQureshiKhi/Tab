# bill-an-api

An API that verified people pay for by the call, after they get the answer.

A caller sends its request and gets the result.
The charge goes on the tab of the person behind the caller, at the price you published on chain, and they pay you later in MEC or USDT.
There are no accounts, no card form and no prepaid plan, and a caller who cannot be charged is refused before your code runs.

| File | What is in it |
|---|---|
| [`tools.mjs`](tools.mjs) | What you sell. Replace the example with your own work |
| [`api.mjs`](api.mjs) | The HTTP server: one route per tool, bad requests refused |
| [`server.mjs`](server.mjs) | Joins it to Tab: checks each caller, records each charge, stops cleanly |
| [`api.test.mjs`](api.test.mjs) | Your API without the network |

## Run it

It needs Node 22.11 or later.

1. **Get two testnet addresses with a little MEC**: yours, which holds your ME ID, and an operator's, which only records calls.
   The [faucet](https://www.mec.me/en-US/faucet) gives both MEC and a test ME ID.
2. **Make the operator key.** It pays the network fee of recording calls and never receives your money.

   ```sh
   npm install
   npx tab key --new operator.mnemonic
   ```

3. **Register the service** in the [Tab app](https://tabai.tech/services): its id, a price for the tool `forecast`, the address you are paid at, and the operator's address.
   Post a Bond on its page: the credit callers get with you rests on it, and it stays yours.
4. **Start it.**

   ```sh
   cp .env.example .env    # then put your service's id in it
   npm start
   ```

It refuses to start, and says why, when the key is not the service's operator or the service has no price.

## Sell your own work

Each function in `tools.mjs` is one thing people pay for, under the name it has in your price list.
Give it a price on your service's page, and it is on sale at `POST /meter/<name>`.
A function that throws answers 400 or 500, and an answer like that is never charged for.

An AI agent reaches you through [Tab's MCP server](https://docs.tabai.tech/agents/mcp) once it knows your address.
The chain keeps your prices and not your URL, so the caller lists it in a file named by `TAB_SERVICE_DIRECTORY`:

```json
{ "services": [{ "serviceId": "acme.weather", "endpoint": "https://api.acme.example" }] }
```

## Before you open it to people

- **Run one process for each operator key.** It keeps count of the calls it is serving in memory.
- **A response waits for its charge** to be in a block, 15 to 25 seconds on testnet when we measured it.
  If that is too slow for you, `release: "before-metering"` in `server.mjs` answers at once, and `onMeteringFailed` tells you of a charge that did not go through.
- **Keep some MEC on the operator.** When a charge cannot be recorded, calls are refused rather than given away.
- **Put it behind HTTPS**, like any API.

The [SDK's README](https://www.npmjs.com/package/@trytabai/sdk) has the rest: other web frameworks, several units in one call, and what happens to a slow one.

## Licence

Apache-2.0: use it in anything, and keep the notice.
