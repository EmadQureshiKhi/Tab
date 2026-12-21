#[cfg(not(feature = "library"))]
use cosmwasm_std::entry_point;
use cosmwasm_std::{to_json_binary, Binary, Deps, Env, Order, StdResult};
use cw_storage_plus::Bound;
use tab_types::common::page_limit;
use tab_types::rounds::{
    Approval, ApprovalsResponse, ClaimStateResponse, ClaimStatus, ClaimsResponse, ConfigResponse,
    Contribution, Line, LineState, LinesResponse, QueryMsg, ReturnRule, RoundInfo, RoundMode,
    RoundResponse, RoundsResponse, MAX_FUNDERS, TREE_VERSIONS,
};

use crate::contract::load_round;
use crate::error::ContractError;
use crate::state::{APPROVALS, CLAIMS, CONFIG, CONTRIBUTIONS, LINES, ROUNDS};

#[cfg_attr(not(feature = "library"), entry_point)]
pub fn query(deps: Deps, _env: Env, msg: QueryMsg) -> Result<Binary, ContractError> {
    Ok(match msg {
        QueryMsg::Config {} => to_json_binary(&ConfigResponse {
            max_chunk: CONFIG.load(deps.storage)?.max_chunk,
            tree_versions: TREE_VERSIONS.to_vec(),
            max_funders: Some(MAX_FUNDERS),
        })?,
        QueryMsg::Round { round_id } => {
            let round = load_round(deps.storage, round_id)?;
            let contributions = match round.return_rule {
                ReturnRule::RefundTo => None,
                ReturnRule::ProRata => Some(
                    CONTRIBUTIONS
                        .prefix(round_id)
                        .range(deps.storage, None, None, Order::Ascending)
                        .take(MAX_FUNDERS as usize)
                        .map(|item| item.map(|(_, contribution)| contribution))
                        .collect::<StdResult<Vec<Contribution>>>()?,
                ),
            };
            to_json_binary(&RoundResponse {
                round,
                contributions,
            })?
        }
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
        QueryMsg::ClaimState { round_id, index } => {
            let round = merkle_round(deps, round_id)?;
            if index >= round.line_count {
                return Err(ContractError::LineNotFound { index });
            }
            let state = CLAIMS
                .may_load(deps.storage, (round_id, index))?
                .unwrap_or(LineState::Pending);
            to_json_binary(&ClaimStateResponse {
                round_id,
                index,
                state,
            })?
        }
        QueryMsg::Claims {
            round_id,
            start_after,
            limit,
        } => {
            let round = merkle_round(deps, round_id)?;
            let claims: Vec<ClaimStatus> = CLAIMS
                .prefix(round_id)
                .range(
                    deps.storage,
                    start_after.map(Bound::exclusive),
                    None,
                    Order::Ascending,
                )
                .take(page_limit(limit))
                .map(|item| item.map(|(index, state)| ClaimStatus { index, state }))
                .collect::<StdResult<_>>()?;
            to_json_binary(&ClaimsResponse {
                round_id,
                split_version: round.split_version,
                claims,
            })?
        }
    })
}

fn merkle_round(deps: Deps, round_id: u64) -> Result<RoundInfo, ContractError> {
    let round = load_round(deps.storage, round_id)?;
    if round.mode != RoundMode::Merkle {
        return Err(ContractError::WrongMode {
            action: "read claims of".to_string(),
            mode: round.mode.name().to_string(),
        });
    }
    Ok(round)
}
