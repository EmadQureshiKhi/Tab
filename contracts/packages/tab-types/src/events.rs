//! Events the indexer reads: one custom event per state change.
//!
//! Each is `Event::new("tab_<name>")`, shown on chain as `wasm-tab_<name>`,
//! with exactly the attributes listed in [`SPEC`], in that order, after the
//! `_contract_address` attribute wasmd adds. Every attribute is always present.
//!
//! Value formats: amounts and counts are plain decimal; times are seconds;
//! booleans are `true` or `false`; hashes and public keys are lowercase hex;
//! lists are comma-separated with no spaces; an absent or empty value is
//! [`NONE`] (`none`), because wasmd 0.43 fails the whole transaction on an
//! attribute value that is empty after trimming. Values are trimmed on chain,
//! so never rely on surrounding spaces.
//!
//! `contracts/EVENTS.md` is generated from [`SPEC`] by this crate's tests.
//! Contract tests should run [`check`] on every event they emit.

use cosmwasm_std::Event;

/// The value written for an absent or empty attribute.
pub const NONE: &str = "none";

/// `value`, or [`NONE`] when it is empty after trimming.
pub fn or_none(value: &str) -> &str {
    if value.trim().is_empty() {
        NONE
    } else {
        value
    }
}

/// One attribute of an event.
#[derive(Clone, Copy, Debug)]
pub struct AttrSpec {
    pub key: &'static str,
    pub doc: &'static str,
}

/// One event type.
#[derive(Clone, Copy, Debug)]
pub struct EventSpec {
    pub kind: &'static str,
    pub contract: &'static str,
    pub doc: &'static str,
    pub attrs: &'static [AttrSpec],
}

const fn a(key: &'static str, doc: &'static str) -> AttrSpec {
    AttrSpec { key, doc }
}

/// Event types.
pub mod kind {
    pub const SERVICE_REGISTERED: &str = "tab_service_registered";
    pub const CHANGE_QUEUED: &str = "tab_change_queued";
    pub const CHANGE_APPLIED: &str = "tab_change_applied";
    pub const CHANGE_CANCELLED: &str = "tab_change_cancelled";
    pub const SERVICE_TIER: &str = "tab_service_tier";
    pub const CHANGE_DROPPED: &str = "tab_change_dropped";
    pub const SERVICE_PAUSED: &str = "tab_service_paused";
    pub const UPGRADES_RENOUNCED: &str = "tab_upgrades_renounced";
    pub const BOND_DEPOSITED: &str = "tab_bond_deposited";
    pub const BOND_WITHDRAW_REQUESTED: &str = "tab_bond_withdraw_requested";
    pub const BOND_WITHDRAW_CANCELLED: &str = "tab_bond_withdraw_cancelled";
    pub const BOND_WITHDRAWN: &str = "tab_bond_withdrawn";
    pub const BOND_TAKEN: &str = "tab_bond_taken";
    pub const VAULT_SET: &str = "tab_vault_set";
    pub const VAULT_PROPOSED: &str = "tab_vault_proposed";
    pub const VAULT_PROPOSAL_CANCELLED: &str = "tab_vault_proposal_cancelled";
    pub const COUNTERPARTY_REMOVED: &str = "tab_counterparty_removed";
    pub const BOOK_TERMS_SET: &str = "tab_book_terms_set";
    pub const DISPUTE_REFUNDED: &str = "tab_dispute_refunded";
    pub const OWNER_REGISTERED: &str = "tab_owner_registered";
    pub const GUARDIAN_SET: &str = "tab_guardian_set";
    pub const AGENT_ADDED: &str = "tab_agent_added";
    pub const AGENT_UPDATED: &str = "tab_agent_updated";
    pub const AGENT_SERVICES: &str = "tab_agent_services";
    pub const DELIVERY_REQUEST: &str = "tab_delivery_request";
    pub const AGENT_REVOKED: &str = "tab_agent_revoked";
    pub const FROZEN: &str = "tab_frozen";
    pub const UNFROZEN: &str = "tab_unfrozen";
    pub const AUTHORISED: &str = "tab_authorised";
    pub const AUTHORISATION_REVOKED: &str = "tab_authorisation_revoked";
    pub const DELEGATE_SET: &str = "tab_delegate_set";
    pub const DELEGATE_REVOKED: &str = "tab_delegate_revoked";
    pub const DELIVERY_RECORDED: &str = "tab_delivery_recorded";
    pub const DELIVERY_REJECTED: &str = "tab_delivery_rejected";
    pub const SETTLED: &str = "tab_settled";
    pub const HISTORY_RECORDED: &str = "tab_history_recorded";
    pub const PREPAID: &str = "tab_prepaid";
    pub const DELINQUENT_MARKED: &str = "tab_delinquent_marked";
    pub const DELINQUENT_CLEARED: &str = "tab_delinquent_cleared";
    pub const LIMIT_REFRESHED: &str = "tab_limit_refreshed";
    pub const CREDIT_RETURNED: &str = "tab_credit_returned";
    pub const FINANCED: &str = "tab_financed";
    pub const DISPUTE_OPENED: &str = "tab_dispute_opened";
    pub const DISPUTE_ACCEPTED: &str = "tab_dispute_accepted";
    pub const DISPUTE_CONTESTED: &str = "tab_dispute_contested";
    pub const DISPUTE_ESCALATED: &str = "tab_dispute_escalated";
    pub const DISPUTE_RULED: &str = "tab_dispute_ruled";
    pub const DISPUTE_EXPIRED: &str = "tab_dispute_expired";
    pub const ROUND_CREATED: &str = "tab_round_created";
    pub const ROUND_FUNDED: &str = "tab_round_funded";
    pub const SPLIT_PROPOSED: &str = "tab_split_proposed";
    pub const LINES_APPENDED: &str = "tab_lines_appended";
    pub const SPLIT_SEALED: &str = "tab_split_sealed";
    pub const SPLIT_APPROVED: &str = "tab_split_approved";
    pub const APPROVAL_REVOKED: &str = "tab_approval_revoked";
    pub const APPROVAL_DROPPED: &str = "tab_approval_dropped";
    pub const ROUND_PAID: &str = "tab_round_paid";
    pub const LINE_SKIPPED: &str = "tab_line_skipped";
    pub const LINE_PAID: &str = "tab_line_paid";
    pub const ROUND_CLOSED: &str = "tab_round_closed";
    pub const ROUND_CANCELLED: &str = "tab_round_cancelled";
    pub const ROUND_MODE: &str = "tab_round_mode";
    pub const TREE_SEALED: &str = "tab_tree_sealed";
    pub const ROUND_CLAIMED: &str = "tab_round_claimed";
    pub const ROUND_CONTRIBUTION: &str = "tab_round_contribution";
    pub const CONTRIBUTION_RETURNED: &str = "tab_contribution_returned";
    pub const TREE_VERSION: &str = "tab_tree_version";
    pub const VAULT_HOOK_HELD: &str = "tab_vault_hook_held";
    pub const VAULT_HOOK_DELIVERED: &str = "tab_vault_hook_delivered";
    pub const COVER_FUNDED: &str = "tab_cover_funded";
    pub const COVER_PAID: &str = "tab_cover_paid";
    pub const COVER_REFILLED: &str = "tab_cover_refilled";
    pub const VAULT_RELEASED: &str = "tab_vault_released";
    pub const VAULT_REMOVAL_PROPOSED: &str = "tab_vault_removal_proposed";
    pub const VAULT_REMOVED: &str = "tab_vault_removed";
    pub const VAULT_DEPOSITED: &str = "tab_vault_deposited";
    pub const VAULT_REDEEM_REQUESTED: &str = "tab_vault_redeem_requested";
    pub const VAULT_QUEUE_FILLED: &str = "tab_vault_queue_filled";
    pub const VAULT_WITHDRAWN: &str = "tab_vault_withdrawn";
    pub const VAULT_ADVANCED: &str = "tab_vault_advanced";
    pub const VAULT_COLLECTED: &str = "tab_vault_collected";
    pub const VAULT_LOSS: &str = "tab_vault_loss";
    pub const VAULT_RECOVERY_CLAIMED: &str = "tab_vault_recovery_claimed";
    pub const VAULT_SERVICE_PAID: &str = "tab_vault_service_paid";
    pub const VAULT_PARAMS_PROPOSED: &str = "tab_vault_params_proposed";
    pub const VAULT_PARAMS_SET: &str = "tab_vault_params_set";
    pub const VAULT_PARAMS_CANCELLED: &str = "tab_vault_params_cancelled";
}

/// Attribute keys.
pub mod key {
    pub const ACCEPT_AFTER: &str = "accept_after";
    pub const ADDRESS: &str = "address";
    pub const AGENT: &str = "agent";
    pub const AMOUNT: &str = "amount";
    pub const APPROVALS: &str = "approvals";
    pub const APPROVE_BY: &str = "approve_by";
    pub const APPROVER: &str = "approver";
    pub const APPROVERS: &str = "approvers";
    pub const BONDED: &str = "bonded";
    pub const BY: &str = "by";
    pub const CAPS: &str = "caps";
    pub const CHANGE_ID: &str = "change_id";
    pub const CLEARED: &str = "cleared";
    pub const CLAIM_HASH: &str = "claim_hash";
    pub const CODE: &str = "code";
    pub const CONTRIBUTION: &str = "contribution";
    pub const COUNT: &str = "count";
    pub const COVERED: &str = "covered";
    pub const CREATOR: &str = "creator";
    pub const CREATOR_DID: &str = "creator_did";
    pub const CURATED: &str = "curated";
    pub const CURSOR: &str = "cursor";
    pub const DEADLINE: &str = "deadline";
    pub const DELEGATE: &str = "delegate";
    pub const DENOM: &str = "denom";
    pub const DENOMS: &str = "denoms";
    pub const DID: &str = "did";
    pub const DISPUTE_WINDOW_SECS: &str = "dispute_window_secs";
    pub const DONE: &str = "done";
    pub const DRAFT_HASH: &str = "draft_hash";
    pub const DUE: &str = "due";
    pub const ETA: &str = "eta";
    pub const EXPIRY: &str = "expiry";
    pub const FEE: &str = "fee";
    pub const FIRST_INDEX: &str = "first_index";
    pub const FOR_OWNER: &str = "for_owner";
    pub const FREE: &str = "free";
    pub const FROM: &str = "from";
    pub const FROM_PREPAID: &str = "from_prepaid";
    pub const FROM_SEQ: &str = "from_seq";
    pub const FUNDER: &str = "funder";
    pub const FUNDERS: &str = "funders";
    pub const GUARDIAN: &str = "guardian";
    pub const INDEX: &str = "index";
    pub const KIND: &str = "kind";
    pub const LABEL: &str = "label";
    pub const LIMIT: &str = "limit";
    pub const LINE_COUNT: &str = "line_count";
    pub const MAX: &str = "max";
    pub const MIN_KYC: &str = "min_kyc";
    pub const MODE: &str = "mode";
    pub const PROCESSED: &str = "processed";
    pub const ROOT: &str = "root";
    pub const NONCE: &str = "nonce";
    pub const NOTICE_ENDS: &str = "notice_ends";
    pub const ON_TIME: &str = "on_time";
    pub const OPERATOR: &str = "operator";
    pub const OUTCOME: &str = "outcome";
    pub const OWNER: &str = "owner";
    pub const OWNER_DID: &str = "owner_did";
    pub const PAID_AMOUNT: &str = "paid_amount";
    pub const PAID_COUNT: &str = "paid_count";
    pub const PAUSED: &str = "paused";
    pub const PAYER: &str = "payer";
    pub const PAY_BY: &str = "pay_by";
    pub const PENDING: &str = "pending";
    pub const POOL: &str = "pool";
    pub const PRICES: &str = "prices";
    pub const PROPOSED_BY: &str = "proposed_by";
    pub const PROPOSER: &str = "proposer";
    pub const QUORUM: &str = "quorum";
    pub const QUORUM_REACHED: &str = "quorum_reached";
    pub const REASON: &str = "reason";
    pub const REASON_HASH: &str = "reason_hash";
    pub const RECORDS_HASH: &str = "records_hash";
    pub const REF: &str = "ref";
    pub const REFUND_TO: &str = "refund_to";
    pub const REGION: &str = "region";
    pub const REMOVE_AFTER: &str = "remove_after";
    pub const RETURNED: &str = "returned";
    pub const ROUND_ID: &str = "round_id";
    pub const SEQ: &str = "seq";
    pub const SERVICE_ID: &str = "service_id";
    pub const SERVICES: &str = "services";
    pub const REQUEST_HASH: &str = "request_hash";
    pub const SETTLEMENT_WINDOW_SECS: &str = "settlement_window_secs";
    pub const SKIPPED: &str = "skipped";
    pub const SKIPPED_AMOUNT: &str = "skipped_amount";
    pub const SKIPPED_COUNT: &str = "skipped_count";
    pub const SPLIT_HASH: &str = "split_hash";
    pub const SPLIT_VERSION: &str = "split_version";
    pub const SUPERSEDED_BY: &str = "superseded_by";
    pub const TARGET: &str = "target";
    pub const TERMS: &str = "terms";
    pub const THROUGH_SEQ: &str = "through_seq";
    pub const TIER: &str = "tier";
    pub const TO: &str = "to";
    pub const TOOL: &str = "tool";
    pub const TOP_HASH: &str = "top_hash";
    pub const TOTAL: &str = "total";
    pub const TO_PREPAID: &str = "to_prepaid";
    pub const TO_SERVICE: &str = "to_service";
    pub const TO_VAULT: &str = "to_vault";
    pub const TREE_VERSION: &str = "tree_version";
    pub const UNITS: &str = "units";
    pub const UNIT_PRICE: &str = "unit_price";
    pub const VAULT: &str = "vault";
    // Vault.
    pub const ADVANCE: &str = "advance";
    pub const ADVANCE_BPS: &str = "advance_bps";
    pub const BATCH: &str = "batch";
    pub const BATCHES: &str = "batches";
    pub const BOND_COVER_BPS: &str = "bond_cover_bps";
    pub const CASH: &str = "cash";
    pub const CAUSE: &str = "cause";
    pub const CLAWBACK: &str = "clawback";
    pub const DID_CAP_BPS: &str = "did_cap_bps";
    pub const DISCOUNT: &str = "discount";
    pub const DISCOUNT_BPS: &str = "discount_bps";
    pub const FACE: &str = "face";
    pub const FROM_BOND: &str = "from_bond";
    pub const FROM_HOLDBACK: &str = "from_holdback";
    pub const HOLDBACK: &str = "holdback";
    pub const ID: &str = "id";
    pub const IDLE: &str = "idle";
    pub const INCOME: &str = "income";
    pub const LENDER: &str = "lender";
    pub const LOSS: &str = "loss";
    pub const PAID: &str = "paid";
    pub const PRINCIPAL: &str = "principal";
    pub const QUEUED: &str = "queued";
    pub const SHARES: &str = "shares";
    pub const SOURCE: &str = "source";
    pub const TOTAL_ASSETS: &str = "total_assets";
    pub const TOTAL_SHARES: &str = "total_shares";
    pub const TO_LENDERS: &str = "to_lenders";
    pub const TREASURY_SHARE_BPS: &str = "treasury_share_bps";
    pub const UNCOVERED: &str = "uncovered";
    pub const WITNESSED: &str = "witnessed";
    pub const WRITE_DOWN_ID: &str = "write_down_id";
    pub const WRITE_DOWN_WINDOWS: &str = "write_down_windows";
    pub const MIN_HOLD_SECS: &str = "min_hold_secs";
}

use key as k;

const REGISTRY: &str = "tab-registry";
const BOND: &str = "tab-bond";
const BOOK: &str = "tab-book";
const ROUNDS: &str = "tab-rounds";
const VAULT: &str = "tab-vault";

const ADVANCE_BPS_DOC: &str = "Share of face advanced, in basis points.";
const DISCOUNT_BPS_DOC: &str = "Discount on face, in basis points.";
const BOND_COVER_BPS_DOC: &str =
    "Most of a service's free Bond its advanced cash may reach, in basis points.";
const DID_CAP_BPS_DOC: &str =
    "Most of the vault's assets one person's advanced cash may reach, in basis points.";
const TREASURY_SHARE_BPS_DOC: &str =
    "Share of the realised discount paid to the treasury, in basis points.";
const WRITE_DOWN_WINDOWS_DOC: &str =
    "Settlement windows before an unpaid financed tab may be written down.";
const MIN_HOLD_SECS_DOC: &str =
    "Seconds shares must be held after a deposit or receipt before they can be queued.";

/// Every event, its contract and its attributes in order.
pub const SPEC: &[EventSpec] = &[
    // ------------------------------------------------------------- registry
    EventSpec {
        kind: kind::SERVICE_REGISTERED,
        contract: REGISTRY,
        doc: "A service was registered.",
        attrs: &[
            a(k::SERVICE_ID, "The new service id."),
            a(k::OWNER, "The registering main address."),
            a(k::OWNER_DID, "The owner's DID."),
            a(k::OPERATOR, "The operator address."),
            a(k::DENOMS, "Accepted denoms, comma-separated."),
            a(k::PRICES, "Number of price entries."),
            a(k::SETTLEMENT_WINDOW_SECS, "Settlement window."),
            a(k::DISPUTE_WINDOW_SECS, "Dispute window."),
        ],
    },
    EventSpec {
        kind: kind::CHANGE_QUEUED,
        contract: REGISTRY,
        doc: "A change was queued behind the timelock.",
        attrs: &[
            a(k::CHANGE_ID, "The change id."),
            a(k::TARGET, "The service id, or `config`."),
            a(
                k::KIND,
                "The change kind, such as `set_prices` or `set_tier`.",
            ),
            a(k::PROPOSER, "Who queued it."),
            a(k::ETA, "Earliest time it can apply."),
        ],
    },
    EventSpec {
        kind: kind::CHANGE_APPLIED,
        contract: REGISTRY,
        doc: "A queued change took effect; read the service or config again.",
        attrs: &[
            a(k::CHANGE_ID, "The change id."),
            a(k::TARGET, "The service id, or `config`."),
            a(k::KIND, "The change kind."),
        ],
    },
    EventSpec {
        kind: kind::CHANGE_CANCELLED,
        contract: REGISTRY,
        doc: "A queued change was dropped.",
        attrs: &[
            a(k::CHANGE_ID, "The change id."),
            a(k::TARGET, "The service id, or `config`."),
            a(k::KIND, "The change kind."),
            a(k::BY, "The proposer or curation."),
        ],
    },
    EventSpec {
        kind: kind::SERVICE_TIER,
        contract: REGISTRY,
        doc: "A service's tier changed (emitted with `tab_change_applied`).",
        attrs: &[
            a(k::SERVICE_ID, "The service."),
            a(k::TIER, "`permissionless` or `curated`."),
        ],
    },
    EventSpec {
        kind: kind::SERVICE_PAUSED,
        contract: REGISTRY,
        doc: "Curation paused or resumed a service (emitted with `tab_change_applied`).",
        attrs: &[
            a(k::SERVICE_ID, "The service."),
            a(k::PAUSED, "`true` or `false`."),
        ],
    },
    EventSpec {
        kind: kind::UPGRADES_RENOUNCED,
        contract: REGISTRY,
        doc: "Curation renounced upgrades for good (emitted with `tab_change_applied`): no Tab contract has a wasm admin and every `migrate` is refused.",
        attrs: &[a(
            k::CLEARED,
            "Contracts whose wasm admin (the registry) was cleared, comma-separated, or `none`.",
        )],
    },
    EventSpec {
        kind: kind::CHANGE_DROPPED,
        contract: REGISTRY,
        doc: "A queued change left the queue without applying: a later change of the same kind on the same target applied, or its apply window passed and someone pruned it.",
        attrs: &[
            a(k::CHANGE_ID, "The dropped change."),
            a(k::TARGET, "The service id, or `config`."),
            a(k::KIND, "The change kind."),
            a(k::REASON, "`superseded` or `expired`."),
            a(
                k::SUPERSEDED_BY,
                "The change that applied, or `none` when expired.",
            ),
        ],
    },
    // ------------------------------------------------------------- bond
    EventSpec {
        kind: kind::BOND_DEPOSITED,
        contract: BOND,
        doc: "Funds were added to a service's Bond.",
        attrs: &[
            a(k::SERVICE_ID, "The service."),
            a(k::DENOM, "The denom."),
            a(k::AMOUNT, "Amount added."),
            a(k::FROM, "Who deposited."),
            a(k::FREE, "Free Bond after."),
        ],
    },
    EventSpec {
        kind: kind::BOND_WITHDRAW_REQUESTED,
        contract: BOND,
        doc: "The service owner asked to withdraw; the notice period started.",
        attrs: &[
            a(k::SERVICE_ID, "The service."),
            a(k::DENOM, "The denom."),
            a(k::AMOUNT, "Amount added to pending."),
            a(k::PENDING, "Pending total after."),
            a(k::NOTICE_ENDS, "When the pending amount can be withdrawn."),
            a(k::FREE, "Free Bond after."),
        ],
    },
    EventSpec {
        kind: kind::BOND_WITHDRAW_CANCELLED,
        contract: BOND,
        doc: "A pending withdrawal went back to the free Bond.",
        attrs: &[
            a(k::SERVICE_ID, "The service."),
            a(k::DENOM, "The denom."),
            a(k::AMOUNT, "Amount returned to free."),
            a(k::FREE, "Free Bond after."),
        ],
    },
    EventSpec {
        kind: kind::BOND_WITHDRAWN,
        contract: BOND,
        doc: "A pending withdrawal was paid out.",
        attrs: &[
            a(k::SERVICE_ID, "The service."),
            a(k::DENOM, "The denom."),
            a(k::AMOUNT, "Amount paid."),
            a(k::TO, "The service owner who received it."),
            a(k::FREE, "Free Bond after."),
        ],
    },
    EventSpec {
        kind: kind::BOND_TAKEN,
        contract: BOND,
        doc: "The vault took part of a Bond for a loss on a financed tab, from the free Bond first and then from the amount pending withdrawal.",
        attrs: &[
            a(k::SERVICE_ID, "The service."),
            a(k::DENOM, "The denom."),
            a(k::AMOUNT, "Amount taken."),
            a(k::TO, "Where it went."),
            a(k::FREE, "Free Bond after."),
            a(k::PENDING, "Amount pending withdrawal after."),
        ],
    },
    EventSpec {
        kind: kind::VAULT_SET,
        contract: "tab-bond, tab-book",
        doc: "The vault address was set, once per contract (in tab-bond by `accept_vault` after curation's proposal).",
        attrs: &[a(k::VAULT, "The vault address.")],
    },
    EventSpec {
        kind: kind::VAULT_PROPOSED,
        contract: "tab-bond, tab-book",
        doc: "The registry's curation proposed the vault address; anyone may accept it from `accept_after`: the proposal plus the longer of twice the bond's notice plus one second and the registry's migrate delay (tab-book: or the registry's timelock, if longer still).",
        attrs: &[
            a(k::VAULT, "The proposed vault."),
            a(k::PROPOSED_BY, "The curation that proposed it."),
            a(k::ACCEPT_AFTER, "Earliest time it can be accepted."),
        ],
    },
    EventSpec {
        kind: kind::VAULT_PROPOSAL_CANCELLED,
        contract: "tab-bond, tab-book",
        doc: "Curation dropped the vault proposal before it was accepted.",
        attrs: &[
            a(k::VAULT, "The vault that was proposed."),
            a(k::BY, "The curation that dropped it."),
        ],
    },
    // ------------------------------------------------------------- book: owners and agents
    EventSpec {
        kind: kind::OWNER_REGISTERED,
        contract: BOOK,
        doc: "A person registered as an owner.",
        attrs: &[
            a(k::DID, "The person's DID."),
            a(k::OWNER, "Their main address."),
            a(k::GUARDIAN, "The guardian, or `none`."),
        ],
    },
    EventSpec {
        kind: kind::GUARDIAN_SET,
        contract: BOOK,
        doc: "An owner set or cleared their guardian.",
        attrs: &[
            a(k::DID, "The person."),
            a(k::GUARDIAN, "The guardian, or `none`."),
        ],
    },
    EventSpec {
        kind: kind::AGENT_ADDED,
        contract: BOOK,
        doc: "An owner registered an agent key.",
        attrs: &[
            a(k::DID, "The owner."),
            a(k::AGENT, "The agent address."),
            a(k::LABEL, "The agent's label, or `none`."),
            a(k::EXPIRY, "When the agent stops working."),
            a(
                k::CAPS,
                "Caps as `denom:max_spend`, comma-separated, or `none`.",
            ),
        ],
    },
    EventSpec {
        kind: kind::AGENT_UPDATED,
        contract: BOOK,
        doc: "An owner changed an agent's caps, expiry or label.",
        attrs: &[
            a(k::DID, "The owner."),
            a(k::AGENT, "The agent address."),
            a(k::LABEL, "The label after, or `none`."),
            a(k::EXPIRY, "The expiry after."),
            a(
                k::CAPS,
                "Caps after, as `denom:max_spend`, comma-separated.",
            ),
        ],
    },
    EventSpec {
        kind: kind::AGENT_SERVICES,
        contract: BOOK,
        doc: "An owner set which services an agent may authorise (0.6.0), right after `tab_agent_added` or `tab_agent_updated` when the message named them; an agent with no such event may authorise any service.",
        attrs: &[
            a(k::DID, "The owner."),
            a(k::AGENT, "The agent address."),
            a(
                k::SERVICES,
                "The service ids it may authorise, comma-separated, or `*` for any.",
            ),
        ],
    },
    EventSpec {
        kind: kind::AGENT_REVOKED,
        contract: BOOK,
        doc: "An owner revoked an agent for good.",
        attrs: &[a(k::DID, "The owner."), a(k::AGENT, "The agent address.")],
    },
    EventSpec {
        kind: kind::FROZEN,
        contract: BOOK,
        doc: "Every agent of a person was stopped.",
        attrs: &[
            a(k::DID, "The person."),
            a(k::BY, "The owner or the guardian."),
        ],
    },
    EventSpec {
        kind: kind::UNFROZEN,
        contract: BOOK,
        doc: "The owner lifted a freeze.",
        attrs: &[a(k::DID, "The person.")],
    },
    EventSpec {
        kind: kind::AUTHORISED,
        contract: BOOK,
        doc: "An agent authorised a service to bill it in a denom.",
        attrs: &[
            a(k::DID, "The agent's owner."),
            a(k::AGENT, "The agent."),
            a(k::SERVICE_ID, "The service."),
            a(k::DENOM, "The denom."),
            a(k::MAX, "Cumulative maximum."),
            a(k::EXPIRY, "When the authorisation ends."),
        ],
    },
    EventSpec {
        kind: kind::AUTHORISATION_REVOKED,
        contract: BOOK,
        doc: "An agent ended an authorisation.",
        attrs: &[
            a(k::DID, "The agent's owner."),
            a(k::AGENT, "The agent."),
            a(k::SERVICE_ID, "The service."),
            a(k::DENOM, "The denom."),
        ],
    },
    EventSpec {
        kind: kind::DELEGATE_SET,
        contract: BOOK,
        doc: "An agent let another key sign metering claims for it.",
        attrs: &[
            a(k::DID, "The agent's owner."),
            a(k::AGENT, "The agent."),
            a(k::DELEGATE, "The delegate's public key, hex."),
            a(k::EXPIRY, "When the delegate stops."),
        ],
    },
    EventSpec {
        kind: kind::COUNTERPARTY_REMOVED,
        contract: BOOK,
        doc: "An owner removed a service from their counterparties in a denom.",
        attrs: &[
            a(k::DID, "The person."),
            a(k::SERVICE_ID, "The service removed."),
            a(k::DENOM, "The denom."),
        ],
    },
    EventSpec {
        kind: kind::DELEGATE_REVOKED,
        contract: BOOK,
        doc: "An agent ended a delegate.",
        attrs: &[
            a(k::DID, "The agent's owner."),
            a(k::AGENT, "The agent."),
            a(k::DELEGATE, "The delegate's public key, hex."),
        ],
    },
    // ------------------------------------------------------------- book: deliveries and settlement
    EventSpec {
        kind: kind::DELIVERY_RECORDED,
        contract: BOOK,
        doc: "One delivery was recorded on a tab.",
        attrs: &[
            a(k::INDEX, "Position of the item in the message."),
            a(k::DID, "The person billed."),
            a(k::AGENT, "The agent that signed."),
            a(k::SERVICE_ID, "The service."),
            a(k::DENOM, "The denom."),
            a(k::SEQ, "The delivery's sequence number on the tab."),
            a(k::TOOL, "The tool."),
            a(k::UNITS, "Units delivered."),
            a(k::UNIT_PRICE, "Price per unit."),
            a(k::AMOUNT, "Units times price."),
            a(
                k::FROM_PREPAID,
                "Always `0` since tab-book 0.6.0, which keeps no prepaid credit; before, the part paid at once from prepaid credit.",
            ),
            a(k::NONCE, "The claim nonce."),
            a(k::CLAIM_HASH, "SHA-256 of the signed claim bytes, hex."),
        ],
    },
    EventSpec {
        kind: kind::DELIVERY_REQUEST,
        contract: BOOK,
        doc: "The claim of the delivery just recorded was bound to its request (0.6.0): it follows that `tab_delivery_recorded`, only for a claim that carried a request hash.",
        attrs: &[
            a(k::DID, "The person."),
            a(k::SERVICE_ID, "The service."),
            a(k::DENOM, "The denom."),
            a(k::SEQ, "The delivery's sequence number in the tab."),
            a(
                k::REQUEST_HASH,
                "SHA-256 of the request, lowercase hex (see `claim` in tab-types).",
            ),
        ],
    },
    EventSpec {
        kind: kind::DELIVERY_REJECTED,
        contract: BOOK,
        doc: "One item of `record_deliveries` was refused; the rest of the batch still applied.",
        attrs: &[
            a(k::INDEX, "Position of the item in the message."),
            a(k::CODE, "The reject code number."),
            a(k::REASON, "The reject code name."),
            a(
                k::AGENT,
                "The agent named in the item, as given (unvalidated), or `none` if blank.",
            ),
            a(
                k::SERVICE_ID,
                "The service named in the item, as given (unvalidated), or `none` if blank.",
            ),
        ],
    },
    EventSpec {
        kind: kind::SETTLED,
        contract: BOOK,
        doc: "A tab was paid through a sequence number. On a covered tab the cover pool is paid back first (`tab_cover_refilled` follows), so `due` is `to_service + fee + to_vault` plus that part.",
        attrs: &[
            a(k::DID, "The person."),
            a(k::SERVICE_ID, "The service."),
            a(k::DENOM, "The denom."),
            a(k::FROM_SEQ, "First delivery paid."),
            a(k::THROUGH_SEQ, "Last delivery paid."),
            a(k::DUE, "Amount due for the range."),
            a(k::TO_SERVICE, "Paid to the service's collection address."),
            a(
                k::FEE,
                "The protocol fee: to the treasury, less the cover pool's share (`cover_share_bps` of it, rounded down, in a denom with credit terms).",
            ),
            a(k::TO_VAULT, "Paid to the vault for financed deliveries."),
            a(
                k::TO_PREPAID,
                "Always `0` since tab-book 0.4.0; before, a surplus kept as prepaid credit on the tab.",
            ),
            a(
                k::ON_TIME,
                "Whether the oldest delivery paid was inside its settlement window.",
            ),
            a(k::PAYER, "Who paid."),
        ],
    },
    EventSpec {
        kind: kind::HISTORY_RECORDED,
        contract: BOOK,
        doc: "A settlement with something due was written to the person's 512-record history (since tab-book 0.5.0), right after its `tab_settled`.",
        attrs: &[
            a(k::DID, "The person."),
            a(k::DENOM, "The denom."),
            a(k::INDEX, "Position in the person's history ring, 0 to 511."),
            a(k::SERVICE_ID, "The service paid."),
            a(k::CURATED, "Whether the service held the Curated tier when it was paid."),
            a(
                k::BONDED,
                "Whether the service held at least the denom's minimum free Bond when it was paid.",
            ),
        ],
    },
    EventSpec {
        kind: kind::PREPAID,
        contract: BOOK,
        doc: "A call was paid outside credit.",
        attrs: &[
            a(k::REF, "The gateway's reference, single use."),
            a(k::PAYER, "Who paid."),
            a(k::SERVICE_ID, "The service."),
            a(k::DENOM, "The denom."),
            a(k::AMOUNT, "Amount paid."),
            a(
                k::FEE,
                "Of which the protocol fee: to the treasury, less the cover pool's share.",
            ),
        ],
    },
    EventSpec {
        kind: kind::DELINQUENT_MARKED,
        contract: BOOK,
        doc: "A person was marked delinquent; every agent they run is blocked.",
        attrs: &[
            a(k::DID, "The person."),
            a(k::SERVICE_ID, "The tab's service."),
            a(k::DENOM, "The tab's denom."),
            a(k::SEQ, "The overdue delivery."),
            a(k::BY, "Who marked it."),
        ],
    },
    EventSpec {
        kind: kind::DELINQUENT_CLEARED,
        contract: BOOK,
        doc: "A settlement paid past the delivery a mark was set on.",
        attrs: &[
            a(k::DID, "The person."),
            a(k::SERVICE_ID, "The tab's service."),
            a(k::DENOM, "The tab's denom."),
            a(k::SEQ, "The delivery the mark was on."),
        ],
    },
    EventSpec {
        kind: kind::LIMIT_REFRESHED,
        contract: BOOK,
        doc: "A person's cached limit was recomputed.",
        attrs: &[
            a(k::DID, "The person."),
            a(k::DENOM, "The denom."),
            a(
                k::TIER,
                "`refused`, `verified` or `credit`, from the live read.",
            ),
            a(k::LIMIT, "The new cached limit."),
        ],
    },
    EventSpec {
        kind: kind::CREDIT_RETURNED,
        contract: BOOK,
        doc: "A service paid a tab's prepaid credit back to the person; the tab's credit is now zero. Not emitted since tab-book 0.6.0, which keeps no prepaid credit.",
        attrs: &[
            a(k::DID, "The person."),
            a(k::SERVICE_ID, "The service."),
            a(k::DENOM, "The denom."),
            a(k::AMOUNT, "Credit returned."),
            a(k::TO, "The person's main address, which received it."),
            a(k::BY, "The service's operator or owner who paid it."),
        ],
    },
    EventSpec {
        kind: kind::FINANCED,
        contract: BOOK,
        doc: "The vault financed a tab's deliveries and paid the service for them in the same message.",
        attrs: &[
            a(k::DID, "The person."),
            a(k::SERVICE_ID, "The service."),
            a(k::DENOM, "The denom."),
            a(k::THROUGH_SEQ, "Financed through this delivery."),
            a(k::FACE, "Face value newly financed: open, undisputed, not prepaid."),
            a(k::PAID, "What the vault paid the service for it, through the book."),
            a(k::TO, "The service's collection address, or its owner."),
        ],
    },
    EventSpec {
        kind: kind::VAULT_RELEASED,
        contract: BOND,
        doc: "A replaced vault reported nothing advanced any more, so the bond stopped asking it for a requirement and stopped letting it take.",
        attrs: &[a(k::VAULT, "The released vault.")],
    },
    EventSpec {
        kind: kind::VAULT_REMOVAL_PROPOSED,
        contract: BOND,
        doc: "The registry's curation proposed to stop holding a retiring vault: from `remove_after`, one notice later when the witness showed it does not answer as a vault must (and only while it still does not), else the registry's migrate delay later.",
        attrs: &[
            a(k::VAULT, "The retiring vault."),
            a(k::SERVICE_ID, "The witness service."),
            a(k::DENOM, "The denom of that answer."),
            a(k::WITNESSED, "`true` when the witness showed it does not answer as a vault must (one notice), `false` otherwise (the registry's migrate delay)."),
            a(k::PROPOSED_BY, "The curation that proposed it."),
            a(k::REMOVE_AFTER, "Earliest time it can be removed: one notice after the proposal."),
        ],
    },
    EventSpec {
        kind: kind::VAULT_REMOVED,
        contract: BOND,
        doc: "A retiring vault that did not answer as a vault must was removed: the bond no longer asks it for a requirement or lets it take.",
        attrs: &[
            a(k::VAULT, "The removed vault."),
            a(k::BY, "Who removed it."),
        ],
    },
    EventSpec {
        kind: kind::VAULT_HOOK_HELD,
        contract: BOOK,
        doc: "A vault hook failed; the book holds its money for the vault and the settlement or release went ahead. `retry_vault_hook` delivers it.",
        attrs: &[
            a(k::ID, "The held hook."),
            a(k::DID, "The person."),
            a(k::SERVICE_ID, "The service."),
            a(k::DENOM, "The denom."),
            a(k::SOURCE, "`settlement` or `dispute_release`."),
            a(k::SEQ, "The settlement's `through_seq`, or the released delivery."),
            a(k::AMOUNT, "Amount held."),
            a(k::VAULT, "The vault it belongs to: the one that financed the deliveries."),
        ],
    },
    EventSpec {
        kind: kind::VAULT_HOOK_DELIVERED,
        contract: BOOK,
        doc: "Money held for the vault was delivered with its hook.",
        attrs: &[
            a(k::ID, "The held hook."),
            a(k::VAULT, "The vault it went to."),
            a(k::AMOUNT, "Amount delivered."),
        ],
    },
    // ------------------------------------------------------------- book: cover pool
    EventSpec {
        kind: kind::COVER_FUNDED,
        contract: BOOK,
        doc: "Someone added to the cover pool of a denom with `fund_cover`. The pool's share of each protocol fee (`cover_share_bps` of it, rounded down, in a denom with credit terms) has no event of its own; the book's `cover_pool` query reads the pool.",
        attrs: &[
            a(k::DENOM, "The denom."),
            a(k::AMOUNT, "Amount added."),
            a(k::BY, "Who sent it."),
            a(k::POOL, "The pool in this denom afterwards."),
        ],
    },
    EventSpec {
        kind: kind::COVER_PAID,
        contract: BOOK,
        doc: "The cover pool paid a service for a delinquent tab (`claim_cover`); the person still owes it.",
        attrs: &[
            a(k::DID, "The person."),
            a(k::SERVICE_ID, "The service."),
            a(k::DENOM, "The denom."),
            a(k::AMOUNT, "Amount paid to the service."),
            a(k::TO, "The service's collection address, or its owner."),
            a(k::COVERED, "What the pool has paid on this tab and not had back, afterwards."),
            a(k::POOL, "The pool in this denom afterwards."),
            a(k::BY, "The service's operator or owner who claimed it."),
        ],
    },
    EventSpec {
        kind: kind::COVER_REFILLED,
        contract: BOOK,
        doc: "A settlement of a covered tab paid the cover pool back first, right after its `tab_settled`.",
        attrs: &[
            a(k::DID, "The person."),
            a(k::SERVICE_ID, "The service."),
            a(k::DENOM, "The denom."),
            a(k::AMOUNT, "Amount back to the pool (the settlement's `to_cover`)."),
            a(k::COVERED, "What the pool is still owed on this tab."),
            a(k::POOL, "The pool in this denom afterwards."),
        ],
    },
    // ------------------------------------------------------------- book: disputes
    EventSpec {
        kind: kind::DISPUTE_OPENED,
        contract: BOOK,
        doc: "An owner flagged a delivery and escrowed its amount (from tab-book 0.4.0 to 0.5.0, the part not paid from prepaid credit).",
        attrs: &[
            a(k::DID, "The person."),
            a(k::SERVICE_ID, "The service."),
            a(k::DENOM, "The denom."),
            a(k::SEQ, "The delivery."),
            a(k::AMOUNT, "Amount escrowed."),
            a(k::REASON_HASH, "SHA-256 of the owner's reason, hex."),
            a(k::DEADLINE, "End of the service's response window."),
        ],
    },
    EventSpec {
        kind: kind::DISPUTE_ACCEPTED,
        contract: BOOK,
        doc: "The service accepted a dispute; the escrow went back to the owner.",
        attrs: &[
            a(k::DID, "The person."),
            a(k::SERVICE_ID, "The service."),
            a(k::DENOM, "The denom."),
            a(k::SEQ, "The delivery."),
            a(k::AMOUNT, "Amount refunded."),
        ],
    },
    EventSpec {
        kind: kind::DISPUTE_CONTESTED,
        contract: BOOK,
        doc: "The service contested a dispute.",
        attrs: &[
            a(k::DID, "The person."),
            a(k::SERVICE_ID, "The service."),
            a(k::DENOM, "The denom."),
            a(k::SEQ, "The delivery."),
            a(k::REASON_HASH, "SHA-256 of the service's reason, hex."),
            a(k::DEADLINE, "End of the owner's escalation window."),
        ],
    },
    EventSpec {
        kind: kind::DISPUTE_ESCALATED,
        contract: BOOK,
        doc: "The owner escalated a contested dispute to curation.",
        attrs: &[
            a(k::DID, "The person."),
            a(k::SERVICE_ID, "The service."),
            a(k::DENOM, "The denom."),
            a(k::SEQ, "The delivery."),
            a(k::DEADLINE, "End of curation's ruling window."),
        ],
    },
    EventSpec {
        kind: kind::DISPUTE_RULED,
        contract: BOOK,
        doc: "Curation ruled on an escalated dispute.",
        attrs: &[
            a(k::DID, "The person."),
            a(k::SERVICE_ID, "The service."),
            a(k::DENOM, "The denom."),
            a(k::SEQ, "The delivery."),
            a(
                k::FOR_OWNER,
                "`true` refunds the owner, `false` releases to the service.",
            ),
            a(k::AMOUNT, "Amount moved."),
            a(k::TO, "Who received it."),
        ],
    },
    EventSpec {
        kind: kind::DISPUTE_EXPIRED,
        contract: BOOK,
        doc: "A dispute deadline passed and its default outcome applied.",
        attrs: &[
            a(k::DID, "The person."),
            a(k::SERVICE_ID, "The service."),
            a(k::DENOM, "The denom."),
            a(k::SEQ, "The delivery."),
            a(
                k::OUTCOME,
                "`refunded` (a silent service), `upheld` (a silent owner after a contest) or `split` (a silent curation, since tab-book 0.6.0: half the escrow, with any odd base unit, goes back to the payer, as `tab_dispute_refunded` says, and the rest is released to `to`).",
            ),
            a(k::AMOUNT, "The whole escrow."),
            a(k::TO, "Who received it: the owner for a refund, the service (or the vault) for a release or the released half of a split."),
        ],
    },
    EventSpec {
        kind: kind::DISPUTE_REFUNDED,
        contract: BOOK,
        doc: "Since tab-book 0.6.0, right after `tab_dispute_accepted`, `tab_dispute_ruled` or `tab_dispute_expired` whenever part of the escrow went back to the payer: the spending of the agent that made the delivery fell by that part, never below zero, so the agent may spend it again (the authorisation's spent is unchanged). The events it follows keep their attributes from before 0.6.0.",
        attrs: &[
            a(k::DID, "The person."),
            a(k::SERVICE_ID, "The service."),
            a(k::DENOM, "The denom."),
            a(k::SEQ, "The delivery."),
            a(k::AGENT, "The agent that made the delivery."),
            a(k::AMOUNT, "Amount returned to the payer."),
        ],
    },
    EventSpec {
        kind: kind::BOOK_TERMS_SET,
        contract: BOOK,
        doc: "The book's terms changed: through curation's `set_book_terms` change, which the registry sends when it applies (with `tab_change_applied`, kind `set_book_terms`), or through a migration that sets the treasury. Read the book's `config` again for the values.",
        attrs: &[a(
            k::TERMS,
            "The terms whose value changed, comma-separated in `BookTerms` field order, such as `treasury,protocol_fee_bps`, or `none` when none did.",
        )],
    },
    // ------------------------------------------------------------- rounds
    EventSpec {
        kind: kind::ROUND_CREATED,
        contract: ROUNDS,
        doc: "A payout round was created and funded.",
        attrs: &[
            a(k::ROUND_ID, "The round."),
            a(k::CREATOR, "The creator's address."),
            a(k::CREATOR_DID, "The creator's DID."),
            a(k::REGION, "Region payees must be in."),
            a(k::MIN_KYC, "Lowest KYC level paid."),
            a(k::DENOM, "The pool's denom."),
            a(k::POOL, "Initial pool."),
            a(k::APPROVERS, "Approver addresses, comma-separated."),
            a(k::QUORUM, "Approvals needed."),
            a(k::APPROVE_BY, "Approval deadline."),
            a(k::PAY_BY, "Payout deadline."),
        ],
    },
    EventSpec {
        kind: kind::ROUND_MODE,
        contract: ROUNDS,
        doc: "How a new round holds its split; emitted right after `tab_round_created` from tab-rounds 0.3.0 on. A round created without it (before 0.3.0) is in `lines` mode.",
        attrs: &[
            a(k::ROUND_ID, "The round."),
            a(
                k::MODE,
                "`lines` (appended lines, `pay`) or `merkle` (a sealed root, `claim`).",
            ),
        ],
    },
    EventSpec {
        kind: kind::ROUND_FUNDED,
        contract: ROUNDS,
        doc: "Someone added to a round's pool.",
        attrs: &[
            a(k::ROUND_ID, "The round."),
            a(k::FROM, "Who added funds."),
            a(k::AMOUNT, "Amount added."),
            a(k::POOL, "Pool after."),
        ],
    },
    EventSpec {
        kind: kind::ROUND_CONTRIBUTION,
        contract: ROUNDS,
        doc: "A contribution to a round that returns its unspent pool pro rata (every round created from tab-rounds 0.4.0 on): emitted right after `tab_round_mode` for the creator's pool and right after `tab_round_funded` for each `fund`. A round created without it (before 0.4.0) returns everything unspent to `refund_to`.",
        attrs: &[
            a(k::ROUND_ID, "The round."),
            a(k::FUNDER, "Who contributed (the creator for the pool `create_round` attached)."),
            a(k::AMOUNT, "Amount added by this call."),
            a(k::CONTRIBUTION, "Everything this funder has added to the round."),
            a(k::FUNDERS, "Contributors after this call, the creator included (at most 50)."),
        ],
    },
    EventSpec {
        kind: kind::SPLIT_PROPOSED,
        contract: ROUNDS,
        doc: "A new split version was opened; earlier lines and approvals are gone.",
        attrs: &[
            a(k::ROUND_ID, "The round."),
            a(k::SPLIT_VERSION, "The new version."),
            a(k::RECORDS_HASH, "SHA-256 of the task records, hex."),
            a(k::DRAFT_HASH, "SHA-256 of the reviewed draft, hex."),
        ],
    },
    EventSpec {
        kind: kind::LINES_APPENDED,
        contract: ROUNDS,
        doc: "Lines were added to the current draft.",
        attrs: &[
            a(k::ROUND_ID, "The round."),
            a(k::SPLIT_VERSION, "The version."),
            a(k::FIRST_INDEX, "Index of the first line added."),
            a(k::COUNT, "Lines added."),
            a(k::TOTAL, "Split total after."),
        ],
    },
    EventSpec {
        kind: kind::SPLIT_SEALED,
        contract: ROUNDS,
        doc: "The split was fixed and its hash set.",
        attrs: &[
            a(k::ROUND_ID, "The round."),
            a(k::SPLIT_VERSION, "The version."),
            a(k::SPLIT_HASH, "SHA-256 of the canonical split bytes, hex."),
            a(k::LINE_COUNT, "Lines in the split."),
            a(k::TOTAL, "Split total."),
        ],
    },
    EventSpec {
        kind: kind::TREE_SEALED,
        contract: ROUNDS,
        doc: "A Merkle-mode split was fixed: its root, line count and total, and the tree split hash approvers approve.",
        attrs: &[
            a(k::ROUND_ID, "The round."),
            a(k::SPLIT_VERSION, "The version."),
            a(k::ROOT, "The Merkle root, hex."),
            a(
                k::SPLIT_HASH,
                "SHA-256 of the tree split bytes (root, line count, total), hex.",
            ),
            a(k::LINE_COUNT, "Leaves in the tree."),
            a(
                k::TOTAL,
                "The total of the leaves, at most the pool. A version 2 root commits to it, so claims never pay past it; for a version 1 tree (see `tab_tree_version`) the contract cannot add up the leaves, so approvers check it against the published tree.",
            ),
        ],
    },
    EventSpec {
        kind: kind::TREE_VERSION,
        contract: ROUNDS,
        doc: "The version of the tree just sealed; emitted right after `tab_tree_sealed` from tab-rounds 0.4.0 on. A seal without it (before 0.4.0) is version 1.",
        attrs: &[
            a(k::ROUND_ID, "The round."),
            a(k::SPLIT_VERSION, "The version."),
            a(
                k::TREE_VERSION,
                "`1` (the root fixes the lines; approvers check the total) or `2` (every node commits to its sum and the root to the total, so claims never pay past it).",
            ),
            a(
                k::TOP_HASH,
                "Version 2: the hash of the tree's top value, which the root commits to with the total, hex; `none` for version 1.",
            ),
        ],
    },
    EventSpec {
        kind: kind::SPLIT_APPROVED,
        contract: ROUNDS,
        doc: "An approver approved the sealed split.",
        attrs: &[
            a(k::ROUND_ID, "The round."),
            a(k::SPLIT_VERSION, "The version approved."),
            a(k::APPROVER, "The approver's address."),
            a(k::DID, "The approver's DID."),
            a(k::APPROVALS, "Approvals after."),
            a(k::QUORUM_REACHED, "Whether this approval reached quorum."),
        ],
    },
    EventSpec {
        kind: kind::APPROVAL_REVOKED,
        contract: ROUNDS,
        doc: "An approver withdrew their approval before quorum.",
        attrs: &[
            a(k::ROUND_ID, "The round."),
            a(k::SPLIT_VERSION, "The version."),
            a(k::APPROVER, "The approver's address."),
            a(k::DID, "The approver's DID."),
            a(k::APPROVALS, "Approvals after."),
        ],
    },
    EventSpec {
        kind: kind::APPROVAL_DROPPED,
        contract: ROUNDS,
        doc: "The approval that reached quorum found an earlier approval stale and removed it; quorum counts only the approvals left.",
        attrs: &[
            a(k::ROUND_ID, "The round."),
            a(k::SPLIT_VERSION, "The version."),
            a(k::APPROVER, "The approver's address."),
            a(k::DID, "The DID recorded for the approver."),
            a(
                k::REASON,
                "`no_id`, `inactive`, `kyc` (below level 1) or `other_did`.",
            ),
            a(k::APPROVALS, "Approvals after."),
        ],
    },
    EventSpec {
        kind: kind::ROUND_PAID,
        contract: ROUNDS,
        doc: "One `pay` or `pay_lines` call processed lines.",
        attrs: &[
            a(k::ROUND_ID, "The round."),
            a(k::CURSOR, "Cursor after the call (`pay_lines` leaves it)."),
            a(k::PAID_COUNT, "Lines paid in this call."),
            a(k::SKIPPED_COUNT, "Lines skipped in this call, including lines skipped again."),
            a(k::PAID_AMOUNT, "Amount paid in this call."),
            a(k::SKIPPED_AMOUNT, "Amount of the lines skipped in this call."),
            a(k::DONE, "Whether every line is now processed."),
        ],
    },
    EventSpec {
        kind: kind::ROUND_CLAIMED,
        contract: ROUNDS,
        doc: "One `claim` call processed Merkle-mode leaves.",
        attrs: &[
            a(k::ROUND_ID, "The round."),
            a(k::PAID_COUNT, "Leaves paid in this call."),
            a(
                k::SKIPPED_COUNT,
                "Leaves skipped in this call, including leaves skipped again.",
            ),
            a(k::PAID_AMOUNT, "Amount paid in this call."),
            a(k::SKIPPED_AMOUNT, "Amount of the leaves skipped in this call."),
            a(k::PROCESSED, "Leaves paid or skipped in the round after the call."),
            a(k::DONE, "Whether every leaf is now processed."),
        ],
    },
    EventSpec {
        kind: kind::LINE_PAID,
        contract: ROUNDS,
        doc: "`pay`, `pay_lines` or `claim` paid a line (in Merkle mode, a leaf), which is final.",
        attrs: &[
            a(k::ROUND_ID, "The round."),
            a(k::INDEX, "The line, or the leaf index."),
            a(k::ADDRESS, "The payee."),
            a(k::AMOUNT, "The line's amount."),
        ],
    },
    EventSpec {
        kind: kind::LINE_SKIPPED,
        contract: ROUNDS,
        doc: "`pay`, `pay_lines` or `claim` skipped a line (in Merkle mode, a leaf); its amount is returned at close (see `tab_round_closed`) unless a later `pay_lines` or `claim` pays it. A retry that skips the line again emits this event again, with the current reason.",
        attrs: &[
            a(k::ROUND_ID, "The round."),
            a(k::INDEX, "The line, or the leaf index."),
            a(k::ADDRESS, "The payee."),
            a(k::AMOUNT, "The line's amount."),
            a(k::REASON, "`no_id`, `inactive`, `region` or `kyc`."),
        ],
    },
    EventSpec {
        kind: kind::ROUND_CLOSED,
        contract: ROUNDS,
        doc: "A round closed and its remainder went back: all of it to `refund_to` for a round created before tab-rounds 0.4.0, otherwise pro rata to its contributors (one `tab_contribution_returned` each, right after this event).",
        attrs: &[
            a(k::ROUND_ID, "The round."),
            a(
                k::RETURNED,
                "Amount returned: the skipped lines plus the rest of the pool.",
            ),
            a(k::SKIPPED, "Of that, the amount of the skipped lines."),
            a(
                k::REFUND_TO,
                "Where the creator's part went (all of it for a round created before 0.4.0).",
            ),
        ],
    },
    EventSpec {
        kind: kind::ROUND_CANCELLED,
        contract: ROUNDS,
        doc: "The creator cancelled a round before quorum and the pool went back: all of it to `refund_to` for a round created before tab-rounds 0.4.0, otherwise each contributor's own amount to that contributor (one `tab_contribution_returned` each, right after this event).",
        attrs: &[
            a(k::ROUND_ID, "The round."),
            a(k::RETURNED, "Amount returned: the whole pool."),
            a(k::SKIPPED, "Amount of skipped lines in it (always 0 before quorum)."),
            a(
                k::REFUND_TO,
                "Where the creator's part went (all of it for a round created before 0.4.0).",
            ),
        ],
    },
    EventSpec {
        kind: kind::CONTRIBUTION_RETURNED,
        contract: ROUNDS,
        doc: "One contributor's share of the unspent pool, sent when a pro rata round closed or was cancelled. Each funder other than the creator gets `floor(contribution * returned / pool)`; the creator's part is the rest (its own share and every rounding remainder) and goes to `refund_to`. On cancel every contributor gets back exactly what it added.",
        attrs: &[
            a(k::ROUND_ID, "The round."),
            a(k::FUNDER, "The contributor."),
            a(k::CONTRIBUTION, "What it added."),
            a(k::AMOUNT, "What it got back; may be 0."),
            a(
                k::TO,
                "Where it went: the funder itself, or `refund_to` for the creator's part and for a funder the bank now refuses to pay.",
            ),
        ],
    },
    // ------------------------------------------------------------- vault: lenders
    EventSpec {
        kind: kind::VAULT_DEPOSITED,
        contract: VAULT,
        doc: "A lender deposited and received shares at the realised share price.",
        attrs: &[
            a(k::LENDER, "The lender."),
            a(k::AMOUNT, "Amount deposited."),
            a(k::SHARES, "Shares minted."),
            a(k::TOTAL_ASSETS, "The vault's assets after."),
            a(k::TOTAL_SHARES, "All shares after, queued ones included."),
        ],
    },
    EventSpec {
        kind: kind::VAULT_REDEEM_REQUESTED,
        contract: VAULT,
        doc: "A lender moved shares into the redemption queue.",
        attrs: &[
            a(k::LENDER, "The lender."),
            a(k::SHARES, "Shares queued."),
            a(k::BATCH, "The batch they joined."),
        ],
    },
    EventSpec {
        kind: kind::VAULT_QUEUE_FILLED,
        contract: VAULT,
        doc: "Idle cash filled queued shares at the realised share price, oldest batch first.",
        attrs: &[
            a(k::BATCHES, "Batches that received cash."),
            a(k::SHARES, "Shares filled (and retired)."),
            a(k::CASH, "Cash set aside for them."),
            a(k::QUEUED, "Shares still queued after."),
            a(k::IDLE, "Idle cash after."),
        ],
    },
    EventSpec {
        kind: kind::VAULT_WITHDRAWN,
        contract: VAULT,
        doc: "A lender withdrew the cash filled for their queued shares.",
        attrs: &[a(k::LENDER, "The lender."), a(k::AMOUNT, "Amount paid.")],
    },
    EventSpec {
        kind: kind::VAULT_RECOVERY_CLAIMED,
        contract: VAULT,
        doc: "A lender claimed their share of money recovered after a realised loss.",
        attrs: &[
            a(k::WRITE_DOWN_ID, "The realised loss."),
            a(k::LENDER, "The lender."),
            a(k::AMOUNT, "Amount paid."),
        ],
    },
    // ------------------------------------------------------------- vault: financing
    EventSpec {
        kind: kind::VAULT_ADVANCED,
        contract: VAULT,
        doc: "The vault financed a person's deliveries with a service and paid the service at once, through tab-book's `set_financed` (its `tab_financed` names the address paid).",
        attrs: &[
            a(k::DID, "The person."),
            a(k::SERVICE_ID, "The service."),
            a(k::FROM_SEQ, "First delivery newly financed."),
            a(k::THROUGH_SEQ, "Financed through this delivery."),
            a(k::FACE, "Face value financed: open, undisputed, not prepaid."),
            a(k::ADVANCE, "`advance_bps` of face, rounded down."),
            a(k::DISCOUNT, "`discount_bps` of face, rounded up."),
            a(k::PAID, "Paid to the service now: advance minus discount."),
            a(k::HOLDBACK, "Owed to the service when the person pays: face minus advance."),
        ],
    },
    EventSpec {
        kind: kind::VAULT_COLLECTED,
        contract: VAULT,
        doc: "Money for financed deliveries came in from tab-book.",
        attrs: &[
            a(k::DID, "The person."),
            a(k::SERVICE_ID, "The service."),
            a(
                k::SOURCE,
                "`settlement` (`on_settlement`) or `dispute_release` (`on_dispute_release`).",
            ),
            a(k::SEQ, "Settled through this delivery, or the released delivery."),
            a(k::AMOUNT, "Amount received."),
            a(k::PRINCIPAL, "Advanced cash it paid back."),
            a(k::INCOME, "Discount kept by lenders (realised income)."),
            a(k::FEE, "Discount share paid to the treasury."),
            a(k::HOLDBACK, "Holdback released for the service."),
            a(k::CLAWBACK, "Of that holdback, kept back for an earlier covered loss."),
            a(
                k::TO_LENDERS,
                "Paid to the lenders of a realised loss on this tab (after a write-down).",
            ),
            a(k::TO_SERVICE, "Made payable to the service (`pay_service`)."),
        ],
    },
    EventSpec {
        kind: kind::VAULT_LOSS,
        contract: VAULT,
        doc: "A financed delivery was lost to a dispute the owner won, or a financed tab was written down; the loss was covered from holdback, then the Bond, then the share price.",
        attrs: &[
            a(k::DID, "The person."),
            a(k::SERVICE_ID, "The service."),
            a(k::CAUSE, "`dispute` or `write_down`."),
            a(k::SEQ, "The disputed delivery, or the oldest unpaid one written down."),
            a(k::FACE, "Face value lost or written down."),
            a(k::LOSS, "Advanced cash lost, plus holdback netted earlier that is now lost too."),
            a(k::FROM_HOLDBACK, "Netted against holdback owed to the service."),
            a(k::FROM_BOND, "Taken from the service's Bond."),
            a(k::UNCOVERED, "The rest: lowers the share price."),
            a(
                k::WRITE_DOWN_ID,
                "The realised loss record, or `none` when nothing was uncovered.",
            ),
        ],
    },
    EventSpec {
        kind: kind::VAULT_SERVICE_PAID,
        contract: VAULT,
        doc: "The vault paid a service the holdback and late recoveries it owed it.",
        attrs: &[
            a(k::SERVICE_ID, "The service."),
            a(k::AMOUNT, "Amount paid."),
            a(k::TO, "Its collection address, or its owner."),
        ],
    },
    // ------------------------------------------------------------- vault: parameters
    EventSpec {
        kind: kind::VAULT_PARAMS_PROPOSED,
        contract: VAULT,
        doc: "The registry's curation proposed new vault parameters; anyone may apply them from `accept_after`.",
        attrs: &[
            a(k::PROPOSED_BY, "The curation that proposed them."),
            a(k::ACCEPT_AFTER, "Earliest time they can apply."),
            a(k::ADVANCE_BPS, ADVANCE_BPS_DOC),
            a(k::DISCOUNT_BPS, DISCOUNT_BPS_DOC),
            a(k::BOND_COVER_BPS, BOND_COVER_BPS_DOC),
            a(k::DID_CAP_BPS, DID_CAP_BPS_DOC),
            a(k::TREASURY_SHARE_BPS, TREASURY_SHARE_BPS_DOC),
            a(k::WRITE_DOWN_WINDOWS, WRITE_DOWN_WINDOWS_DOC),
            a(k::MIN_HOLD_SECS, MIN_HOLD_SECS_DOC),
        ],
    },
    EventSpec {
        kind: kind::VAULT_PARAMS_SET,
        contract: VAULT,
        doc: "The vault's parameters took effect (at instantiation, or by `apply_params`).",
        attrs: &[
            a(k::ADVANCE_BPS, ADVANCE_BPS_DOC),
            a(k::DISCOUNT_BPS, DISCOUNT_BPS_DOC),
            a(k::BOND_COVER_BPS, BOND_COVER_BPS_DOC),
            a(k::DID_CAP_BPS, DID_CAP_BPS_DOC),
            a(k::TREASURY_SHARE_BPS, TREASURY_SHARE_BPS_DOC),
            a(k::WRITE_DOWN_WINDOWS, WRITE_DOWN_WINDOWS_DOC),
            a(k::MIN_HOLD_SECS, MIN_HOLD_SECS_DOC),
        ],
    },
    EventSpec {
        kind: kind::VAULT_PARAMS_CANCELLED,
        contract: VAULT,
        doc: "Curation dropped the proposed vault parameters.",
        attrs: &[a(k::BY, "The curation that dropped them.")],
    },
];

/// The spec of an event type, with or without wasmd's `wasm-` prefix.
pub fn spec(kind: &str) -> Option<&'static EventSpec> {
    let kind = kind.strip_prefix("wasm-").unwrap_or(kind);
    SPEC.iter().find(|s| s.kind == kind)
}

/// A new event of `kind`; add the attributes listed in its spec, in order.
pub fn event(kind: &str) -> Event {
    Event::new(kind)
}

/// Checks that an emitted event would pass wasmd 0.43 (type longer than two
/// characters, keys and values non-empty after trimming, no key starting with
/// `_` apart from wasmd's own `_contract_address`) and is a known type with
/// exactly its spec's attributes in order.
pub fn check(event: &Event) -> Result<(), String> {
    let ty = event.ty.strip_prefix("wasm-").unwrap_or(&event.ty).trim();
    if ty.len() <= 2 {
        return Err(format!("event type {ty:?} is too short for the chain"));
    }
    for attr in &event.attributes {
        let key = attr.key.trim();
        if key == "_contract_address" {
            continue;
        }
        if key.is_empty() || key.starts_with('_') {
            return Err(format!(
                "{ty}: attribute key {:?} is refused on chain",
                attr.key
            ));
        }
        if attr.value.trim().is_empty() {
            return Err(format!(
                "{ty}: attribute {key} has an empty value; write `{NONE}`"
            ));
        }
    }
    let spec = spec(&event.ty).ok_or_else(|| format!("unknown event type {}", event.ty))?;
    let got: Vec<&str> = event
        .attributes
        .iter()
        .map(|a| a.key.as_str())
        .filter(|k| *k != "_contract_address")
        .collect();
    let want: Vec<&str> = spec.attrs.iter().map(|a| a.key).collect();
    if got == want {
        Ok(())
    } else {
        Err(format!(
            "{} has attributes {:?}, expected {:?}",
            spec.kind, got, want
        ))
    }
}

/// The body of `contracts/EVENTS.md`.
pub fn events_markdown() -> String {
    let mut out = String::from(
        "# Tab events\n\n\
         Generated from `contracts/packages/tab-types/src/events.rs` by \
         `TAB_TYPES_WRITE_GOLDEN=1 cargo +1.81.0 test -p tab-types`; do not edit by hand.\n\n\
         Every state change emits one custom event `tab_<name>`, shown on chain as `wasm-tab_<name>`.\n\
         Attributes follow wasmd's `_contract_address`, always in the order below, and every one is always present.\n\
         Amounts and counts are plain decimal, times are seconds, booleans are `true` or `false`, hashes and keys are lowercase hex, and lists are comma-separated without spaces.\n\
         An absent or empty value is written `none`: wasmd 0.43 fails the whole transaction on an attribute value that is empty after trimming, and it stores values trimmed.\n\
         Contract tests check emitted events against this list with `tab_types::events::check`.\n",
    );
    for spec in SPEC {
        out.push_str(&format!("\n## `{}`\n\n", spec.kind));
        out.push_str(&format!("Emitted by {}.\n", spec.contract));
        out.push_str(&format!("{}\n\n", spec.doc));
        out.push_str("| Attribute | Meaning |\n|---|---|\n");
        for attr in spec.attrs {
            out.push_str(&format!("| `{}` | {} |\n", attr.key, attr.doc));
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn check_applies_the_chain_rules_for_values() {
        let empty = event(kind::FROZEN)
            .add_attribute(key::DID, "1")
            .add_attribute(key::BY, "  ");
        assert!(check(&empty).is_err(), "an empty value fails on chain");
    }

    #[test]
    fn kinds_are_unique_and_prefixed() {
        let mut kinds: Vec<&str> = SPEC.iter().map(|s| s.kind).collect();
        assert!(kinds.iter().all(|k| k.starts_with("tab_")));
        kinds.sort_unstable();
        kinds.dedup();
        assert_eq!(kinds.len(), SPEC.len());
    }

    #[test]
    fn attribute_keys_are_unique_per_event_and_not_reserved() {
        for spec in SPEC {
            let mut keys: Vec<&str> = spec.attrs.iter().map(|a| a.key).collect();
            assert!(
                keys.iter().all(|k| !k.starts_with('_') && !k.is_empty()),
                "{}",
                spec.kind
            );
            keys.sort_unstable();
            keys.dedup();
            assert_eq!(keys.len(), spec.attrs.len(), "{}", spec.kind);
        }
    }

    #[test]
    fn check_accepts_conforming_events_and_refuses_others() {
        let good = event(kind::FROZEN)
            .add_attribute("_contract_address", "me1book")
            .add_attribute(key::DID, "1")
            .add_attribute(key::BY, "me1owner");
        assert_eq!(check(&good), Ok(()));
        let mut on_chain = good.clone();
        on_chain.ty = "wasm-tab_frozen".into();
        assert_eq!(check(&on_chain), Ok(()));

        let missing = event(kind::FROZEN).add_attribute(key::DID, "1");
        assert!(check(&missing).is_err());
        let reordered = event(kind::FROZEN)
            .add_attribute(key::BY, "x")
            .add_attribute(key::DID, "1");
        assert!(check(&reordered).is_err());
        assert!(check(&Event::new("tab_unknown")).is_err());
    }

    #[test]
    fn every_listed_state_change_has_an_event() {
        // The state changes the indexer must see.
        for kind in [
            kind::SERVICE_REGISTERED,
            kind::CHANGE_APPLIED,
            kind::SERVICE_TIER,
            kind::BOND_DEPOSITED,
            kind::BOND_WITHDRAW_REQUESTED,
            kind::BOND_WITHDRAWN,
            kind::BOND_TAKEN,
            kind::OWNER_REGISTERED,
            kind::AGENT_ADDED,
            kind::AGENT_UPDATED,
            kind::AGENT_SERVICES,
            kind::AGENT_REVOKED,
            kind::FROZEN,
            kind::UNFROZEN,
            kind::AUTHORISED,
            kind::AUTHORISATION_REVOKED,
            kind::DELEGATE_SET,
            kind::DELEGATE_REVOKED,
            kind::DELIVERY_RECORDED,
            kind::DELIVERY_REQUEST,
            kind::DELIVERY_REJECTED,
            kind::SETTLED,
            kind::HISTORY_RECORDED,
            kind::PREPAID,
            kind::DELINQUENT_MARKED,
            kind::DELINQUENT_CLEARED,
            kind::LIMIT_REFRESHED,
            kind::CREDIT_RETURNED,
            kind::DISPUTE_OPENED,
            kind::DISPUTE_ACCEPTED,
            kind::DISPUTE_CONTESTED,
            kind::DISPUTE_ESCALATED,
            kind::DISPUTE_RULED,
            kind::DISPUTE_EXPIRED,
            kind::DISPUTE_REFUNDED,
            kind::ROUND_CREATED,
            kind::ROUND_FUNDED,
            kind::SPLIT_PROPOSED,
            kind::LINES_APPENDED,
            kind::SPLIT_SEALED,
            kind::SPLIT_APPROVED,
            kind::APPROVAL_REVOKED,
            kind::APPROVAL_DROPPED,
            kind::ROUND_PAID,
            kind::LINE_PAID,
            kind::LINE_SKIPPED,
            kind::ROUND_CLOSED,
            kind::ROUND_CANCELLED,
            kind::ROUND_MODE,
            kind::TREE_SEALED,
            kind::ROUND_CLAIMED,
            kind::ROUND_CONTRIBUTION,
            kind::CONTRIBUTION_RETURNED,
            kind::TREE_VERSION,
            kind::FINANCED,
            kind::BOOK_TERMS_SET,
            kind::VAULT_HOOK_HELD,
            kind::VAULT_HOOK_DELIVERED,
            kind::COVER_FUNDED,
            kind::COVER_PAID,
            kind::COVER_REFILLED,
            kind::VAULT_RELEASED,
            kind::VAULT_REMOVAL_PROPOSED,
            kind::VAULT_REMOVED,
            kind::VAULT_DEPOSITED,
            kind::VAULT_REDEEM_REQUESTED,
            kind::VAULT_QUEUE_FILLED,
            kind::VAULT_WITHDRAWN,
            kind::VAULT_ADVANCED,
            kind::VAULT_COLLECTED,
            kind::VAULT_LOSS,
            kind::VAULT_RECOVERY_CLAIMED,
            kind::VAULT_SERVICE_PAID,
            kind::VAULT_PARAMS_PROPOSED,
            kind::VAULT_PARAMS_SET,
            kind::VAULT_PARAMS_CANCELLED,
        ] {
            assert!(spec(kind).is_some(), "{kind}");
        }
    }
}
