# Wallet test results

How ME Pass, the Meta Earth Wallet extension and Keplr derive addresses and sign, measured on 2026-12-13 and 2026-12-14.
Tests 1 and 2 ran in an isolated headless browser with a new wallet made in the official extension.
Tests 3 and 4 ran in ME Pass on a phone, signing on mainnet.
Explorer links are https://www.explorer-testnet.me/en-US/transactions/HASH.

## Test 1: key type, path and address style

### Answer

- Meta Earth's wallets derive keys on path m/44'/118'/0'/0/index for both address styles.
- Standard style: public key type `/cosmos.crypto.secp256k1.PubKey`, address = bech32 "me" of ripemd160(sha256(compressed key)).
- EVM-style (ethsecp256k1) keys: public key type `/ethermint.crypto.v1.ethsecp256k1.PubKey`, address = bech32 "me" of the last 20 bytes of keccak256(uncompressed key without its first byte).
- Both styles come from the same phrase and the same key at the same index; only the address hash differs.
- So older ME Pass wallets show the standard address of the 118 key, and wallets made since ME Pass 4.6.0 the EVM-style address of the same 118 key.
- Coin type 60 is not used: it appears nowhere in the official extension, and the extension's own backup screen says "Meta Earth-series wallets use derivation path 118".
- Shown by a live wallet for the official extension, and by Meta Earth's own wallet code, SDKs and docs for ME Pass.

### Live check with a new extension wallet

- A new wallet made in the official extension 3.5.10 got the EVM-style address `me1nkceghphspwlg2swr2vtkr7q7xwuafyn60evts` (type shown: Keccak-256).
- From its phrase, computed locally with cosmjs 0.38.1 and @noble/hashes:

| Path | Address style | Address | Result |
|---|---|---|---|
| m/44'/118'/0'/0/0 | EVM-style (keccak) | me1nkceghphspwlg2swr2vtkr7q7xwuafyn60evts | MATCH |
| m/44'/118'/0'/0/0 | standard (ripemd) | me17es6tylsdrgm9tpg7dle2mwgfwh7v34zxdqrez | no match |
| m/44'/60'/0'/0/0 | EVM-style (keccak) | me1htln6lcm4zt3kgwszse67l7mxyh8n0y2h3pt97 | no match |
| m/44'/60'/0'/0/0 | standard (ripemd) | me1qgwq9skllz8mqnneadp22xncrj3hhcm8skpck5 | no match |
| m/44'/118'/0'/0/1 | EVM-style (keccak) | me10ystz7els46tk2av2qxcc5vzqz7kalv47p06wn | no match (index 1) |

- On chain, the key in that wallet's first transaction (DFFE0BCA48DA1727BF366654EBF82CF1B0DBC8986D0CD556BA3A714D3C748450) has type `/ethermint.crypto.v1.ethsecp256k1.PubKey`, and the same key gives `me1nkce...60evts` by keccak and `me17es6...xdqrez` by ripemd, matching the 118 rows above.

### Other evidence

- Official extension 3.5.10, read as data: its key code calls `derivePath("m/44'/118'/0'/0/" + index)` and then hashes the key with Sha256 or Keccak-256; its create-wallet flow passes Keccak-256, so new extension wallets are EVM-style by default.
- Its help text says wallets before v3.5 used Secp256k1-Sha256, v3.5 uses Secp256k1-Keccak-256, the ME ID address and the newer address "share the same private key and mnemonic word", and an imported phrase derives 9 addresses in order.
- It treats the EVM-style address of an older ME ID holder as a "sub account" of that ME ID, read from Meta Earth's own address API.
- Official SDKs in the openmetaearth GitHub organisation, which mec.me links: `meta-earth-python-sdk` (`crypto/keys.py`) says "The numeric path is always m/44'/118'/0'/0/index for both identities"; `meta-earth-js-sdk` (`modules/wallet/service.ts`, commit 6008c9a) uses one 118 key with `addressType` `cosmos` or `eth`.
- Official docs (https://docs.mec.me/docs/getting-started-for-developers/account-details): BIP-44 with coin type 118.
- Mainnet chain data, read on 2026-12-13 from REST, 29 distinct signer keys in the last 41 blocks (one on a message whose address field was not the signer, so 28 could be checked):
  - 24 standard keys: every address equals ripemd160(sha256(compressed key)).
  - 4 EVM-style keys: every address equals keccak256 of the uncompressed key, last 20 bytes, for example `me1huzrlzkku2x9dm7pujrwluj23j27c3uzqk7u5d` (tx 72401B71C16A74793592FECEBCD652949868758EE17ABEA541A510BC9DC1D765) and `me1teuv7wtlkesw2asd9nctu63xjjef2cpc5d6lnv` (tx D1C5C2A6EE30B7BB5D57FAD5AB7E7396960D725F7CD9BFF80B4DF5AAA57D63EB).
  - The chain stores EVM-style keys as 33-byte compressed keys, in plain `/cosmos.auth.v1beta1.BaseAccount` accounts.

### Keplr setup that gives the same address (EVM-style import confirmed in Keplr 0.13.53)

- Older ME Pass wallets (standard): `bip44.coinType` 118, no `features`.
- Newer ME Pass wallets (EVM-style): `bip44.coinType` 118, `features: ["eth-address-gen", "eth-key-sign"]`.
- Not coin type 60 for either group.
- One setup cannot serve both groups at once, because Keplr keeps one setup per chain id and `eth-address-gen` switches the address of every account in that wallet.
- Tab's wallets page pairs both styles with path 118.

### Phrase import check in Keplr (2026-12-14)

- Run in a fresh, isolated headless Chrome for Testing 160 profile with both extensions from Google's update service: Meta Earth Wallet 3.5.10 (CRX SHA-256 `5beb3b44...a980`) and Keplr 0.13.53 (CRX SHA-256 `f8668c23...56f5`).
- A new wallet was made in the Meta Earth Wallet extension (Create New Wallet).
- The same 12 words were imported into Keplr (Import an existing wallet, recovery phrase, default path).
- The web app's connect page (testnet, EVM-style selected) suggested ME Network Testnet to Keplr with coin type 118 and `features: ["cosmwasm", "eth-address-gen", "eth-key-sign"]`, and Keplr's Add ME Network Testnet screen was approved.

| Where | Address | Note |
|---|---|---|
| Meta Earth Wallet extension | me1gwj9e3874jzwsh6s2ss3x084zn4f0dquwflt90 | Account 1, Keccak-256; the same address when connected to the app |
| Keplr through the app's connect flow | me1gwj9e3874jzwsh6s2ss3x084zn4f0dquwflt90 | `getKey` algo `ethsecp256k1`; the app labels it EVM-style |
| Computed from the phrase, m/44'/118'/0'/0/0, keccak | me1gwj9e3874jzwsh6s2ss3x084zn4f0dquwflt90 | MATCH |
| Computed from the phrase, m/44'/118'/0'/0/0, ripemd | me1u98tsjlqrlmlsnfz39fqpxtgujr7djw05y07fx | the standard address of the same key |

- Result: one phrase from the official extension gives the same EVM-style address in the extension and in Keplr set up the way Tab's app suggests (`deploy/records/testnet-keplr-import.json`).

### Result

- Address match: go, with path 118 for both groups.
- A live wallet shows it for EVM-style extension wallets; the extension code, the SDKs, the docs and the mainnet address checks show it for standard-style wallets and ME Pass.
- Keplr signing for EVM-style accounts: our own client code handles it (`MeSigningClient`, see the adapter section); confirmed in Keplr 0.13.53 on testnet (tx 9D7DA801...AFB56, `deploy/records/testnet-keplr.json`).
- Phrase import: a phrase made in the official extension gives the same EVM-style address in Keplr 0.13.53 set up by the app (2026-12-14 check above).
- For ME Pass phone wallets the match is shown by Meta Earth's code, SDKs and the mainnet address checks; the owner's own ME Pass wallet signed on mainnet with the EVM-style key this setup gives.
- Tab supports ME Pass, the Meta Earth Wallet extension and Keplr.

## Test 2: Meta Earth Wallet extension on testnet

### Official source and version

- Verified official: https://www.mec.me/en-US/me-pass has an "Extension" download button whose target is https://chromewebstore.google.com/detail/meta-earth-wallet/baokghoddjopfpobfonciijjedpfbnfc.
- https://docs.mec.me also links a store search for "Meta Earth Wallet", which returns only that item.
- Store listing: version 3.5.10, updated 2026-11-16, offered by `me.git.1020`.
- The older ID `ifedpjnndppciiodbhmaohidoocmiomp` (version 2.1.4) is gone: its store page is empty and Google's update service returns no package for it.
- The package came from Google's update service, and its SHA-256 matched Google's answer (5beb3b44bdc6fcd9eae21d9a12a29112e52ede1bb489a3880e33221ebe32a980).
- It was loaded unpacked from that package into a headless Chromium 160 with a new profile, with the store's `_metadata` folder removed and the store's own publisher key added to the manifest, so the extension ID is the store ID.

### Part A: one plain transaction

- `window.meWallet` was found on https://tab-hand-tests.vercel.app/?network=testnet&contract=me1pnt3azljgwg2jndcnahx7u2w5w958gu3yzuayhs2rwe7zaj873pq7vt4gl, with methods `connect`, `disconnect`, `estimateGasFee`, `getAccount`, `getStakingDetail`, `off`, `on`, `requestTransaction`.
- The extension was switched to "Meta Earth Testnet" from the network picker behind its top-left icon, and its address was funded with 0.02 MEC from the deployer (tx 7BC1151ED83E9F3D8B4B811E5220CB49066029E635277114A225878B711B1F11).
- `connect("{}")` opened an "Authorization Link" window naming the page's origin and the address; after Confirm it answered `{"status":"success","addressList":["me1nkceghphspwlg2swr2vtkr7q7xwuafyn60evts"]}`.
- `requestTransaction` sent exactly: `{"transactionType":"ContractExecution","initiatingAddress":"me1nkceghphspwlg2swr2vtkr7q7xwuafyn60evts","contractAddress":"me1pnt3azljgwg2jndcnahx7u2w5w958gu3yzuayhs2rwe7zaj873pq7vt4gl","msg":"{\"whoami\":{}}"}`.
- The "Confirm Transaction" window showed the requesting page, 0 MEC, sender and signing address, balance, "GasFee 0.00010617 MEC", the contract, the message and the memo; it showed no network name and no payer or sponsor line.
  Confirm stays disabled until "I have verified the accuracy of this transaction" is ticked.
- The answer after 24.7 s was `{"txHash":"DFFE0BCA48DA1727BF366654EBF82CF1B0DBC8986D0CD556BA3A714D3C748450"}`.
- On testnet at height 5817573: code 0, gas used 196,503 of 385,142, fee 10,617 umec, payer empty, granter empty, signer key `/ethermint.crypto.v1.ethsecp256k1.PubKey`, and the probe emitted `action=whoami`, `address=me1nkce...60evts`, `found=false`, `tier=0`.
- So `whoami` works for an address with no ME ID; the extension's simulation did not block it.

### Part B: fee granter

- The deployer `me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m` granted the extension address a `BasicAllowance` of 1,000,000 umec (0.01 MEC) expiring 2026-12-14T01:16:59Z (tx 02DAE150929AA69B3C3BDF6B0E5F7CC6294A3078F6C5159E4515A4D9F9C32E1F); the page's "Show fee allowances" listed it.
- One transaction per field name, each with the deployer address as the value, all code 0:

| Extra field | Tx hash | Fee (umec) | `fee.payer` | `fee.granter` |
|---|---|---|---|---|
| `feeGranter` | 2CCC6DB5C576050BBD4B8E16EE4E20BF80B8B696813891BDB688BF8F9730093E | 10972 | empty | empty |
| `granter` | 5768C54CDFA4ADD48AFB14FCE325FF4FC26D6318F56D5F8D06571DD27A0CCF29 | 10733 | empty | empty |
| `feePayer` | 7F8A4592BD54947FD87FCE16A2CA8B6CBE510FFE1ADB0B05DB5A2C8A6EB275F9 | 10540 | empty | empty |

- The allowance was still 1,000,000 umec afterwards, and the extension address paid all four fees itself (2,000,000 to 1,957,138 umec).
- The cause is in the extension code: for `ContractExecution` it keeps only `transactionType`, `initiatingAddress`, `contractAddress`, `msg`, `funds` and `memo`, and drops every other field before signing.

### Errors seen

- `AUTH_POPUP_OPEN_FAILED` ("Authorization popup could not be opened") on the first try: the extension places its window at the right edge of the current browser window, and the browser refuses a window that is mostly off screen.
  It worked once the screen was large enough; a person whose browser window hangs off the screen edge may see the same error.

### Result

- Go: the extension is the desktop default; `connect` and one `ContractExecution` landed on testnet with code 0, signed with an EVM-style (ethsecp256k1) key.
- Sponsored fees on the extension path: no field name reaches `fee.granter` or `fee.payer`, so people there pay a small fee in MEC.

## Tests 3 and 4: ME Pass portal and signing inside ME Pass

- ME Pass's JSBridge runs in the phone app, so both tests ran on a phone.
  1. Test 3: QR login at https://mepassportal-open.mec.me/en-US/login, developer verification, one app with a development version and experience addresses added, then the page opened in ME Pass and "Ask ME Pass: getUserInfo" pressed.
  2. Test 4: in the same page inside ME Pass, "Send one sendAuthSign" pressed once with zero funds against the mainnet probe me1tqwwyth34550lg2437m05mjnjp8w7h5ka7m70jtzpxn4uh2ktsmquphkcj, approved, and the log copied.

### The phone run, 2026-12-14

- Phone: iPhone 12 Pro, iOS 17, ME Pass 4.6.9; viewport 390 x 844 CSS px, safe areas top 47 and bottom 34; channel `window.webkit.messageHandlers.jsToApp`.
- Test 3 passed: Tab opened inside ME Pass, and `getUserInfo` returned the address, with an empty `methodId`, so answers are matched by method.
- Test 4: ME Pass signs and does not send.
  After the approval it answers three times (methods `sendAuthSign`, `authSign` and `sendAuthSignEncryption`), each `authSignResult: "SUCCESS"` with `txnData` a JSON string of `{signatures, auth_info_bytes, body_bytes}` in base64.
  ME Pass chose the fee (10,273 umec, gas 500,000, no granter), took the sequence from the chain, signed with `/ethermint.crypto.v1.ethsecp256k1.PubKey`, and wrote the contract message pretty-printed.
- TxRaw assembled from those parts landed on mainnet with code 0: [ED445DDD...260A](https://explorer.mec.me/en-US/transactions/ED445DDDD64F92F025467F82D05C513CF1C0715631186E9E0D2DD66B99DB260A), the first ME Pass-signed Tab transaction; the probe found the signer's ME ID inside it (KYC level 2, tier 2).
- Testnet is not reachable through ME Pass: it signs for mainnet only.
- What the app does with it: Tab checks the signed body is exactly the call it asked for and broadcasts it once on mainnet (`apps/app/src/signer/mepass.ts`, `packages/chain/src/tx/signed-parts.ts`).
- Layout: ME Pass draws its own capsule (a "..." menu and a close button) at the top right in the row under the status bar; Tab's masthead now shares that row, and Tab opens light inside ME Pass because the capsule cannot be seen on a dark page.

## Consequences for the signer adapter

- `mewallet`: request fields are exactly `transactionType`, `initiatingAddress`, `contractAddress`, `msg` (a JSON string), `funds` (a JSON string, left out for zero) and `memo`; set `supportsFeeGranter` to false; the answer is `{"txHash": ...}`, or `{"status":"error","code":...}`.
- New desktop users will mostly be EVM-style: the extension makes EVM-style wallets by default.
- Treat every ME address as possibly EVM-style: read the account's `pub_key` `@type` before signing or showing a key type.
- cosmjs 0.38.1 cannot read such an account: `StargateClient.getAccount("me1huzrlzkku2x9dm7pujrwluj23j27c3uzqk7u5d")` on mainnet throws "Pubkey type URL '/ethermint.crypto.v1.ethsecp256k1.PubKey' not recognized".
  Any client that reads or signs for such an account needs its own `accountParser`.
- cosmjs 0.38.1 also writes the wrong key type when it signs for an EVM-style signer: run offline, `SigningCosmWasmClient.sign` with a signer reporting `algo` `ethsecp256k1` (or `eth_secp256k1`) puts `/cosmos.evm.crypto.v1.ethsecp256k1.PubKey` into the auth info.
  Keplr 0.13.53 reports `ethsecp256k1` from `getKey` but `secp256k1` from its offline signer's `getAccounts`, so the app takes the key type from `getKey` (`withKeyAlgo` in `apps/app/src/signer/keplr.ts`).
  A testnet `/simulate` call (nothing broadcast) rejects that type with "unable to resolve type URL", and gets past decoding with `/ethermint.crypto.v1.ethsecp256k1.PubKey`.
  So the adapter must build the auth info itself for EVM-style signers, as the official js-sdk does in `me-client-utils/eth-secp256k1.ts`.
- An older ME ID holder's EVM-style address is a sub-account of that ME ID.
  The probe answered `found=false` for an address without an ME ID and `found=true` for the owner's EVM-style main address; people register from the main address that holds their ME ID.
- Agent and service keys use the standard style, where cosmjs works unchanged.
