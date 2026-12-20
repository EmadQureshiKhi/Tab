/**
 * Curation tiers, as the app presents them.
 *
 * There are two tiers and they gate credit **weight**, not recognition. A
 * Permissionless Service is registered, metered, and paid exactly like any
 * other; what its Settlements do not do is contribute weight to a person's
 * credit limit. Copy that implies a Permissionless Service is untrusted,
 * unpaid, or unlisted is wrong, so the wording below is the wording every view
 * uses.
 *
 * The app states the tier of every Service on every view that presents it.
 *
 * Colour is named as a `tone`, the vocabulary the badge primitive speaks, so
 * this table never writes a colour class. Both tier tokens are aliases -
 * `tier-curated` of the accent and `tier-permissionless` of the muted ink - so
 * the palette publishes no colour of its own for a tier, and the contrast gate
 * has already checked both against each surface and as a badge fill. The tier is
 * always spelled out in words as well, so it never rests on colour alone.
 */

export const SERVICE_TIERS = ["permissionless", "curated"] as const;

export type ServiceTier = (typeof SERVICE_TIERS)[number];

/** What a tier is being stated about. */
export type TierSubject = "Service";

/** The badge tone each tier resolves to. These are the primitive's own names. */
export type TierTone = "curated" | "permissionless";

export interface TierDescriptor {
  readonly tier: ServiceTier;
  /** The word in the badge: `Curated`. */
  readonly label: string;
  /** The full name, for prose and accessible names: `Curated Tier`. */
  readonly fullLabel: string;
  readonly token: string;
  /** The tone the badge primitive draws this tier in. */
  readonly tone: TierTone;
  /** Whether settlements with this tier carry credit limit weight. */
  readonly carriesCreditWeight: boolean;
  /** One sentence stating what the tier does and does not gate. */
  readonly meaning: string;
}

const DESCRIPTORS: Readonly<Record<ServiceTier, TierDescriptor>> = {
  curated: {
    tier: "curated",
    label: "Curated",
    fullLabel: "Curated Tier",
    token: "tier-curated",
    tone: "curated",
    carriesCreditWeight: true,
    meaning:
      "Settlements with this counterparty carry weight in credit limit computation, provided its Bond is escrowed in the settled denom.",
  },
  permissionless: {
    tier: "permissionless",
    label: "Permissionless",
    fullLabel: "Permissionless Tier",
    token: "tier-permissionless",
    tone: "permissionless",
    carriesCreditWeight: false,
    meaning:
      "Metering and settlement work normally and the Service is paid what each settlement owes it, less the protocol fee. The tier gates credit weight only: settlements here carry a credit limit weight of zero.",
  },
};

/** The descriptor for a tier. Total over {@link ServiceTier}, so it cannot fail. */
export function tierDescriptor(tier: ServiceTier): TierDescriptor {
  return DESCRIPTORS[tier];
}

/** Both descriptors, Permissionless first, as the registry contract assigns them. */
export const TIER_DESCRIPTORS: readonly TierDescriptor[] = SERVICE_TIERS.map(
  (tier) => DESCRIPTORS[tier],
);

/** Runtime narrowing for a value that arrived from a read API. */
export function isServiceTier(value: unknown): value is ServiceTier {
  return typeof value === "string" && (SERVICE_TIERS as readonly string[]).includes(value);
}

/** The accessible name for a tier badge: state the subject, the tier, then what it gates. */
export function tierAccessibleName(tier: ServiceTier, subject: TierSubject): string {
  const descriptor = DESCRIPTORS[tier];
  return `${subject} curation tier: ${descriptor.fullLabel}. ${descriptor.meaning}`;
}
