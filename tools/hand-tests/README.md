# Wallet test page

A static page that shows how a wallet answers on ME Network: which address it gives, which key style it signs with, and what it returns for a contract call.
It works with the Meta Earth Wallet extension, Keplr and ME Pass, always sends zero funds, and never asks for a recovery phrase or a private key.
The results are in [RESULTS.md](RESULTS.md).

## Open it

- Hosted: https://tab-hand-tests.vercel.app
- Locally: `node tools/hand-tests/serve.mjs` from the repository root, then http://127.0.0.1:44090/ (`PORT` may be 44090 to 44099).

The page reads its settings from the link, after `?` or after `#`: `network` (`testnet` or `mainnet`) and `contract` (a `tab-probe` address), for example `?network=mainnet&contract=me1tqwwyth34550lg2437m05mjnjp8w7h5ka7m70jtzpxn4uh2ktsmquphkcj`.

## Files

`index.html`, `app.js` and `style.css` are the page, and `serve.mjs` serves it locally.
`fake-bridge.js` stands in for the ME Pass container when the page itself is being checked: it loads only with `?fakebridge=1`, shows an orange banner and signs nothing.
