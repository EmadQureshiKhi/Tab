/**
 * Reading what ME Pass answers.
 *
 * ME Pass answers `sendAuthSign` with `authSignResult: "SUCCESS"` and
 * `txnData`, a JSON string of `{signatures, auth_info_bytes, body_bytes}`
 * (base64): a signed transaction it has not sent. Other versions may answer a
 * signed `TxRaw` as bytes (bare or in a field such as `tx_bytes`), or a hash,
 * which means ME Pass sent it itself. `FAIL` or a cancel means nothing was
 * signed. Anything else is reported as unknown with the raw text, never guessed.
 *
 * Raw messages are masked before anything keeps or shows them: a
 * `getUserInfo` answer carries a session token and personal details.
 */

import { fromBase64, fromHex } from "@cosmjs/encoding";
import { readSignedTx, signedPartsFromTxRaw, type SignedParts, type SignedTxReading } from "@tabai/chain/light";

import { cleanHash } from "../tx.js";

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
    else if (WITHHELD_FIELDS.has(key.toLowerCase())) out[key] = "<withheld: personal>";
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

const HASH_FIELDS = ["txhash", "txHash", "hash", "transactionHash", "transaction_hash", "txnHash", "tx_hash", "txId", "txid"];
/** Fields that may hold a signed `TxRaw`'s bytes. */
const BYTES_FIELDS = ["tx_bytes", "txBytes", "txRaw", "tx_raw", "signedTx", "signed_tx", "signedTxBytes", "rawTx", "raw_tx", "tx", "txnData", "data"];
/** Wrappers an answer may nest its result in. */
const NESTED_FIELDS = ["tx_response", "txResponse", "result", "data", "response", "txnData"];

/** What `txnData` turned out to be, in words, and the hash when it can be read with certainty. */
export interface TxnDataReading {
  readonly kind: "missing" | "hash" | "json" | "object" | "signed_parts" | "hex_bytes" | "base64_bytes" | "other";
  readonly words: string;
  /**
   * The transaction's hash: the one ME Pass gave, or for a signed transaction
   * the SHA-256 of the `TxRaw` assembled from it.
   */
  readonly hash: string | undefined;
  /**
   * The signed transaction, when the answer carried it rather than a hash.
   * ME Pass signs without sending: it has to be checked, then sent.
   */
  readonly signed?: { readonly parts: SignedParts; readonly reading: SignedTxReading } | undefined;
}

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
    const bytes = fromHex(trimmed.replace(/^0x/i, ""));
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

/** What one `sendAuthSign` answer says. */
export type SignAnswer =
  /** ME Pass gave a transaction hash: it sent the transaction itself. */
  | { readonly outcome: "sent"; readonly txHash: string; readonly txnData: TxnDataReading }
  /** ME Pass gave a signed transaction and sent nothing. */
  | { readonly outcome: "signed"; readonly txHash: string; readonly parts: SignedParts; readonly reading: SignedTxReading; readonly txnData: TxnDataReading }
  | { readonly outcome: "refused"; readonly reason: string; readonly code: string | undefined }
  | { readonly outcome: "unknown"; readonly txnData: TxnDataReading };

export const words = (value: unknown): string | undefined => (typeof value === "string" && value.trim() !== "" ? value.trim() : typeof value === "number" ? String(value) : undefined);

/**
 * Reads one `sendAuthSign` answer. A refusal is any of: `result` false,
 * `authSignResult` false or a string such as `FAIL` or a cancel. A success
 * carries either a signed transaction (what ME Pass answers) or a hash that can
 * be read with certainty, from `txnData` or, failing that, from a hash field of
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
export const REFUSED = /^(fail|failed|failure|cancel|cancelled|canceled|reject|rejected|denied|refused|error)$/i;
