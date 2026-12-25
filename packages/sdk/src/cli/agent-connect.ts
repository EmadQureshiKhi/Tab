/**
 * `tab agent connect --name "Research bot"`: asks a person to let this agent
 * use their tab, without knowing who they are and with nothing to copy.
 *
 * The agent's own key signs what it asks for (its name, a cap, an end date and
 * the services it wants), the relay of Tab's data API keeps that for 15
 * minutes under a code, and this command prints the code and Tab's page for it.
 * Whoever opens it there sees every term, may change the cap and the date, and
 * signs `add_agent` with their own wallet. The book also wants the key's consent
 * for that person's ME ID, so this has to keep running until they have: it
 * signs the consent for whoever the relay says is asking, which binds the key
 * to nobody before they approve, and then finds itself on tab-book.
 *
 * What was approved is read from the chain, never taken from what was asked.
 * The key is the one `TAB_AGENT_MNEMONIC_FILE` names, or a new one in
 * `~/.tab/keys`; it is never printed and never leaves this machine.
 */

import { randomBytes } from "node:crypto";

import { toBase64, toHex } from "@cosmjs/encoding";
import {
  CONNECT_LASTS_SECS,
  CONNECT_REQUEST_MAX_AGE_SECS,
  showConnectCode,
  signAddAgentConsent,
  signConnectRequest,
  TabBook,
  writeConnectRequest,
  type ConnectCap,
  type MeChainClient,
  type MeKey,
  type TabBookContractTypes,
} from "@tabai/chain";
import { keySourceFromEnv, loadKeyFromEnv } from "@tabai/chain/node";
import { assetFor, formatBaseUnits, isDenom, ok, type MeNetwork, type Result } from "@tabai/shared";

import type { ApiFetch } from "../api/fetch.js";
import { TAB_APP_URL } from "../connect/connect.js";
import { createConnectRelay, type RelayRequest } from "../connect/relay.js";
import { validationError } from "../errors.js";
import { sha256Hex } from "../hash.js";
import { parseExpiry } from "../mcp/authorise.js";
import { AGENT_KEY_PREFIX } from "../mcp/settings.js";
import { ANY_SERVICE, describeServices, parseServices, ready } from "./book-v2.js";
import type { DelegateFlags, DelegateOptions } from "./delegate.js";
import { createKeyFile } from "./key-file.js";
import { onNetwork, shellWord } from "./shell.js";

export interface AgentConnectOptions extends DelegateOptions {
  readonly cwd?: string;
  /** The fetch the relay is reached with; injected in tests. */
  readonly fetchImpl?: ApiFetch;
  /** How the command waits between looks; injected in tests. */
  readonly wait?: (ms: number) => Promise<void>;
}

/** What is asked for when the command does not say. The person may change both. */
const DEFAULT_MAX = 10_000_000n;
const DEFAULT_LASTS = "30d";
const LOOK_EVERY_MS = 2_000;
/** Somebody may sign in the request's last seconds, and a block takes a few more. */
const LATE_LOOKS = 15;

/** `--max`: base units of `denom`, or each currency's own, as `10000000umec,500000uusdt`. */
export function parseCaps(text: string, denom: string, network: MeNetwork): Result<readonly ConnectCap[]> {
  const wrong = (why: string) => validationError("MAX_INVALID", `--max is a whole number of base units, or one for each currency such as 10000000umec,500000uusdt: ${why}`);
  const caps: ConnectCap[] = [];
  for (const part of text.split(",").map((piece) => piece.trim())) {
    const [, max, named = denom] = /^([1-9][0-9]{0,38})([a-z][a-zA-Z0-9/]*)?$/.exec(part) ?? [];
    if (max === undefined) return wrong(`${JSON.stringify(part)} is not one`);
    if (!isDenom(named) || assetFor(network, named) === undefined) return wrong(`Tab takes no ${named} on ${network.name}`);
    if (caps.some((cap) => cap.denom === named)) return wrong(`${named} is there twice`);
    caps.push({ denom: named, max });
  }
  return ok(caps);
}

const day = (seconds: number): string => `${new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/** `tab agent connect`. Answers an exit code. */
export async function runAgentConnect(flags: DelegateFlags, options: AgentConnectOptions): Promise<number> {
  const { io, settings, env } = options;
  const { network } = settings;
  const json = flags.booleans.has("json");
  const stop = (message: string): number => {
    io.err(`tab agent connect: ${message}`);
    return 1;
  };
  const report = (code: number, result: Record<string, unknown>): number => {
    if (json) io.out(JSON.stringify(result, null, 2));
    return code;
  };
  const wait = options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  const now = (): number => Math.floor((options.now?.() ?? Date.now()) / 1000);
  const money = (denom: string, base: string): string => {
    const asset = assetFor(network, denom);
    return asset === undefined ? `${base} ${denom}` : `${formatBaseUnits(BigInt(base), asset.decimals)} ${asset.symbol}`;
  };

  // ---- what is asked for: all of it is checked before a key is made

  const name = flags.values["name"]?.trim();
  if (name === undefined || name === "") return stop('--name says who asks, as the person will read it, for example: tab agent connect --name "Research bot"');
  const denom = flags.values["denom"] ?? network.assets[0]?.denom ?? "umec";
  const caps = parseCaps(flags.values["max"] ?? DEFAULT_MAX.toString(10), denom, network);
  if (!caps.ok) return stop(caps.error.message);
  const started = now();
  const until = parseExpiry(flags.values["expiry"] ?? DEFAULT_LASTS, started);
  if (!until.ok) return stop(until.error.message);
  const lasts = until.value - started;
  if (lasts < CONNECT_LASTS_SECS.min || lasts > CONNECT_LASTS_SECS.max) return stop("--expiry is between five minutes and a year from now");
  const listed = parseServices(flags.values["services"] ?? ANY_SERVICE);
  if (!listed.ok) return stop(listed.error.message);
  const services = listed.value[0] === ANY_SERVICE ? null : listed.value;
  /** On Mainnet Tab takes no request for a key that may be used with any service, reviewed or not. */
  const unnamed =
    services === null && network.key === "mainnet"
      ? "on Mainnet an agent asks for the services it buys from by name, and Tab's curation has reviewed each: add --services tab.explain,tab.watch. The Tab app lists them under Services, and the person can allow more later"
      : undefined;

  const set = await ready(options);
  if (!set.ok) return stop(set.error.message);
  const { chain, book, caps: does } = set.value;
  if (!does.agentServices) {
    return stop(`tab-book ${book} runs ${does.version}, and asking with a code needs 0.6.0 or later. Until ${network.name} has it, make the key with \`tab agent new --owner-did <did>${onNetwork(network.key)}\`; its owner adds it in the Tab app`);
  }
  const tabBook = new TabBook(chain as MeChainClient, book);

  // ---- the key

  const named = keySourceFromEnv(env, AGENT_KEY_PREFIX);
  if (!named.ok) return stop(named.error.message);
  let key: MeKey;
  /** Its file, when it has one. */
  let file: string | undefined;
  if (named.value !== undefined) {
    if (flags.values["out"] !== undefined) return stop(`${AGENT_KEY_PREFIX}_MNEMONIC_FILE names this agent's key already; unset it for --out to make another`);
    const loaded = await loadKeyFromEnv(env, AGENT_KEY_PREFIX);
    if (!loaded.ok) return stop(loaded.error.message);
    key = loaded.value;
    file = "mnemonicFile" in named.value ? named.value.mnemonicFile : undefined;
    const known = await tabBook.agent(key.address);
    if (!known.ok) return stop(`${known.error.code}: ${known.error.message}`);
    if (known.value !== null) {
      if (known.value.revoked) return stop(`${key.address} was stopped by ME ID ${known.value.did}, and a stopped key stays stopped. Unset ${AGENT_KEY_PREFIX}_MNEMONIC_FILE to make a new one`);
      if (known.value.expiry <= now()) return stop(`${key.address} was approved by ME ID ${known.value.did} until ${day(known.value.expiry)}. They set a later end date for it in Tab, under Apps and agents`);
      io.err(`${key.address} is approved already.`);
      return approved(known.value, "already");
    }
    if (unnamed !== undefined) return stop(unnamed);
  } else {
    if (unnamed !== undefined) return stop(unnamed);
    const made = await createKeyFile({ network: network.key, env, cwd: options.cwd ?? process.cwd(), out: flags.values["out"], warn: io.err });
    if (!made.ok) return stop(made.error.message);
    ({ key, file } = made.value);
  }
  /** The start of a command that uses this key. */
  const withKey = file === undefined ? "" : `${AGENT_KEY_PREFIX}_MNEMONIC_FILE=${shellWord(file)} `;
  const again = `${withKey}tab agent connect --name ${shellWord(name)}${onNetwork(network.key)}`;

  // ---- the request

  const issuedAt = now();
  const payload = writeConnectRequest({
    chainId: network.chainId,
    book,
    kind: "agent",
    signer: key.address,
    service: null,
    services,
    key: toBase64(key.pubkey),
    name,
    account: null,
    caps: caps.value,
    lasts,
    plan: null,
    answerUrl: null,
    returnUrl: null,
    ref: null,
    issuedAt,
    expiresAt: issuedAt + CONNECT_REQUEST_MAX_AGE_SECS,
    nonce: randomBytes(16).toString("base64url"),
  });
  if (!payload.ok) return stop(payload.error.message);
  const signature = signConnectRequest(payload.value, key);
  if (!signature.ok) return stop(signature.error.message);
  const relay = createConnectRelay({
    ...(settings.indexerUrl === undefined ? { network: network.key } : { baseUrl: settings.indexerUrl }),
    ...(options.fetchImpl === undefined ? {} : { fetchImpl: options.fetchImpl }),
  });
  const readKey = randomBytes(32).toString("base64url");
  const left = await relay.create({ payload: payload.value, publicKey: toHex(key.pubkey), signature: toHex(signature.value), readKeyHash: sha256Hex(readKey) });
  if (!left.ok) return stop(`${left.error.message}${file === undefined ? "" : `. The key is in ${file}; try again with it: ${again}`}`);

  const code = showConnectCode(left.value.code);
  const url = new URL(`/approve/${code}?chain=${encodeURIComponent(network.chainId)}`, settings.appUrl ?? TAB_APP_URL).href;
  // Said with --json too: a person has to read it while the command runs.
  io.err("");
  io.err(`Code       ${code}`);
  io.err(`Page       ${url}`);
  io.err(`Key        ${key.address}`);
  io.err(`Asks for   ${caps.value.map((cap) => money(cap.denom, cap.max)).join(" and ")} at most, until ${day(until.value)}, for ${describeServices(services)}, on ${network.name}`);
  io.err("");
  io.err("Open the page, or type the code in Tab under Apps and agents, Enter a code. Check that it names the key above. Nothing is approved before you sign there.");
  io.err("Waiting for up to 15 minutes. Keep this running until it says you approved.");

  // ---- waiting

  const consented = new Set<string>();
  let trouble = "";
  let ending: "declined" | "expired" | undefined;
  for (let late = 0; ; ) {
    await wait(LOOK_EVERY_MS);
    const seen: Result<RelayRequest> = ending === undefined ? await relay.read(left.value.code, readKey) : { ok: true, value: { people: null } as RelayRequest };
    if (seen.ok) {
      if (seen.value.status === "declined" || seen.value.status === "expired") ending = seen.value.status;
      for (const person of ending === undefined ? (seen.value.people ?? []) : []) {
        if (person.signature !== null) continue;
        const consent = signAddAgentConsent({ chainId: network.chainId, book, ownerDid: person.did }, key);
        const given = consent.ok ? await relay.consent(left.value.code, person.did, toHex(consent.value), readKey) : consent;
        if (!given.ok) {
          said(given.error.message);
          continue;
        }
        if (!consented.has(person.did)) io.err(`ME ID ${person.did} is looking at it.`);
        consented.add(person.did);
      }
    } else if (!seen.error.retryable) ending = "expired";
    else said(seen.error.message);

    // Nobody can have approved it without a consent, so until then there is nothing to look for.
    if (consented.size > 0) {
      const found = await tabBook.agent(key.address);
      if (found.ok && found.value !== null) return approved(found.value, "approved");
      if (!found.ok) said(found.error.message);
    }
    if (ending === undefined && now() >= left.value.expiresAt) ending = "expired";
    if (ending === undefined) continue;
    if (consented.size === 0 || late >= LATE_LOOKS) break;
    late += 1;
  }
  io.err(ending === "declined" ? "It was turned down. Nothing was approved." : "The code ran out, and nothing was approved.");
  if (file !== undefined) io.err(`To ask again with the same key: ${again}`);
  return report(1, { action: ending, agent: key.address, ...(file === undefined ? {} : { mnemonicFile: file }), chainId: network.chainId, book });

  /** Trouble on the way, once each: the command goes on by itself. */
  function said(message: string): void {
    if (message !== trouble) io.err(`Still waiting: ${message}`);
    trouble = message;
  }

  /** What is on chain, and what is left for the agent to do. */
  async function approved(info: TabBookContractTypes.AgentInfo, action: "approved" | "already"): Promise<number> {
    const owner = await chain.smartQuery<TabBookContractTypes.OwnerResponse>(book, { owner: { did: info.did } });
    const payer = owner.ok ? owner.value.owner.main : null;
    const allowed = info.services ?? null;
    const result = {
      action,
      agent: info.address,
      did: info.did,
      label: info.label,
      caps: info.caps.map((cap) => ({ denom: cap.denom, max: cap.max_spend, spent: cap.spent })),
      expiry: info.expiry,
      services: allowed,
      owner: payer,
      ...(file === undefined ? {} : { mnemonicFile: file }),
      chainId: network.chainId,
      book,
    };
    const key = file === undefined ? "" : `${AGENT_KEY_PREFIX}_MNEMONIC_FILE=${shellWord(file)} `;
    const [first] = info.caps;
    io.err("");
    io.err(`${action === "approved" ? "Approved by" : "By"} ME ID ${info.did}: ${info.caps.map((cap) => money(cap.denom, cap.max_spend)).join(" and ")} at most, until ${day(info.expiry)}, for ${describeServices(allowed)}.`);
    if (file !== undefined && action === "approved") io.err(`The agent's key is in ${file} (mode 600). Back it up; it is never printed.`);
    io.err(`It pays its own network fees: send a little MEC to ${info.address}${payer === null ? "" : `, or, where its owner pays them, set TAB_AGENT_FEE_GRANTER=${payer}`}.`);
    io.err("Then let each service charge it, and give it to your MCP client:");
    if (first !== undefined) {
      for (const id of allowed ?? ["<service_id>"]) io.err(`  ${key}tab authorise ${id} --denom ${first.denom} --max ${first.max_spend}${onNetwork(network.key)}`);
    }
    io.err(`  ${key}tab connect${onNetwork(network.key)}`);
    return report(0, result);
  }
}
