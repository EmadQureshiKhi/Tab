/**
 * Every shape `/v1` answers with, as zod schemas: the one source the OpenAPI
 * document, the SDK's types (`pnpm --filter @tabai/indexer codegen`) and the
 * tests are built from. The tests hold every route's real answer against its
 * schema with no field missing and none extra.
 *
 * Rules a change must keep, because strangers' code depends on them:
 * - a field is never removed, renamed or given another meaning; a new one may
 *   be added;
 * - an amount is a decimal string in the denom's base units, with the denom
 *   beside it or on the object that holds it;
 * - times are unix seconds, except an event's `timestamp`;
 * - what is not known is null, never absent.
 */

import { DENOM_PATTERN, SERVICE_ID_PATTERN } from "@tabai/shared";
import { z } from "zod";

import type { EventName } from "../decode.js";
import { bodyFields, PUBLIC_EVENTS, PUBLIC_TYPES, type BodyField, type PublicType } from "../events.js";
import { isPlainText } from "../paging.js";

// --------------------------------------------------------------- primitives

export const Address = z
  .string()
  .regex(/^me1[02-9ac-hj-np-z]{38,58}$/)
  .meta({ id: "Address", description: "An ME Network address, `me1...`: a person's, a service's, an agent's or a contract's." });
export const Did = z.string().min(1).max(256).refine(isPlainText, "holds a control character").meta({ id: "Did", description: "A person's ME ID number (DID), read on chain. One person has one, whatever wallet they use." });
export const ServiceId = z
  .string()
  .regex(SERVICE_ID_PATTERN)
  .meta({ id: "ServiceId", description: "A service's id in the registry, such as `tab.explain`." });
export const Denom = z.string().regex(DENOM_PATTERN).meta({ id: "Denom", description: "A coin's base unit on chain: `umec` (100000000 is 1 MEC) or `uusdt` on mainnet (1000000 is 1 USDT)." });
export const Amount = z
  .string()
  .regex(/^(0|[1-9][0-9]{0,38})$/)
  .meta({ id: "Amount", description: "A whole number of base units, as a decimal string, because it can be larger than a JSON number holds." });
export const Hex = z
  .string()
  .regex(/^([0-9a-f]{2})+$/)
  .meta({ id: "Hex", description: "Bytes as lower-case hex." });
export const TxHash = z
  .string()
  .regex(/^[0-9A-F]{64}$/)
  .meta({ id: "TxHash", description: "A transaction's hash, upper-case hex." });

const seconds = (what: string) => z.int().min(0).describe(`${what}, unix seconds.`);
const height = (what: string) => z.int().min(1).describe(what);
const count = (what: string) => z.int().min(0).describe(what);

export const Provenance = z
  .strictObject({
    height: height("The block."),
    txHash: TxHash,
    explorer: z.url().describe("The transaction in ME Network's explorer."),
  })
  .meta({ id: "Provenance", description: "Where a row comes from, so any answer can be checked against a node." });

export const Index = z
  .strictObject({
    chainId: z.string().describe("The chain this service reads: `me-chain` (mainnet) or `mechain_400-1` (testnet)."),
    height: z.int().min(0).nullable().describe("Everything up to this block is in the answer; null before the first block was read."),
    head: z.int().min(0).nullable().describe("The chain's newest block when the index last looked."),
    lagBlocks: z.int().min(0).nullable().describe("How many blocks the index is behind `head`."),
  })
  .meta({ id: "Index", description: "How far the index has read. Every answer carries it." });

export const ERROR_CATEGORIES = ["VALIDATION", "AUTHORISATION", "NOT_FOUND", "LIMIT", "CHAIN", "INTERNAL", "UPSTREAM", "CONFLICT", "UNAVAILABLE"] as const;

export const ErrorAnswer = z
  .strictObject({
    error: z.strictObject({
      category: z.enum(ERROR_CATEGORIES),
      code: z.string().regex(/^[A-Z][A-Z0-9_]*$/).describe("A stable name to branch on, such as `OWNER_NOT_FOUND`."),
      message: z.string().describe("What went wrong, for a person."),
      retryable: z.boolean().describe("Whether the same request may succeed later."),
      details: z.record(z.string(), z.unknown()).optional().describe("Such as the `field` a validation error is about."),
    }),
  })
  .meta({ id: "Error", description: "Every failure of `/v1`, whatever its status." });

// ------------------------------------------------------------------ service

export const Tier = z.enum(["permissionless", "curated"]);

export const Service = z
  .strictObject({
    serviceId: ServiceId,
    owner: Address,
    ownerDid: Did,
    operator: Address.describe("The key that records deliveries."),
    tier: Tier,
    paused: z.boolean().describe("Curation stopped it from billing."),
    denoms: z.array(Denom).describe("What it bills in."),
    collections: z.array(z.strictObject({ denom: Denom, address: Address })).describe("Where its settlements are paid, per denom."),
    settlementWindowSecs: z.int().min(0).describe("How long after a delivery the tab must be settled."),
    disputeWindowSecs: z.int().min(0).describe("How long after a delivery it can be disputed."),
    prices: z.array(z.strictObject({ tool: z.string(), denom: Denom, unitPrice: Amount, setHeight: z.int().min(0) })),
    bonds: z
      .array(
        z.strictObject({
          denom: Denom,
          free: Amount.describe("What stands behind the service now."),
          pending: Amount.describe("Under notice, not yet withdrawn."),
          noticeEnds: z.int().nullable().describe("When the pending part can be withdrawn, unix seconds."),
          deposited: Amount.describe("Everything ever put in."),
          withdrawn: Amount,
          taken: Amount,
          updatedHeight: z.int().min(0),
        }),
      )
      .describe("Its Bond in each denom."),
    disputes: z
      .strictObject({ open: count("Not closed yet."), refunded: count("Closed for the owner."), upheld: count("Closed for the service."), split: count("Closed half and half, because curation never ruled.") })
      .describe("How the disputes on its deliveries stand."),
    registeredAt: seconds("When it was registered"),
    updatedHeight: z.int().min(0),
    provenance: Provenance,
  })
  .meta({ id: "Service", description: "A service that bills through Tab." });

export const QueuedChange = z
  .strictObject({
    changeId: z.int().min(0),
    kind: z.string().describe("Such as `set_prices`."),
    proposer: Address,
    eta: seconds("The earliest it can apply"),
    expiresAt: z.int().nullable().describe("The latest it can apply, unix seconds."),
    body: z.unknown().describe("The change as the registry holds it, or null when it could not be read."),
    queuedAt: seconds("When it was queued"),
    queuedHeight: z.int().min(0),
  })
  .meta({ id: "QueuedChange", description: "A change waiting behind the registry's timelock." });

export const ServiceDetail = Service.extend({ queuedChanges: z.array(QueuedChange) }).meta({ id: "ServiceDetail", description: "A service with the changes queued for it." });

// ------------------------------------------------------------------- people

export const Owner = z
  .strictObject({
    did: Did,
    address: Address.describe("Their main address, the one that pays and manages agents."),
    guardian: Address.nullable().describe("Who else may freeze their agents."),
    frozen: z.boolean().describe("Every agent is stopped."),
    frozenBy: Address.nullable(),
    delinquent: z.boolean().describe("A tab is overdue, so every agent is blocked until it is settled."),
    delinquentTabs: count("How many tabs are overdue."),
    activeAgents: count("Agents not revoked."),
    registeredAt: seconds("When they registered"),
    registeredHeight: z.int().min(0),
  })
  .meta({ id: "Owner", description: "A person registered with Tab." });

const agentFields = {
  address: Address,
  did: Did.describe("The person it acts for."),
  label: z.string().nullable(),
  services: z.array(z.string()).nullable().describe("The services it may use, or null for any."),
  caps: z.array(z.strictObject({ denom: Denom, maxSpend: Amount, spent: Amount })).describe("The most it may spend per denom, and what it has."),
  expiry: seconds("When it stops working"),
  revoked: z.boolean(),
  addedAt: seconds("When it was added"),
  updatedHeight: z.int().min(0),
};
export const Agent = z.strictObject(agentFields).meta({ id: "Agent", description: "A key that may spend on a person's tab, within its caps." });

export const AgentDetail = z
  .strictObject({
    ...agentFields,
    authorisations: z
      .array(z.strictObject({ serviceId: ServiceId, denom: Denom, max: Amount, spent: Amount, expiry: seconds("When it ends"), active: z.boolean(), updatedHeight: z.int().min(0) }))
      .describe("Which services may bill it, and up to how much."),
    delegates: z
      .array(z.strictObject({ publicKey: Hex.describe("A compressed secp256k1 key."), expiry: seconds("When it ends"), active: z.boolean(), updatedHeight: z.int().min(0) }))
      .describe("Keys that may sign metering claims for it."),
  })
  .meta({ id: "AgentDetail", description: "An agent with its authorisations and delegates." });

export const Tab = z
  .strictObject({
    did: Did,
    serviceId: ServiceId,
    denom: Denom,
    openAmount: Amount.describe("What is owed now."),
    prepaid: Amount.describe("Credit left from before tab-book 0.6.0."),
    covered: Amount.describe("What the cover pool paid the service and has not had back."),
    lastSeq: count("The newest delivery's number."),
    settledSeq: count("Every delivery up to this number is settled."),
    financedSeq: count("Every delivery up to this number was financed by the vault."),
    cumTotal: Amount.describe("Everything ever delivered on this tab."),
    delinquent: z.strictObject({ seq: z.int().min(0) }).nullable().describe("Set while the tab is overdue: the delivery it was marked on."),
    firstDeliveryAt: z.int().nullable().describe("Unix seconds."),
    updatedHeight: z.int().min(0),
  })
  .meta({ id: "Tab", description: "What one person owes one service in one denom." });

export const DeliveryState = z.enum(["open", "disputed", "contested", "escalated", "refunded", "upheld", "split"]);

export const Delivery = z
  .strictObject({
    did: Did,
    serviceId: ServiceId,
    denom: Denom,
    seq: z.int().min(1).describe("Its number on the tab, from 1."),
    agent: Address,
    tool: z.string(),
    units: count("How many units were billed."),
    unitPrice: Amount,
    amount: Amount,
    fromPrepaid: Amount.describe("The part paid from prepaid credit."),
    nonce: count("The claim's nonce."),
    claimHash: Hex.describe("SHA-256 of the claim the agent signed."),
    requestHash: Hex.nullable().describe("The hash of the request the claim was signed for, 32 bytes as hex, or null when the claim named none."),
    at: seconds("When it was recorded"),
    settleBy: z.int().nullable().describe("When it becomes overdue, unix seconds."),
    disputeBy: z.int().nullable().describe("When it can no longer be disputed, unix seconds."),
    cumTotal: Amount.describe("The tab's running total after it."),
    cumPrepaid: Amount.describe("The tab's running prepaid total after it."),
    state: DeliveryState.describe("`open` unless it was disputed."),
    settled: z.boolean(),
    provenance: Provenance,
  })
  .meta({ id: "Delivery", description: "One call a service recorded on a tab." });

export const Settlement = z
  .strictObject({
    did: Did,
    serviceId: ServiceId,
    denom: Denom,
    fromSeq: count("The first delivery it paid."),
    throughSeq: count("The last delivery it paid."),
    amount: Amount.describe("What was paid."),
    toService: Amount,
    fee: Amount.describe("Tab's fee, out of `amount`."),
    toVault: Amount,
    toPrepaid: Amount,
    onTime: z.boolean(),
    payer: Address.describe("Who paid; anyone may settle a tab."),
    settledAt: seconds("When it was paid"),
    provenance: Provenance,
  })
  .meta({ id: "Settlement", description: "One payment of a tab." });

export const HistoryRecord = z
  .strictObject({
    did: Did,
    denom: Denom,
    ordinal: count("Its number in the person's history in this denom, growing."),
    serviceId: ServiceId,
    amount: Amount,
    onTime: z.boolean(),
    curated: z.boolean().describe("The service was curated when it was paid."),
    bonded: z.boolean().describe("The service held at least the minimum Bond when it was paid."),
    settledAt: seconds("When it was settled"),
    firstDeliveryAt: seconds("The first delivery it paid"),
    provenance: Provenance,
  })
  .meta({ id: "HistoryRecord", description: "One settlement as the book's credit rule sees it. The book keeps a person's newest 512 per denom." });

export const Credit = z
  .strictObject({
    did: Did,
    denom: Denom,
    limit: Amount.nullable().describe("What the person may owe in total now, or null when it is withheld (see `unavailable`)."),
    unavailable: z
      .strictObject({
        code: z.enum(["INDEX_NOT_PRIMED", "CHAIN_READER_UNCONFIGURED", "CHAIN_READ_FAILED", "EVALUATION_TIME_AMBIGUOUS", "CROSS_CHECK_DISAGREED"]),
        message: z.string(),
      })
      .nullable()
      .describe("Why no limit is given. A limit is given only when this service's own computation and the book's agree at the same block."),
    height: z.int().min(0).nullable().describe("The block it was checked at."),
    tier: z.string().nullable().describe("`refused`, `verified` or `credit`, from the person's live ME ID."),
    baseline: Amount.nullable().describe("Where a limit starts."),
    ceiling: Amount.nullable().describe("The most the tier allows."),
    computed: Amount.nullable().describe("The limit from the history alone."),
    bondCap: Amount.nullable().describe("The most the Bonds of the services they deal with allow. A Bond under notice counts until its credit grace ends."),
    delinquent: z.boolean().nullable().describe("An overdue tab makes the limit zero."),
    counterparties: z.array(z.strictObject({ serviceId: ServiceId, freeBond: Amount })).describe("The services they deal with and the Bond behind each that is not under notice."),
    settlements: count("How many settlement records the limit was computed from."),
  })
  .meta({ id: "Credit", description: "A person's credit limit in one denom." });

// ----------------------------------------------------------------- disputes

export const DisputeStatus = z.enum(["open", "contested", "escalated", "refunded", "upheld", "split"]);

export const Dispute = z
  .strictObject({
    did: Did,
    serviceId: ServiceId,
    denom: Denom,
    seq: z.int().min(1).describe("The delivery."),
    amount: Amount.describe("What is in escrow, or was."),
    credit: Amount.describe("The part of the delivery paid from prepaid credit."),
    status: DisputeStatus.describe("`refunded`, `upheld` and `split` are closed."),
    reasonHash: Hex.describe("SHA-256 of the owner's reason."),
    contestHash: Hex.nullable().describe("SHA-256 of the service's answer."),
    deadline: seconds("When the next step runs out"),
    openedAt: seconds("When it was opened"),
    resolvedAt: z.int().nullable().describe("When it closed, unix seconds."),
    resolvedBy: z.enum(["service", "curation", "deadline"]).nullable(),
    paidTo: Address.nullable(),
    updatedHeight: z.int().min(0),
    provenance: Provenance.describe("Its latest transaction."),
  })
  .meta({ id: "Dispute", description: "A disputed delivery." });

// ------------------------------------------------------------------- rounds

export const RoundStatus = z.enum(["open", "drafting", "sealed", "approved", "closed", "cancelled"]);
export const RoundMode = z.enum(["lines", "merkle"]);
export const LineState = z.enum(["pending", "paid", "skipped"]);

const roundFields = {
  roundId: z.int().min(0),
  title: z.string().nullable(),
  status: RoundStatus,
  mode: RoundMode.describe("`merkle` holds the payout list as a Merkle root; `lines` holds every line on chain."),
  creator: Address,
  creatorDid: Did,
  region: z.string().describe("The ME ID region a payee must be in, or `any`."),
  minKyc: z.int().min(0).describe("The KYC level a payee's ME ID needs."),
  denom: Denom,
  pool: Amount.describe("Everything put in."),
  total: Amount.describe("What the sealed list pays in all."),
  paid: Amount,
  skipped: Amount.describe("What payees who did not pass were owed."),
  returned: Amount.describe("What went back when it closed or was cancelled, skipped lines included."),
  lineCount: count("Lines in the sealed list."),
  processed: count("Lines paid or skipped so far."),
  done: z.boolean().describe("Every line has been paid or skipped."),
  approvers: z.array(Address),
  quorum: z.int().min(0),
  approvals: count("Approvals of the current list that count."),
  approveBy: seconds("The last moment to approve"),
  payBy: seconds("The last moment to pay"),
  splitVersion: count("Which version of the list is current; 0 before the first."),
  splitHash: Hex.nullable().describe("What the approvers approve."),
  root: Hex.nullable().describe("The Merkle root."),
  treeVersion: z.int().min(1),
  topHash: Hex.nullable().describe("The top node of a version 2 tree."),
  recordsHash: Hex.nullable(),
  draftHash: Hex.nullable(),
  purposeHash: Hex.nullable().describe("SHA-256 of the round's purpose text."),
  refundTo: Address.nullable(),
  returnRule: z.string().describe("Who gets the unspent pool: `refund_to` or `pro_rata` to its funders."),
  funders: count("How many addresses funded a `pro_rata` round."),
  createdAt: seconds("When it was created"),
  createdHeight: z.int().min(0),
  updatedHeight: z.int().min(0),
};
export const Round = z.strictObject(roundFields).meta({ id: "Round", description: "A payout round: a pool, a payout list and the people who approve it. Its amounts are in its `denom`." });

export const RoundDetail = z
  .strictObject({
    ...roundFields,
    treeStored: z.boolean().describe("The full payout list of a Merkle round is here, so its lines, tree and claims can be read."),
    approvalList: z.array(
      z.strictObject({
        approver: Address,
        did: Did,
        approvedAt: seconds("When they approved"),
        revoked: z.boolean().describe("It no longer counts."),
        droppedReason: z.string().nullable().describe("Why the contract dropped it, or null when the approver withdrew it."),
        height: z.int().min(0),
      }),
    ),
    contributions: z.array(z.strictObject({ funder: Address, amount: Amount, returned: Amount.nullable(), returnedTo: Address.nullable(), height: z.int().min(0) })),
  })
  .meta({ id: "RoundDetail", description: "A round with its approvals and its funders." });

export const RoundLine = z
  .strictObject({
    roundId: z.int().min(0),
    splitVersion: z.int().min(0),
    index: count("Its place in the list, from 0."),
    address: Address,
    did: Did.nullable().describe("The ME ID the list names, or null when only the chain's events are known."),
    amount: Amount,
    denom: Denom,
    noteHash: Hex.nullable().describe("SHA-256 of the line's note."),
    state: LineState,
    skipReason: z.string().nullable().describe("Why it was last skipped: `no_id`, `inactive`, `region` or `kyc`."),
    skipCount: count("How many times it was skipped."),
    provenance: Provenance.nullable().describe("The transaction that paid it, or last skipped it."),
  })
  .meta({ id: "RoundLine", description: "One payment of a round's list." });

const Claim = z
  .strictObject({
    index: z.int().min(0),
    address: Address,
    did: Did,
    amount: Amount,
    note_hash: Hex,
    proof: z.array(Hex),
  })
  .describe("The leaf with its proof, exactly as tab-rounds' `claim` message takes it.");

export const RoundClaim = z
  .strictObject({
    roundId: z.int().min(0),
    splitVersion: z.int().min(0),
    root: Hex,
    lineCount: z.int().min(0),
    denom: Denom,
    state: LineState,
    skipReason: z.string().nullable(),
    claim: Claim,
  })
  .meta({ id: "RoundClaim", description: "An address's line in a Merkle round, with the proof anyone can claim it with." });

export const RoundTree = z
  .strictObject({
    v: z.enum(["tab-on-me/merkle-tree/v1", "tab-on-me/merkle-tree/v2"]),
    round_id: z.int().min(0),
    split_version: z.int().min(0),
    root: Hex,
    line_count: z.int().min(0),
    total: Amount,
    lines: z.array(z.strictObject({ address: Address, did: Did, amount: Amount, note_hash: Hex })),
  })
  .meta({ id: "RoundTree", description: "A Merkle round's published payout list, in the file format its hash is computed from." });

export const Receipt = z
  .strictObject({
    roundId: z.int().min(0),
    title: z.string().nullable(),
    mode: RoundMode,
    roundStatus: RoundStatus,
    denom: Denom,
    payBy: seconds("The last moment it can be paid"),
    splitVersion: z.int().min(0),
    index: z.int().min(0),
    amount: Amount,
    state: LineState,
    skipReason: z.string().nullable(),
    skipCount: count("How many times it was skipped."),
    provenance: Provenance.nullable(),
  })
  .meta({ id: "Receipt", description: "A line of any round that names one address." });

// ------------------------------------------------------------------ network

const perDenom = { denom: Denom, amount: Amount };

export const Totals = z
  .strictObject({
    services: z.strictObject({ registered: count("All of them."), curated: count("In the curated tier."), paused: count("Stopped by curation.") }),
    owners: count("People registered."),
    agents: z.strictObject({ registered: count("All ever added."), active: count("Not revoked.") }),
    deliveries: z.strictObject({ count: count("All recorded."), amounts: z.array(z.strictObject(perDenom)) }),
    settlements: z.strictObject({ count: count("All paid."), amounts: z.array(z.strictObject({ ...perDenom, fees: Amount })) }),
    owed: z.array(z.strictObject(perDenom)).describe("What every open tab owes now."),
    bonds: z.array(z.strictObject(perDenom)).describe("The free Bonds of every service."),
    disputes: z.strictObject({ opened: count("All of them."), open: count("Not closed yet."), refunded: count("Closed for the owner."), upheld: count("Closed for the service."), split: count("Closed half and half.") }),
    rounds: z.strictObject({ created: count("All of them."), closed: count("Closed after paying."), cancelled: count("Cancelled."), linesPaid: count("Payments made."), paid: z.array(z.strictObject(perDenom)) }),
  })
  .meta({ id: "Totals", description: "The whole network in numbers, counted at most once a minute." });

export const Status = z
  .strictObject({
    network: z.string().describe("`testnet` or `mainnet`."),
    contracts: z
      .strictObject({ registry: Address.nullable(), bond: Address.nullable(), book: Address.nullable(), rounds: Address.nullable(), vault: Address.nullable() })
      .describe("The contracts this index reads; events of any other are ignored."),
    eventsNotApplied: count("Events stored but not understood; above zero, some answers may lack them."),
    webhooks: z
      .strictObject({ enabled: z.boolean(), audience: z.string().nullable().describe("The name a signed webhook request must carry.") })
      .describe("Whether this deployment takes webhook subscriptions."),
  })
  .meta({ id: "Status", description: "What this service reads and offers." });

// ------------------------------------------------------------------- events

const FIELD: Record<BodyField["kind"], z.ZodType> = {
  text: z.string(),
  opt: z.string().nullable(),
  u64: z.int().min(0),
  optu64: z.int().min(0).nullable(),
  amount: Amount,
  bool: z.boolean(),
  list: z.array(z.string()),
  hex: Hex,
  opthex: Hex.nullable(),
  addr: Address,
  optaddr: Address.nullable(),
  denom: Denom,
  service: ServiceId,
  optservice: ServiceId.nullable(),
  tool: z.string(),
  did: Did,
  caps: z.array(z.strictObject({ denom: Denom, maxSpend: Amount })),
  "null-hex": Hex.nullable(),
  "opt-denom": Denom.nullable(),
};

/** The chain event a public type's body is described by (either, when two share a type: their fields are the same). */
const nameOf = (type: PublicType): EventName => (Object.keys(PUBLIC_EVENTS) as EventName[]).find((name) => PUBLIC_EVENTS[name].type === type) as EventName;

/** `settlement.recorded` as `SettlementRecorded`. */
export const pascal = (type: string): string => type.replace(/(^|[._])([a-z])/g, (_, __, letter: string) => letter.toUpperCase());

export const EVENT_DATA = Object.fromEntries(
  PUBLIC_TYPES.map((type) => [
    type,
    z
      .strictObject(Object.fromEntries(bodyFields(nameOf(type)).map((field) => [field.name, FIELD[field.kind]])))
      .meta({ id: `${pascal(type)}Data` }),
  ]),
) as Record<PublicType, z.ZodObject>;

export const EVENT_HEAD = {
  id: z.string().regex(/^[0-9A-F]{64}-\d+$/).describe("The event's place on the chain: its transaction's hash and its number in it. It never changes, so use it to skip an event you already have."),
  timestamp: z.iso.datetime().describe("The time of the event's block."),
  cursor: z.string().describe("Read the feed on from here with `after`."),
  chainId: z.string(),
  height: z.int().min(1),
  txHash: TxHash,
  eventIndex: z.int().min(0),
  contract: Address.describe("The contract that emitted it."),
  explorer: z.url(),
};

export const Event = z
  .discriminatedUnion(
    "type",
    PUBLIC_TYPES.map((type) =>
      z.strictObject({ type: z.literal(type), ...EVENT_HEAD, data: EVENT_DATA[type] }).meta({ id: `${pascal(type)}Event`, description: PUBLIC_EVENTS[nameOf(type)].summary }),
    ) as unknown as [z.ZodObject<{ type: z.ZodLiteral<string> }>],
  )
  .meta({ id: "Event", description: "One thing that happened on Tab's contracts. A webhook's body is one of these too." });

// ----------------------------------------------------------------- webhooks

export const WebhookFilter = z
  .strictObject({
    types: z.array(z.string()).min(1).max(20).describe("Event types, families such as `round.*`, or `*`."),
    service: ServiceId.nullable(),
    did: Did.nullable(),
    round: z.int().min(0).nullable(),
  })
  .meta({ id: "WebhookFilter", description: "Which events to send; every part that is set must match." });

export const Webhook = z
  .strictObject({
    id: z.string().describe("The subscription."),
    address: Address.describe("Who made it."),
    url: z.url(),
    filter: WebhookFilter,
    status: z.enum(["active", "paused"]).describe("A paused one keeps its place and sends nothing until a test succeeds."),
    pausedReason: z.string().nullable(),
    secretVersion: z.int().min(1).describe("Grows with every rotation."),
    previousSecretUntil: z.int().nullable().describe("Until then, unix seconds, every message is signed with the previous secret too."),
    createdAt: seconds("When it was made"),
    lastDeliveredAt: z.int().nullable().describe("The last message the endpoint took, unix seconds."),
    lastDeliveredId: z.string().nullable().describe("That message's event id."),
    failure: z
      .strictObject({ since: seconds("The first failure in a row"), count: z.int().min(1), reason: z.string(), eventId: z.string().nullable(), nextAttemptAt: seconds("The next try") })
      .nullable()
      .describe("Set while the endpoint is failing."),
    position: z.string().describe("The feed cursor it has sent up to."),
  })
  .meta({ id: "Webhook", description: "A webhook subscription, as its owner sees it." });

export const WebhookSecret = z
  .strictObject({ webhook: Webhook, secret: z.string().describe("The signing secret, `whsec_...`. It is shown now and never again.") })
  .meta({ id: "WebhookSecret", description: "A subscription with its new secret." });

export const WebhookTest = z
  .strictObject({ webhook: Webhook, delivered: z.boolean(), reason: z.string().nullable().describe("Why the test message was not taken.") })
  .meta({ id: "WebhookTest", description: "How a test message went." });

export const WebhookRemoved = z.strictObject({ id: z.string(), removed: z.literal(true) }).meta({ id: "WebhookRemoved" });

/** The two messages an endpoint receives that are not events. */
export const WebhookChallengeMessage = z
  .strictObject({ type: z.literal("webhook.challenge"), timestamp: z.iso.datetime(), data: z.strictObject({ challenge: z.string().describe("Answer 200 with this text alone, or as `{\"challenge\": ...}`.") }) })
  .meta({ id: "WebhookChallengeMessage", description: "Sent once, unsigned, before a subscription exists: it proves the endpoint wants one." });
export const WebhookTestMessage = z
  .strictObject({ id: z.string(), type: z.literal("webhook.test"), timestamp: z.iso.datetime(), data: z.strictObject({ webhookId: z.string() }) })
  .meta({ id: "WebhookTestMessage", description: "Sent, signed, when the subscription's owner asks for a test." });

/** What every signed request carries beside its own fields. */
export const SIGNED = {
  address: Address.describe("Who is asking."),
  publicKey: z.string().regex(/^0[23][0-9a-f]{64}$/).describe("Their compressed secp256k1 public key, lower-case hex."),
  signature: z.string().regex(/^[0-9a-f]{128}$/).describe("64 bytes, lower-case hex, over the request's text. `signWebhookRequest` in `@trytabai/sdk` makes it."),
  expiresAt: z.int().min(1).describe("When the signature stops working, unix seconds; at most 10 minutes ahead."),
  nonce: z.string().regex(/^[A-Za-z0-9_-]{16,64}$/).describe("Random. A signed request is taken once."),
};
export const SignedRequest = z.strictObject(SIGNED).meta({ id: "SignedRequest", description: "A request signed with an ME key." });
export const NewWebhook = z.strictObject({ ...SIGNED, url: z.string().min(1).max(500).refine(isPlainText, "holds a control character"), filter: WebhookFilter }).meta({ id: "NewWebhook", description: "A signed request for a new subscription." });

// ------------------------------------------------------------------ connect

const Signature = z.string().regex(/^[0-9a-f]{128}$/);
const ConnectCode = z
  .string()
  .regex(/^[0-9A-HJKMNP-TV-Z]{8}$/)
  .meta({ id: "ConnectCode", description: "A request's code: 8 characters, upper case, without I, L, O and U. People are shown it with a dash in the middle." });

export const NewConnectRequest = z
  .strictObject({
    payload: z.string().min(2).max(4_096).describe("The request, as `writeConnectRequest` of `@trytabai/sdk` writes it: JSON, kept and served exactly as sent."),
    publicKey: z.string().regex(/^0[23][0-9a-f]{64}$/).describe("The signer's compressed secp256k1 public key, lower-case hex."),
    signature: Signature.describe("64 bytes, lower-case hex, over `tab-on-me/connect/v1`, a line break and the payload."),
    readKeyHash: z.string().regex(/^[0-9a-f]{64}$/).describe("SHA-256, lower-case hex, of a secret text of your own: whoever sends that text as a bearer token reads which ME IDs opened the request."),
  })
  .meta({ id: "NewConnectRequest", description: "A signed request to let a key charge somebody." });

export const ConnectCreated = z
  .strictObject({ code: ConnectCode, expiresAt: seconds("When the request runs out") })
  .meta({ id: "ConnectCreated", description: "The code a person opens the request with." });

export const ConnectPerson = z
  .strictObject({ did: Did, signature: Signature.nullable().describe("The consent of the request's key to charge this person (`tab-on-me/add-agent/v1`), or null until it is given.") })
  .meta({ id: "ConnectPerson", description: "A person who wants to approve a request." });

export const ConnectRequestView = z
  .strictObject({
    code: ConnectCode,
    payload: z.string().describe("The request exactly as it was signed. Check the signature, and on chain that `signer` operates `service`, before showing it to anyone."),
    publicKey: z.string(),
    signature: z.string(),
    status: z.enum(["open", "declined", "expired"]),
    opened: z.boolean().describe("Whether somebody has opened it."),
    expiresAt: seconds("When it runs out"),
    people: z.array(ConnectPerson).nullable().describe("Who wants to approve it; null unless asked with the request's read key."),
  })
  .meta({ id: "ConnectRequestView", description: "A request to connect." });

export const ConnectParams = z.strictObject({ code: ConnectCode.describe("The request's code.") });
export const ConnectPersonParams = z.strictObject({ code: ConnectCode.describe("The request's code."), did: Did.describe("The person's ME ID.") });
export const ConnectAsk = z.strictObject({ did: Did }).meta({ id: "ConnectAsk", description: "Who wants to approve a request." });
export const ConnectConsent = z.strictObject({ did: Did, signature: Signature }).meta({ id: "ConnectConsent", description: "The consent of a request's key for one person." });
