/**
 * What a customer approved, read from the chain, and the two things a customer
 * key does there itself: it authorises the service once it was approved, and it
 * ends that when the website ends the connection.
 *
 * An authorisation says by its last second whether the website ended it
 * (`endedByWebsite`), so nothing about it needs a database on this side.
 */

import {
  CHAIN_ERROR,
  CONNECT_ENDING_SECS,
  endedByWebsite,
  grantFeeAllowance,
  isNotFound,
  queryFeeAllowance,
  readMeId,
  tierOf,
  type MeKey,
  type MeSigningClient,
  type TabBookContractTypes as Book,
  type TabRegistryContractTypes as Registry,
} from "@tabai/chain";
import { ok, type Result } from "@tabai/shared";

import { fail } from "../errors.js";
import type { Logger } from "../logger.js";
import { serviceAllowed } from "../mcp/authorise.js";
import { findAuthorisation } from "../me/authorisation.js";
import { inTurn } from "../me/in-turn.js";
import type { OpenedMeService } from "../me/open-service.js";
import type { CustomerKey, CustomerKeys } from "./keys.js";
import { reason, type ConnectReason } from "./reasons.js";

/** What the operator lets a customer key spend on fees, and for how long. */
const FEE_ALLOWANCE = 40_000n;
const FEE_ALLOWANCE_SECS = 600;
/** An allowance with at least this left, for at least this long, pays for the next transaction as it is. */
const FEE_ENOUGH = 20_000n;
const FEE_MARGIN_SECS = 60;
/** A transaction that follows another by a block can reach a node that has not seen the first. */
const TRIES = 4;
const RETRY_MS = 3_000;

export interface ApprovalsContext {
  readonly opened: OpenedMeService;
  readonly keys: CustomerKeys;
  /** Signs as the operator. */
  readonly signing: MeSigningClient;
  /** Signs as a customer key, whose fees `feeGranter` pays. */
  readonly signingFor: (key: MeKey, feeGranter: string) => MeSigningClient;
  /** Unix seconds. */
  readonly seconds: () => number;
  readonly wait: (ms: number) => Promise<void>;
  readonly logger: Logger;
}

/** A key of a customer that somebody approved. */
export interface Approval {
  readonly key: CustomerKey;
  readonly info: Book.AgentInfo;
}

/** The newest approval of a connection, and the key the next one would use. */
export interface Newest {
  readonly approval: Approval | undefined;
  readonly nextGeneration: number;
}

/** Where an approval stands. */
export interface Standing {
  readonly approval: Approval;
  readonly denom: string;
  readonly cap: bigint;
  readonly spent: bigint;
  /** The last nonce the book took from this key, 0 if none. */
  readonly nonce: bigint;
  /** `over`: only a new approval goes on. `held`: the customer can put it right. `on`: it may be charged. */
  readonly phase: "on" | "held" | "over";
  readonly reason: ConnectReason | null;
  /** Whether the key has yet to authorise the service, or to raise it to what the customer changed. */
  readonly behind: "nothing" | "raise" | "everything";
  /**
   * What the key has to authorise for the service to reach all that is left of
   * the cap. A refund lowers what the key has spent and never what its
   * authorisation counts, so after one this is more than the cap, which goes on
   * holding the total.
   */
  readonly toAuthorise: bigint;
}

/** What {@link createApprovals} reads of a person at one moment. */
export interface Circumstances {
  readonly did: string;
  readonly denom: string;
  readonly owner: Result<Book.OwnerResponse>;
  readonly id: Awaited<ReturnType<typeof readMeId>>;
  readonly room: Result<Book.HeadroomResponse>;
  readonly listed: Result<Registry.ServiceResponse>;
}

const lastEven = (n: number): number => n - (n % 2);

export function createApprovals({ opened, keys, signing, signingFor, seconds, wait, logger }: ApprovalsContext) {
  const { book, chain, contracts, service, operator } = opened;
  const serviceId = service.service_id;

  // ---- which key

  /** The newest generation seen on chain, by customer and connection. A later one can only be added, never taken away. */
  const seen = new Map<string, number>();
  const remember = (id: string, generation: number): void => {
    if (seen.size >= 10_000) seen.clear();
    seen.set(id, generation);
  };

  const read = async (customer: string, connection: string, generation: number): Promise<Result<Approval | undefined>> => {
    const key = keys.keyOf({ customer, connection, generation });
    const info = await book.agent(key.key.address);
    if (!info.ok) return info;
    return ok(info.value === null ? undefined : { key, info: info.value });
  };

  /**
   * The newest approval. Generations follow one another without a gap, because a
   * request is only ever made for the one after the newest: so it looks ahead in
   * growing steps from the last one seen, and halves the way back.
   */
  const newest = (customer: string, connection: string): Promise<Result<Newest>> => {
    const id = JSON.stringify([customer, connection]);
    // A page asks several things at once that all begin here: those share the read, and nothing that is asked later does.
    if (asking.size === 0) queueMicrotask(() => asking.clear());
    const asked = asking.get(id) ?? newestNow(id, customer, connection);
    asking.set(id, asked);
    return asked;
  };
  const asking = new Map<string, Promise<Result<Newest>>>();

  const newestNow = async (id: string, customer: string, connection: string): Promise<Result<Newest>> => {
    let low = seen.get(id) ?? 0;
    let found: Approval | undefined;
    let missing: number | undefined;
    if (low === 0) {
      // Most customers have approved once or never, and one step tells.
      const [first, second] = await Promise.all([read(customer, connection, 1), read(customer, connection, 2)]);
      if (!first.ok) return first;
      if (!second.ok) return second;
      if (second.value !== undefined) [low, found] = [2, second.value];
      else if (first.value !== undefined) [low, found, missing] = [1, first.value, 2];
      else missing = 1;
    } else {
      const [known, next] = await Promise.all([read(customer, connection, low), read(customer, connection, low + 1)]);
      if (!known.ok) return known;
      if (!next.ok) return next;
      // A node that is behind may not have the one seen last yet.
      if (known.value === undefined) return fail("UNAVAILABLE", "NODE_BEHIND", "the node is behind what was read before: ask again in a moment", { retryable: true });
      found = next.value ?? known.value;
      if (next.value === undefined) missing = low + 1;
      else low += 1;
    }
    for (let step = 1; missing === undefined || missing - low > 1; ) {
      const at: number = missing === undefined ? low + step : Math.floor((low + missing) / 2);
      const next = await read(customer, connection, at);
      if (!next.ok) return next;
      if (next.value === undefined) missing = at;
      else {
        [low, found] = [at, next.value];
        step *= 2;
      }
    }
    if (low > 0) remember(id, low);
    return ok({ approval: found, nextGeneration: low + 1 });
  };

  /** The people who approved this connection before `generation`: for as long as a key exists, its person stays the same. */
  const people = new Map<string, string>();
  const peopleBefore = async (customer: string, connection: string, generation: number): Promise<Result<ReadonlySet<string>>> => {
    const all = await Promise.all(
      Array.from({ length: generation - 1 }, async (_, index): Promise<Result<string | undefined>> => {
        const id = JSON.stringify([customer, connection, index + 1]);
        const known = people.get(id);
        if (known !== undefined) return ok(known);
        const approval = await read(customer, connection, index + 1);
        if (!approval.ok) return approval;
        if (people.size >= 10_000) people.clear();
        if (approval.value !== undefined) people.set(id, approval.value.info.did);
        return ok(approval.value?.info.did);
      }),
    );
    const dids = new Set<string>();
    for (const did of all) {
      if (!did.ok) return did;
      if (did.value !== undefined) dids.add(did.value);
    }
    return ok(dids);
  };

  // ---- where it stands

  /** The keys this website ended. Another approval has another key, so nothing goes on with one of these. */
  const endedKeys = new Set<string>();
  const hasEnded = (address: string): void => {
    if (endedKeys.size >= 10_000) endedKeys.clear();
    endedKeys.add(address);
  };

  const standingOf = async (approval: Approval, denom: string): Promise<Result<Standing>> => {
    const { info } = approval;
    const readAuth = () => findAuthorisation(chain, book.address, info.address, serviceId, denom);
    const [first, nonce] = await Promise.all([readAuth(), book.nonce(info.address, serviceId)]);
    if (!first.ok) return first;
    if (!nonce.ok) return nonce;
    // A key that was charged had an authorisation. When one read of the two came from a node a block behind, the next has it.
    const auth = first.value === undefined && nonce.value > 0n ? await readAuth() : first;
    if (!auth.ok) return auth;
    const entry = info.caps.find((cap) => cap.denom === denom);
    const cap = BigInt(entry?.max_spend ?? 0);
    const spent = BigInt(entry?.spent ?? 0);
    const now = seconds();
    const counted = BigInt(auth.value?.spent ?? 0);
    const left = cap > spent ? cap - spent : 0n;
    const base = { approval, denom, cap, spent, nonce: nonce.value, behind: "nothing", toAuthorise: counted + left } as const;
    const over = (code: Parameters<typeof reason>[0]): Result<Standing> => ok({ ...base, phase: "over", reason: reason(code) });

    if (info.revoked) return over("STOPPED");
    if (info.expiry <= now) return over("RAN_OUT");
    // For good, so a node that has not seen it yet does not undo it.
    if (endedKeys.has(info.address)) return over("ENDED_HERE");
    // With none and a nonce, the authorisation was taken back: a key that was charged had one.
    if (auth.value !== undefined && endedByWebsite(auth.value.expiry, now)) {
      hasEnded(info.address);
      return over("ENDED_HERE");
    }
    if (auth.value === undefined && nonce.value > 0n) return over("ENDED_HERE");
    if (spent >= cap) return over("CAP_USED");
    if (!serviceAllowed(info, serviceId)) return ok({ ...base, phase: "held", reason: reason("TAKEN_OFF") });
    const behind =
      auth.value === undefined || auth.value.expiry <= now || BigInt(auth.value.max) <= counted
        ? "everything"
        : BigInt(auth.value.max) < base.toAuthorise || auth.value.expiry < lastEven(info.expiry)
          ? "raise"
          : "nothing";
    return ok({ ...base, phase: "on", reason: null, behind });
  };

  /**
   * What a person could be charged more once their limit is worked out afresh. The
   * book goes by the limit it last worked out, and raises that only when somebody
   * asks it to: after a first, smaller service it can be far below what counts now.
   */
  const freshRoom = async (did: string, denom: string): Promise<Result<bigint>> => {
    const [limit, room] = await Promise.all([chain.smartQuery<Book.CreditLimitResponse>(book.address, { credit_limit: { did, denom } }), book.headroom(did, denom)]);
    if (!limit.ok) return limit;
    if (!room.ok) return room;
    const [left, fresh] = [BigInt(room.value.headroom), BigInt(limit.value.effective) - BigInt(room.value.open)];
    return ok(fresh > left ? fresh : left);
  };

  /** Has the book work a person's limit out again when that is all a charge of `amount` lacks. Whether it is worth trying again. */
  const raiseLimit = async (did: string, denom: string, amount: bigint): Promise<Result<boolean>> => {
    const [left, fresh] = await Promise.all([book.headroom(did, denom), freshRoom(did, denom)]);
    if (!left.ok) return left;
    if (!fresh.ok) return fresh;
    if (fresh.value < amount) return ok(false);
    // Raised by somebody else in the meantime.
    if (BigInt(left.value.headroom) >= amount) return ok(true);
    const sent = await inTurn(signing, () => signing.executeContract(book.address, { refresh_limit: { did, denom } } satisfies Book.ExecuteMsg));
    return sent.ok ? ok(true) : sent;
  };

  /** What decides whether this person can be charged now, but for the amount: it can be read before that is known. */
  const circumstances = async (did: string, denom: string) => {
    const owned = chain.smartQuery<Book.OwnerResponse>(book.address, { owner: { did } });
    const [owner, id, room, listed] = await Promise.all([
      owned,
      owned.then((found) => (found.ok ? readMeId(chain.config, found.value.owner.main) : found)),
      book.headroom(did, denom),
      chain.smartQuery<Registry.ServiceResponse>(contracts.registry, { service: { service_id: serviceId } }),
    ]);
    return { did, denom, owner, id, room, listed };
  };

  /** Why the book would refuse this person now, whichever service asked; `amount` is what would be charged. */
  const hindrance = async (did: string, denom: string, amount: bigint): Promise<Result<ConnectReason | null>> => hindranceIn(await circumstances(did, denom), amount);

  const hindranceIn = async ({ did, denom, owner, id, room, listed }: Circumstances, amount: bigint): Promise<Result<ConnectReason | null>> => {
    if (!owner.ok) return owner;
    if (owner.value.owner.frozen) return ok(reason("FROZEN"));
    if (!id.ok) return ok(reason("ME_ID_UNREADABLE"));
    const tier = id.value.found ? tierOf(id.value.id) : 0;
    if (tier === 0) return ok(reason("ME_ID_INACTIVE"));
    if (!listed.ok) {
      if (!isNotFound(listed.error)) return listed;
      return ok(reason("SERVICE_PAUSED"));
    }
    if (listed.value.service.paused) return ok(reason("SERVICE_PAUSED"));
    if (!room.ok) return room;
    if (room.value.delinquent) return ok(reason("OVERDUE"));
    if (tier === 1) return ok(reason("ME_ID_LEVEL"));
    if (BigInt(room.value.headroom) >= amount) return ok(null);
    const fresh = await freshRoom(did, denom);
    if (!fresh.ok) return fresh;
    return ok(fresh.value >= amount ? null : reason(BigInt(room.value.open) > 0n ? "CREDIT_USED" : "CREDIT_TOO_SMALL"));
  };

  // ---- what a customer key sends

  /** Lets the operator pay the key's next fees, unless what it was given before still does. */
  const sponsor = async (address: string): Promise<Result<void>> => {
    const { feeDenom } = chain.config.network;
    let last: Result<unknown> = ok(undefined);
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const now = seconds();
      const standing = await queryFeeAllowance(chain, operator.address, address);
      if (!standing.ok) return standing;
      const left = standing.value?.spendLimit.find((coin) => coin.denom === feeDenom)?.amount ?? 0n;
      const until = standing.value?.expiration?.getTime() ?? 0;
      if (left >= FEE_ENOUGH && until > (now + FEE_MARGIN_SECS) * 1000) return ok(undefined);
      last = await inTurn(signing, () =>
        grantFeeAllowance(signing, address, { spendLimit: FEE_ALLOWANCE, denom: feeDenom, expiration: new Date((now + FEE_ALLOWANCE_SECS) * 1000) }, { replace: standing.value !== null }),
      );
      if (last.ok) return ok(undefined);
      // Another server may have given it in the meantime: the next look says so.
    }
    return last as Result<never>;
  };

  /** What each key is sending, one thing after another: whatever is decided by where an approval stands is read and sent in one turn. */
  const turns = new Map<string, Promise<unknown>>();
  const inKeysTurn = <T>(address: string, work: () => Promise<T>): Promise<T> => {
    const doing = (turns.get(address) ?? Promise.resolve()).then(work, work);
    turns.set(address, doing);
    const leave = (): void => void (turns.get(address) === doing && turns.delete(address));
    doing.then(leave, leave);
    return doing;
  };

  /** Sends one message of a customer key. `wanted` is asked before it is sent again: something else of the key may have landed in between. */
  const sendAs = async (key: MeKey, msg: Book.ExecuteMsg, wanted?: () => Promise<Result<boolean>>): Promise<Result<void>> => {
    const paid = await sponsor(key.address);
    if (!paid.ok) return paid;
    const own = signingFor(key, operator.address);
    for (let attempt = 1; ; attempt += 1) {
      const sent = await inTurn(own, () => own.executeContract(book.address, msg));
      if (sent.ok) return ok(undefined);
      const early = [CHAIN_ERROR.accountNotFound, CHAIN_ERROR.feeGrantUnavailable, CHAIN_ERROR.sequenceMismatch].some((code) => code === sent.error.code);
      if (!early || attempt === TRIES) return sent;
      await wait(RETRY_MS);
      const still = await wanted?.();
      if (still?.ok === false) return still;
      if (still?.value === false) return ok(undefined);
    }
  };

  const authorise = (key: MeKey, denom: string, max: bigint, expiry: number, wanted?: () => Promise<Result<boolean>>): Promise<Result<void>> =>
    sendAs(key, { authorise: { service_id: serviceId, denom, max: max.toString(10), expiry } }, wanted);

  /** Where an approval stands on chain now. */
  const standingNow = async ({ key: { customer, connection, generation } }: Approval, denom: string): Promise<Result<Standing | undefined>> => {
    const approval = await read(customer, connection, generation);
    if (!approval.ok) return approval;
    return approval.value === undefined ? ok(undefined) : standingOf(approval.value, denom);
  };
  const isBehind = (standing: Standing | undefined): standing is Standing => standing?.phase === "on" && standing.behind !== "nothing";

  const finishing = new Map<string, Promise<Result<void>>>();

  /**
   * Has the key authorise the service up to what was approved. Asked twice at
   * once, it is done once. Where the approval stands is read again when its turn
   * comes, so what was looked at before an end never undoes it.
   */
  const finish = ({ approval, denom }: Standing): Promise<Result<void>> => {
    const { address } = approval.key.key;
    const before = finishing.get(address);
    if (before !== undefined) return before;
    const doing = inKeysTurn(address, async (): Promise<Result<void>> => {
      const now = await standingNow(approval, denom);
      if (!now.ok) return now;
      if (!isBehind(now.value)) return ok(undefined);
      const wanted = async (): Promise<Result<boolean>> => {
        const again = await standingNow(approval, denom);
        return again.ok ? ok(isBehind(again.value)) : again;
      };
      const done = await authorise(approval.key.key, denom, now.value.toAuthorise, lastEven(now.value.approval.info.expiry), wanted);
      if (!done.ok) {
        logger.warn("an approval could not be finished yet: its key could not authorise the service", { key: address, code: done.error.code, message: done.error.message });
        return done;
      }
      if (approval.key.generation > 1) await endEarlier(approval, denom);
      return done;
    }).finally(() => finishing.delete(address));
    finishing.set(address, doing);
    return doing;
  };

  /** The approval before this one is of no more use, so it does not stay open on the customer's list. */
  const endEarlier = async ({ key: { customer, connection, generation } }: Approval, denom: string): Promise<void> => {
    const earlier = await read(customer, connection, generation - 1);
    const standing = earlier.ok && earlier.value !== undefined ? await standingOf(earlier.value, denom) : undefined;
    if (standing?.ok !== true || standing.value.phase === "over") return;
    const ended = await end(standing.value);
    if (!ended.ok) logger.warn("an approval that a newer one replaced could not be ended; the customer can stop it in Tab", { key: standing.value.approval.key.key.address, code: ended.error.code });
  };

  /** Ends an approval for good from this side. */
  const end = ({ approval, denom, spent, nonce }: Standing): Promise<Result<void>> => {
    const { key } = approval.key;
    return inKeysTurn(key.address, async (): Promise<Result<void>> => {
      const until = seconds() + CONNECT_ENDING_SECS;
      const marked = await authorise(key, denom, spent > 0n ? spent : 1n, until % 2 === 1 ? until : until + 1);
      if (marked.ok) hasEnded(key.address);
      if (marked.ok || marked.error.code !== CHAIN_ERROR.contractError) return marked;
      // The book authorises nothing while the person is frozen or the service paused, but always lets a key take back what it authorised.
      const refusal = String(marked.error.details?.["contractMessage"] ?? marked.error.message);
      if (nonce > 0n) {
        const taken = await sendAs(key, { revoke_authorisation: { service_id: serviceId, denom } });
        if (taken.ok) hasEnded(key.address);
        return taken;
      }
      // Nothing was charged yet, so a key without an authorisation would look like one that has yet to make it.
      return fail("CONFLICT", "CANNOT_END_YET", `nothing can be charged now, and this can be ended from here once that changes (${refusal}); the customer can stop it in Tab at any time`, { retryable: true });
    });
  };

  return { newest, read, peopleBefore, standingOf, circumstances, hindrance, hindranceIn, raiseLimit, finish, end };
}

export type Approvals = ReturnType<typeof createApprovals>;
