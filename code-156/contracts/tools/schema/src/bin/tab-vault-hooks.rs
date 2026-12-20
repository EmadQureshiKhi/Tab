//! Writes the JSON schemas of the vault hooks other contracts call (the vault
//! itself is phase two) to `<dir>/raw/` under the directory given as the only argument.

use anyhow::Result;
use cosmwasm_schema::{schema_for, QueryResponses};
use tab_schema::{out_dir, write_raw};
use tab_types::vault::{VaultExecuteMsg, VaultQueryMsg};

fn main() -> Result<()> {
    let mut files = vec![
        ("execute.json".to_string(), schema_for!(VaultExecuteMsg)),
        ("query.json".to_string(), schema_for!(VaultQueryMsg)),
    ];
    for (query, schema) in VaultQueryMsg::response_schemas()? {
        files.push((format!("response_to_{query}.json"), schema));
    }
    write_raw(files, "tab-vault-hooks", &out_dir()?)
}
