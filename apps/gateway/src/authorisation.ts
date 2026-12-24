/**
 * Who may be charged: the Agent's signed claim, read and checked before
 * anything is served.
 *
 * The gateway records deliveries with the operator's key, so an unauthenticated
 * metering route would let a stranger put charges on any person's tab. Every
 * metered request therefore carries the Agent's claim in the `Tab-Claim-*`
 * headers beside `Tab-Agent`, and the gateway checks, cheapest first:
 *
 * 1. the claim is present and well formed;
 * 2. it is fresh against the chain's clock, inside the window the book will
 *    still accept when the delivery is recorded ({@link checkFreshness});
 * 3. its nonce is above every nonce this gateway or the book has seen for that
 *    agent and service ({@link createNonceGuard}), so a replayed claim is
 *    refused before it is served, not after;
 * 4. the signature verifies against the agent's key from the book, or an
 *    unexpired delegate's (`createMeClaimVerifier`, in `server.ts`).
 *
 * The book checks the same claim again, item by item, when it records.
 */

import { claimFromHeaders, headerReaderOf, MAX_CLAIM_NUMBER, TAB_HEADER, type HeaderReader, type MeteringClaim } from "@trytabai/sdk";
import { err, isMeAddress, ok, type MeAddress, type Result } from "@tabai/shared";

import type { ClaimWindow } from "./clock.js";

/** The Agent and its claim, read off the request. */
export interface ReadClaim {
  readonly agent: MeAddress;
  readonly claim: MeteringClaim;
}

/** Whether a header holds a whole number above the largest the book's message carries exactly. */
const aboveClaimBound = (value: string | null | undefined): boolean => typeof value === "string" && /^[0-9]+$/.test(value.trim()) && BigInt(value.trim()) > MAX_CLAIM_NUMBER;

/**
 * Reads `Tab-Agent` and the claim headers, refusing a request that lacks
 * either, or whose nonce or issued-at is above {@link MAX_CLAIM_NUMBER}: the
 * book takes both as JSON numbers, so a larger value would verify here, be
 * recorded rounded and be refused by the book after the work was delivered.
 */
export function readClaim(source: HeaderReader | Headers): Result<ReadClaim> {
  const headers = headerReaderOf(source as HeaderReader);
  const agent = headers.get(TAB_HEADER.agent)?.trim();
  const claim = claimFromHeaders(headers);
  if (agent === undefined || agent.length === 0 || claim === undefined) {
    const tooLarge = aboveClaimBound(headers.get(TAB_HEADER.claimNonce)) || aboveClaimBound(headers.get(TAB_HEADER.claimIssuedAt));
    return err({
      category: "AUTHORISATION",
      code: "METERING_CLAIM_MISSING",
      message: tooLarge
        ? `${TAB_HEADER.claimNonce} and ${TAB_HEADER.claimIssuedAt} must be whole numbers of at most ${MAX_CLAIM_NUMBER.toString(10)} (2^53 - 1), the largest the book's message carries exactly`
        : `a metered request must carry ${TAB_HEADER.agent}, ${TAB_HEADER.claimIssuedAt}, ${TAB_HEADER.claimNonce} and ${TAB_HEADER.claimSignature}, with ${TAB_HEADER.claimDelegate} when a delegate key signed`,
      retryable: false,
    });
  }
  if (!isMeAddress(agent)) {
    return err({ category: "VALIDATION", code: "AGENT_MALFORMED", message: `${TAB_HEADER.agent} must be the Agent's bech32 me1 address`, retryable: false });
  }
  return ok({ agent, claim });
}

/**
 * Refuses a claim the book would refuse as stale or from the future by the
 * time it records it. Two-sided on purpose: a far-future timestamp would let a
 * caller mint a claim that stays fresh for as long as it likes.
 */
export function checkFreshness(issuedAt: bigint, chainNowSeconds: number, window: ClaimWindow): Result<void> {
  const now = BigInt(chainNowSeconds);
  if (issuedAt + BigInt(window.maxAgeSecs) < now) {
    return err({
      category: "AUTHORISATION",
      code: "CLAIM_STALE",
      message: `the claim was issued more than ${window.maxAgeSecs} seconds before the chain's time; sign a fresh one`,
      retryable: false,
      details: { issuedAt: issuedAt.toString(10), chainTime: now.toString(10) },
    });
  }
  if (issuedAt > now + BigInt(window.maxFutureSecs)) {
    return err({
      category: "AUTHORISATION",
      code: "CLAIM_FROM_FUTURE",
      message: `the claim is dated more than ${window.maxFutureSecs} seconds ahead of the chain's time; check the agent's clock`,
      retryable: false,
      details: { issuedAt: issuedAt.toString(10), chainTime: now.toString(10) },
    });
  }
  return ok(undefined);
}

/**
 * The highest nonce seen per (agent, service): the book's last recorded nonce,
 * read once, raised by every claim this gateway accepts.
 *
 * `seed` is asynchronous (one chain read the first time a pair is seen);
 * `accept` is synchronous, so checking and raising cannot interleave with
 * another request between them.
 */
export interface NonceGuard {
  seed(agent: string, serviceId: string): Promise<Result<void>>;
  /** Accepts `nonce` if it is above the highest seen, and makes it the highest. */
  accept(agent: string, serviceId: string, nonce: bigint): Result<void>;
}

export function createNonceGuard(readNonce: (agent: string, serviceId: string) => Promise<Result<bigint>>): NonceGuard {
  const highest = new Map<string, bigint>();
  // Kept apart from `highest`: a call restored while the chain could not be read raises the one without the other.
  const seeded = new Set<string>();
  return {
    async seed(agent, serviceId) {
      const key = `${agent} ${serviceId}`;
      if (seeded.has(key)) return ok(undefined);
      const onChain = await readNonce(agent, serviceId);
      if (!onChain.ok) return onChain;
      seeded.add(key);
      if (onChain.value > (highest.get(key) ?? 0n)) highest.set(key, onChain.value);
      return ok(undefined);
    },
    accept(agent, serviceId, nonce) {
      const key = `${agent} ${serviceId}`;
      const last = highest.get(key) ?? 0n;
      if (nonce <= last) {
        return err({
          category: "AUTHORISATION",
          code: "NONCE_NOT_INCREASING",
          message: `the claim's nonce ${nonce.toString(10)} is not above ${last.toString(10)}, the last one seen for this agent and service; a claim is used once`,
          retryable: false,
        });
      }
      highest.set(key, nonce);
      return ok(undefined);
    },
  };
}
