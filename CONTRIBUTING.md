# Contributing

Read the [README](README.md) first for the architecture and the commands.
Then read `contracts/INTERFACES.md` and `contracts/EVENTS.md`, which are the contract between every part.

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

`pnpm install`, `pnpm build`, `pnpm typecheck`, `pnpm lint`, `pnpm test`; in `contracts/`: `cargo +1.81.0 test --workspace`, clippy with `-D warnings` and `fmt --check`.
