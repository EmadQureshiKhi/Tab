//! Builds the custom events listed in `tab_types::events::SPEC`.
//!
//! Every value goes through `or_none`, so an empty value is written `none`
//! (wasmd 0.43 fails a transaction on an empty attribute value). Debug builds
//! check each finished event against its spec.

use cosmwasm_std::Event;
use tab_types::events::{key as k, or_none};
use tab_types::vault::VaultParams;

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

    /// Adds the six parameter attributes in spec order.
    pub fn params(self, p: &VaultParams) -> Self {
        self.a(k::ADVANCE_BPS, p.advance_bps.to_string())
            .a(k::DISCOUNT_BPS, p.discount_bps.to_string())
            .a(k::BOND_COVER_BPS, p.bond_cover_bps.to_string())
            .a(k::DID_CAP_BPS, p.did_cap_bps.to_string())
            .a(k::TREASURY_SHARE_BPS, p.treasury_share_bps.to_string())
            .a(k::WRITE_DOWN_WINDOWS, p.write_down_windows.to_string())
            .a(k::MIN_HOLD_SECS, p.min_hold_secs.to_string())
    }

    pub fn done(self) -> Event {
        debug_assert_eq!(tab_types::events::check(&self.0), Ok(()));
        self.0
    }
}
