//! Writes JSON schemas for Tab's contract interfaces.
//!
//! Each interface has a small bin (`src/bin/<contract>.rs`) that builds its
//! API with `schema_for!` and hands it to [`write_api`] or [`write_raw`].
//! Before anything is written, every schema goes through [`neutralise`]: the
//! descriptions of definitions that come from upstream crates (cosmwasm-std's
//! `Binary`, `Uint128`, `Addr` and the like) are replaced with our own short
//! text, so neither the schemas nor clients generated from them carry upstream
//! documentation. Any description that still looks upstream fails the run.
//!
//! Output is deterministic: running it twice gives identical files, which
//! `contracts/scripts/schema.sh --check` relies on.

use std::fs;
use std::path::Path;

use anyhow::{bail, Context, Result};
use cosmwasm_schema::{Api, QueryResponses};
use schemars::schema::RootSchema;
use serde_json::Value;

/// Upstream definitions and the neutral description each gets.
pub const UPSTREAM_DESCRIPTIONS: &[(&str, &str)] = &[
    ("Addr", "A bech32 address."),
    ("Binary", "Bytes, base64-encoded."),
    ("HexBinary", "Bytes, hex-encoded."),
    ("Uint64", "A 64-bit unsigned integer, as a decimal string."),
    (
        "Uint128",
        "A 128-bit unsigned integer, as a decimal string.",
    ),
    (
        "Uint256",
        "A 256-bit unsigned integer, as a decimal string.",
    ),
    (
        "Uint512",
        "A 512-bit unsigned integer, as a decimal string.",
    ),
    ("Int64", "A 64-bit signed integer, as a decimal string."),
    ("Int128", "A 128-bit signed integer, as a decimal string."),
    (
        "Decimal",
        "A decimal number with 18 fractional digits, as a string.",
    ),
    (
        "Decimal256",
        "A decimal number with 18 fractional digits, as a string.",
    ),
    (
        "Timestamp",
        "A time in nanoseconds since the Unix epoch, as a decimal string.",
    ),
    ("Coin", "An amount of one native denom."),
    ("Empty", "An empty object."),
];

/// Text that marks a description as copied from upstream documentation.
const UPSTREAM_MARKERS: &[&str] = &["```", "http://", "https://", "cosmwasm", "serde", "vec<u8>"];

fn strip_descriptions(value: &mut Value) {
    match value {
        Value::Object(map) => {
            map.remove("description");
            map.values_mut().for_each(strip_descriptions);
        }
        Value::Array(items) => items.iter_mut().for_each(strip_descriptions),
        _ => {}
    }
}

fn check_descriptions(value: &Value, path: &str) -> Result<()> {
    match value {
        Value::Object(map) => {
            if let Some(Value::String(text)) = map.get("description") {
                let lower = text.to_lowercase();
                if let Some(marker) = UPSTREAM_MARKERS.iter().find(|m| lower.contains(*m)) {
                    bail!(
                        "{path}: description contains {marker:?}, which looks like upstream documentation; \
                         add the definition to UPSTREAM_DESCRIPTIONS or reword our doc comment: {text:?}"
                    );
                }
            }
            for (k, v) in map {
                check_descriptions(v, &format!("{path}/{k}"))?;
            }
        }
        Value::Array(items) => {
            for (i, v) in items.iter().enumerate() {
                check_descriptions(v, &format!("{path}/{i}"))?;
            }
        }
        _ => {}
    }
    Ok(())
}

/// Replaces upstream descriptions in one schema and checks what remains.
pub fn neutralise(schema: RootSchema, name: &str) -> Result<RootSchema> {
    let mut value = serde_json::to_value(&schema)?;
    if let Some(Value::Object(definitions)) = value.get_mut("definitions") {
        for (definition, text) in UPSTREAM_DESCRIPTIONS {
            if let Some(entry) = definitions.get_mut(*definition) {
                strip_descriptions(entry);
                if let Value::Object(map) = entry {
                    map.insert("description".into(), Value::String((*text).into()));
                }
            }
        }
    }
    check_descriptions(&value, name)?;
    Ok(serde_json::from_value(value)?)
}

fn write(path: &Path, text: &str) -> Result<()> {
    fs::write(path, format!("{text}\n")).with_context(|| format!("writing {}", path.display()))
}

/// An interface with all three messages: the combined IDL file plus `raw/`.
pub struct Interface {
    pub name: &'static str,
    pub version: &'static str,
    pub instantiate: RootSchema,
    pub execute: RootSchema,
    pub query: RootSchema,
    pub migrate: Option<RootSchema>,
    pub responses: std::collections::BTreeMap<String, RootSchema>,
}

impl Interface {
    /// Collects the query response schemas of `Q`.
    pub fn responses_of<Q: QueryResponses>(
    ) -> Result<std::collections::BTreeMap<String, RootSchema>> {
        Ok(Q::response_schemas()?)
    }
}

/// Writes `<out>/<name>.json` (the IDL that client generators read) and `<out>/raw/*.json`.
pub fn write_api(interface: Interface, out: &Path) -> Result<()> {
    let name = interface.name;
    let mut responses = std::collections::BTreeMap::new();
    for (query, schema) in interface.responses {
        let neutral = neutralise(schema, &format!("{name}/response_to_{query}"))?;
        responses.insert(query, neutral);
    }
    let api = Api {
        contract_name: name.to_string(),
        contract_version: interface.version.to_string(),
        instantiate: neutralise(interface.instantiate, &format!("{name}/instantiate"))?,
        execute: Some(neutralise(interface.execute, &format!("{name}/execute"))?),
        query: Some(neutralise(interface.query, &format!("{name}/query"))?),
        migrate: interface
            .migrate
            .map(|m| neutralise(m, &format!("{name}/migrate")))
            .transpose()?,
        sudo: None,
        responses: Some(responses),
    }
    .render();

    fs::create_dir_all(out.join("raw"))?;
    write(&out.join(format!("{name}.json")), &api.to_string()?)?;
    for (file, text) in api.to_schema_files()? {
        write(&out.join("raw").join(file), &text)?;
    }
    Ok(())
}

/// Writes loose schema files into `<out>/raw/`, for an interface that is only
/// a set of hooks (no instantiate message of its own yet).
pub fn write_raw(files: Vec<(String, RootSchema)>, name: &str, out: &Path) -> Result<()> {
    fs::create_dir_all(out.join("raw"))?;
    for (file, schema) in files {
        let neutral = neutralise(schema, &format!("{name}/{file}"))?;
        write(
            &out.join("raw").join(&file),
            &serde_json::to_string_pretty(&neutral)?,
        )?;
    }
    Ok(())
}

/// The output directory from the command line.
pub fn out_dir() -> Result<std::path::PathBuf> {
    let Some(dir) = std::env::args().nth(1) else {
        bail!("usage: <bin> <output directory>");
    };
    Ok(dir.into())
}

#[cfg(test)]
mod tests {
    use cosmwasm_schema::schema_for;
    use schemars::JsonSchema;
    use serde::{Deserialize, Serialize};

    use super::*;

    /// Ours, with an upstream field inside.
    #[derive(Serialize, Deserialize, JsonSchema)]
    struct Ours {
        /// The amount we care about.
        amount: cosmwasm_std::Uint128,
        data: cosmwasm_std::Binary,
    }

    #[test]
    fn upstream_descriptions_are_replaced_and_ours_kept() {
        let schema = neutralise(schema_for!(Ours), "test").unwrap();
        let value = serde_json::to_value(&schema).unwrap();
        assert_eq!(
            value["definitions"]["Binary"]["description"],
            "Bytes, base64-encoded."
        );
        assert_eq!(
            value["definitions"]["Uint128"]["description"],
            "A 128-bit unsigned integer, as a decimal string."
        );
        assert_eq!(
            value["properties"]["amount"]["description"],
            "The amount we care about."
        );
        let text = serde_json::to_string(&value).unwrap().to_lowercase();
        assert!(!text.contains("serde") && !text.contains("```"));
    }

    /// Wraps an upstream type we do not list.
    #[derive(Serialize, Deserialize, JsonSchema)]
    struct Leaky {
        when: cosmwasm_std::BlockInfo,
    }

    #[test]
    fn unknown_upstream_text_fails() {
        // BlockInfo's own docs contain code examples, so it must be caught.
        let err = neutralise(schema_for!(Leaky), "test")
            .unwrap_err()
            .to_string();
        assert!(err.contains("upstream documentation"), "{err}");
    }
}
