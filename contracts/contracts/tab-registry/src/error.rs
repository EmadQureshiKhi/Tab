use cosmwasm_std::{OverflowError, StdError};
use cw_utils::PaymentError;
use me_id::MeIdError;
use thiserror::Error;

#[derive(Error, Debug, PartialEq)]
pub enum ContractError {
    #[error(transparent)]
    Std(#[from] StdError),

    /// An ME ID read failed other than "not found"; the whole call aborts.
    #[error(transparent)]
    MeId(#[from] MeIdError),

    #[error(transparent)]
    Payment(#[from] PaymentError),

    #[error(transparent)]
    Overflow(#[from] OverflowError),

    #[error("invalid {field} address {address:?}")]
    InvalidAddress { field: String, address: String },

    #[error("service id {service_id:?} must match [a-z0-9._-]{{3,64}}")]
    InvalidServiceId { service_id: String },

    #[error("service {service_id} is already registered")]
    ServiceExists { service_id: String },

    #[error("unknown service {service_id}")]
    ServiceUnknown { service_id: String },

    #[error(
        "{address} has no ME ID as a main address; register from the main address of an ME ID"
    )]
    NoMeId { address: String },

    #[error("the ME ID of {address} is not active")]
    MeIdInactive { address: String },

    #[error("the ME ID of {address} is at KYC level {level}; level 1 or higher is needed")]
    KycTooLow { address: String, level: u8 },

    #[error("a service needs 1 to {max} collections, got {got}")]
    CollectionCount { got: usize, max: usize },

    #[error("invalid denom {denom:?}")]
    InvalidDenom { denom: String },

    #[error("denom {denom} is listed twice")]
    DuplicateDenom { denom: String },

    #[error("collection address {address} is a module account the bank refuses to pay")]
    BlockedCollection { address: String },

    #[error("at most {max} prices per message, got {got}")]
    TooManyPrices { got: usize, max: usize },

    #[error("a price change needs at least one entry")]
    NoPrices,

    #[error("tool name {tool:?} must match [a-z0-9._-]{{1,64}}")]
    InvalidTool { tool: String },

    #[error("the price of {tool} in {denom} must be above zero")]
    ZeroPrice { tool: String, denom: String },

    #[error("the price of {tool} in {denom} is listed twice")]
    DuplicatePrice { tool: String, denom: String },

    #[error("denom {denom} is not accepted by this service")]
    DenomNotAccepted { denom: String },

    #[error("denom {denom} still has prices; remove them before dropping it")]
    DenomHasPrices { denom: String },

    #[error("windows must satisfy 0 < dispute ({dispute}) <= settlement ({settlement}) <= {max}")]
    InvalidWindows {
        settlement: u64,
        dispute: u64,
        max: u64,
    },

    #[error("the timelock must be 1 to {max} seconds, got {got}")]
    InvalidTimelock { got: u64, max: u64 },

    #[error("the timelock floor must be 1 to the timelock ({timelock} seconds), got {got}")]
    InvalidMinTimelock { got: u64, timelock: u64 },

    #[error("the timelock cannot go below its floor of {min} seconds, got {got}")]
    TimelockBelowFloor { got: u64, min: u64 },

    #[error("the maximum settlement window must be 1 to {max} seconds, got {got}")]
    InvalidMaxSettlementWindow { got: u64, max: u64 },

    #[error("the migrate delay must be 1 to {max} seconds, got {got}")]
    InvalidMigrateDelay { got: u64, max: u64 },

    #[error("upgrades were renounced: no Tab contract can be migrated")]
    UpgradesRenounced,

    #[error("{address} has the wasm admin {admin}, not the registry, so renouncing would leave it upgradable")]
    ForeignAdmin { address: String, admin: String },

    #[error("migrating from {stored} {reason}")]
    MigrateMsgMismatch { stored: String, reason: String },

    #[error("cannot migrate from {stored} to {new}")]
    MigrateVersion { stored: String, new: String },

    #[error("the stored state does not match this code's layout at version {version}: bump the version and migrate it")]
    MigrateLayout { version: String },

    #[error("a {kind} change does not apply to this target")]
    WrongTarget { kind: String },

    #[error("only the owner of service {service_id} may queue this change")]
    NotServiceOwner { service_id: String },

    #[error("only curation may do this")]
    NotCuration,

    #[error("only the proposer or the current curation may cancel change {change_id}")]
    NotProposerOrCuration { change_id: u64 },

    #[error("no queued change {change_id}")]
    ChangeUnknown { change_id: u64 },

    #[error("change {change_id} applies from {eta}; the block time is {now}")]
    TimelockPending { change_id: u64, eta: u64, now: u64 },

    #[error("at most {max} tools per billing query, got {got}")]
    TooManyTools { got: usize, max: usize },

    #[error("this code migrates {expected}, not {found}")]
    WrongContract { expected: String, found: String },

    #[error("the {field} {address} is not a contract")]
    NotAContract { field: String, address: String },

    #[error("collection address {address} is the registry or a Tab contract")]
    CollectionIsTabContract { address: String },

    #[error("the tier change names owner DID {expected}, but the service's owner is {found}")]
    OwnerDidMismatch { expected: String, found: String },

    #[error("{address} now holds another ME ID than the one that registered the service")]
    OwnerDidChanged { address: String },

    #[error("change {change_id} was queued by an earlier curation and can no longer apply")]
    ProposerNotCuration { change_id: u64 },

    #[error("change {change_id} expired at {expires_at}; the block time is {now}")]
    ChangeExpired {
        change_id: u64,
        expires_at: u64,
        now: u64,
    },

    #[error("change {change_id} can still apply until {expires_at}; the block time is {now}")]
    NotExpired {
        change_id: u64,
        expires_at: u64,
        now: u64,
    },

    #[error("at most {max} changes of one kind may wait for one target")]
    TooManyQueued { max: usize },

    #[error("at most {max} Tab contracts, got {got}")]
    TooManyTabContracts { got: usize, max: usize },

    #[error("Tab contract {address} is listed twice")]
    DuplicateTabContract { address: String },

    #[error("the registry is always migratable and is not listed among the Tab contracts")]
    RegistryInTabContracts,

    #[error("{address} is neither the registry nor a listed Tab contract")]
    NotTabContract { address: String },

    #[error("the new code id must be above zero")]
    InvalidCodeId,

    #[error("no code is stored under id {code_id}")]
    CodeUnknown { code_id: u64 },

    #[error("change {change_id} already changes the price of {tool} in {denom}; cancel it first")]
    PriceChangeQueued {
        tool: String,
        denom: String,
        change_id: u64,
    },

    #[error("the migrate message is {got} bytes; at most {max}")]
    MigrateMsgTooLarge { got: usize, max: usize },

    #[error("a book terms change sets at least one term")]
    NoBookTerms,

    #[error("invalid book terms: {reason}")]
    InvalidBookTerms { reason: String },

    #[error("{address} is not a tab-book")]
    NotTheBook { address: String },
}
