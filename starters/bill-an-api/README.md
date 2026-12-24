# bill-an-api

An API that verified people pay for by the call, after they get the answer.

A caller sends its request and gets the result.
The charge goes on the tab of the person behind the caller, at the price you published on chain, and they pay you later in MEC or USDT.
There are no accounts, no card form and no prepaid plan, and a caller who cannot be charged is refused before your code runs.

| File | What is in it |
|---|---|
| [`tools.mjs`](tools.mjs) | What you sell and for how much. Replace the example with your own work |
| [`api.mjs`](api.mjs) | The HTTP server: one route per tool, bad requests refused |
| [`server.mjs`](server.mjs) | Joins it to Tab: checks each caller, records each charge, stops cleanly |
| [`register.mjs`](register.mjs) | Puts the service on chain, funds its operator and posts its Bond, or takes the Bond back |
| [`first-call.mjs`](first-call.mjs) | You as the first customer: one paid call, and the payment for it |
| [`plan.mjs`](plan.mjs) | Every message the two scripts send, worked out from what the chain says |
| [`chain.mjs`](chain.mjs) | What the scripts share: your key, the contracts, sending |

## Run it

It needs Node 22.11 or later.

1. **Get a testnet address with a ME ID.**

   ```sh
   npm install
   npx tab key --new me.mnemonic    # prints the address; the words stay in the file
   ```

   Give that address to the [faucet](https://www.mec.me/en-US/faucet) twice: once for MEC, and once under "Testnet ME ID" for "Advanced Verification", the level that buys on credit.
2. **Say what you sell.** The price is in `tools.mjs`, and your service's name goes in `.env`.

   ```sh
   cp .env.example .env
   ```

3. **Register it.** Without `--send` this prints what it would do.

   ```sh
   KEY_FILE=me.mnemonic npm run register
   KEY_FILE=me.mnemonic npm run register -- --send
   ```

   It makes the operator's key, which records calls and never receives your money, registers the service, sends the operator 0.005 MEC for network fees, and posts your Bond.
   That takes about 0.021 MEC, 0.015 of it the Bond.
4. **Start it**, and leave it running.

   ```sh
   npm start
   ```

5. **Be its first customer**, from another terminal.

   ```sh
   KEY_FILE=me.mnemonic npm run first-call
   KEY_FILE=me.mnemonic npm run first-call -- --send
   ```

   It registers you as an owner, adds an agent that may spend 0.01 MEC in 30 days, makes one call, prints the answer and what you owe, and pays it.
   Each step has its transaction to look at.

You may be your own customer: nothing on chain forbids it, and you pay yourself, less the 0.5% protocol fee.
What you pay your own service never raises your credit.

Both scripts are safe to run again: they ask the chain what is done and do the rest, and each `first-call -- --send` makes one more call.
When you are done:

```sh
KEY_FILE=me.mnemonic npm run first-call -- --revoke --send       # ends the agent, and sends you what its key holds
KEY_FILE=me.mnemonic npm run register -- --take-back --send      # asks for the Bond; run it again after the notice to collect it
```

The [Tab app](https://tabai.tech/services) does all of this too, and on mainnet, where your ME ID is in ME Pass, that is the way.

## See your calls

`server.mjs` writes one line for each call, from `connectMeService`'s `onCharge` and `onRefused`:

```text
charged 0.001 MEC for forecast to me1vnk...cuve: 6A9809B4...4B59
refused forecast to me1vnk...cuve: AGENT_REVOKED: this agent key was revoked by its owner; a new key is a new agent
```

Every charge and payment is on chain too, and [Tab's data API](https://docs.tabai.tech/kit/data-api) lists them: `/deliveries?service=acme.weather` and `/settlements?service=acme.weather`.
A dispute shows on your service's page in the app.

## Sell your own work

Each function in `tools.mjs` is one thing people pay for, with its price beside it.
A new tool needs a price on chain: add it on your service's page, or write it in `prices` before you register.
It is on sale at `POST /meter/<name>`.
A function that throws answers 400 or 500, and an answer like that is never charged for.

An AI agent reaches you through [Tab's MCP server](https://docs.tabai.tech/agents/mcp) once it knows your address.
The chain keeps your prices and not your URL, so the caller lists you in a file named by `TAB_SERVICE_DIRECTORY`.
The description is all an agent has to go by, so say what to send:

```json
{
  "services": [
    {
      "serviceId": "acme.weather",
      "endpoint": "https://api.acme.example",
      "name": "Acme Weather",
      "description": "City forecasts.",
      "tools": [{ "tool": "forecast", "description": "Send {\"city\": \"Nairobi\"}; get today's forecast." }]
    }
  ]
}
```

## Before you open it to people

- **Run one process for each operator key.** It keeps count of the calls it is serving in memory.
- **A response waits for its charge** to be in a block, 15 to 25 seconds on testnet when we measured it.
  If that is too slow for you, `release: "before-metering"` in `server.mjs` answers at once, and `onMeteringFailed` tells you of a charge that did not go through.
- **Keep some MEC on the operator**: each charge costs it about 0.00013 MEC, and `npm run register` tops it up when it runs low.
  When a charge cannot be recorded, calls are refused rather than given away.
- **Put it behind HTTPS**, like any API.

The [SDK's README](https://www.npmjs.com/package/@trytabai/sdk) has the rest: other web frameworks, several units in one call, and what happens to a slow one.

## Licence

Apache-2.0: use it in anything, and keep the notice.
