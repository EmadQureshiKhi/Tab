use cosmwasm_std::{OverflowError, StdError, Uint128};
use cw_utils::PaymentError;
use thiserror::Error;

#[derive(Error, Debug, PartialEq)]
pub enum ContractError {
    /// Includes a failed registry or vault query, which aborts the call.
    #[error(transparent)]
    Std(#[from] StdError),

    #[error(transparent)]
    Payment(#[from] PaymentError),

    #[error(transparent)]
    Overflow(#[from] OverflowError),

    #[error("invalid {field} address {address:?}")]
    InvalidAddress { field: String, address: String },

    #[error("the notice must be {min} to {max} seconds, got {got}")]
    InvalidNotice { got: u64, min: u64, max: u64 },

    #[error("the credit grace must be shorter than the notice ({notice} seconds), got {got}")]
    InvalidCreditGrace { got: u64, notice: u64 },

    #[error("migrating from {stored} {reason}")]
    MigrateMsgMismatch { stored: String, reason: String },

    #[error("unknown service {service_id}")]
    ServiceUnknown { service_id: String },

    #[error("service {service_id} does not accept {denom}")]
    DenomNotAccepted { service_id: String, denom: String },

    #[error("only the owner of service {service_id} may do this")]
    NotServiceOwner { service_id: String },

    #[error("the amount must be above zero")]
    ZeroAmount,

    #[error("the free Bond is {free}, less than {amount}")]
    InsufficientFree { free: Uint128, amount: Uint128 },

    #[error("the vault requires {required} to stay free; this would leave {free_after}")]
    BelowRequired {
        required: Uint128,
        free_after: Uint128,
    },

    #[error("no withdrawal is pending")]
    NothingPending,

    #[error("the notice ends at {notice_ends}; the block time is {now}")]
    NoticeRunning { notice_ends: u64, now: u64 },

    #[error("only the vault may take from a Bond")]
    NotVault,

    #[error("{address} is a module account the bank refuses to pay")]
    BlockedRecipient { address: String },

    #[error("only curation may do this")]
    NotCuration,

    #[error("the vault is already set")]
    VaultAlreadySet,

    #[error("at most {max} replaced vaults may still hold exposure; release the empty ones first")]
    TooManyRetiring { max: usize },

    #[error("no replaced vault is empty yet")]
    NothingToRelease,

    #[error("{address} is not a retiring vault")]
    NotRetiring { address: String },

    #[error("{address} answers as a vault must, so it cannot be removed")]
    VaultAnswers { address: String },

    #[error("a removal names a valid service id and denom on which the vault does not answer as it must")]
    InvalidWitness,

    #[error("{address} cannot be the vault: its admin must be the registry, so curation can always migrate it")]
    VaultAdminNotRegistry { address: String },

    #[error("no vault removal is proposed")]
    NoRemovalProposal,

    #[error("the retiring vault can be removed from {remove_after}; the block time is {now}")]
    RemovalDelayRunning { remove_after: u64, now: u64 },

    #[error("the vault does not answer; the withdrawal can go ahead without it from {until}")]
    VaultUnresponsive { until: u64 },

    #[error("{address} is not a vault: it is not a contract or does not answer required_bond")]
    NotAVault { address: String },

    #[error("no vault is proposed")]
    NoVaultProposal,

    #[error("the proposed vault can be accepted from {accept_after}; the block time is {now}")]
    VaultDelayRunning { accept_after: u64, now: u64 },

    #[error("the registry's curation changed since the vault was proposed")]
    CurationChanged,

    #[error("the Bond holds {available} free and pending, less than {amount}")]
    InsufficientBond { available: Uint128, amount: Uint128 },

    #[error("the bond cannot pay itself")]
    RecipientIsBond,

    #[error("at most {max} services per query, got {got}")]
    TooManyServices { got: usize, max: usize },

    #[error("service {service_id} is listed twice")]
    DuplicateService { service_id: String },

    #[error("this code migrates {expected}, not {found}")]
    WrongContract { expected: String, found: String },

    #[error("the stored state does not match this code's layout at version {version}: bump the version and migrate it")]
    MigrateLayout { version: String },
}
