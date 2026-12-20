use cosmwasm_std::{StdError, Uint128};
use cw_utils::PaymentError;
use me_id::MeIdError;
use tab_types::MultiSendError;
use thiserror::Error;

/// Every way a rounds message can fail. Each failure reverts the whole transaction.
#[derive(Error, Debug, PartialEq)]
pub enum ContractError {
    #[error(transparent)]
    Std(#[from] StdError),

    /// An ME ID read failed other than "not found"; the call is retried later.
    #[error(transparent)]
    MeId(#[from] MeIdError),

    #[error(transparent)]
    MultiSend(#[from] MultiSendError),

    #[error(transparent)]
    Payment(#[from] PaymentError),

    #[error("max_chunk must be at least 1")]
    ZeroChunk,

    #[error("cannot migrate a {contract} contract to tab-rounds")]
    MigrateWrongContract { contract: String },

    #[error("cannot migrate tab-rounds from version {from} back to {to}")]
    MigrateDowngrade { from: String, to: String },

    #[error("the stored state does not match this code's layout at version {version}: bump the version and migrate it")]
    MigrateLayout { version: String },

    #[error("cannot migrate tab-rounds from version {from}: the oldest this code migrates from is {oldest}")]
    MigrateUnsupported { from: String, oldest: String },

    #[error("version {version:?} is not major.minor.patch")]
    InvalidVersion { version: String },

    #[error("round {round_id} does not exist")]
    RoundNotFound { round_id: u64 },

    #[error("only the round's creator may do this")]
    NotCreator,

    #[error("{address} is not an approver of this round")]
    NotApprover { address: String },

    #[error("cannot {action} a round that is {status}")]
    InvalidStatus { action: String, status: String },

    #[error("the approval window closed at {approve_by}")]
    ApprovalWindowClosed { approve_by: u64 },

    #[error("the payout window closed at {pay_by}")]
    PayWindowClosed { pay_by: u64 },

    #[error(
        "the round cannot close before {from}: quorum may still come, or lines are pending or skipped"
    )]
    CannotCloseYet { from: u64 },

    // ------------------------------------------------------------ create_round
    #[error("invalid denom {denom:?}")]
    InvalidDenom { denom: String },

    #[error("invalid region {region:?}: expected [a-z0-9_]{{1,32}}")]
    InvalidRegion { region: String },

    #[error("min_kyc must be 1 to 5, got {min_kyc}")]
    InvalidMinKyc { min_kyc: u8 },

    #[error("a round needs {min} to {max} approvers, got {got}")]
    InvalidApproverCount { got: usize, min: usize, max: usize },

    #[error("{address} is listed as an approver more than once (DID {did})")]
    DuplicateApprover { address: String, did: String },

    #[error("quorum must be {min} to {approvers}, got {quorum}")]
    InvalidQuorum {
        quorum: u32,
        min: u32,
        approvers: u32,
    },

    #[error("approve_by ({approve_by}) must be after now ({now})")]
    ApproveByNotAfterNow { approve_by: u64, now: u64 },

    #[error("approve_by ({approve_by}) may be at most 21 days away, by {latest}")]
    ApproveByTooLate { approve_by: u64, latest: u64 },

    #[error(
        "pay_by ({pay_by}) must leave a pay window of at least 60 seconds, so from {earliest}"
    )]
    PayWindowTooShort { pay_by: u64, earliest: u64 },

    #[error("pay_by ({pay_by}) may leave a pay window of at most 7 days, so by {latest}")]
    PayWindowTooLong { pay_by: u64, latest: u64 },

    #[error("refund_to cannot be this contract")]
    RefundToContract,

    #[error("the title must be 1 to {max} bytes of printable text, not only spaces")]
    InvalidTitle { max: usize },

    #[error("{field} must be a 32-byte hash")]
    InvalidHash { field: String },

    // ------------------------------------------------------------ identity
    #[error("{address} has no ME ID; use the main ME Pass address")]
    NoMeId { address: String },

    #[error("the ME ID of {address} is not active")]
    MeIdInactive { address: String },

    #[error("the ME ID of {address} is in region {region:?}, not {expected:?}")]
    WrongRegion {
        address: String,
        region: String,
        expected: String,
    },

    #[error("the ME ID of {address} is at KYC level {level}; at least {min} is needed")]
    KycTooLow { address: String, level: u8, min: u8 },

    #[error("the ME ID of {address} now has DID {live}, not the recorded {recorded}")]
    ApproverDidChanged {
        address: String,
        recorded: String,
        live: String,
    },

    // ------------------------------------------------------------ lines
    #[error("append between 1 and {max} lines per call, got {got}")]
    InvalidLineCount { got: usize, max: usize },

    #[error("a round holds at most {max} lines")]
    TooManyLines { max: u32 },

    #[error("invalid address {address:?}: {reason}")]
    InvalidAddress { address: String, reason: String },

    #[error("{address} is a module account the bank refuses to pay")]
    BlockedRecipient { address: String },

    #[error("the line for {address} has a zero amount")]
    ZeroAmount { address: String },

    #[error("{address} already has line {line} in this split")]
    DuplicateAddress { address: String, line: u32 },

    #[error("DID {did} of {address} already has line {line} in this split")]
    DuplicatePayee {
        address: String,
        did: String,
        line: u32,
    },

    #[error("the split has no lines")]
    EmptySplit,

    #[error("the split totals {total} but the pool holds {pool}")]
    SplitExceedsPool { total: Uint128, pool: Uint128 },

    // ------------------------------------------------------------ approvals
    #[error("the hash does not name the sealed split")]
    SplitHashMismatch,

    #[error("this approver already approved split version {split_version}")]
    AlreadyApproved { split_version: u32 },

    #[error("this approver has no approval to revoke")]
    NotApproved,

    // ------------------------------------------------------------ pay
    #[error("limit must be 1 to {max}, got {got}")]
    InvalidLimit { got: u32, max: u32 },

    #[error("every line is already processed; close the round")]
    NothingToPay,

    #[error("give 1 to {max} line indices, got {got}")]
    InvalidIndexCount { got: usize, max: usize },

    #[error("line {index} is listed twice")]
    DuplicateIndex { index: u32 },

    #[error("the split has no line {index}")]
    LineNotFound { index: u32 },

    #[error("line {index} is already paid")]
    LineAlreadyPaid { index: u32 },

    // ------------------------------------------------------------ merkle mode
    #[error("cannot {action} a round in {mode} mode")]
    WrongMode { action: String, mode: String },

    #[error("a tree holds 1 to {max} lines, got {got}")]
    InvalidTreeSize { got: u32, max: u32 },

    #[error("the tree's total must be above zero")]
    ZeroTotal,

    #[error("give 1 to {max} claims, got {got}")]
    InvalidClaimCount { got: usize, max: usize },

    #[error("the proof of leaf {index} does not lead to the sealed root")]
    InvalidProof { index: u32 },

    #[error("the DID of leaf {index} must be 1 to {max} bytes of printable text")]
    InvalidDid { index: u32, max: usize },

    #[error("claims would pass the sealed total of {total}")]
    ClaimsExceedTotal { total: Uint128 },

    #[error("tree version {version} is not known: seal a version 1 or 2 tree")]
    InvalidTreeVersion { version: u32 },

    #[error("a version 2 tree needs its top_hash")]
    MissingTopHash,

    #[error("a version 1 tree takes no top_hash")]
    UnexpectedTopHash,

    #[error("the root is not the version 2 root of this top hash and a total of {total}")]
    RootNotOverTotal { total: Uint128 },

    // ------------------------------------------------------------ contributions
    #[error("this round already has {max} contributors, the most a round holds; only they can add to it")]
    TooManyFunders { max: u32 },
}
