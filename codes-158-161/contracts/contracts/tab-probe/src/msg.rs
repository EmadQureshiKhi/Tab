use cosmwasm_schema::{cw_serde, QueryResponses};
use cosmwasm_std::{Binary, Uint128};
use me_id::Lookup;

/// Takes no settings.
#[cw_serde]
pub struct InstantiateMsg {}

/// Takes no settings.
#[cw_serde]
pub struct MigrateMsg {}

#[cw_serde]
pub enum ExecuteMsg {
    /// Reads the sender's ME ID live and emits it as attributes:
    /// `found`, `did`, `active`, `kyc_level`, `region`, `sub_account`, `main` and `tier`.
    /// An empty value is written `none` (wasmd 0.43 refuses empty attribute values).
    /// An address with no ME ID succeeds with `found=false` and `tier=0`;
    /// any other read failure aborts.
    Whoami {},
    /// Gas test: one secp256k1 check of a 64-byte signature over a 32-byte digest.
    /// Fails unless the signature is valid.
    VerifySig {
        /// 33-byte compressed or 65-byte uncompressed public key.
        pubkey: Binary,
        /// 32-byte message digest (SHA-256 of the signed bytes).
        digest: Binary,
        /// 64-byte compact signature, r then s.
        signature: Binary,
    },
    /// Gas test: pays `outputs` from the attached coin in one `multi_send`.
    /// The outputs must add up to exactly the one coin attached.
    MultiSend { outputs: Vec<Output> },
    /// Gas test: one credit-limit computation over `records` synthetic
    /// settlement records spread over 32 counterparties (at most 512).
    LimitBench { records: u32 },
    /// Gas test: makes the contract's stored synthetic history exactly
    /// `records` long (writing only what is missing and removing any surplus),
    /// then reads all of it back from storage and computes the limit, as
    /// tab-book does at delivery and settlement. Call it twice with the same
    /// size: the second call measures the read and the computation alone.
    LimitBenchStorage { records: u32 },
}

/// One recipient of the `multi_send` gas test.
#[cw_serde]
pub struct Output {
    pub address: String,
    /// Amount in the attached denom.
    pub amount: Uint128,
}

#[cw_serde]
#[derive(QueryResponses)]
pub enum QueryMsg {
    /// The parsed live ME ID of `address` and its tier.
    #[returns(WhoisResponse)]
    Whois { address: String },
    /// The chain's raw answer to `Did` for `address`, or its error text verbatim.
    /// The address is passed through unchecked, so invalid input shows the chain's own error.
    #[returns(DidRawResponse)]
    DidRaw { address: String },
}

#[cw_serde]
pub struct WhoisResponse {
    pub address: String,
    pub lookup: Lookup,
    /// 0 refused, 1 verified (prepaid and payouts), 2 credit.
    pub tier: u8,
}

#[cw_serde]
pub enum DidRawOutcome {
    /// The chain answered with a document.
    Ok,
    /// The chain answered with an error (for example code 111).
    Error,
    /// The query itself was refused by the host.
    SystemError,
}

#[cw_serde]
pub struct DidRawResponse {
    pub outcome: DidRawOutcome,
    /// The answer as UTF-8 (lossy), or the error text exactly as the contract saw it.
    pub text: String,
    /// The answer bytes, when there was an answer.
    pub raw: Option<Binary>,
}
