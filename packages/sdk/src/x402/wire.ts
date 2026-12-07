/**
 * The x402 V2-style wire format, as Tab uses it for one prepaid call.
 *
 * Tab is post-paid. The one place the prepaid model appears is a credit
 * refusal: when an Agent has no headroom left, the Service's `402` carries the
 * six charge headers and, beside them, a `PAYMENT-REQUIRED` offer to pay for
 * this one call up front. The Agent pays by sending the `tab-book` contract's
 * `prepay{service_id, ref}` with the amount, then repeats the request with
 * `PAYMENT-SIGNATURE` carrying the transaction hash and the same `ref`. The
 * Service checks the `tab_prepaid` event on chain and that the `ref` was never used
 * before it serves; that check is the {@link PrepayVerifier} seam, implemented by
 * the chain layer.
 *
 * Each header value is base64 of a JSON document, as in x402. The codecs are
 * written here so the format has no dependency; they escape any non-ASCII
 * character before base64, so they run unchanged in Node, a browser and an edge
 * runtime.
 *
 * Nothing here throws. Every decoder returns a `Result`.
 */

import {
  causeOf,
  isDenom,
  isMeAddress,
  isServiceId,
  networkForX402,
  ok,
  type Denom,
  type MeAddress,
  type Result,
  type ServiceId,
} from "@tabai/shared";

import { validationError } from "../errors.js";
import { headerReaderOf, type HeaderReader, type HeaderRecord } from "../http/headers.js";

/** The protocol version this package speaks. */
export const X402_VERSION = 2 as const;

/** The three transport headers, in the casing the x402 HTTP transport uses. */
export const X402_HEADER = {
  paymentRequired: "PAYMENT-REQUIRED",
  paymentSignature: "PAYMENT-SIGNATURE",
  paymentResponse: "PAYMENT-RESPONSE",
} as const;

/** The one scheme offered: pay exactly `amount` for this call. */
export const X402_SCHEME_EXACT = "exact" as const;

/** An x402 network id for a Cosmos chain: `cosmos:<chainId>`. */
export type X402Network = `cosmos:${string}`;

/**
 * The shape of a prepay reference, issued by the Service and used once: the
 * book's own ref grammar, `[A-Za-z0-9._:-]{1,64}` (`tab_types::common::is_valid_ref`).
 * A longer or wider ref would be refused by `prepay` after the Agent had signed.
 */
export const PREPAY_REF_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;

/** The shape of a Cosmos transaction hash, upper-case. */
const TX_HASH = /^[0-9A-F]{64}$/;

/** What the Service asks for one prepaid call. */
export interface PaymentRequirements {
  readonly scheme: typeof X402_SCHEME_EXACT;
  readonly network: X402Network;
  /** The bank denom to pay in. */
  readonly asset: Denom;
  /** Base units, as a decimal string. */
  readonly amount: string;
  /** The `tab-book` contract the `prepay` message goes to. */
  readonly payTo: MeAddress;
  readonly maxTimeoutSeconds: number;
  readonly extra: {
    readonly service_id: ServiceId;
    /** The single-use reference the `prepay` message must carry. */
    readonly ref: string;
  };
}

/** The `PAYMENT-REQUIRED` document. */
export interface PaymentRequired {
  readonly x402Version: typeof X402_VERSION;
  readonly error?: string;
  readonly resource: { readonly url: string; readonly description?: string };
  readonly accepts: readonly PaymentRequirements[];
}

/** The `PAYMENT-SIGNATURE` document: proof that the Agent sent the `prepay` message. */
export interface PrepayProof {
  readonly x402Version: typeof X402_VERSION;
  readonly network: X402Network;
  /** The transaction that carried `prepay`, upper-case hex. */
  readonly txHash: string;
  /** The `ref` from the offer. */
  readonly ref: string;
}

/** The `PAYMENT-RESPONSE` document a Service returns once it accepted a proof. */
export interface PaymentResponse {
  readonly success: boolean;
  readonly network: X402Network;
  readonly txHash: string;
  readonly ref: string;
}

/**
 * The on-chain check a Service makes before serving a prepaid call: the
 * transaction exists and succeeded, it carries a `tab_prepaid` event for this
 * service, ref, denom and at least the amount, and the ref was never accepted
 * before. Implemented by the chain layer.
 */
export interface PrepayVerifier {
  verify(proof: PrepayProof, offer: PaymentRequirements): Promise<Result<{ readonly payer: MeAddress }>>;
}

/**
 * The Agent's side of a prepaid call: send `prepay{service_id, ref}` with the
 * offered amount and return the proof, or `undefined` to decline. Implemented by
 * the chain layer.
 */
export type PrepayPayer = (offer: PaymentRequirements) => Promise<Result<PrepayProof | undefined>>;

// ---------------------------------------------------------------- codecs

/** JSON with every non-ASCII character escaped, so `btoa` accepts it. */
const asciiJson = (value: unknown): string =>
  JSON.stringify(value).replace(/[\u0080-\uFFFF]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);

const BASE64 = /^[A-Za-z0-9+/]*={0,2}$/;

/** Base64 of a JSON document. */
export function toHeaderValue(value: unknown): Result<string> {
  try {
    return ok(btoa(asciiJson(value)));
  } catch (error) {
    return validationError("X402_HEADER_UNSERIALISABLE", "the x402 document could not be serialised", {
      cause: causeOf(error),
    });
  }
}

/** The JSON document a base64 header value carries. */
export function fromHeaderValue(raw: string, header: string): Result<unknown> {
  const value = raw.trim();
  if (value.length === 0 || value.length % 4 !== 0 || !BASE64.test(value)) {
    return validationError("X402_HEADER_INVALID", `${header} is not base64 of a JSON document`, { details: { header } });
  }
  try {
    const binary = atob(value);
    const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
    return ok(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)) as unknown);
  } catch (error) {
    return validationError("X402_HEADER_INVALID", `${header} is not base64 of a JSON document`, {
      details: { header },
      cause: causeOf(error),
    });
  }
}

// ---------------------------------------------------------------- validators

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const isX402Network = (value: unknown): value is X402Network =>
  typeof value === "string" && networkForX402(value) !== undefined;

/** Checks one offer field by field. */
export function validatePaymentRequirements(value: unknown, label = "PaymentRequirements"): Result<PaymentRequirements> {
  if (!isRecord(value)) return validationError("X402_REQUIREMENTS_INVALID", `${label} must be an object`);
  if (value["scheme"] !== X402_SCHEME_EXACT) {
    return validationError("X402_REQUIREMENTS_INVALID", `${label}.scheme must be \`${X402_SCHEME_EXACT}\``);
  }
  if (!isX402Network(value["network"])) {
    return validationError(
      "X402_NETWORK_UNSUPPORTED",
      `${label}.network must name a ME network, such as cosmos:mechain_400-1 or cosmos:me-chain`,
      { details: { network: String(value["network"]) } },
    );
  }
  if (!isDenom(value["asset"])) return validationError("X402_REQUIREMENTS_INVALID", `${label}.asset must be a bank denom`);
  if (typeof value["amount"] !== "string" || !/^[1-9][0-9]{0,38}$/.test(value["amount"])) {
    return validationError("X402_REQUIREMENTS_INVALID", `${label}.amount must be a positive decimal integer of base units`);
  }
  if (!isMeAddress(value["payTo"])) {
    return validationError("X402_REQUIREMENTS_INVALID", `${label}.payTo must be the bech32 address of the tab-book contract`);
  }
  const timeout = value["maxTimeoutSeconds"];
  if (typeof timeout !== "number" || !Number.isInteger(timeout) || timeout <= 0) {
    return validationError("X402_REQUIREMENTS_INVALID", `${label}.maxTimeoutSeconds must be a positive integer`);
  }
  const extra = value["extra"];
  if (!isRecord(extra) || !isServiceId(extra["service_id"])) {
    return validationError("X402_REQUIREMENTS_INVALID", `${label}.extra.service_id must be a service id`);
  }
  if (typeof extra["ref"] !== "string" || !PREPAY_REF_PATTERN.test(extra["ref"])) {
    return validationError("X402_REQUIREMENTS_INVALID", `${label}.extra.ref must be a prepay reference`);
  }
  return ok(value as unknown as PaymentRequirements);
}

/** Checks a decoded `PAYMENT-REQUIRED` document. */
export function validatePaymentRequired(value: unknown): Result<PaymentRequired> {
  if (!isRecord(value)) return validationError("X402_PAYMENT_REQUIRED_INVALID", "PaymentRequired must be an object");
  if (value["x402Version"] !== X402_VERSION) {
    return validationError(
      "X402_VERSION_UNSUPPORTED",
      `PaymentRequired carries x402Version ${String(value["x402Version"])}; this package speaks version ${X402_VERSION} alone`,
    );
  }
  const resource = value["resource"];
  if (!isRecord(resource) || typeof resource["url"] !== "string") {
    return validationError("X402_PAYMENT_REQUIRED_INVALID", "PaymentRequired.resource.url must be a string");
  }
  const accepts = value["accepts"];
  if (!Array.isArray(accepts) || accepts.length === 0) {
    return validationError("X402_PAYMENT_REQUIRED_INVALID", "PaymentRequired.accepts must be a non-empty array");
  }
  for (const [index, entry] of accepts.entries()) {
    const checked = validatePaymentRequirements(entry, `accepts[${index}]`);
    if (!checked.ok) return checked;
  }
  return ok(value as unknown as PaymentRequired);
}

/** Checks a decoded `PAYMENT-SIGNATURE` document. The hash is upper-cased. */
export function validatePrepayProof(value: unknown): Result<PrepayProof> {
  if (!isRecord(value)) return validationError("X402_PAYMENT_SIGNATURE_INVALID", "PrepayProof must be an object");
  if (value["x402Version"] !== X402_VERSION) {
    return validationError(
      "X402_VERSION_UNSUPPORTED",
      `PrepayProof carries x402Version ${String(value["x402Version"])}; this package speaks version ${X402_VERSION} alone`,
    );
  }
  if (!isX402Network(value["network"])) {
    return validationError("X402_NETWORK_UNSUPPORTED", "PrepayProof.network must name a ME network");
  }
  const txHash = typeof value["txHash"] === "string" ? value["txHash"].toUpperCase() : "";
  if (!TX_HASH.test(txHash)) {
    return validationError("X402_PAYMENT_SIGNATURE_INVALID", "PrepayProof.txHash must be a 64-digit transaction hash");
  }
  if (typeof value["ref"] !== "string" || !PREPAY_REF_PATTERN.test(value["ref"])) {
    return validationError("X402_PAYMENT_SIGNATURE_INVALID", "PrepayProof.ref must be the reference from the offer");
  }
  return ok({ x402Version: X402_VERSION, network: value["network"], txHash, ref: value["ref"] });
}

// ---------------------------------------------------------------- headers

/** Reads one header, tolerating a reader that throws. */
function read(source: HeaderReader | HeaderRecord, name: string): string | undefined {
  try {
    const value = headerReaderOf(source).get(name);
    if (typeof value !== "string") return undefined;
    const trimmed = value.trim();
    return trimmed.length === 0 ? undefined : trimmed;
  } catch {
    return undefined;
  }
}

/** The offer a response carries, `ok(undefined)` when it carries none. */
export function readPaymentRequired(source: HeaderReader | HeaderRecord): Result<PaymentRequired | undefined> {
  const raw = read(source, X402_HEADER.paymentRequired);
  if (raw === undefined) return ok(undefined);
  const decoded = fromHeaderValue(raw, X402_HEADER.paymentRequired);
  if (!decoded.ok) return decoded;
  return validatePaymentRequired(decoded.value);
}

/** The prepay proof a request carries, `ok(undefined)` when it carries none. */
export function readPrepayProof(source: HeaderReader | HeaderRecord): Result<PrepayProof | undefined> {
  const raw = read(source, X402_HEADER.paymentSignature);
  if (raw === undefined) return ok(undefined);
  const decoded = fromHeaderValue(raw, X402_HEADER.paymentSignature);
  if (!decoded.ok) return decoded;
  return validatePrepayProof(decoded.value);
}

/** The `PAYMENT-REQUIRED` header for an offer. */
export function paymentRequiredHeaders(required: PaymentRequired): Result<Record<string, string>> {
  const checked = validatePaymentRequired(required);
  if (!checked.ok) return checked;
  const value = toHeaderValue(required);
  if (!value.ok) return value;
  return ok({ [X402_HEADER.paymentRequired]: value.value });
}

/** The `PAYMENT-SIGNATURE` header for a proof. */
export function prepayProofHeaders(proof: PrepayProof): Result<Record<string, string>> {
  const checked = validatePrepayProof(proof);
  if (!checked.ok) return checked;
  const value = toHeaderValue(checked.value);
  if (!value.ok) return value;
  return ok({ [X402_HEADER.paymentSignature]: value.value });
}

/** The `PAYMENT-RESPONSE` header once a proof was accepted. */
export function paymentResponseHeaders(response: PaymentResponse): Result<Record<string, string>> {
  const value = toHeaderValue(response);
  if (!value.ok) return value;
  return ok({ [X402_HEADER.paymentResponse]: value.value });
}
