/**
 * The identity card: what the live `Did` read says about an address, in the
 * words a person reads, and what Tab will and will not do for them.
 *
 * - No ME ID (the chain's code 111): refused. A sub-account (the EVM-style
 *   address bound to an older ME ID) gets the same answer from the chain, and
 *   the chain offers no lookup from a sub-account to its ME ID, so the card
 *   says it may be one rather than claiming it is.
 * - Inactive, or KYC level 0: refused for anything new; settling still works.
 * - KYC level 1: verified human, prepaid calls and payouts only, no credit.
 * - KYC level 2 to 5: verified human with credit.
 */

import type { MeIdLookup } from "@tabai/chain";

import { regionName } from "./sheet/model";

export type IdentityKind = "credit" | "verified" | "inactive" | "none";

export interface IdentityCard {
  readonly kind: IdentityKind;
  readonly tier: 0 | 1 | 2;
  readonly tone: "settled" | "pending" | "danger";
  readonly headline: string;
  readonly detail: string;
  readonly did: string | undefined;
  readonly kycLevel: number | undefined;
  readonly region: string | undefined;
  /** Whether this address may register as an owner, add agents and take roles. */
  readonly canRegister: boolean;
}

export function identityCard(lookup: MeIdLookup): IdentityCard {
  if (!lookup.found) {
    return {
      kind: "none",
      tier: 0,
      tone: "danger",
      headline: "This address has no ME ID; use your main ME Pass address.",
      detail:
        "Tab reads ME ID on chain, and the chain has no ME ID for this address. If it is the EVM-style address that newer wallets show for an older ME ID, the chain answers the same way: sign with the main address your ME Pass shows. Settling a tab and getting refunds still work from any address.",
      did: undefined,
      kycLevel: undefined,
      region: undefined,
      canRegister: false,
    };
  }
  const id = lookup.id;
  const region = regionName(id.regionId);
  if (!id.active || id.kycLevel === 0) {
    return {
      kind: "inactive",
      tier: 0,
      tone: "danger",
      headline: id.active ? `ME ID ${id.did} has no verification yet.` : `ME ID ${id.did} is not active.`,
      detail: `New charges, agents and approvals are refused ${id.active ? "until it is verified" : "while it is inactive"}. Open tabs stay payable: settle still works.`,
      did: id.did,
      kycLevel: id.kycLevel,
      region,
      canRegister: false,
    };
  }
  if (id.kycLevel === 1) {
    return {
      kind: "verified",
      tier: 1,
      tone: "pending",
      headline: `Verified human, KYC level 1, region ${region}.`,
      detail: "Level 1 means prepaid calls and payouts only, with no credit. Advanced Verification in ME Pass unlocks credit.",
      did: id.did,
      kycLevel: 1,
      region,
      canRegister: true,
    };
  }
  return {
    kind: "credit",
    tier: 2,
    tone: "settled",
    headline: `Verified human, KYC level ${id.kycLevel}, region ${region}.`,
    detail: "Your agents can buy on credit. The limit starts at a baseline and grows only with on-time settlement.",
    did: id.did,
    kycLevel: id.kycLevel,
    region,
    canRegister: true,
  };
}
