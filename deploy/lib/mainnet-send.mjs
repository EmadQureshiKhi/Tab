// Turns a planned message of a mainnet batch (lib/mainnet-batches.mjs), its
// placeholders filled, into the message cosmjs signs. This is the only place
// a batch's messages become transactions, and it adds nothing a plan does not
// say: contract messages are the planned JSON, coins the planned coins.

import { createHash } from "node:crypto";
import { gzipSync } from "node:zlib";
import { toUtf8 } from "@cosmjs/encoding";
import { ContractExecutionAuthorization, MaxFundsLimit, AcceptedMessageKeysFilter } from "cosmjs-types/cosmwasm/wasm/v1/authz";
import { MsgGrant, MsgRevoke, MsgExec } from "cosmjs-types/cosmos/authz/v1beta1/tx";

const json = (value) => toUtf8(JSON.stringify(value));

/**
 * A JSON value a plan keeps readable that the chain takes as base64 JSON: a
 * curation proposal's inner messages, or a migrate change's message. A plan
 * may hold placeholders inside it, so it is encoded only when the
 * transaction is built, after they are filled.
 */
export const DEFERRED_JSON = "$b64json";
export const jsonLater = (value) => ({ [DEFERRED_JSON]: value });

/** `value` with every `jsonLater(v)` replaced by base64 of `v`'s JSON, the innermost first. */
export function encodeDeferred(value) {
  if (Array.isArray(value)) return value.map(encodeDeferred);
  if (value === null || typeof value !== "object") return value;
  const keys = Object.keys(value);
  if (keys.length === 1 && keys[0] === DEFERRED_JSON) return Buffer.from(JSON.stringify(encodeDeferred(value[DEFERRED_JSON]))).toString("base64");
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, encodeDeferred(v)]));
}

/** The authz types a settlement grant needs, added to a signing client's registry once. */
export function registerAuthzTypes(registry) {
  for (const [url, type] of [
    ["/cosmwasm.wasm.v1.ContractExecutionAuthorization", ContractExecutionAuthorization],
    ["/cosmwasm.wasm.v1.MaxFundsLimit", MaxFundsLimit],
    ["/cosmwasm.wasm.v1.AcceptedMessageKeysFilter", AcceptedMessageKeysFilter],
  ]) {
    if (!registry.lookupType(url)) registry.register(url, type);
  }
}

/** Seconds and nanos of an ISO time, for an authz expiration. */
function timestamp(iso) {
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) throw new Error(`bad time ${iso}`);
  return { seconds: BigInt(Math.floor(ms / 1000)), nanos: (ms % 1000) * 1_000_000 };
}

/**
 * The cosmjs message for one resolved planned message.
 * `artifactBytes(name)` returns a wasm file's bytes; `registry` is the
 * signing client's (needed for authz messages only).
 */
export function toCosmos(msg, sender, { artifactBytes, registry } = {}) {
  switch (msg.type) {
    case "store": {
      const bytes = artifactBytes(msg.artifact);
      const sha = createHash("sha256").update(bytes).digest("hex");
      if (sha !== msg.sha256 || bytes.length !== msg.bytes) throw new Error(`${msg.artifact} is ${sha} (${bytes.length} bytes), the batch names ${msg.sha256}`);
      return { typeUrl: "/cosmwasm.wasm.v1.MsgStoreCode", value: { sender, wasmByteCode: gzipSync(bytes, { level: 9 }) } };
    }
    case "instantiate2":
      return {
        typeUrl: "/cosmwasm.wasm.v1.MsgInstantiateContract2",
        value: { sender, admin: msg.admin, codeId: BigInt(msg.code_id), label: msg.label, msg: json(msg.msg), funds: msg.funds, salt: toUtf8(msg.salt), fixMsg: msg.fix_msg },
      };
    case "execute":
      return { typeUrl: "/cosmwasm.wasm.v1.MsgExecuteContract", value: { sender: msg.sender ?? sender, contract: msg.address, msg: json(encodeDeferred(msg.msg)), funds: msg.funds } };
    case "send":
      if (msg.from !== sender) throw new Error(`a send from ${msg.from} cannot be signed by ${sender}`);
      return { typeUrl: "/cosmos.bank.v1beta1.MsgSend", value: { fromAddress: msg.from, toAddress: msg.to, amount: msg.amount } };
    case "multi_send": {
      if (msg.from !== sender) throw new Error(`a multi-send from ${msg.from} cannot be signed by ${sender}`);
      const totals = {};
      for (const o of msg.outputs) for (const c of o.coins) totals[c.denom] = (BigInt(totals[c.denom] ?? 0n) + BigInt(c.amount)).toString();
      const coins = Object.keys(totals)
        .sort()
        .map((denom) => ({ denom, amount: totals[denom] }));
      return {
        typeUrl: "/cosmos.bank.v1beta1.MsgMultiSend",
        value: { inputs: [{ address: msg.from, coins }], outputs: msg.outputs.map((o) => ({ address: o.address, coins: o.coins })) },
      };
    }
    case "authz_exec":
      if (msg.grantee !== sender) throw new Error(`an exec for ${msg.grantee} cannot be signed by ${sender}`);
      return {
        typeUrl: "/cosmos.authz.v1beta1.MsgExec",
        value: MsgExec.fromPartial({ grantee: msg.grantee, msgs: msg.msgs.map((inner) => registry.encodeAsAny(toCosmos(inner, inner.sender, {}))) }),
      };
    case "authz_grant": {
      if (msg.granter !== sender) throw new Error(`a grant from ${msg.granter} cannot be signed by ${sender}`);
      registerAuthzTypes(registry);
      const grants = msg.authorization.grants.map((g) => ({
        contract: g.contract,
        limit: registry.encodeAsAny({ typeUrl: g.limit.type, value: { amounts: g.limit.amounts } }),
        filter: registry.encodeAsAny({ typeUrl: g.filter.type, value: { keys: g.filter.keys } }),
      }));
      const authorization = registry.encodeAsAny({ typeUrl: msg.authorization.type, value: { grants } });
      return { typeUrl: "/cosmos.authz.v1beta1.MsgGrant", value: MsgGrant.fromPartial({ granter: msg.granter, grantee: msg.grantee, grant: { authorization, expiration: timestamp(msg.expiration) } }) };
    }
    case "authz_revoke":
      if (msg.granter !== sender) throw new Error(`a revoke from ${msg.granter} cannot be signed by ${sender}`);
      return { typeUrl: "/cosmos.authz.v1beta1.MsgRevoke", value: MsgRevoke.fromPartial({ granter: msg.granter, grantee: msg.grantee, msgTypeUrl: msg.msg_type_url }) };
    default:
      throw new Error(`unknown planned message type ${msg.type}`);
  }
}
