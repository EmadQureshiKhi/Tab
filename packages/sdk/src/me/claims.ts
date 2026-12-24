/**
 * Metering claims on ME Network: the Agent's signer and the Service's check.
 *
 * {@link createMeClaimSigner} fills the `MeteringClaimSigner` seam: it builds the
 * book's claim bytes for each call, signs them with the agent's (or a
 * delegate's) standard secp256k1 key, and returns the four `Tab-Claim-*`
 * headers. {@link createMeClaimVerifier} is the Service's side: it reads the
 * agent's key (or the named delegate's) from tab-book and verifies the
 * signature exactly as the contract will.
 *
 * Header values: `Tab-Claim-Issued-At` is Unix seconds, `Tab-Claim-Nonce` a
 * decimal, `Tab-Claim-Signature` base64 of the 64-byte signature and
 * `Tab-Claim-Delegate` base64 of the delegate's 33-byte key, the same encodings
 * `record_deliveries` takes, so a gateway forwards them unchanged.
 *
 * With `bindRequests`, a claim is bound to its request (tab-book 0.6.0 on):
 * the signer hashes the method, the URL's path and query and the body
 * (`requestHash` in `@tabai/chain`), signs the v2 claim and adds
 * `Tab-Claim-Request-Hash` (hex). A gateway checks the hash against the
 * request it answers and refuses a mismatch, so the claim cannot pay for
 * another request. Bind only toward a book that takes request hashes: pass
 * `bookTakesRequestHashes` (which reads the book's version) rather than a
 * fixed `true`, since mainnet and testnet can run different book versions.
 *
 * Nonces strictly rise per (agent, service). By default the next nonce is
 * `max(last + 1, now in milliseconds)`, which keeps rising across restarts
 * without any state, seeded once from the book's `nonce` query when a reader is
 * given. Every nonce stays at or below 2^53 - 1, which JSON carries exactly.
 */

import { fromBase64, fromHex, toBase64, toHex } from "@cosmjs/encoding";
import {
  claimBytes,
  registryPrice,
  requestHash,
  signClaim,
  verifyClaim,
  type BookCapabilities,
  type ClaimKey,
  type MeChainClient,
  type TabBook,
} from "@tabai/chain";
import { isDenom, isMeAddress, isServiceId, isToolName, ok, type MeAddress, type Result, type ServiceId } from "@tabai/shared";

import { fail, validationError } from "../errors.js";
import { createBookVersionReader } from "./book-version.js";
import type { MeteringClaimRequest, MeteringClaimSigner } from "../http/claim.js";
import { TAB_HEADER } from "../http/headers.js";
import type { MeteringClaim } from "../server/metering.js";

/** Where the next nonce for an (agent, service) pair comes from. */
export interface NonceSource {
  next(agent: MeAddress, serviceId: ServiceId): Promise<Result<bigint>>;
}

/**
 * The default nonce source: `max(last + 1, now in ms, last on chain + 1)`.
 * `book`, when given, is read once per pair so a clock behind the chain's last
 * nonce cannot produce a refused claim.
 */
export function timeNonces(options: { readonly book?: Pick<TabBook, "nonce">; readonly now?: () => number } = {}): NonceSource {
  const last = new Map<string, bigint>();
  const seeded = new Set<string>();
  const now = options.now ?? Date.now;
  return {
    async next(agent, serviceId) {
      const key = `${agent} ${serviceId}`;
      if (options.book !== undefined && !seeded.has(key)) {
        const onChain = await options.book.nonce(agent, serviceId);
        if (!onChain.ok) return onChain;
        seeded.add(key);
        if (onChain.value > (last.get(key) ?? 0n)) last.set(key, onChain.value);
      }
      const previous = last.get(key) ?? 0n;
      const candidate = BigInt(Math.floor(now()));
      const next = candidate > previous ? candidate : previous + 1n;
      if (next > BigInt(Number.MAX_SAFE_INTEGER)) {
        return validationError("NONCE_EXHAUSTED", "the next nonce would pass 2^53 - 1; use a fresh agent key");
      }
      last.set(key, next);
      return ok(next);
    },
  };
}

/** The terms a claim binds: the denom and the registry's unit price for one tool. */
export interface ClaimTerms {
  readonly denom: string;
  readonly unitPrice: bigint;
}

/**
 * Fills the terms a caller did not pass (`tab_call` passes the denom when it
 * knows it and never the price), so the Agent signs the registry's price rather
 * than a figure it was told.
 */
export interface ClaimTermsSource {
  terms(serviceId: ServiceId, tool: string, denom: string | undefined): Promise<Result<ClaimTerms>>;
}

/**
 * Terms from tab-registry's `price` query, in `defaultDenom` unless the caller
 * names one, each price reused for `ttlMs` (default 30 s; a registry change
 * waits a timelock of minutes at least).
 */
export function registryClaimTerms(options: {
  readonly chain: Pick<MeChainClient, "smartQuery">;
  readonly registry: MeAddress;
  readonly defaultDenom: string;
  readonly ttlMs?: number;
  readonly now?: () => number;
}): ClaimTermsSource {
  const cache = new Map<string, { readonly price: bigint; readonly at: number }>();
  const ttl = options.ttlMs ?? 30_000;
  const now = options.now ?? Date.now;
  return {
    async terms(serviceId, tool, denom) {
      const chosen = denom ?? options.defaultDenom;
      const key = `${serviceId} ${tool} ${chosen}`;
      const cached = cache.get(key);
      if (cached !== undefined && now() - cached.at < ttl) return ok({ denom: chosen, unitPrice: cached.price });
      const price = await registryPrice(options.chain, options.registry, serviceId, tool, chosen);
      if (!price.ok) return price;
      if (price.value === null) {
        return fail("NOT_FOUND", "PRICE_UNKNOWN", `service ${serviceId} lists no price for ${tool} in ${chosen}, so no claim can be signed for it`);
      }
      cache.set(key, { price: price.value, at: now() });
      return ok({ denom: chosen, unitPrice: price.value });
    },
  };
}

export interface MeClaimSignerOptions {
  /** The signing key: the agent's own, or a delegate's when `agent` is set. */
  readonly key: ClaimKey & { readonly address: string };
  /** The chain id claims are bound to, for example `mechain_400-1`. */
  readonly chainId: string;
  /** The tab-book contract claims are bound to. */
  readonly book: MeAddress;
  /** Set when `key` is a delegate signing for this agent address. */
  readonly agent?: MeAddress;
  /** Fills a missing denom or unit price; without it, a request must carry both. */
  readonly terms?: ClaimTermsSource;
  readonly nonces?: NonceSource;
  /**
   * Bind each claim to its request (see the module comment): `true`, or a
   * check asked for each claim, such as {@link bookTakesRequestHashes} (which
   * reads once). Left out, or when the check fails, claims are not bound,
   * which every book version takes. A request with no known body is bound
   * over an empty body.
   */
  readonly bindRequests?: boolean | (() => Promise<Result<boolean>>);
  /** Milliseconds since the epoch; injected in tests. */
  readonly now?: () => number;
}

/** {@link bookTakesRequestHashes}: asked per claim, with a way to read the book again. */
export interface RequestHashCheck {
  (): Promise<Result<boolean>>;
  /** Reads the book's version again (at most once every `BOOK_VERSION_REREAD_MS`): for when a service refused a bound claim. */
  reread(): Promise<Result<boolean>>;
}

/**
 * Whether the tab-book at `book` takes claims bound to their request, read
 * from its cw2 version and reused for `BOOK_VERSION_TTL_MS`: for
 * {@link MeClaimSignerOptions.bindRequests}. A reader without `rawQuery` (a
 * stand-in) cannot show support, so it answers no.
 */
export function bookTakesRequestHashes(
  chain: Partial<Pick<MeChainClient, "rawQuery">>,
  book: MeAddress,
  options: { readonly ttlMs?: number; readonly now?: () => number } = {},
): RequestHashCheck {
  const reader = createBookVersionReader({ chain, book, ...options });
  const answer = (caps: Result<BookCapabilities>): Result<boolean> => (caps.ok ? ok(caps.value.requestHashes) : caps);
  const check = (() => (typeof chain.rawQuery === "function" ? reader.capabilities().then(answer) : Promise.resolve(ok(false)))) as RequestHashCheck;
  check.reread = () => (typeof chain.rawQuery === "function" ? reader.reread().then(answer) : Promise.resolve(ok(false)));
  return check;
}

/** The request hash of a call to `url` with `method` and `body`. */
export function requestHashOf(method: string, url: string, body: Uint8Array | string | undefined): Result<Uint8Array> {
  let target: URL;
  try {
    target = new URL(url);
  } catch {
    return validationError("CLAIM_INVALID", `${url} is not an absolute URL, so the request cannot be bound`);
  }
  const bytes = body === undefined ? new Uint8Array() : typeof body === "string" ? new TextEncoder().encode(body) : body;
  const hash = requestHash({ method, path: `${target.pathname}${target.search}`, body: bytes });
  return hash.ok ? hash : validationError("CLAIM_INVALID", hash.error.message);
}

/** The Agent's `MeteringClaimSigner` over one key. */
export function createMeClaimSigner(options: MeClaimSignerOptions): MeteringClaimSigner {
  const now = options.now ?? Date.now;
  const nonces = options.nonces ?? timeNonces({ now });
  const agent = options.agent ?? options.key.address;
  const delegate = options.agent !== undefined && options.agent !== options.key.address;

  return async (request: MeteringClaimRequest) => {
    if (request.agent !== agent) {
      return validationError("CLAIM_SIGNER_AGENT_MISMATCH", `this signer signs for ${agent}, not ${request.agent}`);
    }
    if (!isServiceId(request.serviceId) || !isToolName(request.tool)) {
      return validationError("CLAIM_INVALID", "a claim needs a valid service id and tool name");
    }
    if (!Number.isSafeInteger(request.units) || request.units <= 0) {
      return validationError("CLAIM_INVALID", "units must be a whole number of at least 1");
    }
    // Three reads of the chain at most, none of which needs another's answer.
    const [terms, bind, nonce] = await Promise.all([
      (request.denom === undefined || request.unitPrice === undefined) && options.terms !== undefined ? options.terms.terms(request.serviceId, request.tool, request.denom) : undefined,
      // A request that asks for a plain claim (a retry after a service refused a
      // bound one) gets one whatever the book takes.
      request.bindRequest === false ? ok(false) : typeof options.bindRequests === "function" ? options.bindRequests() : ok(options.bindRequests === true),
      nonces.next(agent, request.serviceId),
    ]);
    if (terms !== undefined && !terms.ok) return terms;
    const denom = request.denom ?? terms?.value.denom;
    const unitPrice = request.unitPrice ?? terms?.value.unitPrice;
    if (denom === undefined || !isDenom(denom) || unitPrice === undefined) {
      return validationError(
        "CLAIM_TERMS_UNKNOWN",
        "a claim signs the denom and unit price the agent agrees to; pass them, or give the signer a terms source such as registryClaimTerms",
      );
    }
    if (!nonce.ok) return nonce;
    let bound: Uint8Array | undefined;
    // A check that cannot answer (the book's version unreadable) leaves the
    // claim unbound: every book version takes a plain claim, so a failed read
    // never stops a call. The check is asked again next time.
    if (bind.ok && bind.value) {
      const hash = requestHashOf(request.method, request.url, request.body);
      if (!hash.ok) return hash;
      bound = hash.value;
    }
    const issuedAt = BigInt(Math.floor(now() / 1000));
    const signature = signClaim(
      {
        chainId: options.chainId,
        book: options.book,
        serviceId: request.serviceId,
        agent,
        denom,
        tool: request.tool,
        units: BigInt(request.units),
        unitPrice,
        issuedAt,
        nonce: nonce.value,
        ...(bound === undefined ? {} : { requestHash: bound }),
      },
      options.key,
    );
    if (!signature.ok) return signature;
    return ok({
      [TAB_HEADER.claimIssuedAt]: issuedAt.toString(10),
      [TAB_HEADER.claimNonce]: nonce.value.toString(10),
      [TAB_HEADER.claimSignature]: toBase64(signature.value),
      ...(delegate ? { [TAB_HEADER.claimDelegate]: toBase64(options.key.pubkey) } : {}),
      ...(bound === undefined ? {} : { [TAB_HEADER.claimRequestHash]: toHex(bound) }),
    });
  };
}

/** Decodes the claim's signature, delegate key and request hash from their header encodings. */
export function claimWireBytes(claim: MeteringClaim): Result<{ signature: Uint8Array; delegatePubkey?: Uint8Array; requestHash?: Uint8Array }> {
  let signature: Uint8Array;
  let delegatePubkey: Uint8Array | undefined;
  try {
    signature = fromBase64(claim.signature);
    delegatePubkey = claim.delegatePubkey === undefined ? undefined : fromBase64(claim.delegatePubkey);
  } catch {
    return fail("AUTHORISATION", "CLAIM_ENCODING_INVALID", "the claim signature and delegate key must be base64");
  }
  if (signature.length !== 64) return fail("AUTHORISATION", "CLAIM_ENCODING_INVALID", "a claim signature is 64 bytes");
  if (delegatePubkey !== undefined && delegatePubkey.length !== 33) {
    return fail("AUTHORISATION", "CLAIM_ENCODING_INVALID", "a delegate key is 33 bytes");
  }
  if (claim.requestHash !== undefined && !/^[0-9a-f]{64}$/.test(claim.requestHash)) {
    return fail("AUTHORISATION", "CLAIM_ENCODING_INVALID", "a request hash is 64 lowercase hex digits");
  }
  return ok({
    signature,
    ...(delegatePubkey === undefined ? {} : { delegatePubkey }),
    ...(claim.requestHash === undefined ? {} : { requestHash: fromHex(claim.requestHash) }),
  });
}

/** Everything a Service checks a claim against. */
export interface VerifiableMeClaim extends MeteringClaim {
  readonly agent: MeAddress;
  readonly serviceId: ServiceId;
  readonly denom: string;
  readonly tool: string;
  readonly units: number;
  readonly unitPrice: bigint;
}

export interface MeClaimVerifierOptions {
  readonly book: Pick<TabBook, "address" | "agent" | "delegates">;
  readonly chainId: string;
  /** Seconds since the epoch; injected in tests. */
  readonly nowSeconds?: () => number;
}

/**
 * Checks a claim the way `record_deliveries` will, before the Service serves:
 * the agent is live, the named delegate is live, and the signature verifies
 * over the claim the Service is about to record.
 */
export function createMeClaimVerifier(options: MeClaimVerifierOptions): {
  verify(claim: VerifiableMeClaim): Promise<Result<{ readonly signer: "agent" | "delegate" }>>;
} {
  const nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  return {
    async verify(claim) {
      if (!isMeAddress(claim.agent)) return fail("AUTHORISATION", "AGENT_UNKNOWN", "the claim's agent is not a me1 address");
      const wire = claimWireBytes(claim);
      if (!wire.ok) return wire;
      const agent = await options.book.agent(claim.agent);
      if (!agent.ok) return agent;
      if (agent.value === null) return fail("AUTHORISATION", "AGENT_UNKNOWN", "the owner must add this agent key before it can be charged");
      if (agent.value.revoked) return fail("AUTHORISATION", "AGENT_REVOKED", "this agent key was revoked by its owner");
      if (agent.value.expiry <= nowSeconds()) return fail("AUTHORISATION", "AGENT_EXPIRED", "the owner must extend this agent's expiry");

      let pubkey: Uint8Array;
      try {
        pubkey = fromBase64(agent.value.pubkey);
      } catch {
        return fail("UPSTREAM", "AGENT_PUBKEY_UNREADABLE", "the agent's public key on the book is not base64");
      }
      let signer: "agent" | "delegate" = "agent";
      if (wire.value.delegatePubkey !== undefined) {
        const delegates = await options.book.delegates(claim.agent);
        if (!delegates.ok) return delegates;
        const named = toBase64(wire.value.delegatePubkey);
        const live = delegates.value.delegates.find((entry) => entry.pubkey === named && entry.expiry > nowSeconds());
        if (live === undefined) {
          return fail("AUTHORISATION", "DELEGATE_UNKNOWN_OR_EXPIRED", "the named delegate key is unknown, revoked or expired for this agent");
        }
        pubkey = wire.value.delegatePubkey;
        signer = "delegate";
      }
      const claimed = {
        chainId: options.chainId,
        book: options.book.address,
        serviceId: claim.serviceId,
        agent: claim.agent,
        denom: claim.denom,
        tool: claim.tool,
        units: BigInt(claim.units),
        unitPrice: claim.unitPrice,
        issuedAt: claim.issuedAt,
        nonce: claim.nonce,
        ...(wire.value.requestHash === undefined ? {} : { requestHash: wire.value.requestHash }),
      };
      const bytes = claimBytes(claimed);
      if (!bytes.ok) return fail("AUTHORISATION", "CLAIM_INVALID", bytes.error.message);
      const verified = verifyClaim(claimed, pubkey, wire.value.signature);
      if (!verified.ok) return fail("AUTHORISATION", "CLAIM_INVALID", verified.error.message);
      if (!verified.value) {
        return fail("AUTHORISATION", "CLAIM_SIGNATURE_INVALID", "sign the claim with the agent's key or an unexpired delegate it named");
      }
      return ok({ signer });
    },
  };
}
