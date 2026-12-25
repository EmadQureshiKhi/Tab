/**
 * A request to connect: a website, or an agent, asks a person to let one key
 * charge them, up to a cap and until a date.
 *
 * The request is a line of JSON, signed as
 *
 *   tab-on-me/connect/v1
 *   <the JSON, exactly as it is sent>
 *
 * joined by `\n`, no trailing newline. Its text is what is stored, sent and
 * checked, so nobody writes it again and no two programs can disagree about its
 * bytes. A website's request is signed by its service's operator, an agent's by
 * the agent key itself; the signature is 64-byte compact secp256k1 over SHA-256
 * for a standard key and Keccak-256 for an EVM-style one, and the style is the
 * one whose address is `signer`.
 *
 * A signature shows who asks, never that they should be trusted: whoever shows
 * a request to a person reads on chain that `signer` operates `service`, and
 * says what the key could be charged at most.
 *
 * {@link signConnectOrigin} is the second signed text: a website's own server
 * signs, with the key of the request, a challenge that names the site's origin.
 * Only the holder of that key can, so it shows that the request came from there.
 */

import { fromBase64, toBase64 } from "@cosmjs/encoding";
import { keccak256, Secp256k1, Secp256k1Signature, sha256 } from "@cosmjs/crypto";
import { assetFor, isDenom, isMeAddress, isServiceId, isToolName, networkFor, ok, UINT128_MAX, type Result } from "@tabai/shared";

import { addressOf, isCompressedPubkey, type MeKeyKind } from "./address.js";
import type { ClaimKey } from "./claims.js";
import { invalidInput } from "./errors.js";
import type { MeKey } from "./keys.js";
import { APP_LABEL, isPlanEvery, isPlanId, MAX_PLAN_PAYMENTS, MAX_PLAN_SECS, planLabel, readPlanLabel, type PlanEvery } from "./plans.js";

/** First line of every signed connect request. */
export const CONNECT_DOMAIN = "tab-on-me/connect/v1";
/** First line of every answer that shows a website's origin. */
export const CONNECT_ORIGIN_DOMAIN = "tab-on-me/connect-origin/v1";

/** The longest a request is good for. */
export const CONNECT_REQUEST_MAX_AGE_SECS = 900;
/** The largest request text, in bytes. */
export const MAX_CONNECT_PAYLOAD_BYTES = 4_096;
/** The most services an agent's request may list; the book takes no more. */
export const MAX_CONNECT_SERVICES = 32;
/** The shortest and the longest time a website or an agent may ask for. */
export const CONNECT_LASTS_SECS = { min: 300, max: 366 * 86_400 } as const;

const MAX_ACCOUNT_CHARS = 64;
/** What tab-book takes as an agent's label, in bytes. */
const MAX_NAME_BYTES = 64;
const MAX_URL_CHARS = 512;
const MAX_REF_CHARS = 1_024;
const MAX_CAPS = 2;
const DAY = 86_400;

export const CONNECT_KINDS = ["app", "plan", "agent"] as const;
export type ConnectKind = (typeof CONNECT_KINDS)[number];

/** A fixed amount each period, a set number of times. */
export interface ConnectPlan {
  readonly id: string;
  /** The tool of the service's price list that one period is charged as. */
  readonly tool: string;
  /** Base units, as a whole number in text. */
  readonly unitPrice: string;
  readonly denom: string;
  readonly every: PlanEvery;
  readonly payments: number;
  /** When the first payment is due (Unix seconds), for somebody who has paid until then already; `null` for at once. */
  readonly startsAt: number | null;
}

export interface ConnectCap {
  readonly denom: string;
  /** Base units, as a whole number in text. */
  readonly max: string;
}

/** What is asked for. */
export interface ConnectRequest {
  readonly chainId: string;
  /** The tab-book it is for. */
  readonly book: string;
  /** `app`: charged by use. `plan`: a fixed amount each period. `agent`: an agent of the person's own. */
  readonly kind: ConnectKind;
  /** Who signed: the service's operator, or the agent key itself. */
  readonly signer: string;
  /** The service that asks; `null` for an agent. */
  readonly service: string | null;
  /** The services an agent may use, or `null` for any; `null` for a website. */
  readonly services: readonly string[] | null;
  /** The key to be charged: base64 of 33 bytes, compressed secp256k1. */
  readonly key: string;
  /** An agent's name, which goes on chain; `null` for a website. */
  readonly name: string | null;
  /** Which account at the website this is for, in its own words; `null` for an agent. Shown, never put on chain. */
  readonly account: string | null;
  /** The most it may ever be charged: one entry for a website, one per currency for an agent. */
  readonly caps: readonly ConnectCap[];
  /** How long it lasts, in seconds; `null` for a plan, whose payments say so. */
  readonly lasts: number | null;
  readonly plan: ConnectPlan | null;
  /** Where the website's server answers with the key's consent. */
  readonly answerUrl: string | null;
  /** Where the person goes back to. */
  readonly returnUrl: string | null;
  /** The website's own note to itself, sealed. */
  readonly ref: string | null;
  /** Unix seconds. */
  readonly issuedAt: number;
  readonly expiresAt: number;
  readonly nonce: string;
}

const KEYS = [
  "chainId",
  "book",
  "kind",
  "signer",
  "service",
  "services",
  "key",
  "name",
  "account",
  "caps",
  "lasts",
  "plan",
  "answerUrl",
  "returnUrl",
  "ref",
  "issuedAt",
  "expiresAt",
  "nonce",
] as const satisfies readonly (keyof ConnectRequest)[];
const PLAN_KEYS = ["id", "tool", "unitPrice", "denom", "every", "payments", "startsAt"] as const satisfies readonly (keyof ConnectPlan)[];

const NONCE = /^[A-Za-z0-9_-]{16,64}$/;
const REF = /^[A-Za-z0-9_-]+$/;
const AMOUNT = /^[1-9][0-9]{0,38}$/;
/** Characters that can hide or reorder the text around them. The two joiners stay: names are written with them. */
const HIDDEN = /[\p{Cc}\p{Zl}\p{Zp}\p{Cs}]|(?![\u200c\u200d])\p{Cf}/u;
/** A character with a picture of its own: not a space, a joiner, a filler or the blank braille cell. */
const VISIBLE = /[^\s\p{Default_Ignorable_Code_Point}\u2800]/u;
/** More marks on one letter than any language writes: they are drawn over the lines around it. */
const PILED = /((?:\p{M}[\u200c\u200d]*){4})(?:\p{M}[\u200c\u200d]*)+/gu;

const isAmount = (value: unknown): value is string => typeof value === "string" && AMOUNT.test(value) && BigInt(value) <= UINT128_MAX;
const isSeconds = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value > 0;

/** Whether `text` can be shown to a person as it is: something to read, on one line, with nothing hidden in it and nothing drawn out of it. */
export const isPlainText = (text: string): boolean => VISIBLE.test(text) && text.trim() === text && !HIDDEN.test(text) && text.search(PILED) === -1;

/** An account's name as a request can carry it: on one line, nothing hidden, cut where it is too long. `null` when nothing is left to read. */
export function accountName(text: string): string | null {
  const plain = [...text]
    .map((char) => (HIDDEN.test(char) ? " " : char))
    .join("")
    .replace(PILED, "$1")
    .replace(/\s+/gu, " ")
    .trim();
  const chars = [...plain];
  const short = chars.length <= MAX_ACCOUNT_CHARS ? plain : `${chars.slice(0, MAX_ACCOUNT_CHARS - 1).join("").trimEnd()}…`;
  return isPlainText(short) ? short : null;
}

const LOCAL_HOSTS = ["localhost", "127.0.0.1", "[::1]"];
/** Whether an address is on the machine of whoever opens it. */
export const isOwnMachine = (url: URL): boolean => LOCAL_HOSTS.includes(url.hostname.replace(/\.$/, ""));
const isMainnet = (chainId: string): boolean => networkFor(chainId)?.key === "mainnet";

/** What is wrong with an address a request sends a browser to, or undefined. */
export function connectUrlProblem(use: "answerUrl" | "returnUrl", text: string, chainId: string): string | undefined {
  if (text.length > MAX_URL_CHARS) return `${use} is at most ${MAX_URL_CHARS} characters`;
  let url: URL;
  try {
    url = new URL(text);
  } catch {
    return `${use} is not an address such as https://shop.example/tab`;
  }
  if (url.username !== "" || url.password !== "") return `${use} may carry no user name or password`;
  if (url.hash !== "") return `${use} may carry no #fragment`;
  // The dot that may end a full name changes nothing about where it leads.
  const host = url.hostname.replace(/\.$/, "");
  const local = isOwnMachine(url);
  if (use === "returnUrl" && local && url.protocol === "http:") {
    return isMainnet(chainId) ? "returnUrl must be https on Mainnet" : undefined;
  }
  if (url.protocol !== "https:") return `${use} must be https`;
  // No address that is plainly on the person's own machine or network. A public name can still lead there: a browser asks such a machine first.
  if (local || /^\[|^[0-9.]+$/.test(host) || !host.includes(".") || /\.(local|localhost|internal|lan|home|arpa)$/.test(host)) return `${use} must name a public website`;
  return undefined;
}

const exactly = (value: unknown, keys: readonly string[]): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));

function planProblem(plan: unknown, chainId: string): string | undefined {
  if (!exactly(plan, PLAN_KEYS)) return `a plan has exactly ${PLAN_KEYS.join(", ")}`;
  if (!isPlanId(plan["id"])) return "a plan's id is 1 to 20 lower-case letters, digits, - or _";
  if (!isToolName(plan["tool"])) return "a plan's tool is a tool of the service's price list";
  if (!isAmount(plan["unitPrice"])) return "a plan's unitPrice is a whole number of base units above zero";
  if (!isDenom(plan["denom"]) || !known(chainId, plan["denom"])) return "a plan is paid in a currency Tab takes on this network";
  if (!isPlanEvery(plan["every"])) return "a plan's period is day, week, month, year, or a whole number of seconds from 60 to a year";
  if (!isSeconds(plan["payments"]) || plan["payments"] > MAX_PLAN_PAYMENTS) return `a plan has 1 to ${MAX_PLAN_PAYMENTS} payments`;
  if (plan["startsAt"] !== null && !isSeconds(plan["startsAt"])) return "a plan's startsAt is a time in unix seconds, or null";
  if (planLabel({ id: plan["id"], denom: plan["denom"], unitPrice: BigInt(plan["unitPrice"]), every: plan["every"], payments: plan["payments"] }) === undefined) {
    return "a plan's terms fit the name its key gets on chain: give it a shorter id, or a price with fewer digits";
  }
  return undefined;
}

function known(chainId: string, denom: string): boolean {
  const network = networkFor(chainId);
  return network !== undefined && assetFor(network, denom) !== undefined;
}

/** What is wrong with a request, or undefined. Says nothing about who signed it or what is on chain. */
function problemOf(r: Record<string, unknown>): string | undefined {
  const chainId = r["chainId"];
  if (typeof chainId !== "string" || networkFor(chainId) === undefined) return "chainId is not one of ME Network's";
  if (!isMeAddress(r["book"])) return "book is not a me1... address";
  const kind = r["kind"];
  if (typeof kind !== "string" || !(CONNECT_KINDS as readonly string[]).includes(kind)) return `kind is one of ${CONNECT_KINDS.join(", ")}`;
  if (!isMeAddress(r["signer"])) return "signer is not a me1... address";
  const agent = kind === "agent";
  if (agent ? r["service"] !== null : !isServiceId(r["service"])) return agent ? "an agent's request names no service of its own" : "service is not a service id";
  const services = r["services"];
  if (services !== null) {
    if (!agent) return "only an agent's request lists services";
    if (!Array.isArray(services) || services.length === 0 || services.length > MAX_CONNECT_SERVICES || !services.every(isServiceId)) return `services lists 1 to ${MAX_CONNECT_SERVICES} service ids, or is null for any`;
    if (new Set(services).size !== services.length) return "services names one service twice";
  }

  if (typeof r["key"] !== "string") return "key is not base64";
  const key = connectKeyBytes(r["key"]);
  if (key === undefined) return "key is not the base64 of a compressed secp256k1 public key";
  const address = addressOf("secp256k1", key);
  if (!address.ok) return "key is not a point of the curve";
  if (agent && address.value !== r["signer"]) return "an agent signs its own request, so signer is the address of key";
  if (!agent && address.value === r["signer"]) return "a website's request needs a key of its own for each customer, not the operator's";

  const name = r["name"];
  if (agent) {
    if (typeof name !== "string" || !isPlainText(name) || new TextEncoder().encode(name).length > MAX_NAME_BYTES) return `an agent's name is plain text of up to ${MAX_NAME_BYTES} bytes`;
    // The labels of a website's keys: an agent under one would be listed as a website.
    if (name === APP_LABEL || readPlanLabel(name) !== undefined) return "an agent's name is not one that Tab gives a website's key";
  } else if (name !== null) return "only an agent's request carries a name";
  const account = r["account"];
  if (agent && account !== null) return "an agent's request names no account: that is a website's word for its customer";
  if (account !== null && (typeof account !== "string" || !isPlainText(account) || [...account].length > MAX_ACCOUNT_CHARS)) return `account is plain text of up to ${MAX_ACCOUNT_CHARS} characters, or null`;

  const caps = r["caps"];
  if (!Array.isArray(caps) || caps.length === 0 || caps.length > (agent ? MAX_CAPS : 1)) return agent ? `caps has 1 to ${MAX_CAPS} entries` : "caps has one entry";
  for (const cap of caps as unknown[]) {
    if (!exactly(cap, ["denom", "max"]) || !isDenom(cap["denom"]) || !known(chainId, cap["denom"])) return "each cap has a denom that Tab takes on this network, and a max";
    if (!isAmount(cap["max"])) return "a cap's max is a whole number of base units above zero";
  }
  if (new Set((caps as ConnectCap[]).map((cap) => cap.denom)).size !== caps.length) return "caps names one currency twice";

  const { lasts, plan } = r;
  if (kind === "plan") {
    const wrong = planProblem(plan, chainId);
    if (wrong !== undefined) return wrong;
    const terms = plan as ConnectPlan;
    const [cap] = caps as [ConnectCap];
    if (cap.denom !== terms.denom || BigInt(cap.max) !== BigInt(terms.unitPrice) * BigInt(terms.payments)) return "a plan's cap is its price times its payments";
    if (lasts !== null) return "a plan lasts as long as its payments, so lasts is null";
  } else {
    if (plan !== null) return "only a plan's request carries a plan";
    if (!isSeconds(lasts) || lasts < CONNECT_LASTS_SECS.min || lasts > CONNECT_LASTS_SECS.max) return `lasts is ${CONNECT_LASTS_SECS.min} to ${CONNECT_LASTS_SECS.max} seconds`;
  }

  for (const use of ["answerUrl", "returnUrl"] as const) {
    const url = r[use];
    if (url === null) continue;
    if (agent) return `an agent's request has no ${use}`;
    if (typeof url !== "string") return `${use} is an address, or null`;
    const wrong = connectUrlProblem(use, url, chainId);
    if (wrong !== undefined) return wrong;
  }
  if (typeof r["answerUrl"] === "string" && typeof r["returnUrl"] === "string" && new URL(r["answerUrl"]).origin !== new URL(r["returnUrl"]).origin) {
    return "answerUrl and returnUrl must be on the same site";
  }
  const ref = r["ref"];
  if (ref !== null && (typeof ref !== "string" || ref.length > MAX_REF_CHARS || !REF.test(ref))) return `ref is up to ${MAX_REF_CHARS} characters of A-Z a-z 0-9 _ -, or null`;

  const { issuedAt, expiresAt } = r;
  if (!isSeconds(issuedAt) || !isSeconds(expiresAt)) return "issuedAt and expiresAt are unix seconds";
  if (expiresAt <= issuedAt || expiresAt - issuedAt > CONNECT_REQUEST_MAX_AGE_SECS) return `a request is good for up to ${CONNECT_REQUEST_MAX_AGE_SECS} seconds`;
  // Nobody has paid for more than one period ahead.
  if (kind === "plan" && ((plan as ConnectPlan).startsAt ?? 0) > issuedAt + MAX_PLAN_SECS + DAY) return "a plan starts within a year";
  if (typeof r["nonce"] !== "string" || !NONCE.test(r["nonce"])) return "nonce is 16 to 64 letters, digits, - or _";
  return undefined;
}

/** The 33 bytes of a request's `key`, or undefined when it is none. */
export function connectKeyBytes(key: string): Uint8Array | undefined {
  try {
    const bytes = fromBase64(key);
    return isCompressedPubkey(bytes) && toBase64(bytes) === key ? bytes : undefined;
  } catch {
    return undefined;
  }
}

/** The text of a request, checked. */
export function writeConnectRequest(request: ConnectRequest): Result<string> {
  const { plan } = request;
  const ordered: Record<string, unknown> = Object.fromEntries(KEYS.map((key) => [key, request[key]]));
  if (plan !== null) ordered["plan"] = Object.fromEntries(PLAN_KEYS.map((key) => [key, plan[key]]));
  ordered["caps"] = request.caps.map(({ denom, max }) => ({ denom, max }));
  const payload = JSON.stringify(ordered);
  const read = readConnectRequest(payload);
  return read.ok ? ok(payload) : read;
}

/** Reads a request's text. Anything missing, unknown or out of bounds is refused. */
export function readConnectRequest(payload: string): Result<ConnectRequest> {
  if (new TextEncoder().encode(payload).length > MAX_CONNECT_PAYLOAD_BYTES) return invalidInput(`a connect request is at most ${MAX_CONNECT_PAYLOAD_BYTES} bytes`);
  let value: unknown;
  try {
    value = JSON.parse(payload);
  } catch {
    return invalidInput("a connect request is one JSON object");
  }
  if (!exactly(value, KEYS)) return invalidInput(`a connect request has exactly ${KEYS.join(", ")}`);
  const problem = problemOf(value);
  return problem === undefined ? ok(value as unknown as ConnectRequest) : invalidInput(`the connect request is not valid: ${problem}`);
}

const digestOf = (kind: MeKeyKind, bytes: Uint8Array): Uint8Array => (kind === "ethsecp256k1" ? keccak256(bytes) : sha256(bytes));
const requestBytes = (payload: string): Uint8Array => new TextEncoder().encode(`${CONNECT_DOMAIN}\n${payload}`);

/** Signs a request's text with the key of its `signer`: 64 bytes, low-S. */
export function signConnectRequest(payload: string, key: MeKey): Result<Uint8Array> {
  const request = readConnectRequest(payload);
  if (!request.ok) return request;
  if (request.value.signer !== key.address) return invalidInput("the key does not belong to the request's signer");
  return ok(key.signDigest(digestOf(key.kind, requestBytes(payload))));
}

/** The request, when `signature` by `pubkey` signs its text and `pubkey` is the key of its `signer`. */
export function verifyConnectRequest(payload: string, pubkey: Uint8Array, signature: Uint8Array): Result<ConnectRequest> {
  const request = readConnectRequest(payload);
  if (!request.ok) return request;
  const wrong = invalidInput("the connect request is not signed by its signer");
  if (!isCompressedPubkey(pubkey) || signature.length !== 64) return wrong;
  try {
    const kind = (["secp256k1", "ethsecp256k1"] as const).find((style) => {
      const address = addressOf(style, pubkey);
      return address.ok && address.value === request.value.signer;
    });
    if (kind === undefined) return wrong;
    return Secp256k1.verifySignature(Secp256k1Signature.fromFixedLength(signature), digestOf(kind, requestBytes(payload)), pubkey) ? request : wrong;
  } catch {
    // Bytes that are no signature.
    return wrong;
  }
}

/** What a website's server signs to show that a request is its own. */
export interface ConnectOrigin {
  readonly chainId: string;
  /** The site as a browser names it: `https://shop.example`. */
  readonly origin: string;
  /** The service the site is of: so another one that copies the site's key and note into a request of its own shows nothing. */
  readonly service: string;
  /** The request's `nonce`. */
  readonly request: string;
  /** Fresh from whoever asks. */
  readonly challenge: string;
}

function originDigest({ chainId, origin, service, request, challenge }: ConnectOrigin): Result<Uint8Array> {
  if (!NONCE.test(request) || !NONCE.test(challenge)) return invalidInput("the request's nonce and the challenge are 16 to 64 letters, digits, - or _");
  const lines = [CONNECT_ORIGIN_DOMAIN, chainId, origin, service, request, challenge];
  if (lines.some((line) => line === "" || /[\n\r]/.test(line))) return invalidInput("no part of an origin's proof may be empty or hold a line break");
  return ok(sha256(new TextEncoder().encode(lines.join("\n"))));
}

/** Signs the proof with the key of the request. */
export function signConnectOrigin(proof: ConnectOrigin, key: ClaimKey): Result<Uint8Array> {
  if (key.kind !== "secp256k1") return invalidInput("the key of a request is a standard secp256k1 key");
  const digest = originDigest(proof);
  return digest.ok ? ok(key.signDigest(digest.value)) : digest;
}

/** Whether the key of the request signed the proof. */
export function verifyConnectOrigin(proof: ConnectOrigin, pubkey: Uint8Array, signature: Uint8Array): boolean {
  const digest = originDigest(proof);
  if (!digest.ok || !isCompressedPubkey(pubkey) || signature.length !== 64) return false;
  try {
    return Secp256k1.verifySignature(Secp256k1Signature.fromFixedLength(signature), digest.value, pubkey);
  } catch {
    return false;
  }
}

/** How long an authorisation that a website ends still stands: past the time any block can have. */
export const CONNECT_ENDING_SECS = 120;
/** How far two clocks may be apart. */
const ENDING_SLACK_SECS = 180;

/**
 * Whether an authorisation that ends at `expiry` was ended by the website, as of
 * `now` (Unix seconds). An authorisation of a website's key stands until an even
 * second; the website ends it by one that is over in a moment, at an odd second.
 * So everybody can read on chain who ended it, whatever the person changed about
 * the key meanwhile.
 */
export const endedByWebsite = (expiry: number, now: number): boolean => expiry % 2 === 1 && expiry <= now + CONNECT_ENDING_SECS + ENDING_SLACK_SECS;

/** The letters of a request's code: no I, L, O or U, which are misread. */
export const CONNECT_CODE_LETTERS = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
export const CONNECT_CODE_LENGTH = 8;

/** A code as the relay knows it, from however a person typed it; undefined when it cannot be one. */
export function readConnectCode(text: string): string | undefined {
  const code = text.toUpperCase().replace(/[\s-]/g, "").replace(/O/g, "0").replace(/[IL]/g, "1");
  return code.length === CONNECT_CODE_LENGTH && [...code].every((letter) => CONNECT_CODE_LETTERS.includes(letter)) ? code : undefined;
}

/** A code as it is shown: `K7QF-2MXP`. */
export const showConnectCode = (code: string): string => `${code.slice(0, 4)}-${code.slice(4)}`;
