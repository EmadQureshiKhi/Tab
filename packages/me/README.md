# @trytabai/me

Every ME Network wallet behind one interface: ME Pass, the Meta Earth Wallet extension, Keplr, or a key your own server holds.
Connect one, ask it to sign a contract call, and find out what happened in a block.
Read the ME ID behind any address: is there a verified person, and how far were they verified.

It works in any page, with or without a framework, and in Node 22.11 or later.
Whatever asks a wallet or the network never throws: it answers `{ ok: true, value }` or `{ ok: false, error }`, where the error carries a `code` for your program, and a `message` and a `hint` you can show to a person as they are.

```sh
npm install @trytabai/me
```

## A whole page

This page lists the wallets, connects one, reads the person's ME ID and signs one harmless call.
The call goes to a public contract that looks up the caller's ME ID on chain and writes what it found into the transaction, so it costs only the network fee.

```html index.html
<!doctype html>
<html lang="en">
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>Who am I on ME Network?</title>
  <p id="wallets"></p>
  <p id="said" role="status">Choose a wallet.</p>
  <script type="module" src="/app.js"></script>
</html>
```

```js app.js
import { connectWallet, detectWallets, eventAttribute, readMeId, tierOf } from "@trytabai/me";

const appName = "Who am I";
const proxy = "/api/me-chain";
const contract = {
  mainnet: "me1tqwwyth34550lg2437m05mjnjp8w7h5ka7m70jtzpxn4uh2ktsmquphkcj",
  testnet: "me1yg603fzc5cfhw5qhudzfzqddlux6qx2eckmvfjr80fkzn8t2cjcssjep5z",
};

const say = (text) => (document.querySelector("#said").textContent = text);
const explain = (error) => say(`${error.message} ${error.hint}`);

async function whoAmI(kind) {
  // ME Pass signs for Mainnet only; the browser wallets sign for Testnet too.
  const network = kind === "mepass" ? "mainnet" : "testnet";

  const connected = await connectWallet(kind, { network, appName, proxy });
  if (!connected.ok) return explain(connected.error);
  const wallet = connected.value;

  const id = await readMeId(wallet.address, { network, proxy });
  if (!id.ok) return explain(id.error);
  say(`${wallet.address} is ${tierOf(id.value) > 0 ? "a verified person" : "not a verified person"}. Approve the call in ${wallet.name}.`);

  const done = await wallet.execute(contract[network], { whoami: {} });
  if (!done.ok) return explain(done.error);
  say(`Block ${done.value.height} says ${wallet.address} is tier ${eventAttribute(done.value.events, "wasm", "tier")}.`);
}

function listWallets() {
  const buttons = detectWallets({ appName }).map(({ kind, name, available, reason }) => {
    const button = document.createElement("button");
    Object.assign(button, { textContent: name, disabled: !available, title: reason ?? "", onclick: () => whoAmI(kind) });
    return button;
  });
  document.querySelector("#wallets").replaceChildren(...buttons);
}

// Wallets add themselves to a page while it loads, and ME Pass on some phones a moment later.
listWallets();
addEventListener("load", listWallets);
addEventListener("flutterInAppWebViewPlatformReady", listWallets);
```

The server hands out the page and stands between it and Mainnet ([why](#mainnet-needs-a-proxy)):

```js server.js
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createChainProxy, nodeListener } from "@trytabai/me/proxy";

const chain = nodeListener(createChainProxy({ basePath: "/api/me-chain" }));

createServer(async (request, response) => {
  if (request.url.startsWith("/api/me-chain/")) return chain(request, response);
  const file = request.url === "/" ? "index.html" : request.url.slice(1);
  const type = file.endsWith(".js") ? "text/javascript" : "text/html; charset=utf-8";
  // Only the page and its bundle: a flat list of names, so no path can climb out.
  if (!/^[\w-]+\.(js|html)$/.test(file)) return response.writeHead(404).end();
  try {
    const body = await readFile(`public/${file}`); // read before the 200: a head can be written only once
    response.writeHead(200, { "content-type": type }).end(body);
  } catch {
    response.writeHead(404).end();
  }
}).listen(process.env.PORT ?? 8080);
```

```sh
npm install @trytabai/me esbuild
mkdir public && mv index.html public
npx esbuild app.js --bundle --splitting --minify --format=esm --outdir=public
node server.js
```

Keep `--splitting`, or your bundler's own name for it (Vite, webpack and Next.js split by default).
Each wallet's code then loads when a person chooses that wallet, and it matters: Keplr needs a signing library many times the size of everything else.

| Downloaded | Minified | Compressed (gzip) |
| --- | --- | --- |
| The page above, before a wallet is chosen | 60 KB | 23 KB |
| Choosing the extension adds | 3 KB | 2 KB |
| Choosing ME Pass adds | 138 KB | 25 KB |
| Choosing Keplr adds | 1.7 MB | 334 KB |

## In React

```jsx use-me-wallet.jsx
import { useCallback, useState } from "react";
import { connectWallet } from "@trytabai/me";

/** `const { wallet, error, busy, connect } = useMeWallet("testnet")`, then `onClick={() => connect("keplr")}`. */
export function useMeWallet(network) {
  const [state, setState] = useState({ busy: false });
  const connect = useCallback(async (kind) => {
    setState({ busy: true });
    const answer = await connectWallet(kind, { network, proxy: "/api/me-chain" });
    setState(answer.ok ? { busy: false, wallet: answer.value } : { busy: false, error: answer.error });
  }, [network]);
  return { ...state, connect };
}
```

## In a script or a back end

`keyWallet` gives a key of your own the same interface.
Read the phrase from a file or a secret store, never from your code.
The address needs a little MEC for the network fee.

```js whoami.js
import { readFile } from "node:fs/promises";
import { eventAttribute, keyWallet } from "@trytabai/me";

// node whoami.js <file with the phrase> [evm]
const mnemonic = (await readFile(process.argv[2], "utf8")).trim();
const opened = await keyWallet({ mnemonic }, { network: "testnet", keyStyle: process.argv[3] === "evm" ? "evm" : "standard" });
if (!opened.ok) throw opened.error;

const contract = "me1yg603fzc5cfhw5qhudzfzqddlux6qx2eckmvfjr80fkzn8t2cjcssjep5z";
const done = await opened.value.execute(contract, { whoami: {} });
if (!done.ok) throw done.error;
console.log(`${opened.value.address} is tier ${eventAttribute(done.value.events, "wasm", "tier")}: ${done.value.hash} in block ${done.value.height}`);
```

Whatever is not a contract call goes through `submitMessages`, as a list of the chain's own messages that succeed or fail together.
This one pays a person:

```js send.js
import { readFile } from "node:fs/promises";
import { keyWallet, waitForTx } from "@trytabai/me";

// node send.js <file with the phrase> <the me1 address to pay>
const mnemonic = (await readFile(process.argv[2], "utf8")).trim();
const opened = await keyWallet({ mnemonic }, { network: "testnet" });
if (!opened.ok) throw opened.error;

const fromAddress = opened.value.address;
const amount = [{ denom: "umec", amount: "100000" }]; // 0.001 MEC
const sent = await opened.value.submitMessages([{ typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: { fromAddress, toAddress: process.argv[3], amount } }]);
if (!sent.ok) throw sent.error;

const done = await waitForTx(sent.value.hash, { network: "testnet" });
if (!done.ok) throw done.error;
console.log(`paid in block ${done.value.height}: ${sent.value.hash}`);
```

Keplr has it too: ask `signsAnyMessage(wallet)` first, as the other wallets sign contract calls only.

## What each wallet can do

The same facts are data: `wallet.supports`, or `WALLETS.keplr` before anyone connects.

| | ME Pass | Meta Earth Wallet extension | Keplr | `keyWallet` |
| --- | --- | --- | --- | --- |
| Kind | `mepass` | `mewallet` | `keplr` | `key` |
| Where | inside the ME Pass app | a desktop browser | a browser | Node |
| Networks | Mainnet | Mainnet and Testnet | Mainnet and Testnet | Mainnet and Testnet |
| The network is chosen by | ME Pass | the person, in the extension | your page | your code |
| Contract calls, with coins attached | yes | yes | yes | yes |
| A memo (`memo`) | no | yes | yes | yes |
| Someone else pays the fee (`feeGranter`) | no | no | yes | yes |
| A ceiling for the fee (`maxFee`) | no | no | yes | yes |
| Any other message (`submitMessages`) | no | no | yes | yes |
| Address style | does not say | does not say | `wallet.keyStyle` | `wallet.keyStyle` |

What a wallet cannot do is refused with the code `unsupported` before the person is asked, never dropped in silence.

## The interface

| Call | Answers |
| --- | --- |
| `detectWallets({ appName })` | Each wallet, whether it is here, and if not, why, as a sentence |
| `connectWallet(kind, { network, proxy, appName })` | A wallet: `address`, `name`, `keyStyle`, `supports`, `execute`, `submit` |
| `keyWallet({ mnemonic }, { network, keyStyle })` | The same, over a key you hold |
| `wallet.execute(contract, msg, funds, { memo, feeGranter, maxFee, onHash })` | Signs, sends, waits for the block, and checks that what is in it is this call: `hash`, `height`, `events` |
| `wallet.submit(contract, msg, funds, { memo, feeGranter, maxFee, onHash })` | Signs and sends: `hash`. Follow it yourself |
| `signsAnyMessage(wallet)` | Whether it also has `submitMessages(messages)`, for messages that are not a contract call |
| `followTx(hash, { network, onUpdate })` | Every step of a transaction: `pending`, `included`, `final`, `failed` or `not_found` |
| `waitForTx(hash, { network })` | The transaction in its block, or the reason it failed |
| `eventAttribute(events, type, key)` | One value a contract wrote into its events |
| `readMeId(address, { network })` | The ME ID (`active`, `kycLevel`, `regionId`, ...), or `null` when there is none |
| `tierOf(id)` | 0 for no verified person, 1 for KYC level 1, 2 for level 2 and above |
| `formatBaseUnits`, `parseDisplayAmount`, `MEC`, `USDT` | Amounts between a person's words and base units |

Coins are `{ denom, amount }` in whole base units: `umec` has 8 decimals, so 1 MEC is `"100000000"`.
USDT is `uusdt`, 6 decimals, on Mainnet only.

With Keplr or a key of your own, the network fee follows from what the network's node says.
One above 0.01 MEC, about a hundred times what a contract call costs, is refused before anything is signed (`fee_too_high`); `maxFee`, a bigint in `umec`, sets another ceiling.

`onHash` is given the hash before the transaction is sent, so your app can keep it first: when it throws, nothing is sent (`not_recorded`).
A key that has to sign again calls it again, and the last hash is the one that was sent.
A wallet that sends by itself, as the extension does, can only give the hash afterwards, and what `onHash` throws then changes nothing.

An error's `code` is one of `bad_input`, `rejected`, `timeout`, `unavailable`, `popup_blocked`, `unsupported`, `wrong_address_style`, `wrong_network`, `needs_proxy`, `node_unreachable`, `account_not_found`, `insufficient_funds`, `fee_grant_unavailable`, `fee_too_high`, `refused_by_chain`, `not_what_was_asked`, `not_recorded`, `already_sent`, `not_in_block`, `other_call_in_block` and `unknown_answer`.
When a transaction was sent before something failed, `error.txHash` is its hash.
`JSON.stringify(error)` keeps the code, the message, the hint and the hash, so an error can go into a log or an API's answer as it is.

## Opening your app inside ME Pass

ME Pass opens a web page of yours as a mini program and gives it a bridge; `detectWallets` finds it, and the page above needs no change.

1. Host the page on public https.
2. Log in at the [ME Pass Open Platform](https://mepassportal-open.mec.me/en-US/login) by scanning its code with ME Pass, and complete developer verification.
3. Create an app: a name, a square logo, a one-line description, your page's https address as the callback address, and up to 10 ME addresses of people who may try it before it is reviewed.
4. Create a version with service loading, and give it your page's address.
   If the form asks for a zip as well, one holding a page that forwards to yours will do.
   People on that list can then open it by scanning the version's code with ME Pass.

`@trytabai/me/mepass` has what such a page needs beyond signing.
ME Pass shows it full screen with no tabs, so give people a way out, and open links that would leave your site in the phone's own browser.

```js in-me-pass.js
import { inMePass } from "@trytabai/me";
import { closeMiniApp, openOutside } from "@trytabai/me/mepass";

export async function leave() {
  const closed = inMePass() ? await closeMiniApp() : undefined;
  if (closed?.ok !== true) history.back();
}

export async function openLink(url) {
  const opened = inMePass() ? await openOutside(url) : undefined;
  if (opened?.ok !== true) location.assign(url);
}
```

The same subpath exports the bridge itself (`sharedBridge`, `observeSharedBridges`), with secrets and personal fields masked in its trace, for a page that shows what ME Pass answered.

## Mainnet needs a proxy

Testnet answers any page over https.
Mainnet's public nodes are plain http at a bare IP address and send no CORS header on REST, so a browser will not let a page call them.
`@trytabai/me/proxy` is the piece of your own server in between; name its path as `proxy`, or a call answers `needs_proxy`.

Next.js:

```ts app/api/me-chain/[...path]/route.ts
import { createChainProxy } from "@trytabai/me/proxy";
const proxy = createChainProxy({ basePath: "/api/me-chain", client: { header: "x-forwarded-for" } });
export { proxy as GET, proxy as POST };
```

A plain Node server, or Express:

```js node-proxy.js
import { createServer } from "node:http";
import { createChainProxy, nodeListener } from "@trytabai/me/proxy";
export const server = createServer(nodeListener(createChainProxy({ basePath: "/api/me-chain" })));
```

It is not an open relay.
It passes the reads a wallet page makes and the one call that sends a transaction, and nothing else.
It caps sizes, and limits each client to 240 reads and 12 broadcasts a minute; a request it refuses counts as a read.
Every answer is JSON, and a node's redirect is not followed.
`client` names the header your host writes the visitor's address in.
Name one only when your own infrastructure writes it: on Vercel that is `x-forwarded-for`.
With none, the connection's own address counts, which is right for a server with nothing in front of it.

## Things that go wrong

- **Connect from a click.**
  The extension and Keplr open a window, and a browser blocks one that no click asked for (`popup_blocked`).
- **Look for wallets late.**
  A wallet adds itself to the page while it loads, so look when the person presses Connect, or again after `load`.
- **One key, two addresses.**
  ME Pass gives new wallets an EVM-style address; older ones have a standard one, and the same phrase gives both.
  Keplr is set up with the EVM style unless you pass `keyStyle: "standard"`, and it keeps the first setup it was given for a network: compare `wallet.keyStyle` with what you asked for, and tell the person to remove ME Network from Keplr's chain list to change it.
- **ME Pass signs and does not send.**
  It hands back the signed transaction.
  This package checks that it is exactly the call you asked for, signed by the person's own key, and sends it once; anything else is `not_what_was_asked`, and nothing is sent.
- **The extension signs and sends.**
  It hands back only a hash, so what it sent can be compared with your call only once it is in a block.
  `execute` does that, with every wallet, and answers `other_call_in_block` when the signer, the contract, the message or the coins differ.
  After `submit` that is yours to do: `followTx` gives the transaction's `messages`.
- **The same call twice can be one transaction.**
  Signed again before the first is in a block, it comes out as the very same transaction, and the network takes that once.
  The second then answers `already_sent` with the first one's hash, and is never a success of its own.
  To pay the same amount to the same person again, wait for the first one's block or, where the wallet takes one, give the second a `memo` of its own.
- **After an unclear answer, look before you try again.**
  When the extension times out or fails without a clear refusal, it may have sent the transaction, and its activity list says.
- **ME Pass and the extension choose the network.**
  ME Pass signs for Mainnet.
  The extension signs for whichever network it is set to and does not tell the page, so a call can land on the other network: `not_in_block` says so.
- **`not_in_block` is not a failure.**
  The transaction was sent and may still land.
  Look up `error.txHash` before asking the person to sign again.
- **An outage is not "no ME ID".**
  `readMeId` answers `null` only when the chain said there is none.
  An error means nobody knows, so never treat it as unverified.
  The chain says "none" with HTTP 500, so a browser's console shows a red line for it; nothing is wrong.
- **A tier says who is verified, not who is trustworthy.**
  It is one fact about identity.

## Licence

Apache-2.0.
See `LICENSE` and `NOTICE`.
