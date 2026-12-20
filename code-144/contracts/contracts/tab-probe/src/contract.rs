#[cfg(not(feature = "library"))]
use cosmwasm_std::entry_point;
use cosmwasm_std::{
    to_json_binary, to_json_vec, Binary, ContractResult, Deps, DepsMut, Env, MessageInfo, Response,
    StdResult, SystemResult, Uint128,
};
use cosmwasm_std::{Order, Storage};
use me_id::{Lookup, Tier};
use tab_limit::SettlementRecord;
use tab_types::events::or_none;
use tab_types::{MeMsg, Payout};

use crate::bench;
use crate::error::ContractError;
use crate::msg::{
    DidRawOutcome, DidRawResponse, ExecuteMsg, InstantiateMsg, MigrateMsg, Output, QueryMsg,
    WhoisResponse,
};
use crate::state::{BENCH_HISTORY, BENCH_LEN};

const CONTRACT_NAME: &str = env!("CARGO_PKG_NAME");
const CONTRACT_VERSION: &str = env!("CARGO_PKG_VERSION");

/// Most outputs one `multi_send` gas test may carry; all go in one message.
pub const MAX_OUTPUTS: usize = 250;
/// Most records one `limit_bench` may compute over.
pub const MAX_BENCH_RECORDS: u32 = tab_limit::MAX_HISTORY as u32;

#[cfg_attr(not(feature = "library"), entry_point)]
pub fn instantiate(
    deps: DepsMut,
    _env: Env,
    info: MessageInfo,
    _msg: InstantiateMsg,
) -> Result<Response<MeMsg>, ContractError> {
    cw_utils::nonpayable(&info)?;
    cw2::set_contract_version(deps.storage, CONTRACT_NAME, CONTRACT_VERSION)?;
    Ok(Response::new()
        .add_attribute("action", "instantiate")
        .add_attribute("version", CONTRACT_VERSION))
}

#[cfg_attr(not(feature = "library"), entry_point)]
pub fn migrate(
    deps: DepsMut,
    _env: Env,
    _msg: MigrateMsg,
) -> Result<Response<MeMsg>, ContractError> {
    cw2::set_contract_version(deps.storage, CONTRACT_NAME, CONTRACT_VERSION)?;
    Ok(Response::new()
        .add_attribute("action", "migrate")
        .add_attribute("version", CONTRACT_VERSION))
}

#[cfg_attr(not(feature = "library"), entry_point)]
pub fn execute(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    msg: ExecuteMsg,
) -> Result<Response<MeMsg>, ContractError> {
    match msg {
        ExecuteMsg::Whoami {} => whoami(deps, info),
        ExecuteMsg::VerifySig {
            pubkey,
            digest,
            signature,
        } => verify_sig(deps, info, pubkey, digest, signature),
        ExecuteMsg::MultiSend { outputs } => multi_send(deps, info, outputs),
        ExecuteMsg::LimitBench { records } => limit_bench(env, info, records),
        ExecuteMsg::LimitBenchStorage { records } => limit_bench_storage(deps, env, info, records),
    }
}

fn whoami(deps: DepsMut, info: MessageInfo) -> Result<Response<MeMsg>, ContractError> {
    cw_utils::nonpayable(&info)?;
    let sender = info.sender.as_str();
    let lookup = me_id::lookup(&deps.querier, sender)?;
    let response = Response::new()
        .add_attribute("action", "whoami")
        .add_attribute("address", sender);
    Ok(match &lookup {
        Lookup::Found(id) => response
            .add_attribute("found", "true")
            .add_attribute("did", or_none(&id.did))
            .add_attribute("active", id.active.to_string())
            .add_attribute("kyc_level", id.kyc_level.to_string())
            .add_attribute("region", or_none(&id.region_id))
            .add_attribute("sub_account", or_none(&id.sub_account))
            .add_attribute("main", id.is_main_address(sender).to_string())
            .add_attribute("tier", id.tier().as_u8().to_string()),
        Lookup::NotFound => response
            .add_attribute("found", "false")
            .add_attribute("tier", Tier::Refused.as_u8().to_string()),
    })
}

fn verify_sig(
    deps: DepsMut,
    info: MessageInfo,
    pubkey: Binary,
    digest: Binary,
    signature: Binary,
) -> Result<Response<MeMsg>, ContractError> {
    cw_utils::nonpayable(&info)?;
    if !deps.api.secp256k1_verify(&digest, &signature, &pubkey)? {
        return Err(ContractError::InvalidSignature);
    }
    Ok(Response::new()
        .add_attribute("action", "verify_sig")
        .add_attribute("valid", "true"))
}

fn multi_send(
    deps: DepsMut,
    info: MessageInfo,
    outputs: Vec<Output>,
) -> Result<Response<MeMsg>, ContractError> {
    if outputs.is_empty() || outputs.len() > MAX_OUTPUTS {
        return Err(ContractError::OutputCount {
            got: outputs.len(),
            max: MAX_OUTPUTS,
        });
    }
    let paid = cw_utils::one_coin(&info)?;
    let mut sum = Uint128::zero();
    for output in &outputs {
        sum = sum
            .checked_add(output.amount)
            .map_err(cosmwasm_std::StdError::from)?;
    }
    if sum != paid.amount {
        return Err(ContractError::FundsMismatch {
            outputs: sum,
            attached: paid.amount,
            denom: paid.denom,
        });
    }
    let requested = outputs.len();
    let payouts = outputs.into_iter().map(|o| Payout {
        address: o.address,
        amount: cosmwasm_std::Coin {
            denom: paid.denom.clone(),
            amount: o.amount,
        },
    });
    let messages = tab_types::multi_send(deps.api, payouts, MAX_OUTPUTS)?;
    let sent: usize = messages
        .iter()
        .map(|MeMsg::MultiSend { output, .. }| output.len())
        .sum();
    Ok(Response::new()
        .add_messages(
            messages
                .iter()
                .cloned()
                .map(cosmwasm_std::CosmosMsg::Custom),
        )
        .add_attribute("action", "multi_send")
        .add_attribute("requested", requested.to_string())
        .add_attribute("outputs", sent.to_string())
        .add_attribute("messages", messages.len().to_string())
        .add_attribute("total", paid.amount.to_string())
        .add_attribute("denom", paid.denom))
}

fn limit_bench(
    env: Env,
    info: MessageInfo,
    records: u32,
) -> Result<Response<MeMsg>, ContractError> {
    cw_utils::nonpayable(&info)?;
    if records > MAX_BENCH_RECORDS {
        return Err(ContractError::TooManyRecords {
            got: records,
            max: MAX_BENCH_RECORDS,
        });
    }
    let now = env.block.time.seconds();
    let history = bench::history(records, now);
    let limit = tab_limit::credit_limit(&history, &bench::bonds(), &bench::params(now))?;
    Ok(Response::new()
        .add_attribute("action", "limit_bench")
        .add_attribute("records", records.to_string())
        .add_attribute("limit", limit.to_string()))
}

/// Makes the stored history exactly `records` long, writing only missing
/// entries and removing any surplus. Returns how many entries were written.
fn ensure_bench_history(storage: &mut dyn Storage, records: u32, now: u64) -> StdResult<u32> {
    let stored = BENCH_LEN.may_load(storage)?.unwrap_or(0);
    let synthetic = bench::history(records, now);
    for (index, record) in synthetic.iter().enumerate().skip(stored as usize) {
        BENCH_HISTORY.save(storage, index as u32, record)?;
    }
    for index in records..stored {
        BENCH_HISTORY.remove(storage, index);
    }
    BENCH_LEN.save(storage, &records)?;
    Ok(records.saturating_sub(stored))
}

fn limit_bench_storage(
    deps: DepsMut,
    env: Env,
    info: MessageInfo,
    records: u32,
) -> Result<Response<MeMsg>, ContractError> {
    cw_utils::nonpayable(&info)?;
    if records > MAX_BENCH_RECORDS {
        return Err(ContractError::TooManyRecords {
            got: records,
            max: MAX_BENCH_RECORDS,
        });
    }
    let now = env.block.time.seconds();
    let written = ensure_bench_history(deps.storage, records, now)?;
    let history: Vec<SettlementRecord> = BENCH_HISTORY
        .range(deps.storage, None, None, Order::Ascending)
        .map(|item| item.map(|(_, record)| record))
        .collect::<StdResult<_>>()?;
    let limit = tab_limit::credit_limit(&history, &bench::bonds(), &bench::params(now))?;
    Ok(Response::new()
        .add_attribute("action", "limit_bench_storage")
        .add_attribute("records", history.len().to_string())
        .add_attribute("written", written.to_string())
        .add_attribute("limit", limit.to_string()))
}

#[cfg_attr(not(feature = "library"), entry_point)]
pub fn query(deps: Deps, _env: Env, msg: QueryMsg) -> Result<Binary, ContractError> {
    match msg {
        QueryMsg::Whois { address } => {
            let address = deps.api.addr_validate(&address)?;
            let lookup = me_id::lookup(&deps.querier, address.as_str())?;
            Ok(to_json_binary(&WhoisResponse {
                address: address.into_string(),
                tier: lookup.tier().as_u8(),
                lookup,
            })?)
        }
        QueryMsg::DidRaw { address } => Ok(to_json_binary(&did_raw(deps, &address)?)?),
    }
}

fn did_raw(deps: Deps, address: &str) -> StdResult<DidRawResponse> {
    let request = to_json_vec(&me_id::did_request(address))?;
    Ok(match deps.querier.raw_query(&request) {
        SystemResult::Ok(ContractResult::Ok(raw)) => DidRawResponse {
            outcome: DidRawOutcome::Ok,
            text: String::from_utf8_lossy(raw.as_slice()).into_owned(),
            raw: Some(raw),
        },
        SystemResult::Ok(ContractResult::Err(text)) => DidRawResponse {
            outcome: DidRawOutcome::Error,
            text,
            raw: None,
        },
        SystemResult::Err(err) => DidRawResponse {
            outcome: DidRawOutcome::SystemError,
            text: err.to_string(),
            raw: None,
        },
    })
}

#[cfg(test)]
mod tests {
    use cosmwasm_std::testing::{mock_env, mock_info, MockApi, MockStorage};
    use cosmwasm_std::{from_json, Empty, OwnedDeps, Querier, QuerierResult, SystemError};

    use super::*;

    /// Answers every query with a fixed result: the host paths a multi-app
    /// test cannot produce, such as a system error.
    struct Fixed(QuerierResult);

    impl Querier for Fixed {
        fn raw_query(&self, _: &[u8]) -> QuerierResult {
            self.0.clone()
        }
    }

    fn deps(answer: QuerierResult) -> OwnedDeps<MockStorage, MockApi, Fixed, Empty> {
        OwnedDeps {
            storage: MockStorage::default(),
            api: MockApi::default().with_prefix("me"),
            querier: Fixed(answer),
            custom_query_type: std::marker::PhantomData,
        }
    }

    fn system_error() -> QuerierResult {
        SystemResult::Err(SystemError::UnsupportedRequest {
            kind: "'path' is not allowed from the contract".into(),
        })
    }

    #[test]
    fn did_raw_reports_system_errors() {
        let deps = deps(system_error());
        let bin = query(
            deps.as_ref(),
            mock_env(),
            QueryMsg::DidRaw {
                address: "x".into(),
            },
        )
        .unwrap();
        let answer: DidRawResponse = from_json(bin).unwrap();
        assert_eq!(answer.outcome, DidRawOutcome::SystemError);
        assert!(answer.text.contains("not allowed"), "{}", answer.text);
        assert_eq!(answer.raw, None);
    }

    #[test]
    fn did_raw_reports_non_utf8_answers_lossily() {
        let deps = deps(SystemResult::Ok(ContractResult::Ok(Binary::from(vec![
            0xff, b'a',
        ]))));
        let bin = query(
            deps.as_ref(),
            mock_env(),
            QueryMsg::DidRaw {
                address: "x".into(),
            },
        )
        .unwrap();
        let answer: DidRawResponse = from_json(bin).unwrap();
        assert_eq!(answer.outcome, DidRawOutcome::Ok);
        assert_eq!(answer.raw, Some(Binary::from(vec![0xff, b'a'])));
        assert_eq!(answer.text, "\u{fffd}a");
    }

    #[test]
    fn whoami_aborts_on_system_errors() {
        let mut deps = deps(system_error());
        let sender = deps.api.addr_make("someone");
        let err = execute(
            deps.as_mut(),
            mock_env(),
            mock_info(sender.as_str(), &[]),
            ExecuteMsg::Whoami {},
        )
        .unwrap_err();
        assert!(
            matches!(
                err,
                ContractError::MeId(me_id::MeIdError::MeIdQueryFailed { .. })
            ),
            "{err}"
        );
    }

    #[test]
    fn whois_aborts_on_malformed_answers() {
        let deps = deps(SystemResult::Ok(ContractResult::Ok(Binary::from(
            b"{}".to_vec(),
        ))));
        let address = deps.api.addr_make("someone").into_string();
        let err = query(deps.as_ref(), mock_env(), QueryMsg::Whois { address }).unwrap_err();
        assert!(
            matches!(
                err,
                ContractError::MeId(me_id::MeIdError::MalformedResponse { .. })
            ),
            "{err}"
        );
    }
}
