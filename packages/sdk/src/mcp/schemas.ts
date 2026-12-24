/**
 * The four MCP tools, declared.
 *
 * This file is the contract. A model reads these schemas to decide what to send
 * and what it will get back, `tools/list` serves them verbatim, every tool
 * validates its input against the schema here before doing any work, and the
 * test suite validates every output against it. There is one declaration of
 * each shape and it lives here, so the published contract and the enforced
 * contract cannot drift apart.
 *
 * ## Amounts are decimal strings, never numbers
 *
 * Every field whose name ends in `BaseUnits` is a string of digits matching
 * {@link BASE_UNITS_PATTERN}. A `Uint128` does not survive a double: MEC has 8
 * decimals, and a rounded amount that still looks plausible is the worst
 * possible failure for a billing surface. JSON has no integer type wide enough,
 * so the wire form is a string and the boundary converts.
 *
 * ## Failure is a value, not an exception
 *
 * Every output schema carries an optional `error` object of
 * `{ category, code, message }`. Nothing in this package throws across the MCP
 * boundary, so a tool that cannot do its job returns a schema-valid payload
 * whose `error` says why, and the model can act on it. `tab_call` and
 * `tab_settle` additionally carry a required `ok` boolean, because those two
 * change state and "did it happen" is the first thing a caller must read.
 *
 * `LIMIT_EXCEEDED` is the case that matters most: the person has no headroom
 * in the denom, so the tool answers `ok: false` with both `requiredBaseUnits`
 * and `headroomBaseUnits` populated. That is the difference between a model
 * that decides to settle and a model that guesses.
 */

import type { JsonObjectSchema, JsonSchema } from "./json-schema.js";

/** A `Uint128` in decimal, as a string. */
export const BASE_UNITS_PATTERN = "^[0-9]{1,39}$";
/** A bech32 account or contract address on ME Network. */
export const ADDRESS_PATTERN = "^me1[02-9ac-hj-np-z]{38,58}$";
/** A service id as the registry stores it. */
export const SERVICE_ID_PATTERN = "^[a-z0-9._-]{3,64}$";
/** A tool name in a service's price list. */
export const TOOL_PATTERN = "^[a-z0-9._-]{1,64}$";
/** A denom named with its network: the chain id, a colon, the bank denom. */
export const ASSET_PATTERN = "^[a-zA-Z0-9][a-zA-Z0-9._-]{0,47}:[a-zA-Z][a-zA-Z0-9/:._-]{2,127}$";
/** A Cosmos transaction hash. */
export const TX_HASH_JSON_PATTERN = "^[0-9A-F]{64}$";

const baseUnits = (description: string): JsonSchema => ({
  type: "string",
  pattern: BASE_UNITS_PATTERN,
  description,
});

const address = (description: string): JsonSchema => ({ type: "string", pattern: ADDRESS_PATTERN, description });
const serviceId = (description: string): JsonSchema => ({ type: "string", pattern: SERVICE_ID_PATTERN, description });
const toolName = (description: string): JsonSchema => ({ type: "string", pattern: TOOL_PATTERN, description });
const assetRef = (description: string): JsonSchema => ({ type: "string", pattern: ASSET_PATTERN, description });
const txHash = (description: string): JsonSchema => ({ type: "string", pattern: TX_HASH_JSON_PATTERN, description });
const nullableString = (description: string): JsonSchema => ({ type: ["string", "null"], description });

/**
 * The failure block every tool can return.
 *
 * `category` is the same nine-value vocabulary `@tabai/shared` uses everywhere
 * else, so a code path that maps a category to an HTTP status on one surface
 * maps it the same way here. `requiredBaseUnits` and `headroomBaseUnits` are
 * present only on `LIMIT_EXCEEDED`.
 */
export const ERROR_SCHEMA: JsonSchema = {
  type: "object",
  description: "Why the call did not do what was asked. Absent when it did.",
  properties: {
    category: {
      type: "string",
      enum: [
        "VALIDATION",
        "AUTHORISATION",
        "NOT_FOUND",
        "LIMIT",
        "CHAIN",
        "UPSTREAM",
        "CONFLICT",
        "UNAVAILABLE",
        "INTERNAL",
      ],
      description:
        "The failure class, in the vocabulary the rest of Tab uses. VALIDATION and NOT_FOUND are the caller's to fix; LIMIT means the credit limit or the headroom is exhausted.",
    },
    code: { type: "string", description: "A stable machine-readable code, such as LIMIT_EXCEEDED." },
    message: { type: "string", description: "One sentence a model or a person can act on." },
    retryable: { type: "boolean", description: "Whether repeating the identical call could succeed." },
    requiredBaseUnits: baseUnits("LIMIT_EXCEEDED only: what the call needed, in base units."),
    headroomBaseUnits: baseUnits("LIMIT_EXCEEDED only: what the person had, in base units."),
    fix: {
      type: "string",
      description: "The exact command that fixes this refusal, when one does, such as a `tab authorise` line for a service the agent has not authorised. Run by the person or operator, never a tool call.",
    },
  },
  required: ["category", "code", "message"],
  additionalProperties: false,
};

// ---------------------------------------------------------------- tab_discover

export const TAB_DISCOVER_INPUT: JsonObjectSchema = {
  type: "object",
  description: "Filters over the registered services. Every field is optional; no filter lists everything.",
  properties: {
    asset: assetRef("Keep only services that price a tool in this denom, as `chainId:denom`, for example `mechain_400-1:umec`."),
    search: {
      type: "string",
      maxLength: 128,
      description: "Case-insensitive substring matched against the service name and its service id.",
    },
    limit: { type: "integer", minimum: 1, maximum: 100, default: 25, description: "How many services to return." },
  },
  required: [],
  additionalProperties: false,
};

const SERVICE_TOOL_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    tool: toolName("The tool name, as the price list names it."),
    asset: assetRef("The denom this price is in."),
    priceBaseUnits: baseUnits("What one unit costs, in base units, as the registry lists it now."),
    description: nullableString("What the tool does and what arguments it takes, from the endpoint directory."),
  },
  required: ["tool", "asset", "priceBaseUnits", "description"],
  additionalProperties: false,
};

const SERVICE_BOND_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    asset: assetRef("The denom the Bond is in."),
    depositedBaseUnits: baseUnits("Total Bond staked in this denom."),
    freeBaseUnits: baseUnits("Bond free of withdrawals and losses. It caps the credit this service's history backs."),
  },
  required: ["asset", "depositedBaseUnits", "freeBaseUnits"],
  additionalProperties: false,
};

export const TAB_DISCOVER_OUTPUT: JsonObjectSchema = {
  type: "object",
  properties: {
    height: {
      type: ["integer", "null"],
      minimum: 0,
      description: "The block height the registry was read at. Null when the read failed.",
    },
    services: {
      type: "array",
      description: "The matching services, read from tab-registry and tab-bond on chain. Empty on failure, with `error` populated.",
      items: {
        type: "object",
        properties: {
          serviceId: serviceId("The service id in the registry."),
          name: nullableString("The service's name from the endpoint directory, when it lists one."),
          description: nullableString("What the service does, from the endpoint directory."),
          endpoint: nullableString(
            "Where tab_call sends requests. Null when no endpoint directory lists it: the chain records no URL, so it comes from TAB_SERVICE_DIRECTORY or tab.config.",
          ),
          operator: { type: ["string", "null"], pattern: ADDRESS_PATTERN, description: "The key that records deliveries." },
          ownerDid: nullableString("The ME ID of the verified person who registered the service."),
          tier: { type: "string", enum: ["permissionless", "curated"], description: "Curated services count toward credit growth." },
          settlementWindowSecs: { type: "integer", minimum: 0, description: "How long after a delivery the tab must be settled to count as on time." },
          disputeWindowSecs: { type: "integer", minimum: 0, description: "How long after a delivery the owner may dispute it." },
          tools: { type: "array", items: SERVICE_TOOL_SCHEMA },
          bonds: { type: "array", items: SERVICE_BOND_SCHEMA },
        },
        required: ["serviceId", "name", "description", "endpoint", "operator", "ownerDid", "tier", "settlementWindowSecs", "disputeWindowSecs", "tools", "bonds"],
        additionalProperties: false,
      },
    },
    error: ERROR_SCHEMA,
  },
  required: ["services"],
  additionalProperties: false,
};

// ---------------------------------------------------------------- tab_call

export const TAB_CALL_INPUT: JsonObjectSchema = {
  type: "object",
  description: "Calls one tool on one service. The call is metered onto the person's tab and paid for later.",
  properties: {
    serviceId: serviceId("The service to call, as reported by tab_discover."),
    tool: toolName("The tool name as tab_discover lists it, for example `explain.tx`."),
    asset: assetRef("Which denom to meter in. Defaults to the service's only priced denom for the tool when it has one."),
    arguments: { type: "object", description: "The tool's own arguments, in the shape its description in tab_discover gives, passed through untouched." },
    timeoutMs: { type: "integer", minimum: 1000, maximum: 120000, default: 30000 },
  },
  required: ["serviceId", "tool"],
  additionalProperties: false,
};

/** tab_settle's output properties, declared first because tab_call's `autoSettle` block below is that output plus why it was sent. */
const SETTLE_OUTPUT_PROPERTIES: Readonly<Record<string, JsonSchema>> = {
  ok: {
    type: "boolean",
    description: "Whether the tool did what was asked: settled, built the dry run, or produced the owner's link. Read `outcome` for which.",
  },
  outcome: {
    type: ["string", "null"],
    enum: ["settled", "dry_run", "owner_link", null],
    description: "settled: paid on chain, see txHash. dry_run: nothing sent. owner_link: nothing paid; hand settleLink to the owner, who reviews and signs.",
  },
  dryRun: { type: "boolean", description: "True when nothing was sent." },
  txHash: nullableString("The settlement transaction. Null unless outcome is settled."),
  chainId: nullableString("The chain the settlement is on."),
  amountBaseUnits: baseUnits("What was paid, or would be paid."),
  dueBaseUnits: nullableString("The amount due through the last delivery, as tab-book computes it."),
  strategyId: nullableString("The payment strategy that settled, or would settle on a dry run."),
  payer: nullableString("The address the money comes from: this agent's own when its key pays. Null when the owner pays from the link, or a named strategy does."),
  note: nullableString("What happened or would happen, in one or two sentences."),
  settledThroughSeq: nullableString("The last delivery sequence the settlement covers."),
  settleLink: nullableString("The owner's settle screen for this tab, when the owner must pay."),
  error: ERROR_SCHEMA,
};

export const TAB_CALL_OUTPUT: JsonObjectSchema = {
  type: "object",
  properties: {
    ok: { type: "boolean", description: "Whether the service served the call and it was metered or prepaid." },
    result: { description: "Whatever the service returned. Absent when ok is false." },
    charge: {
      type: "object",
      description: "What this call cost. Present whenever the service reported a charge block.",
      properties: {
        amountBaseUnits: baseUnits("Charged when ok is true; required but not charged when ok is false."),
        asset: assetRef("The denom the charge is in."),
        tool: toolName("The tool that was metered."),
      },
      required: ["amountBaseUnits", "asset", "tool"],
      additionalProperties: false,
    },
    tab: {
      type: "object",
      description: "The person's position in this denom, as the service reported it on this response.",
      properties: {
        openAmountBaseUnits: baseUnits("What the person now owes this service in this denom."),
        headroomBaseUnits: baseUnits("What the person may still spend before the credit limit binds."),
        asset: assetRef("The denom these figures are in."),
      },
      required: ["openAmountBaseUnits", "headroomBaseUnits", "asset"],
      additionalProperties: false,
    },
    prepay: {
      type: "object",
      description:
        "Present when the service refused the call on credit and it was prepaid instead, through the payer tab.config's `prepay` factory built. Nothing landed on the tab: the call was paid in full, once, by this transaction.",
      properties: {
        txHash: txHash("The transaction that carried the prepay message."),
        network: { type: "string", description: "The x402 network it was paid on, for example `cosmos:mechain_400-1`." },
        amountBaseUnits: baseUnits("What was paid, in base units."),
        asset: assetRef("The denom it was paid in."),
        payTo: address("The tab-book contract the prepay went to."),
        ref: { type: "string", description: "The single-use reference the service issued." },
      },
      required: ["txHash", "network", "amountBaseUnits", "asset", "payTo", "ref"],
      additionalProperties: false,
    },
    error: ERROR_SCHEMA,
    // The settlement tab_call sent on its own, when auto-settle is on.
    autoSettle: {
      type: "object",
      description:
        "Present when auto-settle is on (tab.config `autoSettle` or env TAB_AUTO_SETTLE_AT) and tab_call paid the whole open amount itself: `threshold` when the tab reached the configured amount after this call, `limit` when the credit limit refused this call, in which case the call was made once more after the settlement. The rest is tab_settle's own output for that settlement.",
      properties: {
        reason: { type: "string", enum: ["threshold", "limit", "window", "delinquent"] },
        ...SETTLE_OUTPUT_PROPERTIES,
      },
      required: ["reason", "ok", "outcome", "dryRun", "amountBaseUnits"],
      additionalProperties: false,
    },
  },
  required: ["ok"],
  additionalProperties: false,
};

// ---------------------------------------------------------------- tab_status

export const TAB_STATUS_INPUT: JsonObjectSchema = {
  type: "object",
  description: "The person's credit picture, read live from chain: identity, what they owe, what their agents may still spend, disputes and settlements.",
  properties: {
    agent: address("The Agent's address. Defaults to the Agent this server is configured for."),
    did: {
      type: "string",
      minLength: 1,
      maxLength: 256,
      description: "The person's ME ID. Defaults to the owner of the Agent.",
    },
    asset: assetRef("Report only this denom. Omitted reports every denom the person has a tab or a cap in."),
    historyLimit: { type: "integer", minimum: 0, maximum: 100, default: 10, description: "How many settlements and tabs per denom to list." },
    serviceId: serviceId(
      "Also check whether a call to this service would be served on credit now, and if not, every reason why with its fix. Use it after a refused tab_call, or before calling a service for the first time.",
    ),
    tool: toolName("With serviceId: the tool to price the check at. Omitted, the check needs room for at least one base unit."),
  },
  required: [],
  additionalProperties: false,
};

const PER_ASSET_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    asset: assetRef("The denom these figures are in."),
    creditLimitBaseUnits: baseUnits("What the person may owe in this denom at once, as tab-book reports it now. Zero below KYC level 2 and while delinquent."),
    openAmountBaseUnits: baseUnits("What the person owes now in this denom, across services."),
    headroomBaseUnits: baseUnits("Credit limit minus the open amount: what the person's agents may still spend on credit."),
    delinquent: { type: "boolean", description: "True while a missed settlement window blocks the person's credit for every agent." },
    tabs: {
      type: "array",
      description: "The tabs behind the figures, capped by historyLimit.",
      items: {
        type: "object",
        properties: {
          serviceId: serviceId("The service the tab is with."),
          openBaseUnits: baseUnits("Unsettled deliveries not covered by prepaid credit."),
          prepaidBaseUnits: baseUnits("Prepaid credit left on the tab. Always 0 from tab-book 0.6.0, which keeps none."),
          lastSeq: { type: "integer", minimum: 0, description: "The latest delivery sequence on the tab." },
          settledSeq: { type: "integer", minimum: 0, description: "The sequence the tab is settled through." },
          delinquentSeq: { type: ["integer", "null"], minimum: 0, description: "The overdue delivery a delinquency mark stands on, or null." },
        },
        required: ["serviceId", "openBaseUnits", "prepaidBaseUnits", "lastSeq", "settledSeq", "delinquentSeq"],
        additionalProperties: false,
      },
    },
  },
  required: ["asset", "creditLimitBaseUnits", "openAmountBaseUnits", "headroomBaseUnits", "delinquent", "tabs"],
  additionalProperties: false,
};

const PERSON_SCHEMA: JsonSchema = {
  type: ["object", "null"],
  description: "The person behind the Agent, read live from tab-book and from their ME ID on chain.",
  properties: {
    did: { type: "string", description: "The person's ME ID number." },
    main: address("The main address that holds the ME ID and signs as owner."),
    meId: {
      type: "string",
      enum: ["active", "inactive", "none", "unreadable"],
      description: "The ME ID read live: active, inactive, none (the main address holds no ME ID any more), or unreadable (the read failed).",
    },
    kycLevel: { type: ["integer", "null"], minimum: 0, maximum: 5, description: "KYC level 0 to 5, or null when unread." },
    region: nullableString("The ME ID's region id, such as ken or me_earth."),
    tier: {
      type: "string",
      enum: ["refused", "verified", "credit", "unknown"],
      description: "refused: no active ME ID, nothing is charged. verified: KYC level 1, prepaid calls only. credit: KYC level 2 or more, calls on credit.",
    },
    frozen: { type: "boolean", description: "The owner or guardian froze every agent." },
    delinquentTabs: { type: "integer", minimum: 0, description: "Tabs with a standing delinquency mark." },
  },
  required: ["did", "main", "meId", "kycLevel", "region", "tier", "frozen", "delinquentTabs"],
  additionalProperties: false,
};

const AGENT_SCHEMA: JsonSchema = {
  type: ["object", "null"],
  description: "This Agent's key on tab-book: what its owner lets it spend and what it authorised.",
  properties: {
    address: address("The Agent's address."),
    label: nullableString("The owner's label for the Agent."),
    expiry: { type: "integer", minimum: 0, description: "When the Agent stops working, seconds." },
    revoked: { type: "boolean", description: "A revoked Agent can never be charged again; a new key is a new Agent." },
    caps: {
      type: "array",
      items: {
        type: "object",
        properties: { asset: assetRef("The denom."), maxBaseUnits: baseUnits("The owner's cap."), spentBaseUnits: baseUnits("Spent against it so far.") },
        required: ["asset", "maxBaseUnits", "spentBaseUnits"],
        additionalProperties: false,
      },
    },
    services: {
      type: ["array", "null"],
      items: { type: "string", pattern: SERVICE_ID_PATTERN },
      description:
        "The services the owner lets this Agent use (tab-book 0.6.0 on): no other can bill it, whatever it authorised. Null: any service, and always on an older book.",
    },
    authorisations: {
      type: "array",
      description: "The services this Agent agreed may bill it. A service it never authorised cannot charge it.",
      items: {
        type: "object",
        properties: {
          serviceId: serviceId("The service."),
          asset: assetRef("The denom."),
          maxBaseUnits: baseUnits("The most this service may bill in total."),
          spentBaseUnits: baseUnits("Billed so far."),
          expiry: { type: "integer", minimum: 0 },
        },
        required: ["serviceId", "asset", "maxBaseUnits", "spentBaseUnits", "expiry"],
        additionalProperties: false,
      },
    },
  },
  required: ["address", "label", "expiry", "revoked", "caps", "services", "authorisations"],
  additionalProperties: false,
};

const SETTLEMENT_SCHEMA: JsonSchema = {
  type: "object",
  description: "A settlement of the person's tab, from tab-book's settlement history.",
  properties: {
    serviceId: serviceId("The service that was paid."),
    asset: assetRef("The denom that was paid."),
    amountBaseUnits: baseUnits("How much was paid."),
    onTime: { type: "boolean", description: "Whether the oldest delivery it paid was still inside its settlement window. Only on-time settlements grow credit." },
    settledAt: { type: "integer", minimum: 0, description: "Block time of the settlement, seconds." },
  },
  required: ["serviceId", "asset", "amountBaseUnits", "onTime", "settledAt"],
  additionalProperties: false,
};

const DISPUTE_SCHEMA: JsonSchema = {
  type: "object",
  properties: {
    serviceId: serviceId("The service."),
    asset: assetRef("The denom."),
    seq: { type: "integer", minimum: 0, description: "The disputed delivery." },
    amountBaseUnits: baseUnits("Held in escrow."),
    status: {
      type: "string",
      enum: ["open", "contested", "escalated", "refunded", "upheld", "split"],
      description: "split (tab-book 0.6.0 on): curation let an escalated dispute expire, so half the escrow went back to the person and half to the service.",
    },
    deadline: { type: "integer", minimum: 0, description: "When the current step's window closes, seconds." },
  },
  required: ["serviceId", "asset", "seq", "amountBaseUnits", "status", "deadline"],
  additionalProperties: false,
};

const CHECK_SCHEMA: JsonSchema = {
  type: "object",
  description: "Present when serviceId was given: whether a metered call to that service would be served on credit now, read from chain, and every reason it would not. The book decides at record time; a gateway can also refuse for reasons of its own, which its refusal names.",
  properties: {
    serviceId: serviceId("The service checked."),
    asset: assetRef("The denom checked."),
    tool: { type: ["string", "null"], pattern: TOOL_PATTERN, description: "The tool the check was priced at, when one was named." },
    priceBaseUnits: { type: ["string", "null"], pattern: BASE_UNITS_PATTERN, description: "The registry price of that tool, when one is listed." },
    wouldServe: { type: "boolean", description: "True when nothing on chain stands in the way of the call." },
    reasons: {
      type: "array",
      description: "Every reason the call would be refused, in the order the book checks them. Empty when wouldServe is true.",
      items: {
        type: "object",
        properties: {
          code: { type: "string", description: "The same code a refused tab_call carries, such as AUTHORISATION_MISSING." },
          message: { type: "string", description: "What stands in the way and who can clear it." },
          fix: { type: "string", description: "The exact command that clears it, when one does. Run by the person or operator the message names, never a tool call." },
        },
        required: ["code", "message"],
        additionalProperties: false,
      },
    },
  },
  required: ["serviceId", "asset", "tool", "priceBaseUnits", "wouldServe", "reasons"],
  additionalProperties: false,
};

export const TAB_STATUS_OUTPUT: JsonObjectSchema = {
  type: "object",
  properties: {
    agent: { type: ["string", "null"], description: "The Agent the request was about, when one was named or configured." },
    bookVersion: nullableString("tab-book's version as it reports it on chain, such as 0.5.0 or 0.6.0. Null when it could not be read."),
    did: nullableString("The person these figures are about. Null when none could be resolved."),
    height: { type: ["integer", "null"], minimum: 0, description: "The block height the figures were read at." },
    person: PERSON_SCHEMA,
    agentInfo: AGENT_SCHEMA,
    perAsset: { type: "array", items: PER_ASSET_SCHEMA },
    openDisputes: { type: "integer", minimum: 0, description: "Disputes still waiting on a party or a deadline." },
    disputes: { type: "array", items: DISPUTE_SCHEMA },
    settlements: { type: "array", items: SETTLEMENT_SCHEMA },
    check: CHECK_SCHEMA,
    error: ERROR_SCHEMA,
  },
  required: ["agent", "did", "height", "person", "agentInfo", "perAsset", "openDisputes", "disputes", "settlements"],
  additionalProperties: false,
};

// ---------------------------------------------------------------- tab_settle

export const TAB_SETTLE_INPUT: JsonObjectSchema = {
  type: "object",
  description:
    "Settles the person's tab with one service through every delivery recorded so far. The Agent pays from its own key when it holds enough; otherwise, or in link mode, the tool returns a link to the owner's settle screen, which explains the payment before the owner signs. Agents never hold the owner's key.",
  properties: {
    serviceId: serviceId("The service whose tab is settled."),
    asset: assetRef("The denom to pay in, as `chainId:denom`. Defaults to MEC on the configured network."),
    amountBaseUnits: baseUnits("How much to pay: exactly the amount due, which is also the default. Any other amount is refused, and nothing is paid."),
    mode: {
      type: "string",
      enum: ["auto", "agent", "link"],
      default: "auto",
      description: "auto: the Agent pays if it holds enough, else a link for the owner. agent: the Agent pays or the tool fails. link: only build the owner's link; nothing is paid.",
    },
    strategyId: { type: "string", maxLength: 64, description: "A payment strategy registered in tab.config to settle through instead of the Agent's own key." },
    dryRun: {
      type: "boolean",
      default: false,
      description: "Work out what would be paid and by whom, and send nothing.",
    },
  },
  required: ["serviceId"],
  additionalProperties: false,
};

export const TAB_SETTLE_OUTPUT: JsonObjectSchema = {
  type: "object",
  properties: SETTLE_OUTPUT_PROPERTIES,
  required: ["ok", "outcome", "dryRun", "amountBaseUnits"],
  additionalProperties: false,
};

// ---------------------------------------------------------------- the declaration

/** One tool as `tools/list` serves it. */
export interface TabToolDeclaration {
  readonly name: string;
  readonly title: string;
  readonly description: string;
  readonly inputSchema: JsonObjectSchema;
  readonly outputSchema: JsonObjectSchema;
  /**
   * MCP behaviour hints. `tab_discover` and `tab_status` are read-only;
   * `tab_call` meters onto a tab, and `tab_settle`, which spends funds,
   * is the one destructive tool.
   */
  readonly annotations: {
    readonly readOnlyHint: boolean;
    readonly destructiveHint: boolean;
    readonly idempotentHint: boolean;
    readonly openWorldHint: boolean;
  };
}

const READ_ONLY = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
} as const;

export const TAB_TOOLS: readonly TabToolDeclaration[] = [
  {
    name: "tab_discover",
    title: "Discover Tab Services",
    description:
      "Lists services registered on Tab on ME Network, read from the chain: what each tool costs in each denom, how much Bond each has posted, who registered it, and where to call it. Read-only and keyless. Each tool's description says what to send and what comes back. Start here: tab_call needs a serviceId and tool from this list.",
    inputSchema: TAB_DISCOVER_INPUT,
    outputSchema: TAB_DISCOVER_OUTPUT,
    annotations: READ_ONLY,
  },
  {
    name: "tab_call",
    title: "Call a metered tool",
    description:
      "Calls a tool on a service. Nothing is paid at call time: the charge lands on the person's tab and is settled later with tab_settle. When the person has no headroom the call returns ok false with code LIMIT_EXCEEDED and both requiredBaseUnits and headroomBaseUnits, which is the signal to settle rather than retry. If a prepay ceiling is configured (TAB_PREPAY_MAX_BASE_UNITS or a tab.config payer) and the service offered a prepaid call on that refusal, the call is prepaid instead, once, and the output carries a prepay block naming the transaction.",
    inputSchema: TAB_CALL_INPUT,
    outputSchema: TAB_CALL_OUTPUT,
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
  {
    name: "tab_status",
    title: "Read the person's credit picture",
    description:
      "Reports, live from chain, the person behind this Agent (ME ID status, KYC level, region, tier, frozen), the Agent's caps, authorisations and the services its owner lets it use, the credit limit, open amount and headroom per denom, each tab, open disputes, delinquency and recent settlements. With serviceId it also says whether a call to that service would be served now and, if not, every reason why and what fixes each: use it to learn why a tab_call was refused. Read-only and keyless.",
    inputSchema: TAB_STATUS_INPUT,
    outputSchema: TAB_STATUS_OUTPUT,
    annotations: READ_ONLY,
  },
  {
    name: "tab_settle",
    title: "Settle a tab",
    description:
      "Settles the person's tab with one service. The Agent pays from its own key when it holds enough MEC; otherwise it returns a link for its owner, who reviews the payment on Tab's explain screen and signs. This can spend real funds; set dryRun to see what would happen, or mode link to only ask the owner.",
    inputSchema: TAB_SETTLE_INPUT,
    outputSchema: TAB_SETTLE_OUTPUT,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    },
  },
];


export const tabToolByName = (name: string): TabToolDeclaration | undefined =>
  TAB_TOOLS.find((tool) => tool.name === name);
