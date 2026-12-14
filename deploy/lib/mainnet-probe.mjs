// The mainnet side of probe.mjs: a keyless preflight, and the exact batch the
// probe would send, with an id the owner approves before anything is signed.
//
// Nothing here signs or broadcasts. The batch id is SHA-256 of the batch's
// canonical JSON (network, chain id, deployer, artifact hash and every step),
// so an approval names exactly what will be sent and goes stale if any of it
// changes.

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { REPO_DIR } from "./networks.mjs";
import { rest } from "./chain.mjs";

/** wasmd 0.43's default `MaxWasmSize`; the node does not publish its own value over REST. */
export const DEFAULT_MAX_WASM_BYTES = 819_200;
const GAS_HEADROOM_PERCENT = 130n;

/** The probe's measured gas on testnet (same code, same chain software), for fee estimates. */
function testnetGas() {
  const record = JSON.parse(readFileSync(resolve(REPO_DIR, "deploy/records/testnet-probe.json"), "utf8"));
  const used = (step) => record.txs?.[step]?.gas_used;
  return { store: used("store"), instantiate: used("instantiate"), whoami: used("whoami") };
}

function parsePrice(raw, denom) {
  const match = String(raw ?? "").match(/^(\d+)(?:\.(\d+))?([a-z][a-z0-9/:._-]*)$/i);
  if (!match || match[3] !== denom) return null;
  const decimals = match[2] ?? "";
  return { text: raw, numerator: BigInt(match[1] + decimals), denominator: 10n ** BigInt(decimals.length) };
}

/** `max(ceil(gas * 1.3 * price), floor)`, as lib/chain.mjs pays. */
export function estimateFee(network, price, gas) {
  const limit = (BigInt(gas) * GAS_HEADROOM_PERCENT + 99n) / 100n;
  const byPrice = (limit * price.numerator + price.denominator - 1n) / price.denominator;
  return byPrice > network.feeFloor ? byPrice : network.feeFloor;
}

/** The exact transactions and queries the probe would make, and its approval id. */
export function probeBatch({ network, deployer, artifact }) {
  const batch = {
    network: network.name,
    chain_id: network.chainId,
    signer: deployer,
    steps: [
      { tx: 1, msg: "/cosmwasm.wasm.v1.MsgStoreCode", sender: deployer, artifact: "tab_probe.wasm", sha256: artifact.sha256, bytes: artifact.bytes, upload: "gzip level 9" },
      { tx: 2, msg: "/cosmwasm.wasm.v1.MsgInstantiateContract", sender: deployer, admin: deployer, code_id: "the code id step 1 returns", label: "tab-probe", init_msg: {}, funds: [] },
      { tx: 3, msg: "/cosmwasm.wasm.v1.MsgExecuteContract", sender: deployer, contract: "the address step 2 returns", execute_msg: { whoami: {} }, funds: [] },
      { query: 4, smart: { did_raw: { address: deployer } }, contract: "the address step 2 returns", note: "read-only" },
    ],
    fees: "each transaction is simulated, paid at the node's minimum gas price with 30% headroom and at least 10,000 umec, broadcast once and polled by hash",
  };
  const id = createHash("sha256").update(JSON.stringify(batch)).digest("hex").slice(0, 16);
  return { id, batch };
}

/** Reads what a mainnet probe depends on; signs nothing. */
export async function preflight({ network, deployer, artifact }) {
  const read = async (path) => {
    const answer = await rest(network, path).catch((err) => ({ status: 0, body: String(err.message) }));
    return answer;
  };
  const nodeInfo = await read("/cosmos/base/tendermint/v1beta1/node_info");
  const latest = await read("/cosmos/base/tendermint/v1beta1/blocks/latest");
  const config = await read("/cosmos/base/node/v1beta1/config");
  const wasmParams = await read("/cosmwasm/wasm/v1/codes/params");
  const plan = await read("/cosmos/upgrade/v1beta1/current_plan");
  const applied = await read("/cosmos/upgrade/v1beta1/applied_plan/v2.0.20");
  const voting = await read("/cosmos/gov/v1/proposals?proposal_status=PROPOSAL_STATUS_VOTING_PERIOD");
  const balances = await read(`/cosmos/bank/v1beta1/balances/${deployer}`);
  const account = await read(`/cosmos/auth/v1beta1/accounts/${deployer}`);

  const price = parsePrice(config.body?.minimum_gas_price, network.denom);
  const gas = testnetGas();
  const fees = price
    ? {
        store: estimateFee(network, price, gas.store).toString(),
        instantiate: estimateFee(network, price, gas.instantiate).toString(),
        whoami: estimateFee(network, price, gas.whoami).toString(),
      }
    : null;
  const totalFees = fees ? (BigInt(fees.store) + BigInt(fees.instantiate) + BigInt(fees.whoami)).toString() : null;
  const balance = balances.body?.balances?.find((c) => c.denom === network.denom)?.amount ?? "0";
  const upgradeProposals = (voting.body?.proposals ?? []).flatMap((p) => {
    const plan = upgradePlanOf(p.messages ?? []);
    return plan === undefined ? [] : [{ id: p.id, title: p.title, voting_end_time: p.voting_end_time, plan }];
  });

  return {
    network: network.name,
    at: new Date().toISOString(),
    endpoints: { rest: network.rest, rpc: network.rpc },
    chain_id: nodeInfo.body?.default_node_info?.network ?? null,
    chain_id_matches: nodeInfo.body?.default_node_info?.network === network.chainId,
    app_version: nodeInfo.body?.application_version?.version ?? null,
    cometbft: nodeInfo.body?.default_node_info?.version ?? null,
    latest_block: { height: Number(latest.body?.block?.header?.height ?? 0), time: latest.body?.block?.header?.time ?? null },
    min_gas_price: config.body?.minimum_gas_price ?? null,
    fee_floor_umec: network.feeFloor.toString(),
    wasm_upload: {
      code_upload_access: wasmParams.body?.params?.code_upload_access ?? null,
      instantiate_default_permission: wasmParams.body?.params?.instantiate_default_permission ?? null,
      max_wasm_bytes: `not published over REST; wasmd 0.43's default is ${DEFAULT_MAX_WASM_BYTES}`,
      probe_bytes: artifact.bytes,
      probe_fits_default: artifact.bytes <= DEFAULT_MAX_WASM_BYTES,
    },
    upgrade: {
      current_plan: plan.body?.plan ?? null,
      v2_0_20_applied_at_height: applied.body?.height && applied.body.height !== "0" ? Number(applied.body.height) : null,
      upgrade_proposals_in_voting: upgradeProposals,
    },
    deployer: {
      address: deployer,
      balance_umec: balance,
      account_exists: account.status === 200,
    },
    estimate: {
      basis: "the probe's gas on testnet (deploy/records/testnet-probe.json) at mainnet's minimum gas price, with 30% headroom and the 10,000 umec floor",
      gas: gas,
      fees_umec: fees,
      total_fees_umec: totalFees,
      enough_balance: totalFees !== null && BigInt(balance) >= BigInt(totalFees),
    },
  };
}

/**
 * The upgrade plan a governance proposal carries, or undefined. A plan comes
 * either in a `MsgSoftwareUpgrade` or, as ME's own upgrades do, in a legacy
 * `SoftwareUpgradeProposal` wrapped by `MsgExecLegacyContent`.
 */
export function upgradePlanOf(messages) {
  for (const message of messages) {
    const type = message?.["@type"] ?? "";
    if (type.endsWith("MsgSoftwareUpgrade")) return message.plan ?? null;
    const content = message?.content;
    if (type.endsWith("MsgExecLegacyContent") && (content?.["@type"] ?? "").endsWith("SoftwareUpgradeProposal")) return content.plan ?? null;
  }
  return undefined;
}
