/**
 * The `TabBookClient` seam over ME Network, for a Service that records each
 * delivery itself (the gateway batches instead, through its own queue).
 *
 * `recordDelivery` sends `record_deliveries` with one item from the operator's
 * key and reads the book's events: a `tab_delivery_recorded` becomes the
 * receipt; a `tab_delivery_rejected` becomes the `TabError` the rejection table
 * maps its `reason` to, with `requested` and `headroom` read for
 * `limit_exceeded`. A transaction that fails outright (a wrong operator key,
 * an ME ID outage that aborts the batch) is the Service's problem, never the
 * Agent's, so it is reported `deliver-anyway`.
 *
 * A claim bound to its request (tab-book 0.6.0 on) is recorded with its hash,
 * so the book verifies the signature the agent made. Only a book whose cw2
 * version takes bound claims is sent one (read through `capabilities`, cached
 * by `createBookVersionReader`): an older book refuses the whole message for
 * the unknown field, so a bound claim there is refused to the Agent
 * (`REQUEST_HASH_UNSUPPORTED`, sign a plain claim), never recorded and never
 * delivered free. While the version cannot be read a bound claim is refused
 * the same way, retryably (`BOOK_VERSION_UNREADABLE`), rather than sent on a
 * guess. This seam does not see the request, so it cannot check that
 * the hash is this request's: a Service that wants that check compares
 * `requestHashOf(method, url, body)` with the claim's hash before serving
 * (Tab's gateway does).
 */

import { bookCapabilities, type MeSigningClient, type TabBook } from "@tabai/chain";
import { ok, type Result } from "@tabai/shared";

import { tabError } from "../errors.js";
import {
  classifyDeliveryRejection,
  type DeliveryReceipt,
  type MeteredDelivery,
  type TabBookClient,
} from "../server/metering.js";
import { createBookVersionReader, type BookVersionReader } from "./book-version.js";
import { claimWireBytes } from "./claims.js";

export interface MeTabBookClientOptions {
  /** Signs as the service's operator. */
  readonly signing: MeSigningClient;
  readonly book: Pick<TabBook, "recordDeliveries" | "agent" | "tab" | "headroom"> & Partial<Pick<TabBook, "capabilities">>;
  /**
   * What the book takes at its version. Defaults to one over `book.capabilities`
   * (a book without it, a stand-in, is taken to take no bound claims).
   */
  readonly versions?: Pick<BookVersionReader, "capabilities">;
  /** Milliseconds since the epoch; injected in tests. */
  readonly now?: () => number;
}

/** The refusal for a bound claim on a book before 0.6.0: the Agent signs a plain claim instead. */
export const requestHashUnsupported = (version: string) =>
  tabError(
    "VALIDATION",
    "REQUEST_HASH_UNSUPPORTED",
    `this service records on tab-book ${version}, which takes no claims bound to a request: sign the claim without Tab-Claim-Request-Hash`,
    { details: { disposition: "refuse-request", bookVersion: version } },
  );

/**
 * The refusal for a bound claim while the book's version cannot be read: a
 * book before 0.6.0 would fail the whole message on it, so it is not sent on
 * a guess. Retryable, and a plain claim goes through meanwhile.
 */
export const bookVersionUnreadable = (why: string) =>
  tabError(
    "UNAVAILABLE",
    "BOOK_VERSION_UNREADABLE",
    `this service could not read its tab-book's version just now, so it cannot record a claim bound to a request: call again, or sign the claim without Tab-Claim-Request-Hash (${why})`,
    { retryable: true, details: { disposition: "refuse-request" } },
  );

/** The person (DID) behind an agent, or a typed refusal. */
async function didOf(book: MeTabBookClientOptions["book"], agent: string): Promise<Result<string>> {
  const found = await book.agent(agent);
  if (!found.ok) return found;
  if (found.value === null) return { ok: false, error: classifyDeliveryRejection({ rejection: { name: "agent_unknown" } }) };
  return ok(found.value.did);
}

export function createMeTabBookClient(options: MeTabBookClientOptions): TabBookClient {
  const { book, signing } = options;
  const now = options.now ?? Date.now;
  const versions =
    options.versions ??
    (typeof book.capabilities === "function"
      ? createBookVersionReader({ read: () => (book.capabilities as () => ReturnType<TabBook["capabilities"]>).call(book), now })
      : { capabilities: async () => ok(bookCapabilities("0.0.0")) });

  const openAmountOf = async (delivery: MeteredDelivery): Promise<Result<bigint>> => {
    const did = await didOf(book, delivery.agent);
    if (!did.ok) return did;
    const tab = await book.tab(did.value, delivery.serviceId, delivery.asset.denom);
    if (!tab.ok) return tab;
    return ok(tab.value === null ? 0n : BigInt(tab.value.open));
  };

  const recordDelivery = async (delivery: MeteredDelivery): Promise<Result<DeliveryReceipt>> => {
    const wire = claimWireBytes(delivery.claim);
    if (!wire.ok) return { ok: false, error: classifyDeliveryRejection({ rejection: { name: "signature_invalid" } }) };
    if (wire.value.requestHash !== undefined) {
      const caps = await versions.capabilities();
      if (!caps.ok) return { ok: false, error: bookVersionUnreadable(caps.error.message) };
      if (!caps.value.requestHashes) return { ok: false, error: requestHashUnsupported(caps.value.version) };
    }
    const outcome = await book.recordDeliveries(signing, [
      {
        agent: delivery.agent,
        serviceId: delivery.serviceId,
        denom: delivery.asset.denom,
        tool: delivery.tool,
        units: delivery.units,
        expectedUnitPrice: delivery.expectedUnitPrice,
        issuedAt: delivery.claim.issuedAt,
        nonce: delivery.claim.nonce,
        signature: wire.value.signature,
        ...(wire.value.delegatePubkey === undefined ? {} : { delegatePubkey: wire.value.delegatePubkey }),
        ...(wire.value.requestHash === undefined ? {} : { requestHash: wire.value.requestHash }),
      },
    ]);
    if (!outcome.ok) {
      return {
        ok: false,
        error: tabError(outcome.error.category, outcome.error.code, `recording the delivery failed: ${outcome.error.message}`, {
          retryable: outcome.error.retryable,
          details: { ...outcome.error.details, disposition: "deliver-anyway" },
          cause: { code: outcome.error.code, message: outcome.error.message },
        }),
      };
    }

    const rejected = outcome.value.rejected[0];
    if (rejected !== undefined) {
      const values: Record<string, unknown> = { code: rejected.code };
      if (rejected.reason === "limit_exceeded") {
        values["requested"] = BigInt(delivery.units) * delivery.expectedUnitPrice;
        const did = await didOf(book, delivery.agent);
        const headroom = did.ok ? await book.headroom(did.value, delivery.asset.denom) : did;
        if (headroom.ok) values["headroom"] = BigInt(headroom.value.headroom);
      }
      return { ok: false, error: classifyDeliveryRejection({ rejection: { name: rejected.reason, values } }) };
    }

    const recorded = outcome.value.recorded[0];
    if (recorded === undefined) {
      return {
        ok: false,
        error: tabError("CHAIN", "DELIVERY_OUTCOME_MISSING", "the transaction landed but the book reported neither a recorded nor a rejected delivery", {
          details: { disposition: "deliver-anyway", txHash: outcome.value.tx.hash },
        }),
      };
    }
    // The receipt's figures are read back from the book; none is invented. If the
    // reads fail, the delivery is still recorded, and the Service is told so with
    // the transaction hash, without a charge block.
    const tab = await book.tab(recorded.did, recorded.serviceId, recorded.denom);
    const headroom = await book.headroom(recorded.did, recorded.denom);
    if (!tab.ok || tab.value === null || !headroom.ok) {
      return {
        ok: false,
        error: tabError("UPSTREAM", "DELIVERY_RECORDED_FIGURES_UNREAD", "the delivery was recorded, but the tab and headroom after it could not be read back", {
          retryable: false,
          details: { disposition: "deliver-anyway", txHash: outcome.value.tx.hash, charged: recorded.amount.toString(10), seq: recorded.seq.toString(10) },
        }),
      };
    }
    return ok({
      charged: recorded.amount,
      openAfter: BigInt(tab.value.open),
      headroomAfter: BigInt(headroom.value.headroom),
      txHash: outcome.value.tx.hash,
      recordedAt: now(),
    });
  };

  return { recordDelivery, openAmountOf };
}
