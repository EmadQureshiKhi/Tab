use cosmwasm_std::{
    CheckedFromRatioError, CheckedMultiplyRatioError, OverflowError, StdError, Uint128,
};
use cw_utils::PaymentError;
use thiserror::Error;

#[derive(Error, Debug, PartialEq)]
pub enum ContractError {
    #[error("{0}")]
    Std(#[from] StdError),

    #[error("{0}")]
    Overflow(#[from] OverflowError),

    #[error("{0}")]
    MultiplyRatio(#[from] CheckedMultiplyRatioError),

    #[error("{0}")]
    FromRatio(#[from] CheckedFromRatioError),

    #[error("{0}")]
    Payment(#[from] PaymentError),

    #[error("shares: {0}")]
    Shares(#[from] cw20_base::ContractError),

    #[error("unauthorized: {reason}")]
    Unauthorized { reason: String },

    #[error("invalid {field}: {reason}")]
    Invalid { field: String, reason: String },

    #[error("this vault lends {expected} only, not {got}")]
    WrongDenom { expected: String, got: String },

    #[error("{address} cannot receive funds (a module account the bank refuses to pay)")]
    BlockedAddress { address: String },

    #[error("{contract} is not the vault's: it has no vault set to this contract yet")]
    VaultNotWired { contract: String },

    // ------------------------------------------------------------ lenders
    #[error("the deposit is too small to mint a share")]
    ZeroShares {},

    #[error("the first deposit must be at least {min}: it locks 1000 shares for good")]
    FirstDepositTooSmall { min: Uint128 },

    #[error("the vault's assets are all lost; it takes no deposit")]
    AssetsLost {},

    #[error("amount must be above zero")]
    ZeroAmount {},

    #[error("shares cannot be sent to the vault itself; use request_redeem")]
    SharesToVault {},

    #[error("{recipient} already has every lot of received held shares in use, all ending before {until}; send shares that are not held, or send these once one of its lots ends")]
    ReceiverLotsFull { recipient: String, until: u64 },

    #[error("{held} of the sender's shares are held, the last of them until {until}; only the others can be queued")]
    HoldRunning { held: Uint128, until: u64 },

    #[error("nothing to withdraw")]
    NothingToWithdraw {},

    #[error("no write-down {id}")]
    WriteDownUnknown { id: u64 },

    #[error("nothing to claim from write-down {id}")]
    NothingToClaim { id: u64 },

    // ------------------------------------------------------------ financing
    #[error("no such service: {service_id}")]
    ServiceUnknown { service_id: String },

    #[error("service {service_id} is not curated; only curated services may take advances")]
    NotCurated { service_id: String },

    #[error("service {service_id} is paused")]
    ServicePaused { service_id: String },

    #[error("the person is delinquent; advances wait until they settle")]
    PersonDelinquent {},

    #[error("the person is frozen; advances wait until they unfreeze")]
    PersonFrozen {},

    #[error("this tab was written down; it takes no new advance")]
    WrittenDown {},

    #[error("through_seq {through_seq} must be above {floor} and at most {last_seq}")]
    InvalidRange {
        through_seq: u64,
        floor: u64,
        last_seq: u64,
    },

    #[error("nothing to advance: face {face} gives no cash after the discount")]
    NothingToAdvance { face: Uint128 },

    #[error("redemptions are waiting in the queue; cash goes to them before any advance")]
    QueueWaiting {},

    #[error("not enough idle cash: {needed} needed, {idle} idle")]
    InsufficientIdle { needed: Uint128, idle: Uint128 },

    #[error(
        "the service's Bond covers at most {allowed} of advanced cash; this would make it {after}"
    )]
    BondCoverExceeded { allowed: Uint128, after: Uint128 },

    #[error("one person may use at most {allowed} of the vault; this would make it {after}")]
    DidCapExceeded { allowed: Uint128, after: Uint128 },

    #[error("nothing owed to service {service_id}")]
    NothingToPay { service_id: String },

    // ------------------------------------------------------------ losses
    #[error("the vault holds no financed tab for this person and service")]
    NoPosition {},

    #[error("delivery {seq} is not a financed delivery whose dispute the owner won")]
    NotALoss { seq: u64 },

    #[error("the loss on delivery {seq} is already recorded")]
    LossRecorded { seq: u64 },

    #[error("nothing financed on this tab is unpaid")]
    NothingOverdue {},

    #[error("this tab's unpaid financed deliveries belong to another vault")]
    FinancedByAnother {},

    #[error(
        "delivery {seq} is not an unpaid delivery this vault financed that is still owed in cash"
    )]
    NotOwed { seq: u64 },

    #[error("a financed delivery before {seq} is still owed in cash; name the oldest")]
    EarlierOwed { seq: u64 },

    #[error("the tab can be written down from {from}")]
    TooEarly { from: u64 },

    // ------------------------------------------------------------ parameters
    #[error("no parameters are proposed")]
    NoPendingParams {},

    #[error("the proposed parameters can apply from {eta}")]
    ParamsNotReady { eta: u64 },

    #[error("the proposed parameters expired at {expired_at}; propose them again")]
    ParamsExpired { expired_at: u64 },

    #[error("curation changed since the parameters were proposed; propose them again")]
    CurationChanged {},

    // ------------------------------------------------------------ migrate
    #[error("cannot migrate from {found}, expected {expected}")]
    WrongContract { expected: String, found: String },
}

impl ContractError {
    pub fn unauthorized(reason: impl Into<String>) -> Self {
        ContractError::Unauthorized {
            reason: reason.into(),
        }
    }

    pub fn invalid(field: &str, reason: impl Into<String>) -> Self {
        ContractError::Invalid {
            field: field.to_string(),
            reason: reason.into(),
        }
    }
}
