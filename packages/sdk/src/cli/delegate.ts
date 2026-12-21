/**
 * Delegated settlement from the command line: `tab delegate grant|revoke|list`
 * and the delegate's `tab settle --as <owner>`.
 *
 * A person lets another address (their own spare key, a keeper, a service
 * they trust) settle their tabs on tab-book with the person's own funds,
 * through the chain's authz module: a contract execution authorization on
 * tab-book only, for `settle_own` and `settle_batch_own` only (tab-book
 * refuses both for any tab but the person's own), with a budget and an
 * expiry. The delegate never holds the person's key and pays only its own
 * network fees. `list` marks a legacy grant (plain `settle` or
 * `settle_batch`), which lets a delegate pay anyone's tabs. (This is not tab-book's agent delegate keys, which sign
 * metering claims for an agent.)
 *
 * Keys, never printed:
 * - `grant` and `revoke` sign as the person: `--key-file <path>` (a mode 600
 *   mnemonic file) or `TAB_OWNER_MNEMONIC_FILE`. The agent key
 *   (`TAB_AGENT_MNEMONIC_FILE`) is never used for these.
 * - `settle --as` signs as the delegate: `--key-file` or
 *   `TAB_DELEGATE_MNEMONIC_FILE`.
 * - `--key-style evm` (or `<PREFIX>_KEY_STYLE=evm`) for an EVM-style ME
 *   address; the default is the standard style.
 *
 * Nothing here is an MCP tool: a model can neither grant nor use a grant.
 * `settle --as` is a dry run unless `--broadcast` is given, like `settle`.
 */

import {
  loadKey,
  loadKeyFromEnv,
  MeSigningClient,
  keySigner,
  planDelegatedSettlement,
  queryContractExecutionGrants,
  revokeSettleGrantMessage,
  sendDelegatedSettlement,
  isLegacySettleGrant,
  settleAllowance,
  settleGrantMessage,
  TabBook,
  type ContractExecutionGrant,
  type MeChainClient,
  type MeKey,
  type MeKeyKind,
  type SettleMessageKey,
} from "@tabai/chain/node";
import { isMeAddress, ok, type Result } from "@tabai/shared";

import { fail } from "../errors.js";
import { parseExpiry } from "../mcp/authorise.js";
import { createChainContext, type McpChain } from "../mcp/chain-context.js";
import type { TabMcpSettings } from "../mcp/settings.js";

/** How long a settlement grant lasts when nothing else is said. */
export const DEFAULT_DELEGATE_EXPIRY = "7d";

export interface DelegateIo {
  out(line: string): void;
  err(line: string): void;
}

export interface DelegateFlags {
  readonly positional: readonly string[];
  readonly values: Readonly<Record<string, string>>;
  readonly booleans: ReadonlySet<string>;
}

export interface DelegateOptions {
  readonly io: DelegateIo;
  readonly settings: TabMcpSettings;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly chain?: McpChain;
  /** Builds the signing client for a key; a test hands in the fake chain's. */
  readonly signingFor?: (key: MeKey, chain: McpChain) => unknown;
  readonly allowBroadcast?: boolean;
  readonly now?: () => number;
}

const bigints = (_key: string, value: unknown): unknown => (typeof value === "bigint" ? value.toString(10) : value);

/** The key for `role`: `--key-file`, else `<prefix>_MNEMONIC_FILE` (or `_MNEMONIC`, `_PRIVATE_KEY`). */
export async function keyFor(flags: DelegateFlags, env: DelegateOptions["env"], prefix: "TAB_OWNER" | "TAB_DELEGATE" | "GATEWAY_OPERATOR"): Promise<Result<MeKey>> {
  const styleText = (flags.values["key-style"] ?? env[`${prefix}_KEY_STYLE`] ?? "standard").trim();
  if (styleText !== "standard" && styleText !== "evm") return fail("VALIDATION", "KEY_STYLE_INVALID", "--key-style is standard or evm");
  const kind: MeKeyKind = styleText === "evm" ? "ethsecp256k1" : "secp256k1";
  const file = flags.values["key-file"];
  const loaded = file !== undefined ? await loadKey({ mnemonicFile: file }, { kind }) : await loadKeyFromEnv(env, prefix, { kind });
  if (!loaded.ok) return fail("VALIDATION", "KEY_UNAVAILABLE", `${loaded.error.message}${file === undefined ? ` (or pass --key-file <path>)` : ""}`);
  return loaded;
}

export function signingFor(options: DelegateOptions, key: MeKey, chain: McpChain): MeSigningClient {
  const built = options.signingFor?.(key, chain);
  return (built as MeSigningClient | undefined) ?? new MeSigningClient(chain as MeChainClient, keySigner(key));
}

function describeGrant(grant: ContractExecutionGrant, book: string): string {
  const entry = grant.grants.find((candidate) => candidate.contract === book) ?? grant.grants[0];
  if (entry === undefined) return "no contract grant";
  const limit =
    entry.limit.kind === "max_funds" || entry.limit.kind === "combined"
      ? `${entry.limit.amounts.map((coin) => `${coin.amount} ${coin.denom}`).join(", ")} left${entry.limit.kind === "combined" ? `, ${entry.limit.callsRemaining} calls` : ""}`
      : entry.limit.kind === "max_calls"
        ? `${entry.limit.remaining} calls`
        : "an unknown limit";
  const filter = entry.filter.kind === "keys" ? entry.filter.keys.join(", ") : entry.filter.kind;
  const legacy = isLegacySettleGrant(grant, book) ? " (legacy: lets the delegate pay anyone's tabs; revoke it and grant again)" : "";
  return `${entry.contract === book ? "tab-book" : entry.contract}: ${filter}; ${limit}; ${grant.expiration === null ? "no expiry" : `until ${grant.expiration.toISOString()}`}${legacy}`;
}

async function context(options: DelegateOptions) {
  const ctx = createChainContext({ settings: options.settings, ...(options.chain === undefined ? {} : { chain: options.chain }) });
  const book = ctx.contract("book");
  if (!book.ok) return book;
  const chain = await ctx.chain();
  if (!chain.ok) return chain;
  return ok({ chain: chain.value, book: book.value });
}

/** `tab delegate grant|revoke|list`. Answers an exit code. */
export async function runDelegate(flags: DelegateFlags, options: DelegateOptions): Promise<number> {
  const { io } = options;
  const json = flags.booleans.has("json");
  const say = (line: string): void => {
    if (!json) io.err(line);
  };
  const stop = (message: string): number => {
    io.err(`tab delegate: ${message}`);
    return 1;
  };
  const sub = flags.positional[1];
  const ready = await context(options);
  if (!ready.ok) return stop(ready.error.message);
  const { chain, book } = ready.value;
  const denom = flags.values["denom"] ?? options.settings.network.assets[0]?.denom ?? "umec";

  if (sub === "list") {
    const owner = flags.values["owner"];
    const delegate = flags.values["delegate"];
    if (owner === undefined && delegate === undefined) return stop("name --owner <me1..> (grants a person gave) or --delegate <me1..> (grants an address holds)");
    const grants = await queryContractExecutionGrants(chain, { ...(owner === undefined ? {} : { granter: owner }), ...(delegate === undefined ? {} : { grantee: delegate }) });
    if (!grants.ok) return stop(`${grants.error.code}: ${grants.error.message}`);
    const settlement = grants.value.filter((grant) => grant.grants.some((entry) => entry.contract === book));
    if (json) {
      io.out(JSON.stringify({ book, grants: settlement.map((grant) => ({ ...grant, allowance: settleAllowance(grant, book, denom) })) }, bigints, 2));
      return 0;
    }
    say("");
    if (settlement.length === 0) say(`No settlement grants on tab-book ${owner === undefined ? `held by ${delegate}` : `from ${owner}`}.`);
    for (const grant of settlement) say(`${grant.granter} -> ${grant.grantee}  ${describeGrant(grant, book)}`);
    return 0;
  }

  if (sub !== "grant" && sub !== "revoke") {
    return stop("the subcommand is grant, revoke or list, for example: tab delegate grant <delegate me1..> --budget 5000000 --expiry 7d");
  }
  const grantee = flags.positional[2];
  if (grantee === undefined || !isMeAddress(grantee)) return stop(`name the delegate's me1 address, for example: tab delegate ${sub} me1...`);
  const key = await keyFor(flags, options.env, "TAB_OWNER");
  if (!key.ok) return stop(key.error.message);
  const owner = key.value.address;
  const existing = await queryContractExecutionGrants(chain, { granter: owner, grantee });
  if (!existing.ok) return stop(`${existing.error.code}: ${existing.error.message}`);
  const current = existing.value[0];
  say("");
  say(`Person     ${owner}`);
  say(`Delegate   ${grantee}`);
  say(`In force   ${current === undefined ? "no grant" : describeGrant(current, book)}`);

  const signing = signingFor(options, key.value, chain);
  if (sub === "revoke") {
    if (current === undefined) return stop(`${owner} has given ${grantee} no grant; nothing to revoke`);
    if (flags.booleans.has("dry-run")) {
      say("Dry run. Nothing was signed.");
      if (json) io.out(JSON.stringify({ action: "dry_run", owner, delegate: grantee }, null, 2));
      return 0;
    }
    const message = revokeSettleGrantMessage(owner, grantee);
    if (!message.ok) return stop(message.error.message);
    const sent = await signing.send([message.value], { feeGranter: null });
    if (!sent.ok) return stop(`${sent.error.code}: ${sent.error.message}`);
    say(`Revoked. ${grantee} can no longer settle for ${owner}. Transaction ${sent.value.hash}`);
    if (json) io.out(JSON.stringify({ action: "revoked", owner, delegate: grantee, txHash: sent.value.hash }, null, 2));
    return 0;
  }

  const budgetText = flags.values["budget"];
  if (budgetText === undefined || !/^[1-9][0-9]{0,38}$/.test(budgetText)) {
    return stop("--budget must be a whole number of base units above zero: the most the delegate may spend from your balance in total");
  }
  const nowSeconds = Math.floor((options.now?.() ?? Date.now()) / 1000);
  const expiry = parseExpiry(flags.values["expiry"] ?? DEFAULT_DELEGATE_EXPIRY, nowSeconds);
  if (!expiry.ok) return stop(expiry.error.message);
  const callsText = flags.values["calls"];
  if (callsText !== undefined && !/^[1-9][0-9]{0,6}$/.test(callsText)) return stop("--calls must be a whole number from 1");
  const keys = (flags.values["keys"] ?? "settle_own,settle_batch_own").split(",").map((part) => part.trim()) as SettleMessageKey[];
  const terms = {
    book,
    maxFunds: [{ denom, amount: BigInt(budgetText) }],
    expiration: new Date(expiry.value * 1000),
    keys,
    ...(callsText === undefined ? {} : { maxCalls: BigInt(callsText) }),
  };
  const message = settleGrantMessage(signing.registry, owner, grantee, terms, new Date(nowSeconds * 1000));
  if (!message.ok) return stop(message.error.message);
  say(`Grant      ${keys.join(" and ")} on tab-book ${book}`);
  say(`Budget     ${budgetText} ${denom} in total from your balance${callsText === undefined ? "" : `, at most ${callsText} calls`}`);
  say(`Expires    ${terms.expiration.toISOString()}`);
  if (current !== undefined) say("Note       this replaces the grant in force (the chain keeps one per delegate)");
  say("Note       tab-book refuses settle_own and settle_batch_own for any tab but yours, so the budget pays only your tabs.");
  if (flags.booleans.has("dry-run")) {
    say("Dry run. Nothing was signed.");
    if (json) io.out(JSON.stringify({ action: "dry_run", owner, delegate: grantee, budget: budgetText, denom, expiry: expiry.value, keys, replaces: current !== undefined }, null, 2));
    return 0;
  }
  const sent = await signing.send([message.value], { feeGranter: null });
  if (!sent.ok) return stop(`${sent.error.code}: ${sent.error.message}`);
  say(`Granted. Transaction ${sent.value.hash}`);
  if (json) io.out(JSON.stringify({ action: "granted", owner, delegate: grantee, budget: budgetText, denom, expiry: expiry.value, keys, txHash: sent.value.hash }, null, 2));
  return 0;
}

/** `tab settle --as <owner>`: the delegate settles the owner's due tabs under their grant. */
export async function runSettleAs(flags: DelegateFlags, options: DelegateOptions): Promise<number> {
  const { io } = options;
  const json = flags.booleans.has("json");
  const say = (line: string): void => {
    if (!json) io.err(line);
  };
  const stop = (message: string): number => {
    io.err(`tab settle --as: ${message}`);
    return 1;
  };
  const owner = flags.values["as"] ?? "";
  if (!isMeAddress(owner)) return stop("--as names the owner's me1 main address, the one that granted you");
  const broadcast = flags.booleans.has("broadcast");
  if (broadcast && options.allowBroadcast === false) return stop("broadcasting is disabled in this process");
  const ready = await context(options);
  if (!ready.ok) return stop(ready.error.message);
  const { chain, book } = ready.value;
  const key = await keyFor(flags, options.env, "TAB_DELEGATE");
  if (!key.ok) return stop(key.error.message);
  const denom = flags.values["denom"] ?? options.settings.network.assets[0]?.denom ?? "umec";
  const serviceId = flags.values["service"];
  const plan = await planDelegatedSettlement({ chain, book }, owner, key.value.address, denom, {
    ...(serviceId === undefined ? {} : { serviceId }),
    nowSeconds: Math.floor((options.now?.() ?? Date.now()) / 1000),
  });
  if (!plan.ok) return stop(`${plan.error.code}: ${plan.error.message}`);
  const p = plan.value;
  const report = (extra: Record<string, unknown>) => {
    if (json) io.out(JSON.stringify({ owner, delegate: key.value.address, did: p.did, denom, key: p.key, items: p.items, total: p.total, leftOut: p.leftOut, budgetLeft: p.allowance.remaining, ...extra }, bigints, 2));
  };
  say("");
  say(`Delegate   ${key.value.address}`);
  say(`For        ${owner}${p.did === null ? "" : ` (ME ID ${p.did})`}`);
  say(`Budget     ${p.allowance.remaining} ${denom} left${p.allowance.callsRemaining === null ? "" : `, ${p.allowance.callsRemaining} calls`}${p.allowance.expiration === null ? "" : `, until ${p.allowance.expiration.toISOString()}`}`);
  for (const item of p.items) say(`Settle     ${item.serviceId} through delivery ${item.throughSeq}: ${item.due} ${denom}`);
  for (const item of p.leftOut) say(`Left       ${item.serviceId}: ${item.due} ${denom} (does not fit; the owner settles it)`);
  if (p.items.length === 0) {
    say(`Nothing to send: ${p.reason ?? "nothing fits"}.`);
    report({ outcome: "nothing", reason: p.reason });
    return p.reason === null || /nothing is due/.test(p.reason) ? 0 : 1;
  }
  if (!broadcast) {
    say(`Dry run. ${p.key} of ${p.total} ${denom} from ${owner}'s balance; you pay only the fee. Add --broadcast to send it.`);
    report({ outcome: "dry_run" });
    return 0;
  }
  const sent = await sendDelegatedSettlement(signingFor(options, key.value, chain), new TabBook(chain as MeChainClient, book), p);
  if (!sent.ok) return stop(`${sent.error.code}: ${sent.error.message}`);
  say(`Settled ${sent.value.settlements.length} tab(s) for ${owner}. Transaction ${sent.value.tx.hash}`);
  report({ outcome: "settled", txHash: sent.value.tx.hash });
  return 0;
}
