/**
 * The Agent's side of a signed metering claim, as a seam.
 *
 * Every metered call carries a claim the Agent signed: which service, tool,
 * denom, units and unit price it agrees to be charged, when, and under which
 * nonce. The contract verifies it item by item and a gateway checks it before
 * serving, so a Service cannot charge an Agent without the Agent's signature.
 *
 * The canonical claim bytes and the signature scheme are fixed by the contracts
 * and shared with them through golden vectors, so they live in the chain layer.
 * This package only declares what a signer is asked and what it returns: the
 * four `Tab-Claim-*` request headers.
 */

import type { Denom, MeAddress, Result, ServiceId, ToolName } from "@tabai/shared";

/** What a claim signer is asked to sign for one call. */
export interface MeteringClaimRequest {
  readonly agent: MeAddress;
  readonly serviceId: ServiceId;
  readonly tool: ToolName;
  /** The denom the call is priced in, when the caller knows it. */
  readonly denom?: Denom;
  /** Units the call is expected to meter. */
  readonly units: number;
  /** The registry unit price the Agent agrees to, when the caller read it. */
  readonly unitPrice?: bigint;
  readonly method: string;
  readonly url: string;
  /**
   * The request body exactly as it will be sent, when the caller knows it:
   * a signer that binds claims to their request hashes it with the method and
   * the URL's path and query (`Tab-Claim-Request-Hash`).
   */
  readonly body?: Uint8Array | string;
  /**
   * `false` asks for a plain claim, never bound to the request, whatever the
   * book takes: a retry after a service refused a bound one (one that records
   * on an older book, or runs code that cannot check the binding).
   */
  readonly bindRequest?: boolean;
}

/**
 * Produces the `Tab-Claim-Issued-At`, `Tab-Claim-Nonce`, `Tab-Claim-Signature`
 * and, for a delegate key, `Tab-Claim-Delegate` headers for one call, with
 * `Tab-Claim-Request-Hash` when the claim is bound to the request.
 */
export type MeteringClaimSigner = (request: MeteringClaimRequest) => Promise<Result<Readonly<Record<string, string>>>>;
