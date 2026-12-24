/**
 * Payout rounds from the command line: `tab round check|create|approve|status|
 * claim|close|cancel`, over the same client a project's back end uses.
 *
 * A round has three kinds of people behind it, each on their own machine with
 * their own key: the creator puts the money in, approvers check the split and
 * agree to it, and anyone at all sends the payments. So every command that
 * sends takes the key of whoever runs it (`--key-file <path>`, or
 * `TAB_OWNER_MNEMONIC_FILE`; `--key-style evm` for an EVM-style ME address),
 * and what passes between them is the tree file, which nobody has to trust:
 * each command rebuilds it and compares it with the chain. The notes are not in
 * it: an approver who should see them is handed the payout list as well.
 *
 * Nothing is sent without `--broadcast`. Every command can be run again: what
 * is already done is said, not repeated. `create` keeps a record beside the
 * list and carries on from it after a crash.
 *
 * With `--json`, one document goes to stdout and nothing else; everything a
 * person reads goes to stderr. The exit code is 0 when the command did, or
 * would do, all it was asked, and 1 otherwise; `check` answers 1 when somebody
 * on the list would be skipped.
 *
 * What a file holds is never taken for what a person asked: a record beside a
 * list must pay exactly that list on exactly these options, the terms are
 * shown before anything is sent, and a table that is cut short says by how
 * much and how to read all of it.
 */

import { readFile } from "node:fs/promises";
import { basename, dirname, extname, join, relative, resolve } from "node:path";

import { causeOf, isMeChainId, ME_TESTNET, ok, TAB_DEPLOYMENTS, type Result } from "@tabai/shared";

import { validationError } from "../errors.js";
import { parseExpiry } from "../mcp/authorise.js";
import { createChainContext } from "../mcp/chain-context.js";
import { createRoundsClient, type RoundsClient } from "../rounds/client.js";
import { differencesFrom, strangeRecord, type NewRound, type SkipPolicy } from "../rounds/create.js";
import { payoutWords, readPayoutCsv, type PayoutList } from "../rounds/payouts.js";
import { fileRoundStore, type RoundRecord } from "../rounds/record.js";
import { NO_NOTE } from "../rounds/notes.js";
import type { PayeeStanding } from "../rounds/standing.js";
import { readTreeFile, type RoundInfo, type TreeFetch } from "../rounds/tree.js";
import { keyFor, signingFor, type DelegateFlags, type DelegateOptions } from "./delegate.js";

export interface RoundOptions extends DelegateOptions {
  /** Where relative paths start. */
  readonly cwd?: string;
  /** The fetch trees are published and read with; injected in tests. */
  readonly treeFetch?: TreeFetch;
  readonly wait?: (ms: number) => Promise<void>;
}

/** How long approvers have, and how long payees have after that, when nothing else is said. */
export const DEFAULT_APPROVE_BY = "3d";
export const DEFAULT_PAY_BY = "3d";
/** The most lines a command prints in full; `--json` always carries all of them. */
const LINES_SHOWN = 40;

const COMMON = ["json", "network", "rest-url", "agent"];
const KEYED = ["key-file", "key-style", "broadcast"];
const FLAGS: Readonly<Record<string, readonly string[]>> = {
  check: ["csv", "region", "min-kyc", "denom", "tree", "indexer-url", "round"],
  create: ["csv", "title", "purpose", "region", "min-kyc", "denom", "pool", "approvers", "quorum", "approve-by", "pay-by", "refund-to", "skips", "state", "another", "indexer-url", ...KEYED],
  approve: ["tree", "csv", "indexer-url", ...KEYED],
  status: ["tree", "indexer-url"],
  claim: ["tree", "indexer-url", "payee", "batch", ...KEYED],
  close: KEYED,
  cancel: KEYED,
};

const bigints = (_key: string, value: unknown): unknown => (typeof value === "bigint" ? value.toString(10) : value);
const time = (at: number): string => new Date(at * 1000).toISOString().replace(".000Z", "Z");
const people = (count: number): string => `${count} ${count === 1 ? "person" : "people"}`;
/** The errors that name one line of the list after another, on lines of their own. */
const LISTING = new Set(["PAYOUTS_INVALID", "PAYEES_WOULD_BE_SKIPPED", "PAYEES_WITHOUT_ME_ID", "NOBODY_TO_PAY"]);
/** The option that answers a client's refusal. */
const ANSWERS: Readonly<Record<string, string>> = {
  PAYEES_WOULD_BE_SKIPPED: "\nUse --skips leave-out to create the round without them, or --skips keep to keep those who hold an ME ID.",
  PAYEES_WITHOUT_ME_ID: "\nUse --skips leave-out to leave out everyone the round would skip.",
};
/** Who gets back what is not paid out, and whether that is the creator. */
const returnsTo = (to: string, creator: string, rule?: string): string =>
  `${rule === "pro_rata" ? "those who funded it, in proportion; the creator's share to " : ""}${to} (${to === creator ? "the creator" : "NOT the creator's address"})`;

/** A path as a person would type it from `cwd`. */
const shown = (path: string, cwd: string): string => {
  const near = relative(cwd, path);
  return near !== "" && !near.startsWith("..") ? near : path;
};

const quoted = (text: string): string => (/^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`);

/** `tab round <subcommand>`. Answers an exit code. */
export async function runRound(flags: DelegateFlags, options: RoundOptions): Promise<number> {
  const { io, settings } = options;
  const json = flags.booleans.has("json");
  const cwd = options.cwd ?? process.cwd();
  const sub = flags.positional[1] ?? "";
  const say = (line: string): void => {
    if (!json) io.err(line);
  };
  const stop = (message: string): number => {
    io.err(`tab round${FLAGS[sub] === undefined ? "" : ` ${sub}`}: ${message}`);
    return 1;
  };
  /** What a table that was cut short says. */
  const notShown = (hidden: number, all: number, what: string, known = ""): void => say(`  ${hidden} of the ${all} ${what} ${hidden === 1 ? "is" : "are"} NOT shown here${known}; to read every one, run this with --json${broadcast ? " and without --broadcast" : ""}`);
  const refuse = (error: { readonly code: string; readonly message: string }, more = ""): number => {
    const text = `${error.code}: ${error.message}${more}`;
    const [first = "", ...rest] = LISTING.has(error.code) ? text.split("\n") : [text];
    stop(first);
    for (const line of rest) io.err(line);
    return 1;
  };
  const report = (result: Record<string, unknown>, code = 0): number => {
    if (json) io.out(JSON.stringify(result, bigints, 2));
    return code;
  };

  const known = FLAGS[sub];
  if (known === undefined) return stop("the subcommand is check, create, approve, status, claim, close or cancel, for example: tab round check --csv payouts.csv --region me_earth");
  // A misspelt option on a command that moves money is refused rather than passed over.
  const unknown = [...Object.keys(flags.values), ...flags.booleans].find((name) => !known.includes(name) && !COMMON.includes(name));
  if (unknown !== undefined) return stop(`--${unknown} is not one of its options; they are ${known.map((name) => `--${name}`).join(", ")}`);
  const broadcast = flags.booleans.has("broadcast");
  if (broadcast && options.allowBroadcast === false) return stop("broadcasting is disabled in this process");

  const context = createChainContext({ settings, ...(options.chain === undefined ? {} : { chain: options.chain }) });
  const contract = context.contract("rounds");
  if (!contract.ok) return stop(contract.error.message);
  const connected = await context.chain();
  if (!connected.ok) return stop(connected.error.message);
  const chain = connected.value;
  const { chainId } = settings.network;
  const now = (): number => Math.floor((options.now?.() ?? Date.now()) / 1000);
  const clientWith = (signing?: ReturnType<typeof signingFor>): Result<RoundsClient> =>
    createRoundsClient({
      chain,
      contract: contract.value,
      ...(signing === undefined ? {} : { signing }),
      now,
      ...(options.wait === undefined ? {} : { wait: options.wait }),
      ...(options.treeFetch === undefined ? {} : { fetchImpl: options.treeFetch }),
    });
  /** A client that signs with the key of whoever runs this. */
  const signingClient = async (): Promise<Result<{ readonly rounds: RoundsClient; readonly address: string }>> => {
    const key = await keyFor(flags, options.env, "TAB_OWNER");
    if (!key.ok) return key;
    const built = clientWith(signingFor(options, key.value, chain));
    return built.ok ? ok({ rounds: built.value, address: key.value.address }) : built;
  };
  const reading = clientWith();
  if (!reading.ok) return stop(reading.error.message);
  const rounds = reading.value;
  const where = (): void => {
    say("");
    say(`Network    ${settings.network.name} (${chainId})`);
    say(`Contract   tab-rounds ${contract.value}, from ${settings.sources["rounds"] ?? "the settings"}`);
  };
  /** A command another person can paste: it names whatever is not the default, so it reaches this same contract. */
  const ownContract = isMeChainId(chainId) && contract.value === TAB_DEPLOYMENTS[chainId].rounds;
  const command = (rest: string): string => `${ownContract ? "" : `TAB_ROUNDS_ADDRESS=${contract.value} `}tab round ${rest}${chainId === ME_TESTNET.chainId ? "" : ` --network ${settings.network.key}`}`;

  const roundIdOf = (text: string | undefined): Result<number> => {
    if (text === undefined || !/^[1-9][0-9]{0,14}$/.test(text)) return validationError("ROUND_ID_INVALID", `name the round by its number, for example: tab round ${sub} 12`);
    return ok(Number(text));
  };
  /** The tree a command was given, or the one the indexer has; not checked yet. */
  const treeDocument = async (roundId: number): Promise<Result<unknown>> => {
    const path = flags.values["tree"];
    if (path !== undefined) return readTreeFile(resolve(cwd, path));
    if (settings.indexerUrl === undefined) return validationError("TREE_MISSING", "name the tree file the creator shared with --tree <path>, or an indexer that has it with --indexer-url <url>");
    const found = await rounds.fetchTree(roundId, settings.indexerUrl);
    if (!found.ok) return found;
    return found.value === undefined ? validationError("TREE_MISSING", `the indexer at ${settings.indexerUrl} has no tree for round ${roundId}; name the file with --tree <path>`) : found;
  };
  const readList = async (path: string, denom: string): Promise<Result<PayoutList>> => {
    let text: string;
    try {
      text = await readFile(resolve(cwd, path), "utf8");
    } catch (error) {
      return validationError("CSV_UNREADABLE", `the payout list ${path} cannot be read: ${causeOf(error).message}`);
    }
    return readPayoutCsv(text, { denom });
  };
  const wholeNumber = (name: string): Result<number | undefined> => {
    const text = flags.values[name];
    if (text === undefined) return ok(undefined);
    return /^[0-9]{1,6}$/.test(text) ? ok(Number(text)) : validationError("FLAG_INVALID", `--${name} is a whole number, not "${text}"`);
  };
  const defaultDenom = settings.network.assets[0]?.denom ?? "umec";
  const noteWords = (note: string): string => (note === "" ? "" : `  "${note}"`);
  const describe = (payee: PayeeStanding, denom: string): string =>
    `  line ${payee.payout.line}  ${payee.payout.address}  ${payoutWords(payee.payout.amount, denom)}  ${payee.skip === undefined ? payee.words : `WOULD BE SKIPPED (${payee.skip}): ${payee.words}`}${noteWords(payee.payout.note)}`;
  const listPayees = (payees: readonly PayeeStanding[], denom: string): void => {
    const skipped = payees.filter((payee) => payee.skip !== undefined);
    const lines = (payees.length <= LINES_SHOWN ? payees : skipped).slice(0, LINES_SHOWN * 5);
    for (const payee of lines) say(describe(payee, denom));
    if (lines.length < payees.length) notShown(payees.length - lines.length, payees.length, "people", lines.length === skipped.length ? ", and every one of those would be paid" : "");
  };
  const payeeJson = (payee: PayeeStanding): Record<string, unknown> => ({
    line: payee.payout.line,
    address: payee.payout.address,
    amount: payee.payout.amount,
    did: payee.did ?? null,
    kycLevel: payee.kycLevel ?? null,
    region: payee.region ?? null,
    skip: payee.skip ?? null,
  });

  switch (sub) {
    case "check":
      return check();
    case "create":
      return create();
    case "approve":
      return approve();
    case "status":
      return status();
    case "claim":
      return claim();
    default:
      return end(sub as "close" | "cancel");
  }

  // ---------------------------------------------------------- check

  async function check(): Promise<number> {
    const csv = flags.values["csv"];
    const roundText = flags.values["round"];
    let list: Pick<PayoutList, "payouts" | "denom"> & Partial<PayoutList>;
    let rules: { region: string; minKyc: number };
    let title = "";
    if (csv !== undefined && roundText === undefined) {
      const region = flags.values["region"];
      if (region === undefined) return stop("name the region payees' ME IDs must be in with --region, for example --region me_earth for test ME IDs");
      const minKyc = wholeNumber("min-kyc");
      if (!minKyc.ok) return stop(minKyc.error.message);
      const read = await readList(csv, flags.values["denom"] ?? defaultDenom);
      if (!read.ok) return refuse(read.error);
      list = read.value;
      rules = { region, minKyc: minKyc.value ?? 1 };
      title = csv;
    } else if (roundText !== undefined && csv === undefined) {
      const id = roundIdOf(roundText);
      if (!id.ok) return stop(id.error.message);
      const document = await treeDocument(id.value);
      if (!document.ok) return refuse(document.error);
      const reviewed = await rounds.review(id.value, document.value);
      if (!reviewed.ok) return refuse(reviewed.error);
      const { round, tree } = reviewed.value;
      list = { denom: round.denom, payouts: tree.lines.map((line, index) => ({ line: index + 1, address: line.address, amount: BigInt(line.amount), note: "", did: line.did })) };
      rules = { region: round.region, minKyc: round.min_kyc };
      title = `round ${id.value}'s sealed tree`;
    } else return stop("name the list with --csv <file> --region <region>, or a sealed round with --round <id> --tree <file>");
    const checked = await rounds.check(list, rules);
    if (!checked.ok) return refuse(checked.error);
    const result = checked.value;
    where();
    say(`List       ${title}: ${people(result.payees.length)}, ${payoutWords(result.payableTotal + result.skippedTotal, result.denom)}`);
    if (list.ignored !== undefined && list.ignored.length > 0) say(`Not read   the column${list.ignored.length === 1 ? "" : "s"} ${list.ignored.join(", ")}`);
    say(`Pays       an active ME ID in region ${rules.region} at KYC level ${rules.minKyc} or above`);
    listPayees(result.payees, result.denom);
    say(`Would pay  ${people(result.payable.length)}, ${payoutWords(result.payableTotal, result.denom)}`);
    if (result.skipped.length > 0) say(`Would skip ${people(result.skipped.length)}, ${payoutWords(result.skippedTotal, result.denom)}`);
    if (result.regionProblem !== undefined) say(`Region     ${result.regionProblem.message}`);
    say("Nothing was sent. The round reads each ME ID again when it pays.");
    return report(
      { action: "checked", chainId, contract: contract.ok ? contract.value : null, region: rules.region, minKyc: rules.minKyc, denom: result.denom, payable: result.payable.length, payableTotal: result.payableTotal, skipped: result.skipped.length, skippedTotal: result.skippedTotal, regionProblem: result.regionProblem?.message ?? null, payees: result.payees.map(payeeJson) },
      result.skipped.length === 0 ? 0 : 1,
    );
  }

  // ---------------------------------------------------------- create

  async function create(): Promise<number> {
    const csv = flags.values["csv"];
    const network = settings.network.key;
    const stateFlag = flags.values["state"];
    if (csv === undefined && stateFlag === undefined) return stop("name the payout list with --csv <file>, or the record of a round to carry on with, with --state <file>");
    const statePath = stateFlag !== undefined ? resolve(cwd, stateFlag) : join(dirname(resolve(cwd, csv ?? "")), `${basename(csv ?? "", extname(csv ?? ""))}.${network}.round.json`);
    const store = fileRoundStore(statePath);
    const loaded = await store.load();
    if (!loaded.ok) return refuse(loaded.error);
    const record = loaded.value;

    // ---- what was asked for
    const minKyc = wholeNumber("min-kyc");
    const quorum = wholeNumber("quorum");
    if (!minKyc.ok) return stop(minKyc.error.message);
    if (!quorum.ok) return stop(quorum.error.message);
    const poolText = flags.values["pool"];
    if (poolText !== undefined && !/^[1-9][0-9]{0,38}$/.test(poolText)) return stop("--pool is a whole number of base units above zero");
    const skips = flags.values["skips"] ?? "refuse";
    if (skips !== "refuse" && skips !== "leave-out" && skips !== "keep") return stop("--skips is refuse (the default), leave-out or keep");
    let payouts: PayoutList | undefined;
    if (csv !== undefined) {
      // The coin is the command's: read with the record's, a list would agree with whatever coin somebody wrote there.
      const read = await readList(csv, flags.values["denom"] ?? defaultDenom);
      if (!read.ok) return refuse(read.error);
      payouts = read.value;
    }
    const approvers = flags.values["approvers"]?.split(",").map((address) => address.trim()).filter((address) => address !== "");
    const given: Partial<NewRound> = {
      ...(payouts === undefined ? {} : { payouts }),
      ...(flags.values["title"] === undefined ? {} : { title: flags.values["title"] }),
      ...(flags.values["purpose"] === undefined ? {} : { purpose: flags.values["purpose"] }),
      ...(flags.values["region"] === undefined ? {} : { region: flags.values["region"] }),
      ...(minKyc.value === undefined ? {} : { minKyc: minKyc.value }),
      ...(approvers === undefined ? {} : { approvers }),
      ...(quorum.value === undefined ? {} : { quorum: quorum.value }),
      ...(poolText === undefined ? {} : { pool: BigInt(poolText) }),
      ...(flags.values["refund-to"] === undefined ? {} : { refundTo: flags.values["refund-to"] }),
    };

    const terms = (from: RoundRecord): void => {
      const { terms: t } = from;
      const total = from.payees.reduce((sum, payee) => sum + BigInt(payee.amount), 0n);
      say(`Round      "${t.title}", for: ${t.purpose}`);
      say(`Creator    ${from.creator}`);
      say(`Pays       ${people(from.payees.length)}, ${payoutWords(total, t.denom)}, each with an active ME ID in region ${t.region} at KYC level ${t.min_kyc} or above`);
      if (from.left_out.length > 0) say(`Left out   ${people(from.left_out.length)} the round would skip: line ${from.left_out.map((at) => `${at.line} (${at.reason})`).slice(0, 20).join(", ")}${from.left_out.length > 20 ? " and more" : ""}`);
      say(`Pool       ${payoutWords(BigInt(t.pool), t.denom)}; what is not paid out returns to ${returnsTo(t.refund_to, from.creator)}`);
      say(`Approvers  any ${t.quorum} of ${t.approvers.length}: ${t.approvers.join(", ")}`);
      say(`Approve by ${time(t.approve_by)}`);
      say(`Pay by     ${time(t.pay_by)}`);
    };

    /** Everyone a record pays, as it stands: this is what goes to the chain. */
    const listRecord = (from: RoundRecord): void => {
      for (const payee of from.payees.slice(0, LINES_SHOWN)) say(`  line ${payee.line}  ${payee.address}  ME ID ${payee.did}  ${payoutWords(BigInt(payee.amount), from.terms.denom)}${noteWords(payee.note)}`);
      if (from.payees.length > LINES_SHOWN) notShown(from.payees.length - LINES_SHOWN, from.payees.length, "people");
    };

    if (record === undefined && csv === undefined) return stop(`${shown(statePath, cwd)} does not exist, so there is no round to carry on with; name a payout list with --csv <file>`);
    let input: NewRound | undefined;
    const moved: string[] = [];
    if (payouts !== undefined) {
      const missing = (["title", "purpose", "region", "approvers"] as const).filter((name) => flags.values[name] === undefined).map((name) => `--${name}`);
      if (missing.length > 0) {
        return stop(
          record === undefined
            ? `a new round also needs ${missing.join(", ")}`
            : `${shown(statePath, cwd)} is a record of this list's round, and it is held against the whole command: also give ${missing.join(", ")}. To carry on with the record as it stands, name it alone with --state ${quoted(shown(statePath, cwd))}`,
        );
      }
      const approveText = flags.values["approve-by"] ?? DEFAULT_APPROVE_BY;
      const approveBy = parseExpiry(approveText, now());
      // A date the record was made with may have passed since; how far its round has come is then for the chain to say.
      const passed = record !== undefined && !approveBy.ok && approveBy.error.code === "EXPIRY_PAST";
      if (!approveBy.ok && !passed) return stop(`--approve-by: ${approveBy.error.message}`);
      const deadlines = { approveBy: record?.terms.approve_by ?? (approveBy.ok ? approveBy.value : 0), payBy: 0 };
      // A duration for --pay-by counts from the approval deadline: approvers and payees each get the time they were promised.
      const payBy = parseExpiry(flags.values["pay-by"] ?? DEFAULT_PAY_BY, deadlines.approveBy);
      if (!payBy.ok) return stop(payBy.error.code === "EXPIRY_PAST" ? "--pay-by must come after --approve-by" : `--pay-by: ${payBy.error.message}`);
      deadlines.payBy = payBy.value;
      if (record !== undefined) {
        // A duration counted from now can only have moved on since the record was made; a date is what it is.
        const { approve_by: recorded, pay_by: until } = record.terms;
        if (approveBy.ok && (/[smhdw]$/.test(approveText.trim()) ? approveBy.value < recorded : approveBy.value !== recorded)) moved.push(`the approval deadline was ${time(recorded)} and is now ${time(approveBy.value)}`);
        if (payBy.value !== until) moved.push(`the payout deadline was ${time(until)} and is now ${time(payBy.value)}`);
      }
      input = { ...given, payouts, title: given.title ?? "", purpose: given.purpose ?? "", region: given.region ?? "", approvers: given.approvers ?? [], quorum: given.quorum ?? 2, ...deadlines, skips: skips as SkipPolicy };
    }
    if (record !== undefined) {
      const changed = [...differencesFrom(record, input ?? given), ...moved];
      if (changed.length > 0) {
        return stop(`${shown(statePath, cwd)} is the record of ${record.round_id === undefined ? "a round that is not created yet" : `round ${record.round_id}`}, and what is asked for now differs: ${changed.join("; ")}. Nothing was sent. To create another round, name a new record with --state <file>`);
      }
    }

    // ---- a dry run
    const signing = await signingClient();
    if (!signing.ok) return stop(signing.error.message);
    if (!broadcast) {
      where();
      if (record !== undefined) {
        const fits = strangeRecord(record, { chainId, contract: rounds.contract, address: signing.value.address });
        if (!fits.ok) return refuse(fits.error);
        terms(record);
        listRecord(record);
        const at = record.seal?.done === true ? `round ${record.round_id} is created and sealed; there is nothing left to do` : record.round_id === undefined ? "the round is not known to be created yet" : `round ${record.round_id} is created and its split is not sealed yet`;
        say(`Record     ${shown(statePath, cwd)}: ${at}`);
        say(`Dry run. Nothing was sent.${record.seal?.done === true ? "" : " Add --broadcast to carry on."}`);
        return report({ action: "dry_run", chainId, contract: rounds.contract, state: statePath, roundId: record.round_id ?? null, sealed: record.seal?.done === true, terms: record.terms, payees: record.payees, leftOut: record.left_out });
      }
      const plan = await signing.value.rounds.plan(input as NewRound);
      if (!plan.ok) return refuse(plan.error, ANSWERS[plan.error.code]);
      terms(plan.value.record);
      listPayees(skips === "leave-out" ? plan.value.check.payable : plan.value.check.payees, plan.value.check.denom);
      if (plan.value.check.regionProblem !== undefined) say(`Region     ${plan.value.check.regionProblem.message}`);
      say(`Record     ${shown(statePath, cwd)}, written before anything is sent`);
      say("Dry run. Nothing was sent or written. Add --broadcast to create the round.");
      return report({ action: "dry_run", chainId, contract: rounds.contract, state: statePath, roundId: null, sealed: false, terms: plan.value.record.terms, payees: plan.value.record.payees, leftOut: plan.value.record.left_out });
    }

    // ---- for real
    where();
    if (record !== undefined && record.seal?.done !== true) say(`Record     ${shown(statePath, cwd)}: carrying on from where it stopped`);
    let heard = false;
    const done = await signing.value.rounds.create(input, {
      store,
      ...(flags.booleans.has("another") ? { another: true } : {}),
      ...(settings.indexerUrl === undefined ? {} : { indexer: settings.indexerUrl }),
      onRecord: (whole) => {
        terms(whole);
        listRecord(whole);
      },
      onHash: (step, hash) => {
        heard = true;
        say(`Sending    ${step === "create" ? "the round and its pool" : "the sealed split"}: ${hash}`);
      },
    });
    if (!done.ok) {
      const carryOn = heard || record !== undefined ? ` The record is ${shown(statePath, cwd)}; run the same command again to carry on.` : "";
      if (done.error.code === "ROUND_LOOKS_LIKE_ANOTHER") return stop(`${done.error.message} with --another. If it was created from a record you still have, name that with --state <file>`);
      return refuse(done.error, ANSWERS[done.error.code] ?? (done.error.retryable || done.error.code === "TX_TIMEOUT" ? carryOn : ""));
    }
    const { roundId, treeFile, createTx, sealTx } = done.value;
    const tree = shown(treeFile, cwd);
    say("");
    say(done.value.sent ? `Round ${roundId} is created, funded and sealed.` : `Round ${roundId} was already created, funded and sealed. Nothing was sent.`);
    if (createTx !== undefined) say(`  created   ${createTx}`);
    if (sealTx !== undefined) say(`  sealed    ${sealTx}`);
    say(`  tree      ${tree}`);
    say(`  record    ${shown(statePath, cwd)}`);
    if (done.value.published !== undefined) say(`  published ${settings.indexerUrl} has the tree`);
    if (done.value.publishProblem !== undefined) say(`  not published: ${done.value.publishProblem}`);
    say("");
    say(`Next: nobody is paid until ${done.value.record.terms.quorum} of its approvers approve, by ${time(done.value.record.terms.approve_by)}.`);
    const noted = done.value.record.payees.some((payee) => payee.note !== "");
    say(`Send each of them the tree file. It names every payee and amount, and its hash is what the chain holds.`);
    if (noted) say(`It does not hold the notes. So that they can read what each payment is for, send them your list as well, privately.`);
    say(`With ${noted ? "the files" : "the file"} and their own key, each approver runs`);
    say(`  ${command(`approve ${roundId} --tree ${quoted(basename(treeFile))}${noted ? ` --csv ${csv === undefined ? "<your list>" : quoted(basename(csv))}` : ""} --key-file <their key file>`)}`);
    say(`which rebuilds the tree and shows it, and then the same again with --broadcast to approve.`);
    say(`After that anyone can pay everyone:`);
    say(`  ${command(`claim ${roundId} --tree ${quoted(basename(treeFile))} --key-file <any key file> --broadcast`)}`);
    say(`To call it off before it is approved, with your own key:`);
    say(`  ${command(`cancel ${roundId} --key-file <your key file> --broadcast`)}`);
    return report({
      action: done.value.sent ? "created" : "already_created",
      chainId,
      contract: rounds.contract,
      roundId,
      createTx: createTx ?? null,
      sealTx: sealTx ?? null,
      tree: treeFile,
      root: done.value.tree.rootHex,
      splitHash: done.value.tree.splitHashHex,
      state: statePath,
      published: done.value.published ?? null,
      publishProblem: done.value.publishProblem ?? null,
      terms: done.value.record.terms,
      leftOut: done.value.record.left_out,
    });
  }

  // ---------------------------------------------------------- approve

  async function approve(): Promise<number> {
    const id = roundIdOf(flags.positional[2]);
    if (!id.ok) return stop(id.error.message);
    const document = await treeDocument(id.value);
    if (!document.ok) return refuse(document.error);
    const csv = flags.values["csv"];
    let list: PayoutList | undefined;
    if (csv !== undefined) {
      // The list is read in the coin the round pays: a list says no coin of its own.
      const named = await rounds.round(id.value);
      if (!named.ok) return refuse(named.error);
      const read = await readList(csv, named.value.denom);
      if (!read.ok) return refuse(read.error);
      list = read.value;
    }
    const review = list === undefined ? {} : { list };
    const reviewed = await rounds.review(id.value, document.value, review);
    if (!reviewed.ok) {
      const { code, message } = reviewed.error;
      const refused = code === "TREE_MISMATCH" ? " Nothing was signed. Do not approve this round on this file; ask its creator which split was sealed." : code === "LIST_MISMATCH" ? " Nothing was signed. Ask its creator for the list the round was made from before you approve it." : "";
      return stop(`${code}: ${message}.${refused}`);
    }
    const { round, tree, notes } = reviewed.value;
    const noted = tree.lines.filter((line) => line.note_hash !== NO_NOTE).length;
    where();
    say(`Round      ${round.id}, "${round.title}", created by ${round.creator}`);
    say(`Pays       ${people(tree.lineCount)}, ${payoutWords(tree.total, round.denom)}, from a pool of ${payoutWords(BigInt(round.pool), round.denom)}`);
    for (const [index, line] of tree.lines.slice(0, LINES_SHOWN).entries()) say(`  ${index + 1}  ${line.address}  ME ID ${line.did}  ${payoutWords(BigInt(line.amount), round.denom)}${noteWords(notes?.notes[index] ?? "")}`);
    if (tree.lineCount > LINES_SHOWN) notShown(tree.lineCount - LINES_SHOWN, tree.lineCount, "lines");
    for (const payout of notes?.notPaid.slice(0, LINES_SHOWN) ?? []) say(`Not paid   line ${payout.line} of the list, ${payout.address}  ${payoutWords(payout.amount, round.denom)}${noteWords(payout.note)}: this round does not pay them`);
    if (notes !== undefined && notes.notPaid.length > LINES_SHOWN) notShown(notes.notPaid.length - LINES_SHOWN, notes.notPaid.length, "people this round does not pay");
    if (notes !== undefined) say(`Notes      from ${csv}, where every address, amount and note is the one the round sealed`);
    else if (noted > 0) say(`Notes      ${noted === 1 ? "1 line has a note" : `${noted} lines have notes`}, which the tree file does not hold: to read what each payment is for, ask the creator for the payout list and add --csv <file>`);
    say(`Returns    what is not paid out goes to ${returnsTo(round.refund_to, round.creator, round.return_rule)}`);
    say(`Tree       rebuilt from these lines here, and it is the one the chain holds: root ${tree.rootHex}`);
    say(`You sign   ${tree.splitHashHex}`);
    say(`Approvals  ${round.approvals} of the ${round.quorum} needed, by ${time(round.approve_by)}`);
    const base = { chainId, contract: rounds.contract, roundId: round.id, root: tree.rootHex, splitHash: tree.splitHashHex, total: tree.total, denom: round.denom, refundTo: round.refund_to, quorum: round.quorum };
    if (!broadcast) {
      if (round.status !== "sealed") say(`The round is ${round.status}: there is nothing left to approve.`);
      else if (now() >= round.approve_by) say("The approval deadline has passed: it can no longer be approved.");
      else say("Dry run. Nothing was signed. If this is the split you agreed, add --broadcast to approve it.");
      return report({
        action: "dry_run", ...base, status: round.status, approvals: round.approvals,
        lines: notes === undefined ? tree.lines : tree.lines.map((line, index) => ({ ...line, note: notes.notes[index] ?? "" })),
        ...(notes === undefined ? {} : { notPaid: notes.notPaid.map(({ line, address, amount, note }) => ({ line, address, amount, note })) }),
      });
    }
    const signing = await signingClient();
    if (!signing.ok) return stop(signing.error.message);
    const done = await signing.value.rounds.approve(round.id, document.value, review);
    if (!done.ok) return refuse(done.error);
    const after = done.value.round;
    say(done.value.txHash === undefined ? `${signing.value.address} had already approved this split. Nothing was sent.` : `Approved by ${signing.value.address}. Transaction ${done.value.txHash}`);
    say(after.status === "approved" ? `The round is approved: anyone can now pay it with ${command(`claim ${round.id} --tree <the tree file> --key-file <any key file> --broadcast`)}` : `${after.quorum - after.approvals} more approval${after.quorum - after.approvals === 1 ? " is" : "s are"} needed by ${time(after.approve_by)}.`);
    return report({ action: done.value.txHash === undefined ? "already_approved" : "approved", ...base, approver: signing.value.address, txHash: done.value.txHash ?? null, approvals: after.approvals, status: after.status });
  }

  // ---------------------------------------------------------- status

  async function status(): Promise<number> {
    const id = roundIdOf(flags.positional[2]);
    if (!id.ok) return stop(id.error.message);
    let document: unknown;
    // The tree only puts names to line numbers here, so a round is shown without one.
    if (flags.values["tree"] !== undefined || flags.values["indexer-url"] !== undefined) {
      const read = await treeDocument(id.value);
      if (!read.ok) return refuse(read.error);
      document = read.value;
    }
    const read = await rounds.status(id.value, document);
    if (!read.ok) return refuse(read.error);
    const s = read.value;
    const next: Record<typeof s.next, string> = {
      seal: `the creator has not sealed a split yet; they have until ${time(s.approveBy)}`,
      approve: `${s.quorum - s.approved.length} more approval${s.quorum - s.approved.length === 1 ? "" : "s"} by ${time(s.approveBy)}`,
      claim: `anyone can pay the ${s.waitingLines} waiting, until ${time(s.payBy)}: ${command(`claim ${s.roundId} --tree <the tree file> --key-file <any key file> --broadcast`)}`,
      wait: `everyone was reached; those skipped are paid if their ME ID qualifies before ${time(s.payBy)}, and then the round can close`,
      close: `anyone can close it, which returns what is left: ${command(`close ${s.roundId} --key-file <any key file> --broadcast`)}`,
      done: "nothing; it is over",
    };
    where();
    say(`Round      ${s.roundId}, "${s.title}", created by ${s.creator}`);
    say(`State      ${s.state}`);
    say(`Pays       an active ME ID in region ${s.region} at KYC level ${s.minKyc} or above`);
    say(`Pool       ${payoutWords(s.pool, s.denom)}`);
    say(`Split      ${s.lineCount === 0 ? "none sealed" : `${people(s.lineCount)}, ${payoutWords(s.total, s.denom)}${s.mode === "merkle" ? `, version ${s.treeVersion} tree ${s.root}` : ", kept on chain"}`}`);
    say(`Approved   ${s.approved.length} of the ${s.quorum} needed${s.approved.length === 0 ? "" : `: ${s.approved.map((approval) => `${approval.address} at ${time(approval.at)}`).join(", ")}`}`);
    if (s.state === "sealed" && s.notApproved.length > 0) say(`Not yet    ${s.notApproved.join(", ")}`);
    say(`Paid       ${people(s.paidLines)}, ${payoutWords(s.paid, s.denom)}`);
    if (s.skippedLines.length > 0) {
      say(`Skipped    ${people(s.skippedLines.length)}, ${payoutWords(s.skipped, s.denom)}`);
      for (const line of s.skippedLines.slice(0, LINES_SHOWN)) say(`  line ${line.index + 1}  ${line.address ?? "(name it with --tree)"}  ${line.reason ?? ""}`);
      if (s.skippedLines.length > LINES_SHOWN) say(`  and ${s.skippedLines.length - LINES_SHOWN} more; --json lists everyone`);
    }
    if (s.next !== "done") say(`Waiting    ${people(s.waitingLines)}`);
    say(s.next === "done" ? `Returned   ${payoutWords(s.returned, s.denom)}` : `Left       ${payoutWords(s.left, s.denom)} still in the round`);
    say(`Deadlines  approve by ${time(s.approveBy)}, pay by ${time(s.payBy)}`);
    say(`Next       ${next[s.next]}`);
    return report({ chainId, ...s });
  }

  // ---------------------------------------------------------- claim

  async function claim(): Promise<number> {
    const id = roundIdOf(flags.positional[2]);
    if (!id.ok) return stop(id.error.message);
    const batch = wholeNumber("batch");
    if (!batch.ok) return stop(batch.error.message);
    const document = await treeDocument(id.value);
    if (!document.ok) return refuse(document.error);
    const payee = flags.values["payee"];
    const planned = await rounds.planClaim(id.value, document.value, payee === undefined ? {} : { payee });
    if (!planned.ok) return refuse(planned.error);
    const plan = planned.value;
    const { denom } = plan.round;
    const willPay = plan.ready.length - plan.wouldSkip.length;
    const lineJson = (line: { readonly index: number; readonly address: string; readonly amount: bigint }): Record<string, unknown> => ({ line: line.index + 1, address: line.address, amount: line.amount });
    where();
    say(`Round      ${id.value}, "${plan.round.title}"`);
    say(`Can pay    ${people(willPay)}, ${payoutWords(plan.readyTotal, denom)}${plan.alreadyPaid > 0 ? `; ${people(plan.alreadyPaid)} ${plan.alreadyPaid === 1 ? "was" : "were"} paid before` : ""}`);
    for (const line of plan.wouldSkip.slice(0, LINES_SHOWN)) say(`Would skip line ${line.index + 1}  ${line.address}: ${line.words}`);
    for (const line of plan.stillSkipped.slice(0, LINES_SHOWN)) say(`Skipped    line ${line.index + 1}  ${line.address}: ${line.words}`);
    const base = { chainId, contract: rounds.contract, roundId: id.value, denom };
    if (plan.ready.length === 0) {
      say("There is nobody to pay now. Nothing was sent.");
      return report({ action: "nothing_to_pay", ...base, alreadyPaid: plan.alreadyPaid, stillSkipped: plan.stillSkipped.map((line) => ({ ...lineJson(line), reason: line.reason })) });
    }
    if (payee !== undefined && willPay === 0) return stop(`round ${id.value} would skip ${payee} now: ${plan.wouldSkip[0]?.words ?? ""}. Nothing was sent; it can still be claimed until ${time(plan.round.pay_by)} if that changes`);
    if (!broadcast) {
      say("Dry run. Nothing was sent. Add --broadcast to pay; whoever sends it pays only the network fee.");
      return report({ action: "dry_run", ...base, ready: plan.ready.map(lineJson), readyTotal: plan.readyTotal, wouldSkip: plan.wouldSkip.map((line) => ({ ...lineJson(line), reason: line.reason })), alreadyPaid: plan.alreadyPaid });
    }
    const signing = await signingClient();
    if (!signing.ok) return stop(signing.error.message);
    const sent = await signing.value.rounds.claim(id.value, document.value, {
      ...(payee === undefined ? {} : { payee }),
      ...(batch.value === undefined ? {} : { batch: batch.value }),
      onBatch: ({ hash, lines }) => say(`Sent       ${lines} line${lines === 1 ? "" : "s"}. Transaction ${hash}`),
    });
    if (!sent.ok) return refuse(sent.error);
    const { paid, paidTotal, skipped, refused, txs, stopped } = sent.value;
    say(`Paid       ${people(paid.length)}, ${payoutWords(paidTotal, denom)}`);
    for (const line of skipped.slice(0, LINES_SHOWN)) say(`Skipped    line ${line.index + 1}  ${line.address}: ${line.reason}; paid later if that changes before ${time(plan.round.pay_by)}`);
    for (const line of refused.slice(0, LINES_SHOWN)) say(`Refused    line ${line.index + 1}  ${line.address}: ${line.message}`);
    const result = {
      action: "claimed",
      ...base,
      paid: paid.map(lineJson),
      paidTotal,
      skipped: skipped.map((line) => ({ ...lineJson(line), reason: line.reason })),
      refused: refused.map((line) => ({ ...lineJson(line), message: line.message })),
      txHashes: txs.map((tx) => tx.hash),
      stopped: stopped === undefined ? null : { code: stopped.code, message: stopped.message },
    };
    if (stopped !== undefined) stop(`${stopped.code}: ${stopped.message}. Run the same command again to pay the rest; nobody is paid twice`);
    return report(result, stopped === undefined && refused.length === 0 ? 0 : 1);
  }

  // ---------------------------------------------------------- close, cancel

  async function end(action: "close" | "cancel"): Promise<number> {
    const id = roundIdOf(flags.positional[2]);
    if (!id.ok) return stop(id.error.message);
    const read = await rounds.status(id.value);
    if (!read.ok) return refuse(read.error);
    const s = read.value;
    where();
    say(`Round      ${s.roundId}, "${s.title}", ${s.state}`);
    say(`Returns    ${payoutWords(s.next === "done" ? s.returned : s.left, s.denom)} to ${returnsTo(s.refundTo, s.creator, s.returnRule)}`);
    const base = { chainId, contract: rounds.contract, roundId: s.roundId, denom: s.denom };
    if (!broadcast) {
      if (s.next === "done") say(`The round is already ${s.state}: there is nothing left to do.`);
      else if (action === "close" && s.next !== "close") say(`It cannot close yet: ${s.state === "approved" ? `${people(s.waitingLines)} waiting and ${s.skippedLines.length} skipped, until ${time(s.payBy)}` : `its approvers have until ${time(s.approveBy)}`}. Nothing was sent.`);
      else if (action === "cancel" && s.state === "approved") say("It cannot be cancelled: a round is cancelled only before it is approved. Nothing was sent.");
      else say(`Dry run. Nothing was sent. Add --broadcast to ${action} it.`);
      return report({ action: "dry_run", ...base, status: s.state, next: s.next, left: s.left });
    }
    const signing = await signingClient();
    if (!signing.ok) return stop(signing.error.message);
    const done = await signing.value.rounds[action](id.value);
    if (!done.ok) return refuse(done.error);
    const over: RoundInfo = done.value.round;
    say(done.value.txHash === undefined ? `The round was already ${over.status}. Nothing was sent.` : `${action === "close" ? "Closed" : "Cancelled"}. Transaction ${done.value.txHash}`);
    return report({ action: done.value.txHash === undefined ? `already_${over.status}` : over.status, ...base, txHash: done.value.txHash ?? null, returned: BigInt(over.pool) - BigInt(over.paid) });
  }
}
