use cosmwasm_std::{StdError, Uint128};
use cw_utils::PaymentError;
use me_id::MeIdError;
use tab_types::MultiSendError;
use thiserror::Error;

/// Every way a tab-book message can fail as a whole.
///
/// A refused `record_deliveries` item is not an error: it is skipped with a
/// reject code (`tab_types::codes::RejectCode`) and the rest of the batch applies.
#[derive(Error, Debug, PartialEq)]
pub enum ContractError {
    #[error("{0}")]
    Std(#[from] StdError),

    #[error("{0}")]
    Payment(#[from] PaymentError),

    /// An ME ID read failed in a way other than "not found"; nothing is charged or refused.
    #[error("{0}")]
    MeId(#[from] MeIdError),

    #[error("{0}")]
    MultiSend(#[from] MultiSendError),

    #[error("invalid configuration: {reason}")]
    InvalidConfig { reason: String },

    #[error("unauthorised: {reason}")]
    Unauthorized { reason: String },

    // ------------------------------------------------------------- identity
    #[error("{address} has no ME ID as a main address")]
    NoMeId { address: String },

    #[error("the ME ID of {address} is inactive or at KYC level 0")]
    MeIdNotEligible { address: String },

    #[error("DID {did} already has an owner")]
    OwnerExists { did: String },

    #[error("no owner is registered for DID {did}")]
    OwnerUnknown { did: String },

    #[error("{address} is not a registered owner")]
    NotOwner { address: String },

    #[error("{did} is not the sender's own ME ID: settle_own and settle_batch_own pay only the sender's own tabs")]
    NotOwnTab { did: String },

    #[error("{address} is already an owner or an agent and cannot take another role")]
    AddressInUse { address: String },

    #[error("the owner is frozen")]
    OwnerFrozen {},

    #[error("the owner is already frozen")]
    AlreadyFrozen {},

    #[error("the owner is not frozen")]
    NotFrozen {},

    #[error("a guardian must differ from the owner's main address")]
    GuardianIsOwner {},

    // ------------------------------------------------------------- agents
    #[error("{agent} is already an agent")]
    AgentExists { agent: String },

    #[error("at most {max} unrevoked agents per person: revoke one first")]
    TooManyAgents { max: usize },

    #[error("{address} is not an agent")]
    AgentUnknown { address: String },

    #[error("agent {agent} belongs to another owner")]
    AgentNotYours { agent: String },

    #[error("agent {agent} is revoked")]
    AgentRevoked { agent: String },

    #[error("agent {agent} has expired")]
    AgentExpired { agent: String },

    #[error("invalid public key: {reason}")]
    InvalidPubkey { reason: String },

    #[error("the agent key did not sign its consent to be added for this person")]
    InvalidAgentSignature {},

    #[error("the public key belongs to {derived}, not {agent}")]
    PubkeyMismatch { agent: String, derived: String },

    #[error("expiry {expiry} must be after the block time {now}")]
    InvalidExpiry { expiry: u64, now: u64 },

    #[error("at most {max} caps per agent")]
    TooManyCaps { max: usize },

    #[error("denom {denom} appears twice in the caps")]
    DuplicateCapDenom { denom: String },

    #[error("invalid denom {denom:?}")]
    InvalidDenom { denom: String },

    #[error("invalid label: at most {max} bytes of text without control characters")]
    InvalidLabel { max: usize },

    #[error("invalid service id {service_id:?}")]
    InvalidServiceId { service_id: String },

    #[error("no service {service_id}")]
    ServiceUnknown { service_id: String },

    #[error("service {service_id} does not accept {denom}")]
    DenomNotAccepted { service_id: String, denom: String },

    #[error("at most {max} counterparties per person and denom")]
    TooManyCounterparties { max: usize },

    #[error("an agent's services are 1 to {max} distinct service ids, or [\"*\"] for any")]
    InvalidServices { max: usize },

    #[error("this agent may not authorise {service_id}: its owner listed the services it may")]
    ServiceNotAllowed { service_id: String },

    #[error("no authorisation for {service_id} in {denom}")]
    AuthorisationUnknown { service_id: String, denom: String },

    #[error("no such delegate key")]
    DelegateUnknown {},

    #[error("at most {max} live delegates per agent")]
    TooManyDelegates { max: usize },

    // ------------------------------------------------------------- metering
    #[error("a batch takes 1 to {max} items, got {got}")]
    BatchSize { got: usize, max: usize },

    #[error("the sender is not the operator of service {service_id}")]
    NotOperator { service_id: String },

    #[error("no item names a service the sender operates")]
    NoServiceOperated {},

    #[error("service {service_id} is paused")]
    ServicePaused { service_id: String },

    #[error("{service_id} is not a counterparty in {denom}")]
    CounterpartyUnknown { service_id: String, denom: String },

    #[error("{service_id} cannot be removed: {reason}")]
    CounterpartyInUse { service_id: String, reason: String },

    // ------------------------------------------------------------- settlement
    #[error("no tab for {did} with {service_id} in {denom}")]
    TabUnknown {
        did: String,
        service_id: String,
        denom: String,
    },

    #[error("through_seq {through_seq} must be in {from_seq}..={last_seq}")]
    InvalidRange {
        from_seq: u64,
        through_seq: u64,
        last_seq: u64,
    },

    #[error("funds in {denom}: expected {expected}, got {got}")]
    FundsMismatch {
        denom: String,
        expected: Uint128,
        got: Uint128,
    },

    #[error("invalid prepay reference")]
    InvalidRef {},

    #[error("{address} cannot receive funds (blocked module account)")]
    BlockedAddress { address: String },

    #[error("{address} is a Tab contract and is never paid as a service")]
    TabContractDestination { address: String },

    #[error("no delivery {seq} on this tab")]
    DeliveryUnknown { seq: u64 },

    #[error("delivery {seq} is already settled")]
    DeliverySettled { seq: u64 },

    #[error("delivery {seq} is not open")]
    DeliveryNotOpen { seq: u64 },

    #[error("delivery {seq} is not overdue before {settle_by}")]
    NotOverdue { seq: u64, settle_by: u64 },

    #[error("this tab is already marked delinquent at delivery {seq}")]
    AlreadyDelinquent { seq: u64 },

    #[error("financing must move forward: through_seq {through_seq} is not above {floor}")]
    FinanceRange { through_seq: u64, floor: u64 },

    // ------------------------------------------------------------- disputes
    #[error("a hash must be 32 bytes")]
    InvalidHash {},

    #[error("the dispute window of delivery {seq} closed at {dispute_by}")]
    DisputeWindowClosed { seq: u64, dispute_by: u64 },

    #[error("disputes would reach {disputed} of {unsettled} unsettled, above {cap_bps} bps")]
    DisputeCapExceeded {
        disputed: Uint128,
        unsettled: Uint128,
        cap_bps: u16,
    },

    #[error("at most {max} open disputes per tab")]
    TooManyOpenDisputes { max: u32 },

    #[error("no dispute on delivery {seq}")]
    DisputeUnknown { seq: u64 },

    #[error("delivery {seq} already has a dispute")]
    DisputeExists { seq: u64 },

    #[error("the dispute is {status}, not {expected}")]
    DisputeStatus { status: String, expected: String },

    #[error("the dispute deadline passed at {deadline}")]
    DisputeDeadlinePassed { deadline: u64 },

    #[error("the dispute deadline {deadline} has not passed")]
    DisputeNotExpired { deadline: u64 },

    // ------------------------------------------------------------- cover pool
    #[error("the book gives no credit in {denom}, so it keeps no cover pool in it")]
    DenomWithoutCredit { denom: String },

    #[error("this tab is not marked delinquent")]
    NotDelinquent {},

    #[error("nothing to cover: no overdue delivery is left uncovered (up to the baseline), or the pool is empty")]
    NothingToCover {},

    #[error("service {service_id} is not curated: only a curated service may claim cover")]
    CoverNotCurated { service_id: String },

    #[error("service {service_id} is owned by the person whose tab it is: a person's own service never draws cover for their tab")]
    CoverOwnService { service_id: String },

    #[error("the cover pool paid the service for this tab; it is paid back before the tab can be financed")]
    CoveredTab {},

    // ------------------------------------------------------------- vault and admin
    #[error("no vault is set")]
    VaultUnset {},

    #[error("the vault is already set")]
    VaultAlreadySet {},

    #[error("the vault must pay the service at least {min} for face {face}, not {paid}")]
    FinanceUnderpaid {
        face: Uint128,
        paid: Uint128,
        min: Uint128,
    },

    #[error("another vault financed this tab's unsettled range; it is repaid first")]
    FinancedByAnother {},

    #[error("no money is held for vault hook {id}")]
    VaultHookUnknown { id: u64 },

    #[error("no vault is proposed")]
    NoPendingVault {},

    #[error("the proposed vault can be accepted from {eta}")]
    VaultNotReady { eta: u64 },

    #[error("curation changed since the vault was proposed; propose it again")]
    CurationChanged {},

    #[error("{address} is not a contract")]
    NotAContract { address: String },

    #[error("cannot migrate from contract {stored}")]
    MigrateFromOther { stored: String },

    #[error("cannot migrate from version {stored} to {new}")]
    MigrateVersion { stored: String, new: String },

    #[error("the stored state does not match this code's layout at version {version}: bump the version and migrate it")]
    MigrateLayout { version: String },

    #[error("cannot migrate from version {stored}: every tab-book on chain runs {oldest} or later, and older layouts are not read")]
    MigrateUnsupported { stored: String, oldest: String },

    #[error("the tab of {did} with {service_id} in {denom} still has prepaid credit, which this version no longer keeps")]
    LegacyCredit {
        did: String,
        service_id: String,
        denom: String,
    },

    #[error("arithmetic overflow")]
    Overflow {},
}

impl ContractError {
    pub(crate) fn unauthorized(reason: impl Into<String>) -> Self {
        ContractError::Unauthorized {
            reason: reason.into(),
        }
    }
}

impl From<cosmwasm_std::OverflowError> for ContractError {
    fn from(_: cosmwasm_std::OverflowError) -> Self {
        ContractError::Overflow {}
    }
}
