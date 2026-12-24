# Contributing

Read the [README](README.md) first for the architecture and the commands.
Then read `contracts/INTERFACES.md` and `contracts/EVENTS.md`, which are the contract between every part.

## Licences and what you contribute

The repository has two licences.

- **The kit** is open source under Apache-2.0: everything in `packages/`, the crates `contracts/packages/me-id` and `contracts/packages/me-testing`, and the projects in `starters/`.
  Each of those directories carries its own `LICENSE`.
- **Everything else** (the contracts, the apps, the deployment) is source-available under PolyForm Noncommercial 1.0.0, in the root [`LICENSE`](LICENSE).

A change to the kit is contributed under Apache-2.0, as section 5 of that licence says, and needs nothing signed.
For a change anywhere else, open an issue first, so we can agree how it is licensed before you spend time on it.

Good first contributions are the ones other ME Network projects run into: a wallet that answers differently from what `@trytabai/me` expects, a message `@trytabai/explain` does not know, a starter that did not run on your machine.
Open an issue with what you ran and what you saw; a transaction hash helps more than a screenshot.

## Versions

The kit's packages are at `0.x`: a minor version may change an exported name or a type, and its release notes say so; a patch version never does.
The `/v1` routes of the public data API only gain fields and routes.
Contract messages and events change only with a contract version, announced on the docs' [Contracts](https://docs.tabai.tech/contracts) pages before it can apply on mainnet.

## Rules

- Run `pnpm verify` before a merge; `pnpm verify:chain` checks the deployment and the run records alone.
- Never commit `.env` files or keys, and never print a mnemonic or private key.
- Report a suspected vulnerability privately, as [SECURITY.md](SECURITY.md) says, never in a public issue.
- Use only the ports in the docs' port table (`apps/docs/content/docs/getting-started.mdx`, Ports); never a framework default.
- Every exported SDK function returns a `Result` and never throws.
- Never hand-edit generated files (`contracts/schema/`, `contracts/EVENTS.md`, `packages/chain/src/generated/`, `apps/app/src/config/deployments.ts`) or the lockfiles; regenerate them with their scripts.
- Contracts build only with Rust 1.81.0 through `contracts/scripts/build.sh`; any change to a shared crate changes the bytes of every contract, so rebuild and check `deploy/checksums.txt` after it.
- Testnet transactions are fine; mainnet transactions go through `deploy/mainnet.mjs` with an approved batch id.
- Markdown: one sentence per line in long files.

## Checks

`pnpm install`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`; `pnpm test:packed` when you touch a published package (it installs each one outside the repository, imports it and bundles it for a browser); in `contracts/`: `cargo +1.81.0 test --workspace`, clippy with `-D warnings` and `fmt --check`.
