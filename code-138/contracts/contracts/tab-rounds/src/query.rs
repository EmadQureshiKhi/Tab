#[cfg(not(feature = "library"))]
use cosmwasm_std::entry_point;
use cosmwasm_std::{to_json_binary, Binary, Deps, Env, Order, StdResult};
use cw_storage_plus::Bound;
use tab_types::common::page_limit;
use tab_types::rounds::{
    Approval, ApprovalsResponse, ConfigResponse, Line, LinesResponse, QueryMsg, RoundInfo,
    RoundResponse, RoundsResponse,
};

use crate::contract::load_round;
use crate::error::ContractError;
use crate::state::{APPROVALS, CONFIG, LINES, ROUNDS};

#[cfg_attr(not(feature = "library"), entry_point)]
pub fn query(deps: Deps, _env: Env, msg: QueryMsg) -> Result<Binary, ContractError> {
    Ok(match msg {
        QueryMsg::Config {} => to_json_binary(&ConfigResponse {
            max_chunk: CONFIG.load(deps.storage)?.max_chunk,
        })?,
        QueryMsg::Round { round_id } => to_json_binary(&RoundResponse {
            round: load_round(deps.storage, round_id)?,
        })?,
        QueryMsg::Rounds { start_after, limit } => {
            let rounds: Vec<RoundInfo> = ROUNDS
                .range(
                    deps.storage,
                    start_after.map(Bound::exclusive),
                    None,
                    Order::Ascending,
                )
                .take(page_limit(limit))
                .map(|item| item.map(|(_, round)| round))
                .collect::<StdResult<_>>()?;
            to_json_binary(&RoundsResponse { rounds })?
        }
        QueryMsg::Lines {
            round_id,
            start_after,
            limit,
        } => {
            let round = load_round(deps.storage, round_id)?;
            let lines: Vec<Line> = LINES
                .prefix(round_id)
                .range(
                    deps.storage,
                    start_after.map(Bound::exclusive),
                    None,
                    Order::Ascending,
                )
                .take(page_limit(limit))
                .map(|item| item.map(|(_, line)| line))
                .collect::<StdResult<_>>()?;
            to_json_binary(&LinesResponse {
                round_id,
                split_version: round.split_version,
                lines,
            })?
        }
        QueryMsg::Approvals { round_id } => {
            let round = load_round(deps.storage, round_id)?;
            let approvals: Vec<Approval> = APPROVALS
                .prefix((round_id, round.split_version))
                .range(deps.storage, None, None, Order::Ascending)
                .map(|item| item.map(|(_, approval)| approval))
                .collect::<StdResult<_>>()?;
            to_json_binary(&ApprovalsResponse {
                round_id,
                split_version: round.split_version,
                approvals,
            })?
        }
    })
}
