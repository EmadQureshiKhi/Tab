//! Conventions every Tab contract interface follows.
//!
//! - Amounts are `Uint128` in base units of a native denom (`umec` has 8 decimals).
//! - Times are `u64` seconds of block time; durations end in `_secs`.
//! - Ids are `u64`; service ids, tools and regions are short lowercase strings.
//! - `u64` values travel as JSON numbers, which JavaScript reads exactly only up
//!   to [`MAX_SAFE_INTEGER`]; clients keep ids, sequence numbers, units and
//!   nonces at or below it. The contracts accept any `u64`.
//! - Hashes are 32-byte SHA-256 values carried as `HexBinary` (hex in JSON).
//! - Inputs carry addresses as `String`; responses carry validated `Addr`.
//! - Paginated queries take `start_after` (exclusive) and `limit` (default 30, at most 100).
//! - A person is identified by their DID string, read live from ME ID; an owner is
//!   recognised by `info.sender` plus that live read, never by a public key.

use cosmwasm_schema::cw_serde;
use cosmwasm_std::HexBinary;

pub use crate::multi_send::is_valid_denom;

/// The largest integer a JavaScript number holds exactly (2^53 - 1).
pub const MAX_SAFE_INTEGER: u64 = 9_007_199_254_740_991;

/// Page size when a query gives no `limit`.
pub const DEFAULT_PAGE_LIMIT: u32 = 30;
/// Largest page a query returns, whatever `limit` asks for.
pub const MAX_PAGE_LIMIT: u32 = 100;

/// The page size to use for `limit`: the default when absent, between 1 and the maximum.
pub fn page_limit(limit: Option<u32>) -> usize {
    limit.unwrap_or(DEFAULT_PAGE_LIMIT).clamp(1, MAX_PAGE_LIMIT) as usize
}

/// The empty migrate message of tab-rounds, tab-vault and tab-probe. The
/// registry, the bond and the book have their own, whose fields are optional
/// when nothing is due, so `{}` migrates them too.
#[cw_serde]
pub struct MigrateMsg {}

/// Shortest service id.
pub const SERVICE_ID_MIN_LEN: usize = 3;
/// Longest service id.
pub const SERVICE_ID_MAX_LEN: usize = 64;
/// Longest tool name.
pub const TOOL_MAX_LEN: usize = 64;
/// Longest region id.
pub const REGION_MAX_LEN: usize = 32;
/// Longest free-text label (agent labels).
pub const LABEL_MAX_LEN: usize = 64;
/// Longest free-text title (round titles).
pub const TITLE_MAX_LEN: usize = 128;
/// Longest prepay reference.
pub const REF_MAX_LEN: usize = 64;
/// Length of every hash carried in messages.
pub const HASH_LEN: usize = 32;

fn is_id_char(b: u8) -> bool {
    b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'.' | b'_' | b'-')
}

/// `[a-z0-9._-]{3,64}`.
pub fn is_valid_service_id(s: &str) -> bool {
    (SERVICE_ID_MIN_LEN..=SERVICE_ID_MAX_LEN).contains(&s.len()) && s.bytes().all(is_id_char)
}

/// `[a-z0-9._-]{1,64}`.
pub fn is_valid_tool(s: &str) -> bool {
    (1..=TOOL_MAX_LEN).contains(&s.len()) && s.bytes().all(is_id_char)
}

/// `[a-z0-9_]{1,32}`, the shape of ME region ids such as `ken`, `me_earth`, `experience_region`.
pub fn is_valid_region(s: &str) -> bool {
    (1..=REGION_MAX_LEN).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

/// `[A-Za-z0-9._:-]{1,64}`: an opaque reference such as a prepay `ref`.
pub fn is_valid_ref(s: &str) -> bool {
    (1..=REF_MAX_LEN).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b':' | b'-'))
}

/// Printable text of at most `max` bytes with no control characters.
pub fn is_valid_text(s: &str, max: usize) -> bool {
    s.len() <= max && !s.chars().any(char::is_control)
}

/// Whether `hash` is 32 bytes long.
pub fn is_hash(hash: &HexBinary) -> bool {
    hash.len() == HASH_LEN
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn page_limits() {
        assert_eq!(page_limit(None), 30);
        assert_eq!(page_limit(Some(0)), 1);
        assert_eq!(page_limit(Some(7)), 7);
        assert_eq!(page_limit(Some(1_000)), 100);
    }

    #[test]
    fn service_ids() {
        for good in ["tab.demo.a", "abc", "origin-proof_1", &"a".repeat(64)] {
            assert!(is_valid_service_id(good), "{good}");
        }
        for bad in ["ab", "Tab", "a b", "a/b", "", &"a".repeat(65), "a\nb"] {
            assert!(!is_valid_service_id(bad), "{bad:?}");
        }
    }

    #[test]
    fn tools_regions_refs_and_text() {
        assert!(
            is_valid_tool("verify")
                && is_valid_tool("v")
                && !is_valid_tool("")
                && !is_valid_tool("Verify")
        );
        assert!(
            is_valid_region("ken")
                && is_valid_region("me_earth")
                && !is_valid_region("KEN")
                && !is_valid_region("")
        );
        assert!(
            is_valid_ref("x402:abc-1.2_3")
                && !is_valid_ref("")
                && !is_valid_ref("a b")
                && !is_valid_ref(&"r".repeat(65))
        );
        assert!(
            is_valid_text("research bot", 64)
                && !is_valid_text("a\nb", 64)
                && !is_valid_text(&"x".repeat(65), 64)
        );
        assert!(is_hash(&HexBinary::from([0u8; 32])) && !is_hash(&HexBinary::from([0u8; 31])));
    }
}
