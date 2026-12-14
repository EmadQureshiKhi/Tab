/**
 * ME Pass: signing inside the ME Pass app through its JSBridge.
 *
 * A call posts `{method, params: {method, methodId, ...}}` as a JSON string to
 * the container's channel; the answer arrives later through `window.MeConnect`
 * carrying the same `methodId`. The container may never answer, so every call
 * has a timeout. A late answer to a call that already timed out is still
 * reported to the trace (a late `sendAuthSign` answer means a transaction may
 * have been sent), but it no longer settles the call.
 *
 * - Only the methods in {@link MEPASS_METHODS} are ever posted. Tab never asks
 *   ME Pass for a login code or for anyone's personal details: a person is
 *   identified only by the address that signs and the `Did` read on chain.
 * - `getUserInfo` gives the address ME Pass shows; Tab reads that one field.
 *   Its other fields (a session token, region and verification status) are
 *   never kept, shown or logged: the trace masks them.
 * - `sendAuthSign` with `type: "MsgExecuteContract"` asks ME Pass to sign one
 *   contract call. ME Pass signs and does not send: after the person approves,
 *   it answers `authSignResult: "SUCCESS"` with `txnData`, a JSON string of
 *   `{signatures, auth_info_bytes, body_bytes}` (base64), and it sends that
 *   answer three times (methods `sendAuthSign`, `authSign` and
 *   `sendAuthSignEncryption`). Tab takes the first and logs the others as
 *   repeats. Before anything is sent, Tab decodes the body and checks it is
 *   exactly the call it asked for (type, sender, contract, funds, and `msg` as
 *   parsed JSON, since ME Pass reformats it) signed by that sender's key; then
 *   it assembles `TxRaw` and broadcasts it once on Mainnet, the network ME
 *   Pass signs for (see `mepass-broadcast.ts`). A signed `TxRaw` given as
 *   bytes (bare or in a field such as `tx_bytes`) goes through the same check.
 *   A 64-digit hex hash (bare, or in a hash field) is read as a transaction ME
 *   Pass sent itself. `FAIL` or a cancel means nothing was signed or sent.
 *   Anything else is reported as an unknown answer with the raw text, never
 *   guessed.
 * - `closeMiniApp` closes the mini program (the Exit button inside ME Pass).
 * - `feePayer` is undocumented and ME Pass chooses the fee itself (no fee
 *   granter), so `supportsFeeGranter` is false.
 * - The bridge takes no network and the signed bytes carry no chain id; ME
 *   Pass 4.6.9 signs for ME Network Mainnet (`me-chain`), proven by the first
 *   ME Pass-signed Tab transaction, ED445DDD...260A on Mainnet.
 */

import { checkSignedExecute, readSignedTx, signedPartsFromTxRaw, type ExecuteRequest, type SignedParts, type SignedTxReading } from "@tabai/chain";
import { fromBase64, fromHex } from "@tabai/explain";
import { isMeAddress } from "@tabai/shared";

import type { NetworkKey } from "../config/contracts";
import { findBridgeChannel, type BridgeChannel } from "./detect";
import { broadcastWords, type BroadcastResult } from "./mepass-broadcast";
import { SignerError, type Coin, type ExecuteOptions, type TabSigner } from "./types";

/** The network ME Pass signs for (chain id `me-chain`): its signed transactions are sent there. */
export const MEPASS_NETWORK: NetworkKey = "mainnet";

/** How long a signature may take: the person reads and approves inside ME Pass. */
export const MEPASS_SIGN_TIMEOUT_MS = 120_000;
/** How long the address may take: no person is involved, so a short wait. */
export const MEPASS_INFO_TIMEOUT_MS = 15_000;

/**
 * Every bridge method Tab may post. Anything else is refused before it reaches
 * the channel, so a login or personal-data method can never be called by mistake.
 */
export const MEPASS_METHODS = ["getUserInfo", "sendAuthSign", "openLink", "closeMiniApp"] as const;
export type MePassMethod = (typeof MEPASS_METHODS)[number];

/* ------------------------------------------------------------------ masking */

/** Fields of a bridge answer that are personal or secret: never kept, shown or logged. */
const WITHHELD_FIELDS = new Set(["nation", "authnation", "authstatus", "invitecode", "level", "name", "realname", "nickname", "phone", "mobile", "email", "idcard", "idnumber", "birthday", "avatar"]);
const SECRET_FIELD = /(token|secret|password|authcode|session)$/i;

/** A copy of `value` with secrets replaced by their length and personal fields by a marker. */
export function maskBridgeValue(value: unknown, depth = 0): unknown {
  if (depth > 8) return "[deep]";
  if (Array.isArray(value)) return value.map((item) => maskBridgeValue(item, depth + 1));
  if (value === null || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, inner] of Object.entries(value as Record<string, unknown>)) {
    if (SECRET_FIELD.test(key)) out[key] = typeof inner === "string" ? `<masked: ${inner.length} characters>` : "<masked>";
    else if (WITHHELD_FIELDS.has(key.toLowerCase())) out[key] = "<withheld: not kept by Tab>";
    else if (key === "params" && typeof inner === "string") out[key] = maskBridgeText(inner);
    else out[key] = maskBridgeValue(inner, depth + 1);
  }
  return out;
}

/** The text of one raw bridge message with secrets and personal fields masked; otherwise word for word. */
export function maskBridgeText(raw: unknown): string {
  if (raw === undefined) return "(undefined)";
  if (typeof raw === "string") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return raw.replace(/("[A-Za-z_]*(?:[Tt]oken|[Ss]ecret|[Ss]ession)"\s*:\s*")([^"]*)(")/g, (_m, a: string, v: string, z: string) => `${a}<masked: ${v.length} characters>${z}`);
    }
    if (parsed === null || typeof parsed !== "object") return raw;
    const masked = safeJson(maskBridgeValue(parsed));
    return masked === safeJson(parsed) ? raw : masked;
  }
  return safeJson(maskBridgeValue(raw));
}

function safeJson(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

/* ------------------------------------------------------------------ reading answers */

/** Reads one `MeConnect` message into the flat answer record ME Pass sends. */
export function readBridgeMessage(message: unknown): { method: string | undefined; type: string | undefined; answer: Record<string, unknown> } | undefined {
  let parsed: unknown = message;
  if (typeof message === "string") {
    try {
      parsed = JSON.parse(message);
    } catch {
      return undefined;
    }
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const record = parsed as Record<string, unknown>;
  let params: unknown = record["params"] ?? record;
  if (typeof params === "string") {
    try {
      params = JSON.parse(params);
    } catch {
      params = { raw: params };
    }
  }
  if (typeof params !== "object" || params === null) return undefined;
  const p = params as Record<string, unknown>;
  const data = typeof p["data"] === "object" && p["data"] !== null ? (p["data"] as Record<string, unknown>) : {};
  return {
    method: typeof record["method"] === "string" ? record["method"] : undefined,
    type: typeof record["type"] === "string" ? record["type"] : undefined,
    // Fields beside `params` are kept too (under it), so an answer that puts a hash there is still read.
    answer: { ...(record["params"] === undefined ? {} : outer(record)), ...data, ...p },
  };
}

/** A message's own fields other than `method`, `type` and `params`. */
function outer(record: Record<string, unknown>): Record<string, unknown> {
  const { method: _method, type: _type, params: _params, ...rest } = record;
  return rest;
}

const HASH = /^[0-9a-fA-F]{64}$/;
const HASH_FIELDS = ["txhash", "txHash", "hash", "transactionHash", "transaction_hash", "txnHash", "tx_hash", "txId", "txid"];
/** Fields that may hold a signed `TxRaw`'s bytes. */
const BYTES_FIELDS = ["tx_bytes", "txBytes", "txRaw", "tx_raw", "signedTx", "signed_tx", "signedTxBytes", "rawTx", "raw_tx", "tx", "txnData", "data"];
/** Wrappers an answer may nest its result in. */
const NESTED_FIELDS = ["tx_response", "txResponse", "result", "data", "response", "txnData"];

/** The transaction hash in `txnData`, or `undefined` when it cannot be read with certainty. */
export function hashFromTxnData(txnData: unknown): string | undefined {
  return readTxnData(txnData).hash;
}

/** What `txnData` turned out to be, in words, and the hash when it can be read with certainty. */
export interface TxnDataReading {
  readonly kind: "missing" | "hash" | "json" | "object" | "signed_parts" | "hex_bytes" | "base64_bytes" | "other";
  readonly words: string;
  /**
   * The transaction's hash: the one ME Pass gave, or for a signed transaction
   * the SHA-256 of the `TxRaw` Tab assembles from it.
   */
  readonly hash: string | undefined;
  /**
   * The signed transaction, when the answer carried it rather than a hash.
   * ME Pass signs without sending, so Tab checks it and sends it.
   */
  readonly signed?: { readonly parts: SignedParts; readonly reading: SignedTxReading } | undefined;
}

const cleanHash = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const clean = value.trim().replace(/^0x/i, "");
  return HASH.test(clean) ? clean.toUpperCase() : undefined;
};

const BASE64 = /^[A-Za-z0-9+/_-]+={0,2}$/;

/** Bytes from base64 text, or `undefined`. */
function base64Bytes(text: unknown): Uint8Array | undefined {
  if (typeof text !== "string" || !BASE64.test(text.trim())) return undefined;
  try {
    return fromBase64(text.trim().replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    return undefined;
  }
}

/** Bytes from hex or base64 text, when the text is long enough to be a signed transaction. */
function txBytesFromText(text: string): { bytes: Uint8Array; form: "hex" | "base64" } | undefined {
  const trimmed = text.trim();
  if (/^(0x)?[0-9a-fA-F]+$/.test(trimmed) && trimmed.replace(/^0x/i, "").length % 2 === 0) {
    const bytes = fromHex(trimmed.replace(/^0x/i, "")) ?? new Uint8Array();
    // A signed transaction is far longer than a hash; anything shorter is not one.
    return bytes.length > 64 ? { bytes, form: "hex" } : undefined;
  }
  if (BASE64.test(trimmed) && trimmed.length >= 88) {
    const bytes = base64Bytes(trimmed) ?? new Uint8Array();
    return bytes.length > 64 ? { bytes, form: "base64" } : undefined;
  }
  return undefined;
}

/** A signed transaction read from its parts, or the words for why it is not one. */
function signedReading(parts: SignedParts, where: string): TxnDataReading {
  const read = readSignedTx(parts);
  if (!read.ok) return { kind: "other", words: `${where}, but they do not decode: ${read.error.message}`, hash: undefined };
  const count = parts.signatures.length;
  return {
    kind: "signed_parts",
    words: `${where}: a signed transaction (${count} signature${count === 1 ? "" : "s"}) that ME Pass did not send`,
    hash: read.value.hash,
    signed: { parts, reading: read.value },
  };
}

/** `{signatures, auth_info_bytes, body_bytes}` (or the camel-case names), as ME Pass answers `sendAuthSign`. */
function partsFrom(record: Record<string, unknown>): SignedParts | "malformed" | undefined {
  const body = record["body_bytes"] ?? record["bodyBytes"];
  const auth = record["auth_info_bytes"] ?? record["authInfoBytes"];
  const signatures = record["signatures"];
  if (body === undefined && auth === undefined) return undefined;
  const bodyBytes = base64Bytes(body);
  const authInfoBytes = base64Bytes(auth);
  if (bodyBytes === undefined || authInfoBytes === undefined || !Array.isArray(signatures)) return "malformed";
  const sigs = signatures.map(base64Bytes);
  if (sigs.some((sig) => sig === undefined)) return "malformed";
  return { bodyBytes, authInfoBytes, signatures: sigs as Uint8Array[] };
}

/** Signed `TxRaw` bytes, split into their parts. */
function txRawReading(found: { bytes: Uint8Array; form: "hex" | "base64" }, where: string): TxnDataReading | undefined {
  const split = signedPartsFromTxRaw(found.bytes);
  return split.ok ? signedReading(split.value, `${where}${found.bytes.length} bytes in ${found.form}`) : undefined;
}

/** Looks through an object (and its usual wrappers) for a hash, then for a signed transaction. */
function readObject(record: Record<string, unknown>, path: string, depth: number): TxnDataReading | undefined {
  for (const field of HASH_FIELDS) {
    const hash = cleanHash(record[field]);
    if (hash !== undefined) return { kind: "object", words: `an object whose ${path}${field} field is a transaction hash`, hash };
  }
  const parts = partsFrom(record);
  if (parts === "malformed") return { kind: "other", words: `an object whose ${path}body_bytes, auth_info_bytes and signatures are not all base64`, hash: undefined };
  if (parts !== undefined) return signedReading(parts, `${path}body_bytes, auth_info_bytes and signatures`);
  for (const field of BYTES_FIELDS) {
    const value = record[field];
    if (typeof value === "string") {
      const found = txBytesFromText(value);
      const read = found === undefined ? undefined : txRawReading(found, `an object whose ${path}${field} field holds `);
      if (read !== undefined) return read;
    }
  }
  if (depth >= 3) return undefined;
  for (const field of NESTED_FIELDS) {
    let inner = record[field];
    if (typeof inner === "string" && inner.trim().startsWith("{")) {
      try {
        inner = JSON.parse(inner) as unknown;
      } catch {
        inner = undefined;
      }
    }
    if (typeof inner === "object" && inner !== null && !Array.isArray(inner)) {
      const read = readObject(inner as Record<string, unknown>, `${path}${field}.`, depth + 1);
      if (read !== undefined) return read;
    }
  }
  return undefined;
}

/** Reads `txnData` strictly and says what it looked like, for the diagnostics and the errors. */
export function readTxnData(txnData: unknown): TxnDataReading {
  if (txnData === null || txnData === undefined || txnData === "") return { kind: "missing", words: "no txnData in the answer", hash: undefined };
  if (typeof txnData === "object") {
    const record = txnData as Record<string, unknown>;
    return readObject(record, "", 0) ?? { kind: "object", words: `an object with keys ${Object.keys(record).join(", ") || "(none)"} and no hash or signed transaction`, hash: undefined };
  }
  const text = String(txnData).trim();
  const hash = cleanHash(text);
  if (hash !== undefined) return { kind: "hash", words: "a 64-digit hex transaction hash", hash };
  if (text.startsWith("{")) {
    try {
      const inner = readTxnData(JSON.parse(text) as unknown);
      return { ...inner, kind: inner.kind === "signed_parts" ? inner.kind : "json", words: `JSON text: ${inner.words}` };
    } catch {
      return { kind: "other", words: `text of ${text.length} characters that starts like JSON but is not`, hash: undefined };
    }
  }
  const found = txBytesFromText(text);
  if (found !== undefined) {
    const read = txRawReading(found, "");
    if (read !== undefined) return { ...read, kind: read.kind === "signed_parts" ? (found.form === "hex" ? "hex_bytes" : "base64_bytes") : read.kind };
    return { kind: "other", words: `${found.bytes.length} bytes in ${found.form} that are not a signed transaction`, hash: undefined };
  }
  if (/^[0-9a-fA-F]+$/.test(text)) return { kind: "other", words: `${Math.floor(text.length / 2)} bytes in hex, too short to be a transaction`, hash: undefined };
  return { kind: "other", words: `text of ${text.length} characters that is not a hash, JSON or a signed transaction`, hash: undefined };
}

/** What Tab concludes from one `sendAuthSign` answer. */
export type SignAnswer =
  /** ME Pass gave a transaction hash: it sent the transaction itself. */
  | { readonly outcome: "sent"; readonly txHash: string; readonly txnData: TxnDataReading }
  /** ME Pass gave a signed transaction and sent nothing: Tab checks it and sends it. */
  | { readonly outcome: "signed"; readonly txHash: string; readonly parts: SignedParts; readonly reading: SignedTxReading; readonly txnData: TxnDataReading }
  | { readonly outcome: "refused"; readonly reason: string; readonly code: string | undefined }
  | { readonly outcome: "unknown"; readonly txnData: TxnDataReading };

const words = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? value.trim() : typeof value === "number" ? String(value) : undefined);

/**
 * Reads one `sendAuthSign` answer. A refusal is any of: `result` false,
 * `authSignResult` false or a string such as `FAIL` or a cancel. A success
 * carries either a signed transaction (what ME Pass answers) or a hash Tab can
 * read with certainty, from `txnData` or, failing that, from a hash field of
 * the answer itself; without either the answer is unknown, never assumed sent
 * or not sent.
 */
export function readSignAnswer(answer: Record<string, unknown>): SignAnswer {
  const result = answer["result"];
  const auth = answer["authSignResult"] ?? answer["authSign"];
  const code = answer["code"];
  // Only an explicit refusal says nothing was signed; anything else is read for a transaction, and without one it is unknown.
  const refused = result === false || result === "false" || auth === false || auth === "false" || (typeof auth === "string" && REFUSED.test(auth.trim()));
  if (refused) {
    const reason = words(answer["message"]) ?? words(answer["msg"]) ?? (typeof auth === "string" ? auth : undefined) ?? "no reason given";
    return { outcome: "refused", reason, code: words(code) };
  }
  const txnData = readTxnData(answer["txnData"]);
  if (txnData.signed !== undefined && txnData.hash !== undefined) {
    return { outcome: "signed", txHash: txnData.hash, parts: txnData.signed.parts, reading: txnData.signed.reading, txnData };
  }
  if (txnData.hash !== undefined) return { outcome: "sent", txHash: txnData.hash, txnData };
  // Some answers put the hash beside txnData rather than in it.
  const { txnData: _ignored, methodId: _id, method: _method, ...rest } = answer;
  const beside = readObject(rest, "", 1);
  if (beside?.hash !== undefined && beside.signed === undefined) {
    return { outcome: "sent", txHash: beside.hash, txnData: { ...beside, words: `${txnData.words}; the answer's own ${beside.words.replace(/^an object whose /, "")}` } };
  }
  const odd = [
    typeof auth === "string" && auth.trim().toUpperCase() !== "SUCCESS" ? `authSignResult ${JSON.stringify(auth)}` : undefined,
    code !== undefined && code !== 0 && code !== 200 && code !== "0" && code !== "200" ? `code ${JSON.stringify(code)}` : undefined,
    words(answer["message"]) === undefined ? undefined : `message ${JSON.stringify(words(answer["message"]))}`,
  ].filter((part): part is string => part !== undefined);
  return { outcome: "unknown", txnData: odd.length === 0 ? txnData : { ...txnData, words: `${txnData.words}, with ${odd.join(", ")}` } };
}

/** `authSignResult` values that say plainly that ME Pass did not sign. */
const REFUSED = /^(fail|failed|failure|cancel|cancelled|canceled|reject|rejected|denied|refused|error)$/i;

/* ------------------------------------------------------------------ the bridge */

/** One line of the bridge's trace: everything sent and everything that came back, masked. */
export interface BridgeTraceEntry {
  /** Milliseconds since the epoch. */
  readonly at: number;
  readonly kind: "sent" | "post_returned" | "post_failed" | "answer" | "late_answer" | "duplicate" | "unmatched" | "host_event" | "timeout" | "refused_method";
  readonly method?: string | undefined;
  readonly methodId?: string | undefined;
  /** Milliseconds from the call to this line, for lines that belong to a call. */
  readonly afterMs?: number | undefined;
  /** The exact text sent or received, with secrets and personal fields masked. */
  readonly raw?: string | undefined;
  readonly note?: string | undefined;
}

export type BridgeTraceListener = (entry: BridgeTraceEntry) => void;

interface Pending {
  readonly method: string;
  readonly startedAt: number;
  readonly resolve: (answer: Record<string, unknown>) => void;
  readonly reject: (error: SignerError) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

type MeConnectHost = { MeConnect?: (message: unknown) => unknown } & Record<string, unknown>;

export interface BridgeOptions {
  /** Default timeout for calls that name none. */
  readonly timeoutMs?: number;
  readonly now?: () => number;
}

/**
 * Other names ME Pass answers a call with. After a signature ME Pass 4.6.9
 * sends the same answer as `sendAuthSign`, `authSign` and
 * `sendAuthSignEncryption`; whichever comes first settles the call.
 */
const ANSWER_ALIASES: Readonly<Record<string, string>> = { authSign: "sendAuthSign", sendAuthSignEncryption: "sendAuthSign" };

/**
 * What makes a repeated answer recognisable: the hash of the transaction it
 * carries (signed or sent). Answers without one (an address, a refusal) are
 * never treated as repeats, so declining twice in a row reads as two answers.
 */
function answerFingerprint(answer: Record<string, unknown>): string | undefined {
  const auth = answer["authSignResult"];
  if (typeof auth === "string" && REFUSED.test(auth.trim())) return undefined;
  return readTxnData(answer["txnData"]).hash;
}

/** The bridge to one ME Pass container: calls out, answers back by `methodId`. */
export class MePassBridge {
  readonly channel: BridgeChannel;
  readonly #pending = new Map<string, Pending>();
  /** Calls that timed out, kept so a late answer can be named. */
  readonly #expired = new Map<string, { method: string; startedAt: number }>();
  /**
   * Answers already taken (or logged late), by fingerprint, and when: a repeat
   * never settles a call that was already open then. A call started later (the
   * person tapped again, and ME Pass signed the same bytes again because
   * nothing was sent) may take the same answer.
   */
  readonly #seen = new Map<string, { readonly takenFor: string; readonly at: number }>();
  readonly #listeners = new Set<BridgeTraceListener>();
  readonly #timeoutMs: number;
  readonly #now: () => number;
  #counter = 0;

  constructor(host: object, channel: BridgeChannel, options: number | BridgeOptions = {}) {
    this.channel = channel;
    const opts = typeof options === "number" ? { timeoutMs: options } : options;
    this.#timeoutMs = opts.timeoutMs ?? MEPASS_SIGN_TIMEOUT_MS;
    this.#now = opts.now ?? Date.now;
    const target = host as MeConnectHost;
    const prior = typeof target.MeConnect === "function" ? target.MeConnect : undefined;
    target.MeConnect = (message: unknown) => {
      this.receive(message);
      if (prior !== undefined) {
        try {
          prior(message);
        } catch {
          // The earlier handler is not ours.
        }
      }
      return true;
    };
  }

  /** Adds a trace listener; returns the function that removes it. */
  observe(listener: BridgeTraceListener): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  #trace(entry: Omit<BridgeTraceEntry, "at">): void {
    const line: BridgeTraceEntry = { at: this.#now(), ...entry };
    for (const listener of this.#listeners) {
      try {
        listener(line);
      } catch {
        // A listener's failure is not the bridge's.
      }
    }
  }

  /** Handles one message from the container. */
  receive(message: unknown): void {
    const raw = maskBridgeText(message);
    const read = readBridgeMessage(message);
    if (read === undefined) {
      this.#trace({ kind: "unmatched", raw, note: "not JSON or not an object; ignored" });
      return;
    }
    if (read.method === undefined && read.type !== undefined) {
      this.#trace({ kind: "host_event", raw, note: `host event ${read.type}; Tab takes no action on it` });
      return;
    }
    const method = read.method === undefined ? undefined : ANSWER_ALIASES[read.method] ?? read.method;
    const named = read.method !== undefined && read.method !== method ? ` (sent as ${read.method})` : "";
    // ME Pass may leave methodId empty; an empty one names no call.
    const id = typeof read.answer["methodId"] === "string" && read.answer["methodId"] !== "" ? read.answer["methodId"] : undefined;
    const fingerprint = answerFingerprint(read.answer);
    const repeatOf = fingerprint === undefined ? undefined : this.#seen.get(fingerprint);
    const newerCall = repeatOf !== undefined && [...this.#pending.values()].some((pending) => pending.method === method && pending.startedAt > repeatOf.at);
    if (repeatOf !== undefined && !newerCall) {
      // The same answer again: it never settles a call that was open when it was first taken, so one answer is never read, or sent, twice.
      this.#trace({ kind: "duplicate", method, methodId: id, raw, note: `the same answer again${named}, already taken for ${repeatOf.takenFor}; ignored` });
      return;
    }
    let key = id !== undefined && this.#pending.has(id) ? id : undefined;
    let note: string | undefined;
    if (key === undefined && method !== undefined) {
      // ME Pass may leave methodId empty: the answer then goes to the oldest open call of its method, as ME Pass answers in order.
      const open = [...this.#pending.entries()].filter(([, pending]) => pending.method === method);
      if (open.length > 0) {
        key = open[0]?.[0];
        const which = open.length === 1 ? "matched by method" : `matched by method to the oldest of ${open.length} open calls`;
        note = id === undefined ? `no methodId in the answer${named}; ${which}` : `methodId ${id} matched no call${named}; ${which}`;
      }
    }
    const pending = key === undefined ? undefined : this.#pending.get(key);
    if (key === undefined || pending === undefined) {
      const expiredById = id === undefined ? undefined : this.#expired.get(id);
      const expiredByMethod = [...this.#expired.entries()].filter(([, call]) => call.method === method);
      const expired = expiredById !== undefined ? ([id ?? "", expiredById] as const) : expiredByMethod.length === 1 ? expiredByMethod[0] : undefined;
      if (expired !== undefined) {
        if (fingerprint !== undefined) this.#seen.set(fingerprint, { takenFor: `${expired[0]} (late)`, at: this.#now() });
        this.#trace({
          kind: "late_answer",
          method: expired[1].method,
          methodId: expired[0],
          afterMs: this.#now() - expired[1].startedAt,
          raw,
          note: `arrived after the timeout${named}; the call had already ended, so Tab neither reads nor sends it`,
        });
      } else {
        this.#trace({ kind: "unmatched", method, methodId: id, raw, note: `no open call matches this answer${named}` });
      }
      return;
    }
    this.#pending.delete(key);
    clearTimeout(pending.timer);
    if (fingerprint !== undefined) this.#seen.set(fingerprint, { takenFor: key, at: this.#now() });
    this.#trace({ kind: "answer", method: pending.method, methodId: key, afterMs: this.#now() - pending.startedAt, raw, note: note ?? (named === "" ? undefined : named.trim()) });
    pending.resolve(read.answer);
  }

  /** Sends `method` and waits for its answer. */
  call(method: MePassMethod, params: Record<string, unknown> = {}, options: { readonly timeoutMs?: number } = {}): Promise<Record<string, unknown>> {
    if (!(MEPASS_METHODS as readonly string[]).includes(method)) {
      this.#trace({ kind: "refused_method", method, note: "Tab never posts this method" });
      return Promise.reject(new SignerError("unavailable", `Tab does not call ${String(method)} in ME Pass.`, "Only the address and signing calls are used."));
    }
    this.#counter += 1;
    const startedAt = this.#now();
    const methodId = `/tab-${method}-${startedAt.toString(36)}-${this.#counter}`;
    const payload = JSON.stringify({ method, params: { method, methodId, ...params } });
    const timeoutMs = options.timeoutMs ?? this.#timeoutMs;
    return new Promise((resolve, reject) => {
      const fail = (error: SignerError) => {
        const pending = this.#pending.get(methodId);
        if (pending === undefined) return;
        clearTimeout(pending.timer);
        this.#pending.delete(methodId);
        reject(error);
      };
      const timer = setTimeout(() => {
        if (!this.#pending.has(methodId)) return;
        this.#pending.delete(methodId);
        this.#expired.set(methodId, { method, startedAt });
        this.#trace({ kind: "timeout", method, methodId, afterMs: this.#now() - startedAt, note: `no answer within ${Math.round(timeoutMs / 1000)} s; still listening for a late one` });
        reject(
          new SignerError(
            "timeout",
            `ME Pass did not answer ${method} within ${Math.round(timeoutMs / 1000)} seconds.`,
            method === "sendAuthSign"
              ? "Tab sent nothing and will not send a signature that arrives after this. If ME Pass still shows the request, decline it there, then try again."
              : "Close and reopen Tab inside ME Pass, then try again.",
          ),
        );
      }, timeoutMs);
      this.#pending.set(methodId, { method, startedAt, resolve, reject, timer });
      this.#trace({ kind: "sent", method, methodId, raw: maskBridgeText(payload), note: `through ${this.channel.name}` });
      try {
        const returned = this.channel.post(payload);
        if (returned !== null && typeof returned === "object" && typeof (returned as Promise<unknown>).then === "function") {
          (returned as Promise<unknown>).then(
            (value) => this.#trace({ kind: "post_returned", method, methodId, raw: maskBridgeText(value), note: "the channel's own return value, not the answer" }),
            (error: unknown) => {
              const text = error instanceof Error ? error.message : String(error);
              this.#trace({ kind: "post_failed", method, methodId, note: text });
              fail(new SignerError("unavailable", `ME Pass could not take the request: ${text}`, "Close and reopen Tab inside ME Pass, then try again.", { raw: text }));
            },
          );
        } else if (returned !== undefined) {
          this.#trace({ kind: "post_returned", method, methodId, raw: maskBridgeText(returned), note: "the channel's own return value, not the answer" });
        }
      } catch (error) {
        const text = error instanceof Error ? error.message : String(error);
        this.#trace({ kind: "post_failed", method, methodId, note: text });
        fail(new SignerError("unavailable", `ME Pass could not take the request: ${text}`, "Close and reopen Tab inside ME Pass, then try again.", { raw: text }));
      }
    });
  }
}

/* ------------------------------------------------------------------ one bridge per window */

const SHARED = new WeakMap<object, MePassBridge>();
const SHARED_LISTENERS = new Set<BridgeTraceListener>();

/**
 * The one bridge for `host`, made on first use. The app's signer, the
 * diagnostics page and the link handler all share it, so one `MeConnect`
 * handler sees every answer and one trace holds every call.
 */
export function sharedBridge(host: object): MePassBridge | undefined {
  const existing = SHARED.get(host);
  if (existing !== undefined) return existing;
  const channel = findBridgeChannel(host);
  if (channel === undefined) return undefined;
  const bridge = new MePassBridge(host, channel);
  bridge.observe((entry) => {
    for (const listener of SHARED_LISTENERS) listener(entry);
  });
  SHARED.set(host, bridge);
  return bridge;
}

/** Listens to every shared bridge's trace; returns the function that stops. */
export function observeSharedBridges(listener: BridgeTraceListener): () => void {
  SHARED_LISTENERS.add(listener);
  return () => SHARED_LISTENERS.delete(listener);
}

/* ------------------------------------------------------------------ the signer */

/** Reads the address from a `getUserInfo` answer, refusing anything that is not a `me1` address. */
export function addressFromUserInfo(answer: Record<string, unknown>): string {
  if (answer["result"] === false || answer["result"] === "false") {
    const reason = words(answer["message"]) ?? words(answer["code"]) ?? "no reason given";
    throw new SignerError("unavailable", `ME Pass did not share the address: ${reason}`, "Make sure you are signed in to ME Pass, then try again.", { raw: maskBridgeText(answer).slice(0, 500) });
  }
  const address = typeof answer["address"] === "string" ? answer["address"].trim() : "";
  if (!isMeAddress(address)) {
    throw new SignerError("unknown_answer", "ME Pass did not return an address.", "Make sure you are signed in to ME Pass, then try again.", { raw: maskBridgeText(answer).slice(0, 500) });
  }
  return address;
}

/**
 * Sends a checked, signed transaction once to the network ME Pass signs for,
 * and returns that node's answer (see `mepass-broadcast.ts`).
 */
export type MePassBroadcaster = (hash: string, bytes: Uint8Array) => Promise<BroadcastResult>;

/** What happened to one `sendAuthSign` answer. */
export interface SignResult {
  readonly txHash: string;
  /** Present when ME Pass signed and Tab checked and sent the transaction. */
  readonly signed?: SignedTxReading;
  readonly broadcast?: BroadcastResult;
}

/** The words for a CheckTx refusal: nothing entered a block, so no fee was spent. */
function refusedWords(result: BroadcastResult): { message: string; hint: string } {
  const reason = `${result.log === "" ? "no reason given" : result.log}${result.code === undefined ? "" : ` (code ${result.code})`}`;
  const sequence = result.code === 32 || /account sequence mismatch/i.test(result.log);
  return {
    message: `ME Network refused the signed transaction before it entered a block: ${reason}`,
    hint: sequence
      ? "Another transaction from this address was still waiting. Nothing was sent and no fee was spent; wait a few seconds, then sign again."
      : "Nothing was sent and no fee was spent. Read the reason, fix it, then sign again.",
  };
}

/**
 * Reads a `sendAuthSign` answer and finishes the call:
 *
 * - a refusal or a cancel throws `rejected`: nothing was signed or sent;
 * - a signed transaction is checked against `request` (refused with
 *   `not_what_was_asked`, unsent, when it differs in any way), then sent once
 *   through `broadcast`. A node that takes it (or already has it) returns the
 *   hash and calls `onHash`; a node that refuses it throws `refused_by_chain`
 *   (nothing entered a block); a node that does not answer returns the hash,
 *   so the tracker finds whether it landed and nothing is sent again;
 * - a hash means ME Pass sent the transaction itself;
 * - anything else throws `unknown_answer` with the raw answer.
 */
export async function signResult(
  answer: Record<string, unknown>,
  options: { readonly request?: ExecuteRequest; readonly broadcast?: MePassBroadcaster; readonly onHash?: (hash: string) => void } = {},
): Promise<SignResult> {
  const read = readSignAnswer(answer);
  const raw = maskBridgeText(answer).slice(0, 2000);
  if (read.outcome === "refused") {
    throw new SignerError(
      "rejected",
      `ME Pass did not sign: ${read.reason}${read.code === undefined ? "" : ` (code ${read.code})`}`,
      "Nothing was sent. You can try again when ready.",
      { raw },
    );
  }
  if (read.outcome === "unknown") {
    throw new SignerError(
      "unknown_answer",
      `ME Pass answered, but Tab could not read a signed transaction or a hash from it (txnData was ${read.txnData.words}).`,
      "Tab sent nothing. Check your recent activity in ME Pass before trying again. The raw answer is below; send it to the team.",
      { raw },
    );
  }
  if (read.outcome === "sent") {
    options.onHash?.(read.txHash);
    return { txHash: read.txHash };
  }
  if (options.request === undefined || options.broadcast === undefined) {
    throw new SignerError("unavailable", "ME Pass signed the transaction, but this page cannot check and send it.", "Nothing was sent. Sign from Tab's own sign sheet inside ME Pass.", { raw });
  }
  const checked = checkSignedExecute(read.parts, options.request);
  if (!checked.ok) {
    throw new SignerError(
      "not_what_was_asked",
      `ME Pass signed something other than the call Tab asked for, so Tab did not send it: ${checked.error.details?.["problems"] ?? checked.error.message}.`,
      "Nothing was sent and nothing changed on chain. Try again; if it happens again, open the ME Pass check (/mepass), copy the log and send it to the team.",
      { raw },
    );
  }
  const result = await options.broadcast(checked.value.hash, checked.value.txBytes);
  if (result.accepted || result.unanswered === true) {
    // Taken, or the node did not say: the tracker follows the hash either way, and it is never sent again.
    options.onHash?.(checked.value.hash);
    return { txHash: checked.value.hash, signed: checked.value, broadcast: result };
  }
  const refused = refusedWords(result);
  throw new SignerError("refused_by_chain", refused.message, refused.hint, { raw: `${broadcastWords([result])}\n${raw}` });
}

/**
 * The address ME Pass shares, per bridge, for as long as the page lives: the
 * answer, or the question while it is still out, so two signers made on one
 * bridge (the app shown again on ME Pass's network) ask ME Pass once.
 */
const SHARED_ADDRESSES = new WeakMap<MePassBridge, Promise<string>>();

/** A `TabSigner` over the ME Pass bridge. */
export function mepassSigner(
  host: object,
  options: { readonly timeoutMs?: number; readonly infoTimeoutMs?: number; readonly bridge?: MePassBridge; readonly broadcast?: MePassBroadcaster } = {},
): TabSigner {
  const bridge = options.bridge ?? (options.timeoutMs === undefined ? sharedBridge(host) : privateBridge(host, options.timeoutMs));
  if (bridge === undefined) {
    throw new SignerError("unavailable", "This page is not open inside ME Pass.", "Open Tab from ME Pass to sign with it.");
  }
  const address = (): Promise<string> => {
    const known = SHARED_ADDRESSES.get(bridge);
    if (known !== undefined) return known;
    const asked = bridge
      .call("getUserInfo", {}, { timeoutMs: options.infoTimeoutMs ?? Math.min(options.timeoutMs ?? MEPASS_INFO_TIMEOUT_MS, MEPASS_INFO_TIMEOUT_MS) })
      .then(addressFromUserInfo);
    SHARED_ADDRESSES.set(bridge, asked);
    // A refused or unreadable answer is not kept: the next connect asks again.
    asked.catch(() => {
      if (SHARED_ADDRESSES.get(bridge) === asked) SHARED_ADDRESSES.delete(bridge);
    });
    return asked;
  };
  return {
    kind: "mepass",
    supportsFeeGranter: false,
    address,
    async execute(contract: string, msg: object, funds: Coin[], opts?: ExecuteOptions) {
      // The sender is the address ME Pass shares; the signed transaction must come from it.
      const sender = await address();
      const answer = await bridge.call("sendAuthSign", { type: "MsgExecuteContract", contract, msg, funds }, { timeoutMs: options.timeoutMs ?? MEPASS_SIGN_TIMEOUT_MS });
      const { txHash } = await signResult(answer, {
        request: { sender, contract, msg, funds },
        ...(options.broadcast === undefined ? {} : { broadcast: options.broadcast }),
        ...(opts?.onHash === undefined ? {} : { onHash: opts.onHash }),
      });
      return { txHash };
    },
  };
}

function privateBridge(host: object, timeoutMs: number): MePassBridge | undefined {
  const channel = findBridgeChannel(host);
  return channel === undefined ? undefined : new MePassBridge(host, channel, timeoutMs);
}
