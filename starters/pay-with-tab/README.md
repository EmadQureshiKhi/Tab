# pay-with-tab

A small web shop with a Pay with Tab button: a customer approves it once, and is charged by use or by the month.

The customer opens Tab, sees who asks and for how much, and signs once.
From then on your server charges what they use, up to the amount they allowed, without asking again.
They settle later in MEC, and stop you at any time in Tab.
There is no card form, and your server never holds a customer's money.

| File | What is in it |
|---|---|
| [`sells.mjs`](sells.mjs) | What you sell, for how much, and what a customer approves |
| [`posters.mjs`](posters.mjs) | The work itself: a poster of a few words. Replace it with yours |
| [`sessions.mjs`](sessions.mjs) | Who is signed in. Put your own accounts here |
| [`shop.mjs`](shop.mjs) | The site: makes a poster, then charges for it |
| [`page.mjs`](page.mjs), `shop.js`, `shop.css` | The page, with the two buttons on it |
| [`server.mjs`](server.mjs) | Joins it to Tab and starts it |
| [`register.mjs`](register.mjs) | Puts the shop on chain, funds its operator and posts its Bond, or takes the Bond back |
| [`plan.mjs`](plan.mjs), [`chain.mjs`](chain.mjs) | What `register.mjs` sends, and how |

## Run it

It needs Node 22.11 or later.

1. **Get a testnet address with a ME ID.**

   ```sh
   npm install
   npx tab key --new me.mnemonic    # prints the address; the words stay in the file
   ```

   Give that address to the [faucet](https://www.mec.me/en-US/faucet) twice: once for MEC, and once under "Testnet ME ID".
2. **Name your shop.** What it sells is in `sells.mjs`; its name and a secret go in `.env`.

   ```sh
   cp .env.example .env
   openssl rand -hex 32             # CONNECT_SECRET in .env
   ```

3. **Register it.** Without `--send` this prints what it would do.

   ```sh
   KEY_FILE=me.mnemonic npm run register
   KEY_FILE=me.mnemonic npm run register -- --send
   ```

   It makes the operator's key, which records charges and never receives your money, registers the shop with its prices, sends the operator 0.02 MEC for network fees, and posts your Bond.
   That takes about 0.041 MEC, 0.02 of it the Bond, which you can take back.
4. **Open it.**

   ```sh
   npm start                        # http://localhost:8080
   ```

5. **Be its first customer.** Come in with any name, press Pay with Tab, and approve in the Tab app with a wallet that holds a testnet ME ID of "Advanced Verification", the level that buys on credit.
   Make a poster: it is there first, and 0.002 MEC goes on your tab.
   Ask for the same one again, and nothing is charged.

`PRO_EVERY=120` in `.env` makes Pro a plan of two minutes, so you can watch a second payment come round.

You may approve your own shop with your own ME ID: nothing on chain forbids it, and you pay yourself, less the 0.5% protocol fee.
What you pay your own shop never raises your credit.

When you are done:

```sh
KEY_FILE=me.mnemonic npm run register -- --take-back --send      # asks for the Bond; run it again after the notice to collect it
```

## Sell your own work

Four calls do it:

```js
await tab.check(customer.id, { tool: "poster" });                      // could this be charged now, and if not, why
await tab.charge(customer.id, { tool: "poster", id: order.id });       // charges it, once for each id
await tab.subscription(customer.id, "pro");                            // have they paid for now; charges the period that is due
await tab.owed(customer.id);                                           // what this customer has yet to settle with you, and by when
```

- **`id` is your own for the charge**, such as an order number.
  Asked again with the same one, `charge` finds what was charged and charges nothing, so when an answer is lost, ask again.
  It looks among the customer's newest 200 charges.
- **`customer.id` is your own for the customer**, and it must never change or pass to somebody else.
  Use the id in your database, not an email address.
- **`account` is what your customer reads in Tab** before they approve, in `shop.mjs`.
  Here it is the name they came in with.
  In your own shop give something only its holder can have, such as a confirmed email address, so nobody can have a stranger pay for an account that looks like theirs.
- **A refusal has words for the customer** when `error.details.reason` is there: show `error.message` as it is.
- **A plan is charged when you ask about it.**
  Call `subscription` when the customer uses what it gives, or once a day for each of them.
  A period nobody asked about is never charged later.

A new price goes on chain: add it on your shop's page in the Tab app, or write it in `sells.mjs` before you register.
A plan whose price changes is not charged until the customer approves the new one; to change how often it is paid, add a plan with another id.

The [guide](https://docs.tabai.tech/kit/pay-with-tab) has every call, the button's settings, and how to add both to a site you already have.

## Before you open it to people

- **Keep `CONNECT_SECRET` and the operator's key safe, and never change the secret.**
  Every customer's key is made from it.
  Whoever has both can charge your customers up to what each of them approved, and with another secret everybody has to approve you again.
- **Run one process for each operator key.**
  It keeps count of the charges it is making in memory.
- **Put it behind HTTPS.**
  Tab then asks your site itself whether a request is really yours, and the customer sees your address marked as confirmed.
  On your own computer it cannot, and says so.
- **Keep some MEC on the operator.**
  An approval cost it 0.0002 MEC on testnet and a charge about 0.00013 MEC.
  Once in a while it also pays 0.0001 MEC to have a customer's credit worked out afresh.
  `npm run register -- --send` tops it up when it runs low.
- **A charge takes a few seconds**, because it waits to be in a block.
  This shop makes the poster first and hands it over once it is charged.
- **On mainnet this works from contract version 2**, which is due there after 25 January 2027.
  Until then `npm start` says so and stops.
  Tab's page connects reviewed services only there, so ask for a review first.

## Licence

Apache-2.0: use it in anything, and keep the notice.
