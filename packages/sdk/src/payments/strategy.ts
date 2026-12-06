/**
 * The payment-strategy seam.
 *
 * A strategy is how an open tab gets paid down. Every settlement lands through
 * the `tab-book` contract's `settle`, which moves the coins to the service's
 * collection address and applies the settlement in the same message, so the
 * service is paid and the ledger moves together. Anyone may send it: the owner,
 * the agent, a keeper or a friend. The seam lets a different signer (a wallet
 * extension, ME Pass, a local key, a test double) stand behind the same call
 * without the SDK caring which.
 *
 * The ME settlement strategy is `createMeStrategy` (`src/me/strategy.ts`), which
 * needs a signing key and so is never registered implicitly; until one is
 * registered, every surface that needs one answers with a typed `UNAVAILABLE`
 * error rather than pretending to settle.
 *
 * ## What a strategy does not do
 *
 * It does not meter, it does not read tabs, and it does not decide amounts. It is
 * handed a fully specified charge and returns either a receipt or a typed error.
 * Every figure crossing this seam is a `bigint` count of base units, never a
 * number and never a decimal string.
 */
import {
  UINT128_MAX,
  isDenom,
  isMeAddress,
  isServiceId,
  ok,
  type Denom,
  type MeAddress,
  type Result,
  type ServiceId,
} from "@tabai/shared";
import { fail, validationError } from "../errors.js";

/** One denom a tab can be counted in, on one chain. */
export interface AssetRef {
  /** The Cosmos chain id, for example `mechain_400-1`. */
  readonly chainId: string;
  /** The bank denom amounts are counted in, for example `umec`. */
  readonly denom: Denom;
  readonly decimals: number;
  readonly symbol: string;
}

/** What a service is asking to be paid, before any strategy is chosen. */
export interface ChargeRequest {
  /** The agent whose person's tab is being paid. */
  readonly agent: MeAddress;
  readonly serviceId: ServiceId;
  readonly asset: AssetRef;
  readonly amount: bigint;
}

/** A charge the strategy has been asked to pay. The surface resolves where the money goes. */
export type SettleRequest = ChargeRequest;

export interface ChargeQuote {
  readonly amount: bigint;
  readonly asset: AssetRef;
  readonly feeNote: string;
}

/**
 * What came back from a settlement.
 *
 * `settledThroughSeq` is read from the contract's settle event. It is `null`
 * only when the signer could not wait for the transaction to be included, in
 * which case the transaction hash still names the payment and the indexer will
 * carry the figures once it has seen the block.
 */
export interface SettlementReceipt {
  readonly strategyId: string;
  readonly chainId: string;
  /** The Cosmos transaction hash: 64 upper-case hexadecimal digits. */
  readonly txHash: string;
  readonly asset: AssetRef;
  readonly amount: bigint;
  /** The account that sent the coins. */
  readonly payer: MeAddress;
  readonly serviceId: ServiceId;
  /** The last delivery sequence this settlement covered, when known. */
  readonly settledThroughSeq: bigint | null;
  readonly submittedAt: number;
  readonly batchIndex?: number;
}

export interface PaymentStrategy {
  readonly id: string;
  /** The chain ids this strategy can settle on. */
  readonly chainIds: readonly string[];
  supports(asset: AssetRef): boolean;
  quote(request: ChargeRequest): Promise<Result<ChargeQuote>>;
  settle(request: SettleRequest): Promise<Result<SettlementReceipt>>;
  settleBatch?(requests: readonly SettleRequest[]): Promise<Result<readonly SettlementReceipt[]>>;
}

/** The registry key for an asset: `<chainId>:<denom>`. */
export const assetKey = (asset: AssetRef): string => `${asset.chainId}:${asset.denom}`;

/** The shape of a Cosmos transaction hash. */
export const TX_HASH_PATTERN = /^[0-9A-F]{64}$/;

/** The error every surface returns while no settlement strategy is registered. */
export const settlementUnavailable = (detail: string): Result<never> =>
  fail(
    "UNAVAILABLE",
    "SETTLEMENT_STRATEGY_UNAVAILABLE",
    `no settlement strategy is registered: register createMeStrategy with a signing key to settle on ME Network. ${detail}`,
  );

export function supportsAsset(
  strategy: PaymentStrategy,
  asset: AssetRef,
  onThrow?: (error: unknown) => void,
): boolean {
  try {
    return strategy.supports(asset) === true;
  } catch (error) {
    onThrow?.(error);
    return false;
  }
}

export function validateAssetRef(value: unknown, label: string): Result<AssetRef> {
  if (typeof value !== "object" || value === null) {
    return validationError("ASSET_REF_INVALID", `${label} must be an object describing one denom`);
  }
  const candidate = value as Partial<AssetRef>;
  if (typeof candidate.chainId !== "string" || candidate.chainId.trim().length === 0) {
    return validationError("ASSET_REF_INVALID", `${label}.chainId must be a non-empty Cosmos chain id`);
  }
  if (!isDenom(candidate.denom)) {
    return validationError("ASSET_REF_INVALID", `${label}.denom must be a bank denom such as umec`);
  }
  if (
    typeof candidate.decimals !== "number" ||
    !Number.isInteger(candidate.decimals) ||
    candidate.decimals < 0
  ) {
    return validationError("ASSET_REF_INVALID", `${label}.decimals must be a non-negative integer`);
  }
  if (typeof candidate.symbol !== "string" || candidate.symbol.length === 0) {
    return validationError("ASSET_REF_INVALID", `${label}.symbol must be a non-empty string`);
  }
  return ok(candidate as AssetRef);
}

export function validatePaymentStrategy(value: unknown, label = "strategy"): Result<PaymentStrategy> {
  if (typeof value !== "object" || value === null) {
    return validationError("STRATEGY_INVALID", `${label} must be an object implementing PaymentStrategy`);
  }
  const candidate = value as Partial<PaymentStrategy>;
  if (typeof candidate.id !== "string" || candidate.id.trim().length === 0) {
    return validationError("STRATEGY_INVALID", `${label}.id must be a non-empty string`);
  }
  const id = candidate.id;
  if (!Array.isArray(candidate.chainIds) || candidate.chainIds.length === 0) {
    return validationError("STRATEGY_INVALID", `${label} \`${id}\` must declare at least one chain id in chainIds`);
  }
  for (const chainId of candidate.chainIds) {
    if (typeof chainId !== "string" || chainId.trim().length === 0) {
      return validationError(
        "STRATEGY_INVALID",
        `${label} \`${id}\` must declare every chain id as a non-empty string, received ${typeof chainId}`,
      );
    }
  }
  for (const method of ["supports", "quote", "settle"] as const) {
    if (typeof candidate[method] !== "function") {
      return validationError("STRATEGY_INVALID", `${label} \`${id}\` must implement ${method}()`);
    }
  }
  if (candidate.settleBatch !== undefined && typeof candidate.settleBatch !== "function") {
    return validationError(
      "STRATEGY_INVALID",
      `${label} \`${id}\` declares settleBatch but it is not a function; leave it undefined when there is no batch form`,
    );
  }
  return ok(candidate as PaymentStrategy);
}

export function validateChargeRequest(request: ChargeRequest): Result<ChargeRequest> {
  if (typeof request !== "object" || request === null) {
    return validationError("CHARGE_INVALID", "request must be an object");
  }
  if (!isMeAddress(request.agent)) {
    return validationError("CHARGE_INVALID", "request.agent must be a bech32 me1 address");
  }
  if (!isServiceId(request.serviceId)) {
    return validationError("CHARGE_INVALID", "request.serviceId must be a service id");
  }
  const asset = validateAssetRef(request.asset, "request.asset");
  if (!asset.ok) return asset;
  if (typeof request.amount !== "bigint") {
    return validationError(
      "CHARGE_INVALID",
      "request.amount must be a bigint count of base units, never a number",
    );
  }
  if (request.amount <= 0n) {
    return validationError("AMOUNT_NOT_POSITIVE", "request.amount must be greater than zero base units");
  }
  if (request.amount > UINT128_MAX) {
    return validationError("AMOUNT_OUT_OF_RANGE", "request.amount must fit a Uint128");
  }
  return ok(request);
}
