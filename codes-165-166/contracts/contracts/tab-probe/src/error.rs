use cosmwasm_std::{StdError, Uint128, VerificationError};
use cw_utils::PaymentError;
use me_id::MeIdError;
use tab_limit::LimitError;
use tab_types::MultiSendError;
use thiserror::Error;

#[derive(Error, Debug, PartialEq)]
pub enum ContractError {
    #[error(transparent)]
    Std(#[from] StdError),

    #[error(transparent)]
    MeId(#[from] MeIdError),

    #[error(transparent)]
    MultiSend(#[from] MultiSendError),

    #[error(transparent)]
    Limit(#[from] LimitError),

    #[error(transparent)]
    Payment(#[from] PaymentError),

    #[error("signature check could not run: {0}")]
    Verification(#[from] VerificationError),

    #[error("signature does not match the digest and public key")]
    InvalidSignature,

    #[error("outputs must hold 1 to {max} entries, got {got}")]
    OutputCount { got: usize, max: usize },

    #[error("outputs add up to {outputs} but {attached}{denom} was attached")]
    FundsMismatch {
        outputs: Uint128,
        attached: Uint128,
        denom: String,
    },

    #[error("records must be at most {max}, got {got}")]
    TooManyRecords { got: u32, max: u32 },
}
