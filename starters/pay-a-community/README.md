# pay-a-community

Shares a pool of MEC or USDT among the people who helped, by points, and pays only verified people.

You keep a list of who did what.
This turns it into a [payout round](https://docs.tabai.tech/concepts/rounds): the pool sits in a contract, the approvers you name approve that exact list, and only then can anybody be paid, each to an active ME ID of your region.
Whatever is not paid comes back.

| File | What is in it |
|---|---|
| [`helpers.json`](helpers.json) | Who helped: address, points and a note |
| [`round.json`](round.json) | The pool, the region, the approvers and the deadlines |
| [`split.mjs`](split.mjs) | Your rule for who gets what, exact to the last unit. This one goes by points |
| [`pay.mjs`](pay.mjs) | Checks the list, and with `--send` creates the round |
| [`names.mjs`](names.mjs) | Names the round's files, writes the list for the approvers, and keeps other people's text from steering your terminal |
| [`split.test.mjs`](split.test.mjs), [`names.test.mjs`](names.test.mjs) | The tests |

## See who would be paid

It needs Node 22.11 or later, and no key.

```sh
npm install
npm run check
```

```text
Contract me1jpgttdy94c097zw7t6wvweagldueuajfall2x8dq08dcww4fkefs8494dw on testnet, Tab's own
pays   0.18 MEC (18000000 umec)  me1gq79xfsgjc9jlsr0lwseeea70xzjnxq0t9mhdz  ME ID 2612139414807, KYC level 1, region me_earth
pays   0.075 MEC (7500000 umec)  me1druq45u07kg89z52xkm64qtscj38avqjjk4lmh  ME ID 2612137923398, KYC level 1, region me_earth
SKIPS  0.045 MEC (4500000 umec)  me1exwqf4mdj9jfqt4gtsf90ejpcztgedg6ke455m  no ME ID on this address (a sub-account has none of its own; the main ME Pass address does)
```

These are testnet addresses, read live.
The third has no ME ID, so a round would not pay it, and `create` stops and says so until you take it out.

## Create the round

1. Put your people in `helpers.json`: each one's **main** ME Pass address, the one that holds their ME ID.
2. Fill in `round.json`.
   `region` is the region of the payees' ME IDs.
   Test ME IDs from the [faucet](https://www.mec.me/en-US/faucet) are all in `me_earth`; on mainnet a country has its three letters, such as `ken`.
   A round needs 2 to 9 approvers, each with an ME ID of their own, and at least two approvals.
3. Put the creator's mnemonic in a file only you can read, and make sure the address holds the pool and a little MEC for fees.

```sh
chmod 600 creator.mnemonic
KEY_FILE=creator.mnemonic npm run create
```

It writes a record of the round beside your files before it sends anything, in a file such as `december-helpers-<12 letters and digits>.round.json`.
If it stops halfway, run it again: it finds out what landed and sends only the rest, and it stops if the record pays anything but your list.
Keep that record until the round is closed, and give each round a title of its own, because the record is named after it.

It then prints what to send your approvers: the tree file, a `.list.csv`, and one command.
The tree file holds every address and amount, and only a hash of each note, so the notes are in the `.list.csv`: send that one privately.
Each approver's copy checks both against the chain, shows who is paid, how much and why, and refuses to sign anything else.

Once enough of them have approved, anyone can pay everybody and close the round:

```sh
npx -y @trytabai/sdk round claim <id> --tree <the file> --key-file <any key> --broadcast
npx -y @trytabai/sdk round close <id> --key-file <any key> --broadcast
```

`npx -y @trytabai/sdk round status <id>` says where it stands.
All of this runs on Tab's own contract.
If you have put `tab-rounds` on chain yourself, set `TAB_ROUNDS_ADDRESS` for `pay.mjs` and for every command after it; the first line `pay.mjs` prints says which contract it uses.
The approvers can use the [Tab app](https://tabai.tech/rounds) in place of the command, if the tree is published there.

Who is paid and how much is public on chain.
A note is not, but its hash is in the tree, and a short note can be guessed from that: keep secrets out of notes.

## Licence

Apache-2.0: use it in anything, and keep the notice.
