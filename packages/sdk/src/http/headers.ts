/**
 * The Tab HTTP header contract, and the only parser and formatter for it.
 *
 * This module is the reconciliation point between the two halves of the wire
 * protocol: the client wrapper in `client-402.ts` reads these headers off a
 * Service response, and the server-side post-paid plugin writes them. Both
 * halves go through the functions here rather than through their own string
 * handling, so a disagreement about a format is a compile or test failure in one
 * file instead of a silent mis-parse in production.
 *
 * ## The contract
 *
 * | Header | Direction | Required | Value format |
 * | --- | --- | --- | --- |
 * | `Tab-Charge-Amount` | response | yes, within the block | decimal integer base units of the denom, no sign, no separators, no exponent |
 * | `Tab-Charge-Asset` | response | yes, within the block | `<chainId>:<denom>`, for example `mechain_400-1:umec` |
 * | `Tab-Charge-Service` | response | yes, within the block | the service id from the registry |
 * | `Tab-Charge-Tool` | response | yes, within the block | the tool name from the service's price list |
 * | `Tab-Open-Tab` | response | yes, within the block | decimal integer base units: the open amount for that person, service and denom after this call |
 * | `Tab-Headroom` | response | yes, within the block | decimal integer base units: credit headroom remaining in that denom |
 * | `Tab-Agent` | request | yes on a metered call | the Agent's bech32 `me1...` address |
 * | `Tab-Claim-Issued-At` | request | yes on a metered call | the claim's issue time, seconds |
 * | `Tab-Claim-Nonce` | request | yes on a metered call | the per (agent, service) nonce, strictly rising |
 * | `Tab-Claim-Signature` | request | yes on a metered call | the Agent's (or delegate's) signature over the claim |
 * | `Tab-Claim-Delegate` | request | optional | the delegate public key that signed, when not the Agent's own key |
 *
 * The four claim headers are named here so both halves share one spelling. The
 * claim bytes they sign and the signature scheme are fixed by the contracts, and
 * the SDK reaches them only through the `MeteringClaimSigner` seam on the Agent's
 * side and the gateway's `ClaimVerifier` on the Service's side.
 *
 * ## Four decisions the table does not show, which both halves hold to
 *
 * **1. The six response headers are one all-or-nothing block.** A response
 * carrying none of them is simply not a metered response, and
 * {@link parseChargeHeaders} returns `ok(undefined)` for it: an unmetered health
 * endpoint behind the same client must not become an error. A response carrying
 * *some* of them is a malformed metered response and is an `err`, because the
 * alternative is a client that silently records a charge against the wrong denom
 * or against no denom at all. There is no partial block and no default value: a
 * missing `Tab-Headroom` does not mean zero headroom.
 *
 * **2. Every amount is an integer count of base units, parsed to `bigint`.**
 * Never a `number`, never a decimal, never a rate. MEC is 8 decimals, so an open
 * amount routinely exceeds the range a float represents exactly. The grammar is
 * deliberately narrow (`/^[0-9]+$/`), so `1e6`, `1.0`, `1_000`, `+1`, `-1`,
 * `0x10`, and `1,000` are all rejected rather than coerced.
 *
 * **3. `Tab-Charge-Asset` carries the chain id and the denom and nothing else.**
 * Decimals and symbol are deliberately absent: they are network facts, not
 * per-call facts, and a Service that could restate decimals on every response
 * could restate what a base unit means. A caller that needs decimals resolves
 * them from `@tabai/shared` or its own configuration.
 *
 * **4. The chain id is not narrowed to the two ME networks.** Refusing an unknown
 * chain id here would close a set the payment-strategy seam deliberately leaves
 * open; it is checked against the Cosmos chain-id shape only.
 */

import {
  isDenom,
  isMeAddress,
  isServiceId,
  isToolName,
  ok,
  type Denom,
  type MeAddress,
  type Result,
  type ServiceId,
  type ToolName,
} from "@tabai/shared";
import { validationError } from "../errors.js";

/** Every Tab header name, in the casing this SDK writes. */
export const TAB_HEADER = {
  chargeAmount: "Tab-Charge-Amount",
  chargeAsset: "Tab-Charge-Asset",
  chargeService: "Tab-Charge-Service",
  chargeTool: "Tab-Charge-Tool",
  openAmount: "Tab-Open-Tab",
  headroom: "Tab-Headroom",
  agent: "Tab-Agent",
  claimIssuedAt: "Tab-Claim-Issued-At",
  claimNonce: "Tab-Claim-Nonce",
  claimSignature: "Tab-Claim-Signature",
  claimDelegate: "Tab-Claim-Delegate",
  claimRequestHash: "Tab-Claim-Request-Hash",
} as const;

/**
 * The six response headers that form the charge block, all six required whenever
 * any one of them is present.
 */
export const CHARGE_RESPONSE_HEADERS = [
  TAB_HEADER.chargeAmount,
  TAB_HEADER.chargeAsset,
  TAB_HEADER.chargeService,
  TAB_HEADER.chargeTool,
  TAB_HEADER.openAmount,
  TAB_HEADER.headroom,
] as const;

/**
 * The request headers that carry an Agent's signed metering claim; the last,
 * the request hash (64 lowercase hex digits), only when the claim is bound to
 * its request (tab-book 0.6.0 on).
 */
export const CLAIM_REQUEST_HEADERS = [
  TAB_HEADER.claimIssuedAt,
  TAB_HEADER.claimNonce,
  TAB_HEADER.claimSignature,
  TAB_HEADER.claimDelegate,
  TAB_HEADER.claimRequestHash,
] as const;

/** The Cosmos chain-id shape: letters, digits, `.`, `_` and `-`, at most 48 characters. */
export const CHAIN_ID_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}$/;

export const isChainId = (value: unknown): value is string =>
  typeof value === "string" && CHAIN_ID_PATTERN.test(value);

/**
 * The denom a charge is counted in, exactly as `Tab-Charge-Asset` carries it:
 * a chain id and a denom, with no decimals and no symbol.
 */
export interface ChargedAsset {
  /** The Cosmos chain id, for example `mechain_400-1` or `me-chain`. */
  readonly chainId: string;
  readonly denom: Denom;
}

/** One decoded charge block: what the Service says this call cost and what it left. */
export interface ChargeBlock {
  /** Integer base units for this call. */
  readonly amount: bigint;
  readonly asset: ChargedAsset;
  readonly serviceId: ServiceId;
  /** The tool name from the applied price list. */
  readonly tool: ToolName;
  /** The open amount for this person, service and denom after this call. */
  readonly openAmount: bigint;
  /** Credit headroom remaining in this denom. */
  readonly headroom: bigint;
}

/**
 * Anything that answers a case-insensitive header lookup. A `Headers` instance
 * satisfies it, and so does {@link headerReaderOf} over a plain object.
 */
export interface HeaderReader {
  get(name: string): string | null | undefined;
}

/** A header bag as a framework hands one over: values, or repeated values. */
export type HeaderRecord = Readonly<Record<string, string | readonly string[] | undefined>>;

/** The registry key for a charged denom: `${chainId}:${denom}`. */
export const chargedAssetKey = (asset: ChargedAsset): string => `${asset.chainId}:${asset.denom}`;

/** True when both refs name the same denom on the same chain. */
export const sameChargedAsset = (a: ChargedAsset, b: ChargedAsset): boolean =>
  chargedAssetKey(a) === chargedAssetKey(b);

/**
 * Wraps a plain header object as a {@link HeaderReader}, matching names
 * case-insensitively.
 *
 * Repeated values are joined with `, ` rather than resolved to one of them. Every
 * Tab header is single-valued, so a repeat is a bug on the emitting side, and
 * joining makes it fail the format check loudly instead of picking a winner.
 */
export function headerReaderOf(source: HeaderReader | HeaderRecord): HeaderReader {
  if (typeof (source as HeaderReader).get === "function") return source as HeaderReader;
  const indexed = new Map<string, string>();
  for (const [name, value] of Object.entries(source as HeaderRecord)) {
    if (value === undefined) continue;
    indexed.set(name.toLowerCase(), Array.isArray(value) ? value.join(", ") : (value as string));
  }
  return { get: (name) => indexed.get(name.toLowerCase()) ?? null };
}

/**
 * Parses a decimal integer count of base units.
 *
 * `bigint` because base units are exact integers of arbitrary size, and a narrow
 * grammar because every rejected spelling is a spelling that would otherwise be
 * silently rounded or silently truncated.
 */
export function parseBaseUnits(raw: string, header: string, code: string): Result<bigint> {
  const value = raw.trim();
  if (value.length === 0) {
    return validationError(code, `${header} is empty; it must carry a decimal integer of base units`, {
      details: { header },
    });
  }
  if (!/^[0-9]+$/.test(value)) {
    return validationError(
      code,
      `${header} carries \`${value}\`, which is not a decimal integer of base units; no sign, separator, decimal point, exponent, or 0x prefix is accepted`,
      { details: { header, value } },
    );
  }
  return ok(BigInt(value));
}

/** Renders `Tab-Charge-Asset`: `<chainId>:<denom>`. */
export const formatChargedAsset = (asset: ChargedAsset): string => `${asset.chainId}:${asset.denom}`;

/** Parses `Tab-Charge-Asset`. */
export function parseChargedAsset(raw: string): Result<ChargedAsset> {
  const value = raw.trim();
  const separator = value.indexOf(":");
  const chainId = separator === -1 ? "" : value.slice(0, separator);
  const denom = separator === -1 ? "" : value.slice(separator + 1);
  if (!isChainId(chainId)) {
    return validationError(
      "CHARGE_ASSET_INVALID",
      `${TAB_HEADER.chargeAsset} carries \`${value}\`; it must be exactly \`<chainId>:<denom>\` with a Cosmos chain id`,
      { details: { header: TAB_HEADER.chargeAsset, value } },
    );
  }
  if (!isDenom(denom)) {
    return validationError(
      "CHARGE_ASSET_INVALID",
      `${TAB_HEADER.chargeAsset} names \`${denom}\` as its denom, which is not a bank denom`,
      { details: { header: TAB_HEADER.chargeAsset, value } },
    );
  }
  return ok({ chainId, denom });
}

/**
 * Reads the charge block off a response.
 *
 * Three outcomes, and the middle one is the reason this returns
 * `Result<ChargeBlock | undefined>` rather than `Result<ChargeBlock>`:
 *
 * - all six headers present and well-formed, `ok(block)`;
 * - none of the six present, `ok(undefined)`, an unmetered response;
 * - some present, or one malformed, `err`, because a partial block cannot be
 *   completed by guessing and a zero is not a safe stand-in for an absent amount.
 */
export function parseChargeHeaders(
  source: HeaderReader | HeaderRecord,
): Result<ChargeBlock | undefined> {
  const headers = headerReaderOf(source);
  const raw = new Map<string, string>();
  const absent: string[] = [];
  for (const name of CHARGE_RESPONSE_HEADERS) {
    const value = headers.get(name);
    if (value === null || value === undefined || value.trim().length === 0) {
      absent.push(name);
      continue;
    }
    raw.set(name, value);
  }

  if (absent.length === CHARGE_RESPONSE_HEADERS.length) return ok(undefined);
  if (absent.length > 0) {
    return validationError(
      "CHARGE_HEADERS_INCOMPLETE",
      `the response carries part of a Tab charge block and is missing ${absent.join(", ")}; the ${CHARGE_RESPONSE_HEADERS.length} charge headers are all-or-nothing, because a missing header is not a zero`,
      { details: { missing: absent.join(", "), present: [...raw.keys()].join(", ") } },
    );
  }

  const amount = parseBaseUnits(
    raw.get(TAB_HEADER.chargeAmount) ?? "",
    TAB_HEADER.chargeAmount,
    "CHARGE_AMOUNT_INVALID",
  );
  if (!amount.ok) return amount;

  const asset = parseChargedAsset(raw.get(TAB_HEADER.chargeAsset) ?? "");
  if (!asset.ok) return asset;

  const serviceId = (raw.get(TAB_HEADER.chargeService) ?? "").trim();
  if (!isServiceId(serviceId)) {
    return validationError(
      "CHARGE_SERVICE_INVALID",
      `${TAB_HEADER.chargeService} carries \`${serviceId}\`, which is not a service id`,
      { details: { header: TAB_HEADER.chargeService, value: serviceId } },
    );
  }

  const tool = (raw.get(TAB_HEADER.chargeTool) ?? "").trim();
  if (!isToolName(tool)) {
    return validationError(
      "CHARGE_TOOL_INVALID",
      `${TAB_HEADER.chargeTool} carries \`${tool}\`, which is not a tool name from a price list`,
      { details: { header: TAB_HEADER.chargeTool, value: tool } },
    );
  }

  const openAmount = parseBaseUnits(
    raw.get(TAB_HEADER.openAmount) ?? "",
    TAB_HEADER.openAmount,
    "OPEN_AMOUNT_INVALID",
  );
  if (!openAmount.ok) return openAmount;

  const headroom = parseBaseUnits(
    raw.get(TAB_HEADER.headroom) ?? "",
    TAB_HEADER.headroom,
    "HEADROOM_INVALID",
  );
  if (!headroom.ok) return headroom;

  return ok({
    amount: amount.value,
    asset: asset.value,
    serviceId,
    tool,
    openAmount: openAmount.value,
    headroom: headroom.value,
  });
}

/**
 * Renders a charge block as the six response headers.
 *
 * Exported for the emitting side, so the server plugin writes what this module's
 * parser reads rather than what a second string-building routine believes. The
 * round trip through {@link parseChargeHeaders} is asserted in the tests.
 */
export function formatChargeHeaders(block: ChargeBlock): Result<Record<string, string>> {
  for (const [label, value, code] of [
    [TAB_HEADER.chargeAmount, block.amount, "CHARGE_AMOUNT_INVALID"],
    [TAB_HEADER.openAmount, block.openAmount, "OPEN_AMOUNT_INVALID"],
    [TAB_HEADER.headroom, block.headroom, "HEADROOM_INVALID"],
  ] as const) {
    if (typeof value !== "bigint") {
      return validationError(code, `${label} must be a bigint count of base units, never a number`, {
        details: { header: label },
      });
    }
    if (value < 0n) {
      return validationError(code, `${label} must not be negative, received ${value.toString(10)}`, {
        details: { header: label },
      });
    }
  }
  if (!isChainId(block.asset.chainId)) {
    return validationError("CHARGE_ASSET_INVALID", `${TAB_HEADER.chargeAsset} needs a Cosmos chain id`);
  }
  if (!isDenom(block.asset.denom)) {
    return validationError("CHARGE_ASSET_INVALID", `${TAB_HEADER.chargeAsset} needs a bank denom`);
  }
  if (!isServiceId(block.serviceId)) {
    return validationError("CHARGE_SERVICE_INVALID", `${TAB_HEADER.chargeService} needs a service id`);
  }
  if (!isToolName(block.tool)) {
    return validationError("CHARGE_TOOL_INVALID", `${TAB_HEADER.chargeTool} needs a tool name`);
  }
  return ok({
    [TAB_HEADER.chargeAmount]: block.amount.toString(10),
    [TAB_HEADER.chargeAsset]: formatChargedAsset(block.asset),
    [TAB_HEADER.chargeService]: block.serviceId,
    [TAB_HEADER.chargeTool]: block.tool,
    [TAB_HEADER.openAmount]: block.openAmount.toString(10),
    [TAB_HEADER.headroom]: block.headroom.toString(10),
  });
}

/**
 * Builds the request header that identifies the Agent being metered.
 *
 * `Tab-Agent` is the Agent's `me1...` address, and the only thing that tells a
 * Service which person's tab to charge. It is a claim, not an authentication:
 * the Service accepts a metered call only with a valid claim signature from that
 * Agent's key or one of its delegates, which the claim headers carry.
 */
export function agentRequestHeaders(agent: MeAddress): Result<Record<string, string>> {
  if (!isMeAddress(agent)) {
    return validationError(
      "AGENT_INVALID",
      `${TAB_HEADER.agent} must be the Agent's bech32 me1 address, received \`${String(agent)}\``,
    );
  }
  return ok({ [TAB_HEADER.agent]: agent });
}
