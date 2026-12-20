//! Builds the custom events listed in `tab_types::events::SPEC`.
//!
//! Every value goes through `or_none`, so an empty value is written `none`
//! (wasmd 0.43 fails a transaction on an empty attribute value). Debug builds
//! check each finished event against its spec, so a missing or misordered
//! attribute fails every test that emits it.

use cosmwasm_std::{Event, HexBinary};
use tab_types::events::or_none;

pub(crate) struct Ev(Event);

impl Ev {
    pub fn new(kind: &str) -> Self {
        Ev(Event::new(kind))
    }

    /// Adds an attribute; an empty value becomes `none`.
    pub fn a(mut self, key: &str, value: impl AsRef<str>) -> Self {
        self.0 = self.0.add_attribute(key, or_none(value.as_ref()));
        self
    }

    pub fn done(self) -> Event {
        debug_assert_eq!(tab_types::events::check(&self.0), Ok(()));
        self.0
    }
}

/// A boolean as the events write it.
pub(crate) fn flag(value: bool) -> &'static str {
    if value {
        "true"
    } else {
        "false"
    }
}

/// Lowercase hex of a byte string.
pub(crate) fn hex(bytes: &[u8]) -> String {
    HexBinary::from(bytes).to_hex()
}
