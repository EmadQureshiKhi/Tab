//! `tab-rounds`: community payout rounds. An AI drafts a split from task
//! records, a quorum of verified approvers approves that exact split, and the
//! contract pays only active ME IDs of the round's region in one `multi_send`
//! per chunk.
//!
//! Lifecycle: `Open` (created, no split) -> `Drafting` (split proposed, lines
//! being appended) -> `Sealed` (total fixed, `split_hash` set) -> `Approved`
//! (quorum reached; `pay` runs from a cursor) -> `Closed`. `Cancelled` from
//! `Open`, `Drafting` or `Sealed` by the creator.
//! A new `propose_split` (before quorum) clears every line and approval and
//! raises `split_version`.
//!
//! Where ME ID is read live: `create_round` (creator and each approver),
//! `append_lines` (each payee), `approve_split` (the approver), and `pay`
//! (each payee again, so an ID that became inactive or moved region after
//! sealing is skipped). Never read: `fund`, `close_round`, `cancel_round`,
//! refunds.
//!
//! Invariant: paid + skipped + refunded = pool, and each line is paid at most once.
//! The member list of a community (`megroup`) cannot be read by a contract;
//! a draft built from it puts only its hash on chain (`records_hash`).

use cosmwasm_schema::{cw_serde, QueryResponses};
use cosmwasm_std::{Addr, HexBinary, Uint128};
use sha2::{Digest, Sha256};

/// Most approvers per round.
pub const MAX_APPROVERS: usize = 9;
/// Most lines per round in this build.
pub const MAX_LINES: u32 = 200;
/// Most lines per `append_lines`, so one execute reads at most 50 ME IDs.
pub const MAX_LINES_PER_APPEND: usize = 50;
/// Most lines one `pay` processes, so one execute reads at most 50 ME IDs.
pub const MAX_PAY_PER_CALL: u32 = 50;
/// KYC level a round requires when `min_kyc` is not given.
pub const DEFAULT_MIN_KYC: u8 = 1;
/// First line of the canonical split bytes.
pub const SPLIT_DOMAIN: &str = "tab-on-me/split/v1";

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
    /// The creator needs an active ME ID. `region` is a region id such as `ken`;
    /// `min_kyc` 1 to 5 (default 1); 1 to 9 approvers, each an active ME ID in
    /// any region, counted once per DID; `1 <= quorum <= approvers`;
    /// `now < approve_by <= pay_by`; `title` up to 128 characters; `purpose_hash` 32 bytes.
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
    },
    /// Adds the one attached coin (in the round's denom) to the pool. Anyone,
    /// before the round is approved; no ME ID read. Leftovers always go to `refund_to`.
    Fund { round_id: u64 },
    /// Opens a new split version. The creator, before quorum.
    ProposeSplit {
        round_id: u64,
        /// SHA-256 of the task records the draft was built from.
        records_hash: HexBinary,
        /// SHA-256 of the AI draft as reviewed.
        draft_hash: HexBinary,
    },
    /// Adds up to 50 lines to the current draft. The creator. Each line is
    /// refused (failing the message) for an invalid address, a blocked module
    /// account (`accounts::is_blocked_module_account`), a zero amount, a
    /// DID already in the split, no ME ID, an inactive ID, the wrong region or
    /// too low a KYC level; the drafter filters these first, so this is a backstop.
    AppendLines {
        round_id: u64,
        lines: Vec<LineInput>,
    },
    /// Fixes the split: checks the total against the pool and sets `split_hash`.
    /// The creator. Reads no ME ID (lines were checked on append).
    SealSplit { round_id: u64 },
    /// Approves the sealed split with this exact hash. An approver with an active ME ID.
    ApproveSplit {
        round_id: u64,
        split_hash: HexBinary,
    },
    /// Withdraws the sender's approval, before quorum.
    RevokeApproval { round_id: u64 },
    /// Pays up to `limit` lines (default and most 50) from the cursor, after
    /// quorum and before `pay_by`. Anyone. Each payee's ME ID is read again;
    /// eligible lines go into `multi_send` messages, the others are marked
    /// skipped with a reason. The cursor moves only if the transaction succeeds.
    /// An ME ID read that fails other than "not found" aborts the call, so the
    /// keeper retries it, with a smaller `limit` if needed.
    /// Sets the response data to a `PayResult`.
    Pay { round_id: u64, limit: Option<u32> },
    /// Refunds the remainder (skipped lines and anything unallocated) to
    /// `refund_to` and closes the round. Anyone, once every line is processed,
    /// or after `approve_by` without quorum, or after `pay_by`.
    CloseRound { round_id: u64 },
    /// Refunds the whole pool to `refund_to`. The creator, before quorum.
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
}

#[cw_serde]
pub struct ConfigResponse {
    pub max_chunk: u32,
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
    pub approvers: Vec<Approver>,
    pub quorum: u32,
    pub approve_by: u64,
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
    /// Next line index `pay` processes.
    pub cursor: u32,
    pub paid: Uint128,
    pub skipped: Uint128,
    pub refunded: Uint128,
    pub approvals: u32,
    pub status: RoundStatus,
    pub created_at: u64,
}

#[cw_serde]
pub struct RoundResponse {
    pub round: RoundInfo,
}

#[cw_serde]
pub struct RoundsResponse {
    pub rounds: Vec<RoundInfo>,
}

/// Why `pay` skipped a line.
#[cw_serde]
pub enum SkipReason {
    /// The address has no ME ID any more.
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
    Skipped { reason: SkipReason },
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

/// Set as the response data of `pay`.
#[cw_serde]
pub struct PayResult {
    pub round_id: u64,
    /// The cursor after this call.
    pub cursor: u32,
    pub paid_count: u32,
    pub skipped_count: u32,
    pub paid_amount: Uint128,
    /// Every line is processed; `close_round` may run.
    pub done: bool,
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
    use cosmwasm_std::to_json_string;

    use super::*;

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
