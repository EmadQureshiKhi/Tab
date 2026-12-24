//! An [`Api`] with ME Network's address rules.

use cosmwasm_std::{
    Addr, Api, CanonicalAddr, RecoverPubkeyError, StdError, StdResult, VerificationError,
};
use cw_multi_test::MockApiBech32;
use sha2::{Digest, Sha256};

/// Bech32 prefix of ME Network accounts and contracts.
pub const ME_PREFIX: &str = "me";

/// Bech32 `me` addresses with the chain's validation rules.
///
/// The chain's `addr_validate` refuses an address that is not already in normal
/// form, whatever a mock would make of it. This wrapper refuses it too, so a
/// contract that forgets to normalise fails here rather than on chain.
pub struct MeApi(MockApiBech32);

impl MeApi {
    /// A new API with the `me` prefix.
    pub fn new() -> Self {
        Self(MockApiBech32::new(ME_PREFIX))
    }

    /// A 20-byte account address derived from `name`, like a real key's address.
    pub fn account(&self, name: &str) -> Addr {
        let digest = Sha256::digest(name.as_bytes());
        self.0
            .addr_humanize(&CanonicalAddr::from(&digest[..20]))
            .expect("20 bytes always humanize")
    }

    /// A 32-byte address derived from `name`, the length contract addresses have.
    pub fn long_address(&self, name: &str) -> Addr {
        self.0.addr_make(name)
    }
}

impl Default for MeApi {
    fn default() -> Self {
        Self::new()
    }
}

impl Api for MeApi {
    fn addr_validate(&self, input: &str) -> StdResult<Addr> {
        let normalized = self.0.addr_humanize(&self.0.addr_canonicalize(input)?)?;
        if normalized.as_str() != input {
            return Err(StdError::generic_err(
                "Invalid input: address not normalized",
            ));
        }
        Ok(normalized)
    }

    fn addr_canonicalize(&self, human: &str) -> StdResult<CanonicalAddr> {
        self.0.addr_canonicalize(human)
    }

    fn addr_humanize(&self, canonical: &CanonicalAddr) -> StdResult<Addr> {
        self.0.addr_humanize(canonical)
    }

    fn secp256k1_verify(
        &self,
        message_hash: &[u8],
        signature: &[u8],
        public_key: &[u8],
    ) -> Result<bool, VerificationError> {
        self.0.secp256k1_verify(message_hash, signature, public_key)
    }

    fn secp256k1_recover_pubkey(
        &self,
        message_hash: &[u8],
        signature: &[u8],
        recovery_param: u8,
    ) -> Result<Vec<u8>, RecoverPubkeyError> {
        self.0
            .secp256k1_recover_pubkey(message_hash, signature, recovery_param)
    }

    fn ed25519_verify(
        &self,
        message: &[u8],
        signature: &[u8],
        public_key: &[u8],
    ) -> Result<bool, VerificationError> {
        self.0.ed25519_verify(message, signature, public_key)
    }

    fn ed25519_batch_verify(
        &self,
        messages: &[&[u8]],
        signatures: &[&[u8]],
        public_keys: &[&[u8]],
    ) -> Result<bool, VerificationError> {
        self.0
            .ed25519_batch_verify(messages, signatures, public_keys)
    }

    fn debug(&self, message: &str) {
        self.0.debug(message)
    }
}
