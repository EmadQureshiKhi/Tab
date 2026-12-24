/**
 * The REST reads this package makes, for a server that passes a page's reads on
 * to a node and lets nothing else through.
 */

/** One path that is read, and the query keys it may carry. */
export interface ChainRead {
  /** Matches the whole path, its segments escaped as `encodeURIComponent` escapes them, except that `=` may be bare. */
  readonly path: RegExp;
  readonly query: readonly string[];
}

const CONTRACT = "/cosmwasm/wasm/v1/contract/me1[02-9ac-hj-np-z]{38,58}";
const ADDRESS = "me1[02-9ac-hj-np-z]{38,58}";
const EQUALS = "(?:=|%3D){0,2}";
const read = (path: string, ...query: string[]): ChainRead => ({ path: new RegExp(`^${path}$`), query });

/**
 * Every REST path `explainMessages` and `explainTransaction` may read. All of
 * them are GETs of public state. `@trytabai/me/proxy` takes the list as its
 * `allowRest`.
 */
export const EXPLAIN_READS: readonly ChainRead[] = [
  read(`${CONTRACT}/smart/[A-Za-z0-9_-]{1,16384}${EQUALS}`),
  read(`${CONTRACT}/raw/Y29udHJhY3RfaW5mbw${EQUALS}`),
  read(CONTRACT),
  read("/metaearth/did/did", "address"),
  read(`/metaearth/wstaking/(?:delegation|delegation-rewards)/${ADDRESS}`),
  read("/metaearth/wstaking/region/[a-z0-9_-]{1,64}"),
  read("/metaearth/wstaking/fixed_deposit_cfg"),
  read("/metaearth/wstaking/fixed_deposit/[0-9]{1,20}"),
  read(`/cosmos/bank/v1beta1/balances/${ADDRESS}/by_denom`, "denom"),
  read("/cosmos/staking/v1beta1/validators/mevaloper1[02-9ac-hj-np-z]{38,58}"),
  read("/cosmos/authz/v1beta1/grants", "granter", "grantee", "msg_type_url"),
  read(`/cosmos/feegrant/v1beta1/allowance/${ADDRESS}/${ADDRESS}`),
  read("/cosmos/gov/v1/proposals/[0-9]{1,20}"),
  read("/gravity/v1/(?:params|bridge_tokens)", "chain_name"),
  read("/ibc/core/channel/v1/channels/channel-[0-9]{1,20}/ports/[A-Za-z0-9._+-]{1,128}"),
  read("/cosmos/tx/v1beta1/txs/[0-9A-Fa-f]{64}"),
  read("/cosmos/base/tendermint/v1beta1/blocks/latest"),
];
