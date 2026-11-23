//! The two protobuf messages this crate touches, written and read by hand.
//!
//! Pulling in a protobuf code generator for one request with one string field
//! and one response with seven scalar fields would add a large dependency to
//! every contract for very little, so both directions are done here directly.

use crate::MeId;

/// Wire type of a varint field.
const WIRE_VARINT: u64 = 0;
/// Wire type of a fixed 64-bit field.
const WIRE_FIXED64: u64 = 1;
/// Wire type of a length-delimited field (strings, bytes, embedded messages).
const WIRE_LEN: u64 = 2;
/// Wire type of a fixed 32-bit field.
const WIRE_FIXED32: u64 = 5;

/// Protobuf bytes of `metaearth.did.QueryDid { string address = 1; }`.
///
/// Field 1 with wire type 2 gives the key byte `0x0a`, followed by the address
/// length as a varint and the address bytes.
pub fn query_did_bytes(address: &str) -> Vec<u8> {
    let bytes = address.as_bytes();
    let mut out = Vec::with_capacity(bytes.len() + 3);
    out.push(0x0a);
    write_varint(&mut out, bytes.len() as u64);
    out.extend_from_slice(bytes);
    out
}

fn write_varint(out: &mut Vec<u8>, mut value: u64) {
    while value >= 0x80 {
        out.push((value as u8 & 0x7f) | 0x80);
        value >>= 7;
    }
    out.push(value as u8);
}

/// A forward-only reader over one protobuf message.
struct Reader<'a> {
    bytes: &'a [u8],
    pos: usize,
}

/// One field read from a message.
enum Field<'a> {
    Varint(u64),
    Bytes(&'a [u8]),
    Skipped,
}

impl<'a> Reader<'a> {
    fn new(bytes: &'a [u8]) -> Self {
        Self { bytes, pos: 0 }
    }

    fn done(&self) -> bool {
        self.pos >= self.bytes.len()
    }

    fn varint(&mut self) -> Result<u64, String> {
        let mut value: u64 = 0;
        for shift in (0..64).step_by(7) {
            let byte = *self
                .bytes
                .get(self.pos)
                .ok_or_else(|| "truncated varint".to_string())?;
            self.pos += 1;
            value |= u64::from(byte & 0x7f) << shift;
            if byte & 0x80 == 0 {
                return Ok(value);
            }
        }
        Err("varint longer than 10 bytes".to_string())
    }

    fn take(&mut self, len: usize) -> Result<&'a [u8], String> {
        let end = self
            .pos
            .checked_add(len)
            .filter(|end| *end <= self.bytes.len())
            .ok_or_else(|| "field runs past the end of the message".to_string())?;
        let slice = &self.bytes[self.pos..end];
        self.pos = end;
        Ok(slice)
    }

    /// Reads the next key and its value, skipping fixed-width fields.
    fn next(&mut self) -> Result<(u64, Field<'a>), String> {
        let key = self.varint()?;
        let (number, wire) = (key >> 3, key & 7);
        if number == 0 {
            return Err("field number 0 is not valid".to_string());
        }
        let field = match wire {
            WIRE_VARINT => Field::Varint(self.varint()?),
            WIRE_LEN => {
                let len = usize::try_from(self.varint()?)
                    .map_err(|_| "length does not fit in memory".to_string())?;
                Field::Bytes(self.take(len)?)
            }
            WIRE_FIXED64 => {
                self.take(8)?;
                Field::Skipped
            }
            WIRE_FIXED32 => {
                self.take(4)?;
                Field::Skipped
            }
            other => return Err(format!("unsupported wire type {other}")),
        };
        Ok((number, field))
    }
}

fn utf8(bytes: &[u8], name: &str) -> Result<String, String> {
    String::from_utf8(bytes.to_vec()).map_err(|_| format!("{name} is not UTF-8"))
}

/// Reads `metaearth.did.QueryDidResponse { DidInfo info = 1; }` from protobuf bytes.
///
/// `DidInfo` is `{did = 1, address = 2, pubkey = 3, status = 4, regionId = 5,
/// kycLevel = 6, sub_account = 7}`. Unknown fields are skipped, so a later
/// chain version that adds fields still parses. An absent status or level is
/// its zero value (proto3 leaves zero values out); an unknown number is an error.
pub fn parse_did_response(raw: &[u8]) -> Result<MeId, String> {
    let mut outer = Reader::new(raw);
    let mut info: Option<&[u8]> = None;
    while !outer.done() {
        if let (1, Field::Bytes(bytes)) = outer.next()? {
            info = Some(bytes);
        }
    }
    let info = info.ok_or_else(|| "response has no info field".to_string())?;

    let mut id = MeId {
        did: String::new(),
        address: String::new(),
        active: false,
        kyc_level: 0,
        region_id: String::new(),
        sub_account: String::new(),
    };
    let mut reader = Reader::new(info);
    while !reader.done() {
        match reader.next()? {
            (1, Field::Bytes(b)) => id.did = utf8(b, "did")?,
            (2, Field::Bytes(b)) => id.address = utf8(b, "address")?,
            (4, Field::Varint(v)) => {
                id.active =
                    crate::status_from_number(v).ok_or_else(|| format!("unknown status {v}"))?
            }
            (5, Field::Bytes(b)) => id.region_id = utf8(b, "regionId")?,
            (6, Field::Varint(v)) => {
                id.kyc_level =
                    crate::level_from_number(v).ok_or_else(|| format!("unknown KYC level {v}"))?
            }
            (7, Field::Bytes(b)) => id.sub_account = utf8(b, "sub_account")?,
            _ => {}
        }
    }
    Ok(id)
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// Test-only writer for `DidInfo` bytes, so fallback parsing can be checked
    /// against messages built field by field.
    #[derive(Default)]
    pub(crate) struct ProtoWriter(pub Vec<u8>);

    impl ProtoWriter {
        pub fn string(mut self, field: u64, value: &str) -> Self {
            write_varint(&mut self.0, (field << 3) | WIRE_LEN);
            write_varint(&mut self.0, value.len() as u64);
            self.0.extend_from_slice(value.as_bytes());
            self
        }

        pub fn varint(mut self, field: u64, value: u64) -> Self {
            write_varint(&mut self.0, (field << 3) | WIRE_VARINT);
            write_varint(&mut self.0, value);
            self
        }

        pub fn fixed64(mut self, field: u64) -> Self {
            write_varint(&mut self.0, (field << 3) | WIRE_FIXED64);
            self.0.extend_from_slice(&[0u8; 8]);
            self
        }

        pub fn fixed32(mut self, field: u64) -> Self {
            write_varint(&mut self.0, (field << 3) | WIRE_FIXED32);
            self.0.extend_from_slice(&[0u8; 4]);
            self
        }

        /// Wraps the bytes written so far as field 1 of an outer message.
        pub fn wrap(self) -> Vec<u8> {
            let mut out = Vec::new();
            write_varint(&mut out, (1 << 3) | WIRE_LEN);
            write_varint(&mut out, self.0.len() as u64);
            out.extend_from_slice(&self.0);
            out
        }
    }

    #[test]
    fn query_did_bytes_short_address() {
        assert_eq!(
            query_did_bytes("me1abc"),
            vec![0x0a, 6, b'm', b'e', b'1', b'a', b'b', b'c']
        );
    }

    #[test]
    fn query_did_bytes_long_address_uses_two_byte_length() {
        let address = "m".repeat(300);
        let bytes = query_did_bytes(&address);
        // 300 = 0b10_0101100 -> 0xac 0x02
        assert_eq!(&bytes[..3], &[0x0a, 0xac, 0x02]);
        assert_eq!(bytes.len(), 303);
    }

    #[test]
    fn query_did_bytes_empty_address() {
        assert_eq!(query_did_bytes(""), vec![0x0a, 0]);
    }

    #[test]
    fn parses_every_field_and_skips_unknown_ones() {
        let raw = ProtoWriter::default()
            .string(1, "1000000000001")
            .string(2, "me1main")
            .string(3, "{\"key\":\"x\"}")
            .varint(4, 1)
            .string(5, "ken")
            .varint(6, 2)
            .string(7, "me1sub")
            .fixed64(9)
            .fixed32(10)
            .varint(11, 7)
            .wrap();
        let id = parse_did_response(&raw).unwrap();
        assert_eq!(id.did, "1000000000001");
        assert_eq!(id.address, "me1main");
        assert!(id.active);
        assert_eq!(id.region_id, "ken");
        assert_eq!(id.kyc_level, 2);
        assert_eq!(id.sub_account, "me1sub");
    }

    #[test]
    fn defaults_are_omitted_on_the_wire() {
        // proto3 leaves out zero values: an inactive level-0 ID carries only strings.
        let raw = ProtoWriter::default()
            .string(1, "7")
            .string(2, "me1x")
            .wrap();
        let id = parse_did_response(&raw).unwrap();
        assert!(!id.active);
        assert_eq!(id.kyc_level, 0);
        assert_eq!(id.region_id, "");
    }

    #[test]
    fn rejects_truncated_and_invalid_messages() {
        let mut truncated = ProtoWriter::default().string(1, "123456").wrap();
        truncated.pop();
        assert!(parse_did_response(&truncated).is_err());
        // A group wire type (3) is not used by these messages.
        assert!(parse_did_response(&[0x0b]).is_err());
        // Field number zero.
        assert!(parse_did_response(&[0x02, 0x00]).is_err());
        // An overlong varint.
        assert!(parse_did_response(&[
            0x08, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01
        ])
        .is_err());
        // No info field at all.
        assert!(parse_did_response(&[]).is_err());
        // Invalid UTF-8 inside a string field.
        let mut bad = ProtoWriter::default();
        bad.0.extend_from_slice(&[0x0a, 2, 0xff, 0xfe]);
        assert!(parse_did_response(&bad.wrap()).is_err());
    }
}
