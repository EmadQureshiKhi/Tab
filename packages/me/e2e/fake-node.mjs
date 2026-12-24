/**
 * A stand-in ME Network node: just enough of its REST and RPC for one wallet to
 * read an ME ID, sign and send one `whoami`, and see it land. It reads each
 * transaction it is given and answers with what the real contract would write.
 */

import { decodeTxRaw } from "@cosmjs/proto-signing";
import { fromBase64, fromHex, fromUtf8, toBase64 } from "@cosmjs/encoding";
import { txHashOf } from "@tabai/chain";
import { BaseAccount } from "cosmjs-types/cosmos/auth/v1beta1/auth";
import { QueryAccountRequest, QueryAccountResponse } from "cosmjs-types/cosmos/auth/v1beta1/query";
import { SimulateResponse } from "cosmjs-types/cosmos/tx/v1beta1/service";
import { MsgExecuteContract } from "cosmjs-types/cosmwasm/wasm/v1/tx";

const HEIGHT = 100;

const STATUS = (chainId) => ({
  node_info: { protocol_version: { p2p: "8", block: "11", app: "0" }, id: "ab".repeat(20), listen_addr: "tcp://0.0.0.0:26656", network: chainId, version: "0.37.5", channels: "40", moniker: "stand-in", other: { tx_index: "on", rpc_address: "tcp://0.0.0.0:26657" } },
  sync_info: { latest_block_hash: "AB".repeat(32), latest_app_hash: "CD".repeat(32), latest_block_height: String(HEIGHT + 1), latest_block_time: "2026-12-24T00:00:00Z", catching_up: false },
  validator_info: { address: "AB".repeat(20), pub_key: { type: "tendermint/PubKeyEd25519", value: toBase64(new Uint8Array(32)) }, voting_power: "1" },
});

const abci = (type, value) => ({ response: { code: 0, log: "", info: "", index: "0", key: null, value: toBase64(type.encode(type.fromPartial(value)).finish()), proofOps: null, height: String(HEIGHT), codespace: "" } });

/** One node for one chain. `people` maps an address to its KYC level; anyone else has no ME ID. */
export function fakeNode(chainId, people) {
  /** Every transaction sent to it, as `{ hash, sender, contract, msg, funds, keyType, memo, granter }`. */
  const sent = [];
  /** What it was asked, by path or method. */
  const asked = [];

  function rpc({ method, params }) {
    if (method === "status") return STATUS(chainId);
    if (method === "broadcast_tx_sync") {
      const bytes = fromBase64(params.tx);
      const tx = decodeTxRaw(bytes);
      const call = MsgExecuteContract.decode(tx.body.messages[0].value);
      const hash = txHashOf(bytes);
      sent.push({ hash, sender: call.sender, contract: call.contract, msg: JSON.parse(fromUtf8(call.msg)), funds: call.funds, keyType: tx.authInfo.signerInfos[0].publicKey.typeUrl, memo: tx.body.memo, granter: tx.authInfo.fee.granter });
      return { code: 0, data: "", log: "", codespace: "", hash };
    }
    if (method === "abci_query" && params.path === "/cosmos.auth.v1beta1.Query/Account") {
      const { address } = QueryAccountRequest.decode(fromHex(params.data));
      const account = BaseAccount.encode(BaseAccount.fromPartial({ address, accountNumber: 7n, sequence: 3n })).finish();
      return abci(QueryAccountResponse, { account: { typeUrl: "/cosmos.auth.v1beta1.BaseAccount", value: account } });
    }
    if (method === "abci_query" && params.path === "/cosmos.tx.v1beta1.Service/Simulate") return abci(SimulateResponse, { gasInfo: { gasUsed: 150_000n, gasWanted: 0n } });
    throw new Error(`the stand-in node does not answer ${method} ${params?.path ?? ""}`);
  }

  function rest(url) {
    const { pathname, searchParams } = new URL(url, "http://node");
    if (pathname === "/metaearth/did/did") {
      const address = searchParams.get("address");
      const level = people[address];
      if (level === undefined) return [500, { code: 13, message: "codespace did code 111: DID not found", details: [] }];
      return [200, { info: { did: "1000000000001", address, status: "DID_STATUS_ACTIVE", regionId: "ken", kycLevel: level, sub_account: "", pubkey: "" } }];
    }
    if (pathname === "/cosmos/base/node/v1beta1/config") return [200, { minimum_gas_price: "0.020000000000000000umec" }];
    if (pathname === "/cosmos/tx/v1beta1/txs") {
      const hash = /'([0-9A-F]{64})'/.exec(searchParams.get("events") ?? "")?.[1];
      return [200, { total: sent.some((tx) => tx.hash === hash) ? "1" : "0", tx_responses: [] }];
    }
    const tx = sent.find(({ hash }) => pathname === `/cosmos/tx/v1beta1/txs/${hash}`);
    if (tx === undefined) return [404, { code: 5, message: "not found", details: [] }];
    const level = people[tx.sender];
    const attributes = [{ key: "_contract_address", value: tx.contract }, { key: "found", value: String(level !== undefined) }, { key: "tier", value: String(Math.min(level ?? 0, 2)) }];
    return [200, { tx_response: { txhash: tx.hash, height: String(HEIGHT), code: 0, raw_log: "", gas_used: "150000", timestamp: "2026-12-24T00:00:00Z", events: [{ type: "wasm", attributes }] }, tx: { body: { messages: [{ "@type": "/cosmwasm.wasm.v1.MsgExecuteContract", sender: tx.sender, contract: tx.contract, msg: tx.msg, funds: tx.funds }] } } }];
  }

  return {
    sent,
    asked,
    /** Answers one request: `[status, body]`. */
    answer(method, url, body) {
      if (method === "GET") {
        asked.push(new URL(url, "http://node").pathname);
        return rest(url);
      }
      const request = JSON.parse(body);
      asked.push(request.method);
      return [200, { jsonrpc: "2.0", id: request.id, result: rpc(request) }];
    },
  };
}
