/**
 * What the book refused, remembered for a while.
 *
 * The gateway reads an agent's liveness, the owner's freeze, the
 * authorisation, the cap and the headroom live before every call, so most
 * refusals never reach the book. A few checks only the book can make: the
 * owner's ME ID is read live inside `record_deliveries`, and a revocation or
 * delinquency can land between a call and its flush. When the book refuses an
 * item for such a reason, the agent or the person is refused at the door for a
 * short while, so the service carries at most one flush of unrecorded work.
 */

/**
 * Reject codes that say the agent itself can no longer be charged: unknown,
 * revoked or expired (1 to 3), and a claim the book found badly signed (15),
 * because a claim that verified here and not there was built to be refused
 * after the work was delivered.
 */
const AGENT_CODES = new Set([1, 2, 3, 15]);
/** Reject codes that say the person can no longer be charged on credit. */
const PERSON_CODES = new Set([4, 5, 6, 7]);

export interface DenyList {
  /** Records a refusal by reject code; returns what was denied, if anything. */
  noteRejection(code: number, reason: string, agent: string, did: string): "agent" | "person" | undefined;
  /** The reason a call by this agent for this person is refused now, if any. */
  check(agent: string, did: string | undefined): string | undefined;
  size(): number;
}

export function createDenyList(ttlMs = 120_000, now: () => number = Date.now): DenyList {
  const entries = new Map<string, { readonly reason: string; readonly until: number }>();
  const live = (key: string): string | undefined => {
    const entry = entries.get(key);
    if (entry === undefined) return undefined;
    if (entry.until <= now()) {
      entries.delete(key);
      return undefined;
    }
    return entry.reason;
  };
  return {
    noteRejection(code, reason, agent, did) {
      if (AGENT_CODES.has(code)) {
        entries.set(`agent ${agent}`, { reason, until: now() + ttlMs });
        return "agent";
      }
      if (PERSON_CODES.has(code)) {
        entries.set(`person ${did}`, { reason, until: now() + ttlMs });
        return "person";
      }
      return undefined;
    },
    check: (agent, did) => live(`agent ${agent}`) ?? (did === undefined ? undefined : live(`person ${did}`)),
    size: () => entries.size,
  };
}
