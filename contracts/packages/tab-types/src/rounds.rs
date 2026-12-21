//! `tab-rounds`: community payout rounds. An AI drafts a split from task
//! records, a quorum of verified approvers approves that exact split, and the
//! contract pays only active ME IDs of the round's region in one `multi_send`
//! per chunk.
//!
//! Lifecycle: `Open` (created, no split) -> `Drafting` (split proposed, lines
//! being appended) -> `Sealed` (total fixed, `split_hash` set) -> `Approved`
//! (quorum reached; `pay` and `pay_lines` run) -> `Closed`. `Cancelled` from
//! `Open`, `Drafting` or `Sealed` by the creator.
//! A new `propose_split` (before quorum) clears every line and approval and
//! raises `split_version`.
//!
//! Two modes, fixed at `create_round`:
//! - `lines` (the default): up to 200 lines appended on chain, sealed with
//!   `seal_split`, paid by `pay` and `pay_lines`.
//! - `merkle`: up to 65,536 lines that stay off chain. `seal_tree` fixes a
//!   Merkle root, the line count and the total (see the `tab-merkle` crate); the
//!   approvers approve the tree split hash over those three. A version 2 tree
//!   (from 0.4.0) commits every node to the sum below it and the root to the
//!   total, so the sealed root fixes the total; a version 1 tree fixes only the
//!   lines, and approvers check its total by rebuilding it. After quorum
//!   anyone submits `claim` with up to 50 leaves and their proofs, and the
//!   contract pays each eligible payee. Each leaf is paid at most once (a
//!   claim set keyed by leaf index), each DID and each address at most once
//!   per round (a paid-DID and a paid-address set; a leaf for an address
//!   already paid at another leaf is passed over), and `paid + skipped` never
//!   exceeds the sealed total, which never exceeds the pool. Approvals,
//!   deadlines, refunds and `close_round` work as in lines mode; `processed`
//!   counts leaves paid or skipped and `cursor` stays 0.
//!
//! Where ME ID is read live: `create_round` (creator and each approver),
//! `append_lines` (each payee), `approve_split` (the approver, and every
//! approver who has approved when this approval reaches quorum), and `pay`,
//! `pay_lines` and `claim` (each payee again, so an ID that became inactive or
//! moved region after sealing is skipped). Never read: `fund`, `revoke_approval`,
//! `close_round`, `cancel_round`, refunds. A read that fails other than "not
//! found" aborts the call; it is never taken as "no ID".
//!
//! Who qualifies:
//! - Creators and approvers need an active ME ID at KYC level 1 or more, in any
//!   region. Approvers are fixed at `create_round`, each pinned to the DID read
//!   then; a round needs 2 to 9 of them and a quorum of at least 2. When an
//!   approval reaches quorum, every earlier approval is read again and a stale
//!   one (`no_id`, `inactive`, `kyc` or `other_did`) is dropped with
//!   `tab_approval_dropped`; the round is approved only if the live approvals
//!   still make the quorum, so a stale approval never blocks live approvers.
//! - Payees need an active ME ID in the round's region (compared exactly) at
//!   `min_kyc` or more, when appended and again when paid. A split holds each
//!   address and each DID at most once, and a line is pinned to the DID its
//!   address held when appended: `pay` skips a line whose address now holds
//!   another DID (`no_id`), so each DID is paid at most once per round.
//!
//! Deadlines: a window is open while block time is before its deadline.
//! Funding, drafting and approving end at `approve_by`, which is at most 21
//! days after creation; paying ends at `pay_by`, 60 seconds to 7 days after
//! `approve_by`. From `approve_by` a round without quorum can be closed, and
//! from `pay_by` any round, so no pool is held longer than `MAX_ROUND_SECS`
//! (28 days), less than the registry's mainnet migrate delay.
//! The 60-second floor serves short demonstration rounds; a production round
//! should give payees at least a day between `approve_by` and `pay_by`.
//!
//! Paying: `pay{limit}` walks the lines in order from a cursor and passes over
//! lines already processed; `pay_lines{indices}` pays chosen lines and passes
//! over any already paid, so one payee whose ME ID cannot be read never holds
//! up the others. Each paid line emits `tab_line_paid` and each skip
//! `tab_line_skipped`. A skipped line can be paid by a later `pay_lines` until
//! the round closes; its amount then moves from `skipped` to `paid`. A round
//! closes before `pay_by` only when every line is paid, so a skipped payee
//! keeps that chance until `pay_by`. Skips are final at close.
//!
//! Money: `paid` went to payees, `skipped` is held for skipped lines, and
//! `refunded` is set at close or cancel to the rest of the pool (never
//! allocated, or in lines still pending). `skipped + refunded = pool - paid`
//! is returned, reported as `returned` in `tab_round_closed` and
//! `tab_round_cancelled`. Invariant: `paid + skipped + refunded = pool` once a
//! round is closed or cancelled, `paid + skipped <= pool` before, and each line
//! is paid at most once. Coins sent to the contract by a plain bank send belong
//! to no round and are never paid out or returned.
//!
//! Who gets the return depends on the round's `return_rule`, fixed at
//! creation. Every round created from 0.4.0 on is `pro_rata`: it records what
//! each address added (the creator's pool, then each `fund`; at most
//! `MAX_FUNDERS` addresses, the creator included), and at close or cancel each
//! funder other than the creator gets back `floor(contribution * returned /
//! pool)` at its own address, and the creator's `refund_to` gets the rest (the
//! creator's share and every rounding remainder), all in the one transaction.
//! Funding happens only before quorum and paying only after, so every
//! contribution was spent in the same proportion; on cancel every contributor
//! gets back exactly what it added. A round created before 0.4.0 is `refund_to`
//! and keeps that rule: everything returned goes to `refund_to`, including what
//! `fund` added before or after the upgrade.
//!
//! Blocked recipients: a payee or `refund_to` that is one of the 23 module
//! accounts of me-hub v2.0.20 (`accounts::BLOCKED_MODULE_ACCOUNTS`, a fixed
//! list) is refused. A module account added by a later chain upgrade is not on
//! that list; a line paying one would fail its `multi_send`, and `pay_lines`
//! lets a keeper pay around it. A `refund_to` that is on the list by the
//! time a round closes or is cancelled (a later version of the list, after
//! a migration) is skipped: the rest of the pool goes to the creator, who
//! signed `create_round` and so is never a module account.
//!
//! The member list of a community (`megroup`) cannot be read by a contract;
//! a draft built from it puts only its hash on chain (`records_hash`).

use cosmwasm_schema::{cw_serde, QueryResponses};
use cosmwasm_std::{Addr, HexBinary, Uint128};
use sha2::{Digest, Sha256};

/// Most approvers per round.
pub const MAX_APPROVERS: usize = 9;
/// Smallest quorum, and so the fewest approvers, a round may have.
pub const MIN_QUORUM: u32 = 2;
/// Most lines per round in this build.
pub const MAX_LINES: u32 = 200;
/// Most lines per `append_lines`, so one execute reads at most 50 ME IDs.
pub const MAX_LINES_PER_APPEND: usize = 50;
/// Most lines one `pay` or `pay_lines` processes, so one execute reads at most 50 ME IDs.
pub const MAX_PAY_PER_CALL: u32 = 50;
/// Latest `approve_by` allowed, in seconds after `create_round`: 21 days.
pub const MAX_APPROVE_WINDOW_SECS: u64 = 21 * 86_400;
/// Shortest pay window (`pay_by - approve_by`): 60 seconds, for short
/// demonstration rounds. A production round should allow at least a day.
pub const MIN_PAY_WINDOW_SECS: u64 = 60;
/// Longest pay window (`pay_by - approve_by`): 7 days.
pub const MAX_PAY_WINDOW_SECS: u64 = 7 * 86_400;
/// Longest a round can hold its pool, from `create_round` to `pay_by`: 28
/// days. The registry's `migrate_delay_secs` on mainnet (35 days) is longer,
/// so every pool held when a migration is queued is paid or returned before
/// it can land.
pub const MAX_ROUND_SECS: u64 = MAX_APPROVE_WINDOW_SECS + MAX_PAY_WINDOW_SECS;
/// KYC level a round requires when `min_kyc` is not given.
pub const DEFAULT_MIN_KYC: u8 = 1;
/// First line of the canonical split bytes.
pub const SPLIT_DOMAIN: &str = "tab-on-me/split/v1";
/// Most leaves one `claim` takes, so one execute reads at most 50 ME IDs and
/// carries at most 50 proofs of at most 16 hashes.
pub const MAX_CLAIMS_PER_CALL: usize = 50;
/// Longest DID a Merkle leaf may carry, in bytes.
pub const MAX_DID_LEN: usize = 128;
/// Most addresses that may contribute to one `pro_rata` round, the creator
/// included. Closing or cancelling such a round sends one output per
/// contributor in one transaction, so the cap keeps every exit as small as
/// one `pay` call (at most 50 outputs, one stored entry read and written
/// each) and so always runnable.
pub const MAX_FUNDERS: u32 = 50;
/// The Merkle tree versions this build of tab-rounds seals.
pub const TREE_VERSIONS: &[u32] = &[1, 2];

/// The canonical bytes of a split, which approvers' devices recompute before approving:
/// the lines `tab-on-me/split/v1`, the round id, the split version, then one line
/// per payee in index order, `<address> <amount> <note hash hex>`, joined by `\n`
/// with no trailing newline. Numbers are plain decimal; the hash is lowercase hex.
pub fn split_bytes(
    round_id: u64,
    split_version: u32,
    lines: &[(&str, Uint128, &HexBinary)],
) -> Vec<u8> {
    let mut parts = vec![
        SPLIT_DOMAIN.to_string(),
        round_id.to_string(),
        split_version.to_string(),
    ];
    parts.extend(
        lines.iter().map(|(address, amount, note_hash)| {
            format!("{address} {amount} {}", note_hash.to_hex())
        }),
    );
    parts.join("\n").into_bytes()
}

/// SHA-256 of [`split_bytes`]; `seal_split` stores it and `approve_split` must name it.
pub fn split_hash(
    round_id: u64,
    split_version: u32,
    lines: &[(&str, Uint128, &HexBinary)],
) -> [u8; 32] {
    Sha256::digest(split_bytes(round_id, split_version, lines)).into()
}

#[cw_serde]
pub struct InstantiateMsg {
    /// Outputs per `multi_send` message: 100 to start.
    pub max_chunk: u32,
}

#[cw_serde]
pub enum ExecuteMsg {
    /// Creates a round funded with the one attached coin in `denom` (the pool).
    /// The creator needs an active ME ID at KYC level 1 or more. `region` is a
    /// region id such as `ken`; `min_kyc` 1 to 5 (default 1); 2 to 9 approvers,
    /// each an active ME ID at KYC level 1 or more in any region, each DID once,
    /// fixed for the life of the round; `2 <= quorum <= approvers`;
    /// `now < approve_by <= now + 21 days`;
    /// `approve_by + 60 s <= pay_by <= approve_by + 7 days`; `refund_to` not
    /// this contract and not a blocked module account; `title` 1 to 128 bytes of
    /// printable text, not only spaces; `purpose_hash` 32 bytes; `mode`
    /// `lines` (the default when absent) or `merkle`, fixed for the round.
    CreateRound {
        region: String,
        min_kyc: Option<u8>,
        denom: String,
        approvers: Vec<String>,
        quorum: u32,
        approve_by: u64,
        pay_by: u64,
        refund_to: String,
        title: String,
        purpose_hash: HexBinary,
        mode: Option<RoundMode>,
    },
    /// Adds the one attached coin (in the round's denom) to the pool. Anyone,
    /// before the round is approved and before `approve_by`; no ME ID read.
    /// In a `pro_rata` round (every round created from 0.4.0 on) the sender's
    /// contribution is recorded and its share of whatever is not paid out comes
    /// back to the sender at close or cancel. The sender may not be a blocked
    /// module account, and a sender that has not contributed yet is refused
    /// once the round has `MAX_FUNDERS` contributors (the creator included);
    /// a contributor may always add more. In a `refund_to` round (created
    /// before 0.4.0) added funds join the pool on the creator's terms: whatever
    /// is not paid out goes to the creator's `refund_to`, never back to the funder.
    Fund { round_id: u64 },
    /// Opens a new split version. The creator, before quorum and before
    /// `approve_by`, in either mode.
    ProposeSplit {
        round_id: u64,
        /// SHA-256 of the task records the draft was built from.
        records_hash: HexBinary,
        /// SHA-256 of the AI draft as reviewed.
        draft_hash: HexBinary,
    },
    /// Adds up to 50 lines to the current draft. The creator, before
    /// `approve_by`. Each line is refused (failing the message) for an invalid
    /// address, a blocked module account (`accounts::is_blocked_module_account`),
    /// a zero amount, a note hash that is not 32 bytes, an address or a DID
    /// already in the split, no ME ID, an inactive ID, the wrong region or too
    /// low a KYC level; the drafter filters these first, so this is a backstop.
    /// Lines mode only.
    AppendLines {
        round_id: u64,
        lines: Vec<LineInput>,
    },
    /// Fixes the split: checks the total against the pool and sets `split_hash`.
    /// The creator, before `approve_by`. Reads no ME ID (lines were checked on
    /// append). Lines mode only.
    SealSplit { round_id: u64 },
    /// Fixes a Merkle-mode split: the root of the tree of `line_count` leaves
    /// (1 to 65,536) whose amounts add up to `total` (above zero, at most the
    /// pool), and sets `split_hash` to the tree split hash of the three for the
    /// tree's version (`tab_merkle::tree_split_hash` or
    /// `tab_merkle::v2::tree_split_hash`). The creator, while drafting (after
    /// `propose_split`), before `approve_by`. Reads no ME ID: payees are read
    /// when they claim. Claims never pay out more than `total`.
    ///
    /// `tree_version` 1 (the default when absent) takes no `top_hash`: the
    /// contract cannot add up its leaves, so approvers' devices rebuild the
    /// tree from the published lines and check all three before approving.
    /// `tree_version` 2 needs `top_hash`, the hash of the tree's top value,
    /// and refuses the seal unless `root` is the version 2 root over that hash
    /// and `total` (`tab_merkle::v2::root_of`): the root then fixes the total,
    /// every node commits to the sum below it, and every claim checks the sums
    /// along its proof, so the leaves that can be claimed never add up to more
    /// than `total`. Any other version is refused.
    SealTree {
        round_id: u64,
        root: HexBinary,
        line_count: u32,
        total: Uint128,
        tree_version: Option<u32>,
        top_hash: Option<HexBinary>,
    },
    /// Approves the sealed split with this exact hash. An approver whose live
    /// ME ID is active at KYC level 1 or more and holds the DID recorded at
    /// creation, before `approve_by`. When this approval reaches quorum, every
    /// earlier approval is read again; one whose approver no longer qualifies
    /// is removed (`tab_approval_dropped`), this approval stands, and the round
    /// is approved only if the approvals left still reach quorum.
    ApproveSplit {
        round_id: u64,
        split_hash: HexBinary,
    },
    /// Withdraws the sender's approval, before quorum. Reads no ME ID.
    RevokeApproval { round_id: u64 },
    /// Pays up to `limit` pending lines (1 to 50, default 50) in index order
    /// from the cursor, passing over lines `pay_lines` already processed, after
    /// quorum and before `pay_by`. Anyone. Each payee's ME ID is read again;
    /// eligible lines go into `multi_send` messages, the others are marked
    /// skipped with a reason. The cursor moves only if the transaction succeeds.
    /// An ME ID read that fails other than "not found" aborts the call; the
    /// keeper then pays the other lines with `pay_lines`.
    /// Sets the response data to a `PayResult`. Lines mode only.
    Pay { round_id: u64, limit: Option<u32> },
    /// Pays the lines at `indices` (1 to 50, each once, each pending or
    /// skipped), after quorum and before `pay_by`. Anyone. Checks and outcomes
    /// as in `pay`; a skipped line that now qualifies is paid and its amount
    /// moves from `skipped` to `paid`, and one that still does not stays
    /// skipped with its current reason. A line already paid is passed over,
    /// and the call fails only if every named line is. The cursor does not
    /// move. Sets the response data to a `PayResult`. Lines mode only.
    PayLines { round_id: u64, indices: Vec<u32> },
    /// Pays Merkle-mode leaves, 1 to 50 per call, each index once, after
    /// quorum and before `pay_by`. Anyone. Each claim must prove its leaf
    /// against the sealed root (index below `line_count`, exactly
    /// `depth(line_count)` proof elements: 32-byte sibling hashes for a
    /// version 1 tree, 48-byte sibling values for version 2, whose sums must
    /// add up to the sealed total at the top). A bad proof, a malformed field, a
    /// blocked module account, a DID already paid in this round at another
    /// leaf, or `paid + skipped` passing the sealed total fails the message.
    /// A leaf already paid is passed over, as is an eligible leaf whose
    /// address was already paid at another leaf of this round (so each
    /// address, like each DID, is paid at most once per round); the call fails
    /// only if every claim is passed over. Each payee's ME ID is read as `pay_lines` reads it: active,
    /// the round's region, at least `min_kyc`, and still the DID in the leaf;
    /// an eligible leaf is paid in `multi_send` messages, another is marked
    /// skipped with a reason and may be claimed again until `pay_by`.
    /// Sets the response data to a `ClaimResult`.
    Claim {
        round_id: u64,
        claims: Vec<ClaimInput>,
    },
    /// Returns the remainder (skipped lines and anything unallocated) and
    /// closes the round: to the contributors pro rata in a `pro_rata` round,
    /// all to `refund_to` in a `refund_to` round. Anyone: before `pay_by` once
    /// every line is paid (none pending, none skipped), from `approve_by`
    /// without quorum, or from `pay_by` in any case. Skips become final and
    /// lines still pending stay pending; their amounts are returned. Reads no
    /// ME ID and sends at most `MAX_FUNDERS` outputs.
    CloseRound { round_id: u64 },
    /// Returns the whole pool: each contributor's own amount to it in a
    /// `pro_rata` round, all of it to `refund_to` in a `refund_to` round. The
    /// creator, before quorum.
    CancelRound { round_id: u64 },
}

/// One payee line as the creator submits it.
#[cw_serde]
pub struct LineInput {
    pub address: String,
    pub amount: Uint128,
    /// SHA-256 of the line's note (for example the task it pays for).
    pub note_hash: HexBinary,
}

/// One Merkle leaf and its proof, as `claim` takes it.
#[cw_serde]
pub struct ClaimInput {
    /// The leaf's index in the tree.
    pub index: u32,
    /// The payee's address, as the chain normalises it.
    pub address: String,
    /// The payee's DID in the leaf.
    pub did: String,
    pub amount: Uint128,
    /// SHA-256 of the line's note.
    pub note_hash: HexBinary,
    /// Siblings from the leaf up, `depth(line_count)` of them: 32-byte hashes
    /// for a version 1 tree; for version 2, 48-byte values, each the sibling's
    /// hash followed by the sum of the amounts below it (u128 big-endian).
    pub proof: Vec<HexBinary>,
}

/// How a round's split is held, fixed at `create_round`.
#[cw_serde]
#[derive(Default)]
pub enum RoundMode {
    /// Up to 200 lines appended on chain and paid by `pay` and `pay_lines`.
    #[default]
    Lines,
    /// A Merkle root over up to 65,536 lines, paid by `claim`.
    Merkle,
}

impl RoundMode {
    /// Stable snake_case name, used as the `mode` attribute of `tab_round_mode`.
    pub fn name(&self) -> &'static str {
        match self {
            RoundMode::Lines => "lines",
            RoundMode::Merkle => "merkle",
        }
    }
}

#[cw_serde]
#[derive(QueryResponses)]
pub enum QueryMsg {
    #[returns(ConfigResponse)]
    Config {},
    /// Fails if the round does not exist.
    #[returns(RoundResponse)]
    Round { round_id: u64 },
    /// Ordered by id.
    #[returns(RoundsResponse)]
    Rounds {
        start_after: Option<u64>,
        limit: Option<u32>,
    },
    /// Lines of the current split version, ordered by index.
    #[returns(LinesResponse)]
    Lines {
        round_id: u64,
        start_after: Option<u32>,
        limit: Option<u32>,
    },
    /// Approvals of the current split version (at most 9).
    #[returns(ApprovalsResponse)]
    Approvals { round_id: u64 },
    /// Whether a Merkle-mode leaf is pending, paid or skipped. Fails if the
    /// round does not exist, is not in Merkle mode, or has no leaf `index`.
    #[returns(ClaimStateResponse)]
    ClaimState { round_id: u64, index: u32 },
    /// Merkle-mode leaves of the current split already paid or skipped,
    /// ordered by index; a leaf not listed is pending.
    #[returns(ClaimsResponse)]
    Claims {
        round_id: u64,
        start_after: Option<u32>,
        limit: Option<u32>,
    },
}

/// The `config` answer. Both fields 0.4.0 added read cleanly from a
/// tab-rounds before it, which answers only `max_chunk`.
#[cw_serde]
pub struct ConfigResponse {
    pub max_chunk: u32,
    /// The tree versions `seal_tree` takes, oldest first. Absent from
    /// tab-rounds before 0.4.0, which takes only version 1, and read so.
    #[serde(default = "only_tree_version_one")]
    pub tree_versions: Vec<u32>,
    /// Most contributors a `pro_rata` round holds, the creator included.
    /// `None` from tab-rounds before 0.4.0, which records no contributions:
    /// any number may `fund` a round, and all of it returns to `refund_to`.
    #[serde(default)]
    pub max_funders: Option<u32>,
}

/// What a `config` answer without `tree_versions` (tab-rounds before 0.4.0) means.
fn only_tree_version_one() -> Vec<u32> {
    vec![1]
}

/// Where the unspent pool of a round goes at close or cancel, fixed at creation.
#[cw_serde]
#[derive(Default)]
pub enum ReturnRule {
    /// Everything to `refund_to`, including what `fund` added: the rule of
    /// every round created before tab-rounds 0.4.0, which a stored round
    /// without `return_rule` reads as.
    #[default]
    RefundTo,
    /// Each contributor's share to that contributor, the creator's share and
    /// every rounding remainder to `refund_to`: every round created from 0.4.0 on.
    ProRata,
}

impl ReturnRule {
    /// Stable snake_case name.
    pub fn name(&self) -> &'static str {
        match self {
            ReturnRule::RefundTo => "refund_to",
            ReturnRule::ProRata => "pro_rata",
        }
    }
}

/// What one address added to a `pro_rata` round, and what it got back.
#[cw_serde]
pub struct Contribution {
    pub funder: Addr,
    /// Everything this address added: the pool `create_round` attached for
    /// the creator, plus every `fund` it sent.
    pub amount: Uint128,
    /// Set at close or cancel: this contributor's share of what was returned.
    pub returned: Option<Uint128>,
    /// Set at close or cancel: where that share went (the funder, or
    /// `refund_to` for the creator and for a funder the bank refuses to pay).
    pub returned_to: Option<Addr>,
}

#[cw_serde]
pub enum RoundStatus {
    Open,
    Drafting,
    Sealed,
    Approved,
    Closed,
    Cancelled,
}

#[cw_serde]
pub struct Approver {
    pub address: Addr,
    /// The DID read at `create_round`; approvals must come from it.
    pub did: String,
}

#[cw_serde]
pub struct RoundInfo {
    pub id: u64,
    pub creator: Addr,
    pub creator_did: String,
    pub region: String,
    pub min_kyc: u8,
    pub denom: String,
    /// Everything funded so far.
    pub pool: Uint128,
    /// Fixed at `create_round`.
    pub approvers: Vec<Approver>,
    pub quorum: u32,
    /// Funding, drafting and approving are open while block time is before this.
    pub approve_by: u64,
    /// `pay` and `pay_lines` are open while block time is before this.
    pub pay_by: u64,
    pub refund_to: Addr,
    pub title: String,
    pub purpose_hash: HexBinary,
    /// Starts at 0; each `propose_split` adds one.
    pub split_version: u32,
    pub records_hash: Option<HexBinary>,
    pub draft_hash: Option<HexBinary>,
    /// Set by `seal_split`: [`split_hash`] of the current lines.
    pub split_hash: Option<HexBinary>,
    pub line_count: u32,
    /// Sum of the current split's lines.
    pub total: Uint128,
    /// Next line index `pay` looks at; every line before it is processed.
    pub cursor: u32,
    /// Lines paid or skipped; the round is done when this equals `line_count`.
    pub processed: u32,
    /// Sum of the lines paid.
    pub paid: Uint128,
    /// Sum of the lines skipped and not paid since; returned to `refund_to` at close.
    pub skipped: Uint128,
    /// Set at close or cancel: the rest of the pool returned to `refund_to`,
    /// beyond the skipped lines (never allocated, or in lines still pending).
    /// Once closed or cancelled, `paid + skipped + refunded == pool`.
    pub refunded: Uint128,
    pub approvals: u32,
    pub status: RoundStatus,
    pub created_at: u64,
    /// `lines` or `merkle`. A round stored before 0.3.0 has no mode and reads as `lines`.
    #[serde(default)]
    pub mode: RoundMode,
    /// Merkle mode: the root `seal_tree` set, cleared by the next `propose_split`.
    pub root: Option<HexBinary>,
    /// Merkle mode: the version of the tree `seal_tree` sealed (1 or 2),
    /// cleared by the next `propose_split`. Absent from a round sealed before
    /// 0.4.0, whose tree is version 1.
    pub tree_version: Option<u32>,
    /// Who gets the unspent pool. A round stored before 0.4.0 has none and
    /// reads as `refund_to`; every round created from 0.4.0 on is `pro_rata`.
    #[serde(default)]
    pub return_rule: ReturnRule,
    /// `pro_rata` rounds: how many addresses have contributed, the creator
    /// included (1 to `MAX_FUNDERS`); 0 for `refund_to` rounds.
    #[serde(default)]
    pub funders: u32,
}

#[cw_serde]
pub struct RoundResponse {
    pub round: RoundInfo,
    /// `pro_rata` rounds: every contribution, ordered by address, with what
    /// each got back once the round is closed or cancelled. Absent for a
    /// `refund_to` round, and from tab-rounds before 0.4.0.
    pub contributions: Option<Vec<Contribution>>,
}

#[cw_serde]
pub struct RoundsResponse {
    pub rounds: Vec<RoundInfo>,
}

/// Why `pay` or `pay_lines` skipped a line, checked in this order.
#[cw_serde]
pub enum SkipReason {
    /// The address has no ME ID any more, or no longer holds the DID its
    /// line was appended with.
    NoId,
    /// The ME ID is not active.
    Inactive,
    /// The ME ID is now in another region.
    Region,
    /// The KYC level is below the round's minimum.
    Kyc,
}

#[cw_serde]
pub enum LineState {
    Pending,
    Paid,
    /// Paid by a later `pay_lines` if the payee qualifies again before close.
    Skipped {
        reason: SkipReason,
    },
}

#[cw_serde]
pub struct Line {
    pub index: u32,
    pub address: Addr,
    /// The payee's DID when the line was appended.
    pub did: String,
    pub amount: Uint128,
    pub note_hash: HexBinary,
    pub state: LineState,
}

#[cw_serde]
pub struct LinesResponse {
    pub round_id: u64,
    pub split_version: u32,
    pub lines: Vec<Line>,
}

#[cw_serde]
pub struct Approval {
    pub address: Addr,
    pub did: String,
    pub split_version: u32,
    pub approved_at: u64,
}

#[cw_serde]
pub struct ApprovalsResponse {
    pub round_id: u64,
    pub split_version: u32,
    pub approvals: Vec<Approval>,
}

/// Set as the response data of `pay` and `pay_lines`.
#[cw_serde]
pub struct PayResult {
    pub round_id: u64,
    /// The cursor after this call.
    pub cursor: u32,
    pub paid_count: u32,
    pub skipped_count: u32,
    pub paid_amount: Uint128,
    /// Sum of the lines this call skipped, including lines skipped again.
    pub skipped_amount: Uint128,
    /// Lines paid or skipped in the round after this call.
    pub processed: u32,
    /// Every line is processed (paid or skipped). `close_round` may run
    /// before `pay_by` only if, besides, the round's `skipped` is zero.
    pub done: bool,
}

/// Set as the response data of `claim`.
#[cw_serde]
pub struct ClaimResult {
    pub round_id: u64,
    pub paid_count: u32,
    /// Leaves skipped in this call, including leaves skipped again.
    pub skipped_count: u32,
    pub paid_amount: Uint128,
    /// Sum of the leaves this call skipped, including leaves skipped again.
    pub skipped_amount: Uint128,
    /// Leaves paid or skipped in the round after this call.
    pub processed: u32,
    /// Every leaf is processed (paid or skipped).
    pub done: bool,
}

#[cw_serde]
pub struct ClaimStateResponse {
    pub round_id: u64,
    pub index: u32,
    pub state: LineState,
}

/// One Merkle-mode leaf already paid or skipped.
#[cw_serde]
pub struct ClaimStatus {
    pub index: u32,
    pub state: LineState,
}

#[cw_serde]
pub struct ClaimsResponse {
    pub round_id: u64,
    pub split_version: u32,
    pub claims: Vec<ClaimStatus>,
}

impl SkipReason {
    /// Stable snake_case name, used as the `reason` attribute of `tab_line_skipped`.
    pub fn name(&self) -> &'static str {
        match self {
            SkipReason::NoId => "no_id",
            SkipReason::Inactive => "inactive",
            SkipReason::Region => "region",
            SkipReason::Kyc => "kyc",
        }
    }
}

#[cfg(test)]
mod tests {
    use cosmwasm_std::{from_json, to_json_string};

    use super::*;

    /// A client reading a tab-rounds 0.3.0 `config` answer with this type gets
    /// what that contract does: version 1 trees only, and no funder cap.
    #[test]
    fn a_config_answer_from_before_0_4_0_reads_cleanly() {
        let old: ConfigResponse = from_json(r#"{"max_chunk":100}"#).unwrap();
        assert_eq!(
            old,
            ConfigResponse {
                max_chunk: 100,
                tree_versions: vec![1],
                max_funders: None,
            }
        );
        let new = ConfigResponse {
            max_chunk: 100,
            tree_versions: TREE_VERSIONS.to_vec(),
            max_funders: Some(MAX_FUNDERS),
        };
        assert_eq!(
            to_json_string(&new).unwrap(),
            r#"{"max_chunk":100,"tree_versions":[1,2],"max_funders":50}"#
        );
        assert_eq!(
            from_json::<ConfigResponse>(to_json_string(&new).unwrap()).unwrap(),
            new
        );
    }

    #[test]
    fn split_bytes_are_canonical() {
        let note = HexBinary::from([0xab; 32]);
        let text = String::from_utf8(split_bytes(
            7,
            2,
            &[
                ("me1a", Uint128::new(5), &note),
                ("me1b", Uint128::new(10), &note),
            ],
        ))
        .unwrap();
        let hex = "ab".repeat(32);
        assert_eq!(
            text,
            format!("tab-on-me/split/v1\n7\n2\nme1a 5 {hex}\nme1b 10 {hex}")
        );
        assert_ne!(split_hash(7, 2, &[]), split_hash(7, 3, &[]));
        let empty = String::from_utf8(split_bytes(1, 0, &[])).unwrap();
        assert_eq!(empty, "tab-on-me/split/v1\n1\n0");
    }

    #[test]
    fn skip_reason_json() {
        let state = LineState::Skipped {
            reason: SkipReason::NoId,
        };
        assert_eq!(
            to_json_string(&state).unwrap(),
            r#"{"skipped":{"reason":"no_id"}}"#
        );
        assert_eq!(to_json_string(&LineState::Paid).unwrap(), r#""paid""#);
        assert_eq!(SkipReason::Kyc.name(), "kyc");
    }
}
