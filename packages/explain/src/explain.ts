/**
 * `explain`: the deterministic sheet shown before every signature.
 *
 * It takes the exact execute message about to be signed and returns either
 * a full explanation or an explicit "cannot explain" result. It never guesses:
 * an unknown network, an unknown contract, a message the contract does not
 * take, a malformed message or one that cannot be written canonically all
 * produce `cannot_explain`, which the app shows as "do not sign it blindly".
 */

import { isMeAddress, networkFor } from "@tabai/shared";

import { amountOf } from "./amounts.js";
import { BOND_EXPLAINERS } from "./bond.js";
import { BOOK_EXPLAINERS } from "./book.js";
import { canonicalExecute, type Coin } from "./canonical.js";
import {
  CANNOT_EXPLAIN_SENTENCE,
  Draft,
  limitReads,
  orderedWarnings,
  type CannotExplain,
  type CannotExplainCode,
  type Explanation,
  type ExplainScope,
} from "./explanation.js";
import type { MeIdReader } from "./me-id.js";
import { decodeVariant, MESSAGES } from "./messages.js";
import {
  EXPLAINED_KINDS,
  TabQueries,
  type ChainReader,
  type Deployment,
  type ExplainedKind,
  type PaymentHistoryReader,
  type RoundTreeReader,
} from "./queries.js";
import { REGISTRY_EXPLAINERS } from "./registry.js";
import { ROUNDS_EXPLAINERS } from "./rounds.js";
import { clean, cleaned } from "./text.js";
import { VAULT_EXPLAINERS } from "./vault.js";

/** The exact message about to be signed. */
export interface ExecuteToSign {
  /** `mechain_400-1` (testnet) or `me-chain` (mainnet). */
  readonly chain_id: string;
  /** The contract the message is sent to. */
  readonly contract: string;
  /** Which Tab contract the host believes this is; checked against the deployment. */
  readonly kind: ExplainedKind;
  readonly sender: string;
  /** The contract message, as the signer will send it. */
  readonly msg: unknown;
  readonly funds: readonly Coin[];
  /** The fee granter, when gas is sponsored through feegrant. */
  readonly fee_granter?: string | null | undefined;
}

/** What the host provides: the readers, Tab's addresses on this network, and the block time when known. */
export interface ExplainHost {
  readonly meId: MeIdReader;
  readonly chain: ChainReader;
  readonly payments?: PaymentHistoryReader | undefined;
  /**
   * The published tree of a Merkle-mode round (or, for `seal_tree`, the tree
   * about to be sealed). Without it, Merkle `seal_tree` and `approve_split`
   * sheets say the lines behind the root could not be checked.
   */
  readonly trees?: RoundTreeReader | undefined;
  readonly deployment: Deployment;
  /** Block time in seconds; deadline checks are skipped without it. */
  readonly now?: number | undefined;
}

type AnyExplainer = (d: Draft, m: unknown) => Promise<void>;

const EXPLAINERS: Record<ExplainedKind, Record<string, AnyExplainer>> = {
  "tab-book": BOOK_EXPLAINERS as unknown as Record<string, AnyExplainer>,
  "tab-registry": REGISTRY_EXPLAINERS as unknown as Record<string, AnyExplainer>,
  "tab-bond": BOND_EXPLAINERS as unknown as Record<string, AnyExplainer>,
  "tab-rounds": ROUNDS_EXPLAINERS as unknown as Record<string, AnyExplainer>,
  "tab-vault": VAULT_EXPLAINERS as unknown as Record<string, AnyExplainer>,
};

/** Every message variant the explainer covers, per contract. */
export const EXPLAINED_MESSAGES: Record<ExplainedKind, readonly string[]> = {
  "tab-book": Object.keys(BOOK_EXPLAINERS),
  "tab-registry": Object.keys(REGISTRY_EXPLAINERS),
  "tab-bond": Object.keys(BOND_EXPLAINERS),
  "tab-rounds": Object.keys(ROUNDS_EXPLAINERS),
  "tab-vault": Object.keys(VAULT_EXPLAINERS),
};

const cannot = (code: CannotExplainCode, reason: string, messageHash: string | null): CannotExplain => ({
  status: "cannot_explain",
  code,
  reason,
  sentence: CANNOT_EXPLAIN_SENTENCE,
  message_hash: messageHash,
});

/** Explains `input`, reading chain facts through `host`. Never throws. */
export async function explain(input: ExecuteToSign, host: ExplainHost): Promise<Explanation> {
  const network = networkFor(input.chain_id);
  const canonical = canonicalExecute({
    chainId: input.chain_id,
    contract: input.contract,
    sender: input.sender,
    funds: input.funds,
    msg: input.msg,
  });
  const hash = canonical.ok ? canonical.value.message_hash : null;
  if (network === undefined) return cannot("UNKNOWN_NETWORK", `${input.chain_id} is not an ME Network Tab runs on`, hash);
  if (!canonical.ok) return cannot("NOT_CANONICAL", canonical.error.message, null);
  if (!isMeAddress(input.sender)) return cannot("BAD_SENDER", `the sender ${input.sender} is not a valid me1 address`, hash);
  if (!EXPLAINED_KINDS.includes(input.kind)) return cannot("UNKNOWN_CONTRACT", `${String(input.kind)} is not a Tab contract`, hash);
  const known = host.deployment[input.kind];
  if (known === undefined) return cannot("UNKNOWN_CONTRACT", `no ${input.kind} address is known on ${network.name}`, hash);
  if (known !== input.contract) {
    return cannot("UNKNOWN_CONTRACT", `${input.contract} is not Tab's ${input.kind} on ${network.name} (that is ${known})`, hash);
  }

  const decoded = decodeVariant(MESSAGES[input.kind], input.msg);
  if (!decoded.ok) return cannot(decoded.code, `${input.kind}: ${decoded.reason}`, hash);
  const explainer = EXPLAINERS[input.kind][decoded.variant];
  if (explainer === undefined) return cannot("UNKNOWN_MESSAGE", `${input.kind}: \`${decoded.variant}\` has no explanation`, hash);

  const scope: ExplainScope = {
    sender: input.sender,
    funds: input.funds,
    contractAddress: input.contract,
    chainId: input.chain_id,
    now: host.now,
    queries: new TabQueries(host.chain, host.deployment),
    trees: host.trees,
  };
  const d = new Draft(scope, limitReads(host.meId), host.payments);
  try {
    await explainer(d, decoded.value);
  } catch (cause) {
    return cannot(
      "EXPLAINER_FAILED",
      `${input.kind}: explaining \`${decoded.variant}\` failed (${cause instanceof Error ? cause.message : String(cause)})`,
      hash,
    );
  }

  for (const coin of input.funds) {
    if (!network.assets.some((asset) => asset.denom === coin.denom)) {
      d.warn(
        "caution",
        "DENOM_NOT_ON_NETWORK",
        `${amountOf(coin.denom, BigInt(coin.amount)).display} is attached, but Tab settles only in ${network.assets.map((asset) => asset.symbol).join(" and ")} on ${network.name}.`,
      );
    }
  }

  if (d.timeUnchecked) {
    d.complete = false;
    d.warn(
      "caution",
      "TIME_UNCHECKED",
      "The chain's current time could not be read, so deadlines and expiries in this message were not checked. Check them before signing.",
    );
  }

  const granter = input.fee_granter ?? null;
  if (granter !== null && !isMeAddress(granter)) d.warn("caution", "BAD_FEE_GRANTER", `The fee granter ${granter} is not a valid me1 address.`);
  const sponsored = granter !== null && granter !== input.sender;
  const fee = sponsored
    ? { payer: granter, sponsored: true, sentence: `The network fee is paid by ${granter} (gas sponsorship), not by you.` }
    : { payer: input.sender, sponsored: false, sentence: "You pay the network fee in MEC from this address." };

  return {
    status: "explained",
    contract: input.kind,
    contract_address: input.contract,
    message: decoded.variant,
    network: { chain_id: network.chainId, name: network.name },
    sender: input.sender,
    sentence: clean(d.sentence),
    amounts: d.amounts,
    recipients: d.recipients.map(cleaned),
    parties: d.parties.map(cleaned),
    facts: d.facts.map(cleaned),
    warnings: orderedWarnings(d.warnings).map(cleaned),
    fee,
    complete: d.complete,
    canonical: canonical.value,
  };
}
