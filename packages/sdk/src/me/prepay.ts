/**
 * The prepaid fallback on ME Network: the Agent's `PrepayPayer` and the
 * Service's `PrepayVerifier`.
 *
 * The payer sends tab-book's `prepay{service_id, ref}` with the offered coin and
 * returns the proof. It pays only the tab-book it was configured with, on its
 * own network, and never more than its configured ceiling per denom: an offer
 * is written by the Service, so every field of it is checked before money moves.
 *
 * The verifier accepts a proof only when the transaction succeeded on chain and
 * carries exactly one `tab_prepaid` event from the configured tab-book for this
 * ref, service and denom, of at least the offered amount; and when the ref is
 * unused: the book stores nothing for a ref, so single use is the verifier's
 * job. It searches the chain for the ref (an exact event search,
 * `wasm-tab_prepaid.ref`), counts only successful transactions whose event came
 * from this book (any contract can emit an event of that name), and accepts the
 * proof only if it is the earliest of them; and it records each accepted ref in
 * a ledger (in memory by default; give it a durable one in production) so the
 * same proof is never accepted twice.
 */

import { eventsNamed, prepaid, readTabEvents, type MeChainClient, type MeSigningClient, type TabBook } from "@tabai/chain";
import { networkForX402, ok, type MeAddress, type Result } from "@tabai/shared";

import { fail } from "../errors.js";
import {
  PREPAY_REF_PATTERN,
  validatePaymentRequirements,
  validatePrepayProof,
  X402_VERSION,
  type PaymentRequirements,
  type PrepayPayer,
  type PrepayProof,
  type PrepayVerifier,
} from "../x402/wire.js";

export interface MePrepayPayerOptions {
  readonly signing: MeSigningClient;
  readonly book: Pick<TabBook, "address" | "prepay">;
  /** The most one prepaid call may cost, per denom, in base units. A denom not listed is never paid. */
  readonly maxAmount: Readonly<Record<string, bigint>>;
}

/** The Agent's payer: checks the offer, sends `prepay`, returns the proof. */
export function createMePrepayPayer(options: MePrepayPayerOptions): PrepayPayer {
  const { signing, book } = options;
  const network = signing.chain.config.network;
  return async (offer: PaymentRequirements): Promise<Result<PrepayProof | undefined>> => {
    const checked = validatePaymentRequirements(offer, "offer");
    if (!checked.ok) return checked;
    if (offer.network !== network.x402Network) {
      return fail("AUTHORISATION", "PREPAY_OFFER_REFUSED", `the offer is for ${offer.network}; this payer pays on ${network.x402Network}`);
    }
    if (offer.payTo !== book.address) {
      return fail("AUTHORISATION", "PREPAY_OFFER_REFUSED", `the offer pays ${offer.payTo}, not the tab-book ${book.address}`);
    }
    const ceiling = options.maxAmount[offer.asset];
    const amount = BigInt(offer.amount);
    if (ceiling === undefined || amount > ceiling) {
      return fail("LIMIT", "PREPAY_ABOVE_CEILING", `the offer asks ${amount} ${offer.asset}; this payer pays at most ${ceiling ?? 0n} in that denom`, {
        details: { asked: amount.toString(10), ceiling: (ceiling ?? 0n).toString(10) },
      });
    }
    const paid = await book.prepay(signing, offer.extra.service_id, offer.extra.ref, { denom: offer.asset, amount });
    if (!paid.ok) return paid;
    return ok({ x402Version: X402_VERSION, network: offer.network, txHash: paid.value.tx.hash, ref: offer.extra.ref });
  };
}

/** Where accepted refs are remembered. `claim` returns false for a ref already accepted. */
export interface PrepayRefLedger {
  claim(ref: string, txHash: string): Promise<boolean>;
}

/** An in-memory ledger: correct for one process, forgotten on restart. */
export function memoryRefLedger(): PrepayRefLedger {
  const spent = new Map<string, string>();
  return {
    claim: async (ref, txHash) => {
      if (spent.has(ref)) return false;
      spent.set(ref, txHash);
      return true;
    },
  };
}

export interface MePrepayVerifierOptions {
  readonly chain: Pick<MeChainClient, "config" | "getTx" | "searchTxs">;
  /** The tab-book whose `tab_prepaid` events count. */
  readonly book: MeAddress;
  readonly ledger?: PrepayRefLedger;
}

/** The Service's verifier. */
export function createMePrepayVerifier(options: MePrepayVerifierOptions): PrepayVerifier {
  const ledger = options.ledger ?? memoryRefLedger();
  const network = options.chain.config.network;
  const refused = (code: string, message: string, retryable = false) => fail("AUTHORISATION", code, message, { retryable });

  return {
    async verify(rawProof: PrepayProof, offer: PaymentRequirements) {
      const proof = validatePrepayProof(rawProof);
      if (!proof.ok) return proof;
      const checkedOffer = validatePaymentRequirements(offer, "offer");
      if (!checkedOffer.ok) return checkedOffer;
      if (networkForX402(proof.value.network)?.chainId !== network.chainId || offer.network !== proof.value.network) {
        return refused("PREPAY_NETWORK_MISMATCH", `the proof is for ${proof.value.network}; this Service checks ${network.x402Network}`);
      }
      if (proof.value.ref !== offer.extra.ref || !PREPAY_REF_PATTERN.test(proof.value.ref)) {
        return refused("PREPAY_REF_MISMATCH", "the proof names another ref than the offer");
      }
      if (offer.payTo !== options.book) return refused("PREPAY_OFFER_INVALID", "the offer does not pay this Service's tab-book");

      const tx = await options.chain.getTx(proof.value.txHash);
      if (!tx.ok) return tx;
      if (tx.value === null) {
        return fail("NOT_FOUND", "PREPAY_TX_NOT_FOUND", "the prepay transaction is not in a block yet; retry shortly", { retryable: true, retryAfterMs: 5_000 });
      }
      if (tx.value.code !== 0) return refused("PREPAY_TX_FAILED", `the prepay transaction failed on chain (code ${tx.value.code})`);

      let matching;
      try {
        matching = eventsNamed(readTabEvents(tx.value.events, [options.book]).events, "prepaid")
          .map(prepaid)
          .filter((event) => event.ref === proof.value.ref);
      } catch {
        return refused("PREPAY_EVENT_UNREADABLE", "the transaction's prepaid event could not be read");
      }
      if (matching.length !== 1) {
        return refused("PREPAY_EVENT_MISSING", "the transaction carries no single tab_prepaid event from this tab-book for this ref");
      }
      const event = matching[0]!;
      if (event.serviceId !== offer.extra.service_id || event.denom !== offer.asset) {
        return refused("PREPAY_EVENT_MISMATCH", "the prepaid event names another service or denom than the offer");
      }
      if (event.amount < BigInt(offer.amount)) {
        return refused("PREPAY_AMOUNT_SHORT", `the prepaid event carries ${event.amount}, below the offered ${offer.amount}`);
      }

      // The book stores nothing for a ref, so find every genuine payment with it:
      // a successful transaction carrying a tab_prepaid event from this book for
      // this ref. Any contract can emit an event of that name, so a forged one
      // never counts. The earliest genuine payment owns the ref; a later one
      // (a second payment, or a replayed proof) does not.
      const hits = await options.chain.searchTxs(`wasm-tab_prepaid.ref='${proof.value.ref}'`, { perPage: 30 });
      if (!hits.ok) return hits;
      const genuine = hits.value.filter((hit) => {
        if (hit.code !== 0) return false;
        try {
          return eventsNamed(readTabEvents(hit.events, [options.book]).events, "prepaid").some((e) => prepaid(e).ref === proof.value.ref);
        } catch {
          return false;
        }
      });
      const earliest = genuine.reduce<(typeof genuine)[number] | undefined>(
        (first, hit) => (first === undefined || hit.height < first.height ? hit : first),
        undefined,
      );
      if (earliest !== undefined && earliest.hash !== proof.value.txHash) {
        return fail("CONFLICT", "PREPAY_REF_SPENT", "an earlier transaction already paid this prepay reference");
      }
      if (!(await ledger.claim(proof.value.ref, proof.value.txHash))) {
        return fail("CONFLICT", "PREPAY_REF_SPENT", "this prepay reference was already accepted");
      }
      return ok({ payer: event.payer });
    },
  };
}

/** A fresh single-use prepay reference: `x402:` and 32 random hex digits, inside the book's ref grammar. */
export function newPrepayRef(): string {
  const bytes = new Uint8Array(16);
  globalThis.crypto.getRandomValues(bytes);
  return `x402:${[...bytes].map((b) => b.toString(16).padStart(2, "0")).join("")}`;
}
