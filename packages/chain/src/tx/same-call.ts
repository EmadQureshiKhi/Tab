/**
 * Whether a contract call is the one that was asked for: the same sender,
 * contract and funds, and the same `msg` as parsed JSON. The call is read from a
 * signed transaction before it is sent, or from one that is in a block already.
 *
 * It has a file of its own because every page needs it, and reading signed
 * bytes (`signed-parts.ts`) takes a decoder many times its size.
 */

/** The contract call the wallet was asked to sign. */
export interface ExecuteRequest {
  readonly sender: string;
  readonly contract: string;
  readonly msg: unknown;
  readonly funds: readonly { readonly denom: string; readonly amount: string | bigint }[];
}

/** A contract call as it was read. `msg` is parsed, and `undefined` when it was not JSON. */
export interface ReadCall {
  readonly sender: string;
  readonly contract: string;
  readonly msg: unknown;
  readonly funds: readonly { readonly denom: string; readonly amount: string }[];
}

/** Whether two parsed JSON values are the same: objects by key regardless of order, arrays in order. */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== "object") return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    return a.every((item, index) => sameJson(item, b[index]));
  }
  const left = a as Record<string, unknown>;
  const right = b as Record<string, unknown>;
  const keys = Object.keys(left);
  if (keys.length !== Object.keys(right).length) return false;
  return keys.every((key) => Object.prototype.hasOwnProperty.call(right, key) && sameJson(left[key], right[key]));
}

const fundsText = (list: readonly { denom: string; amount: string | bigint }[]): string =>
  list.length === 0 ? "none" : list.map((coin) => `${String(coin.amount)} ${coin.denom}`).join(", ");

function sameFunds(signed: readonly { denom: string; amount: string }[], asked: readonly { denom: string; amount: string | bigint }[]): boolean {
  const key = (list: readonly { denom: string; amount: string | bigint }[]) =>
    list
      .map((coin) => `${coin.denom}:${BigInt(coin.amount).toString(10)}`)
      .sort()
      .join(",");
  try {
    return key(signed) === key(asked);
  } catch {
    return false;
  }
}

/** `value` as JSON carries it, or `undefined` when it cannot be written as JSON (a bigint, a cycle). */
function jsonClone(value: unknown): { readonly value: unknown } | undefined {
  try {
    return { value: JSON.parse(JSON.stringify(value)) as unknown };
  } catch {
    return undefined;
  }
}

/** Every way `call` differs from the one that was asked for, in words; empty when it is that call. */
export function callMismatches(call: ReadCall, request: ExecuteRequest): string[] {
  const problems: string[] = [];
  if (call.sender !== request.sender) problems.push(`the sender is ${call.sender}, not ${request.sender}`);
  if (call.contract !== request.contract) problems.push(`the contract is ${call.contract}, not ${request.contract}`);
  if (!sameFunds(call.funds, request.funds)) problems.push(`the funds are ${fundsText(call.funds)}, not ${fundsText(request.funds)}`);
  if (call.msg === undefined) return [...problems, "the message is not JSON"];
  const asked = jsonClone(request.msg);
  if (asked === undefined) problems.push("the requested message cannot be written as JSON");
  else if (!sameJson(call.msg, asked.value)) problems.push(`the message is ${JSON.stringify(call.msg)}, not ${JSON.stringify(asked.value)}`);
  return problems;
}
