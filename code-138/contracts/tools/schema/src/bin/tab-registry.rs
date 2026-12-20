//! Writes the JSON schema of tab-registry's interface to the directory given as the only argument.

use anyhow::Result;
use cosmwasm_schema::schema_for;
use tab_schema::{out_dir, write_api, Interface};
use tab_types::common::MigrateMsg;
use tab_types::registry::{ExecuteMsg, InstantiateMsg, QueryMsg};

fn main() -> Result<()> {
    write_api(
        Interface {
            name: "tab-registry",
            version: env!("CARGO_PKG_VERSION"),
            instantiate: schema_for!(InstantiateMsg),
            execute: schema_for!(ExecuteMsg),
            query: schema_for!(QueryMsg),
            migrate: Some(schema_for!(MigrateMsg)),
            responses: Interface::responses_of::<QueryMsg>()?,
        },
        &out_dir()?,
    )
}
