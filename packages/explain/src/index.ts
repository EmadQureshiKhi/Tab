/**
 * `@trytabai/explain`: ME Network transactions in plain words.
 *
 * - `explainTransaction` says what a transaction did, from its hash;
 *   `explainMessages` says what messages would do before they are signed and
 *   whether the chain would refuse them. Both read the chain through one
 *   `ChainSource`, which `restSource` makes from a REST endpoint. Words for
 *   your own contracts go in as a `ContractExplainer`.
 * - `explain` is Tab's own sign sheet: it turns the exact execute message about to be signed into a
 *   plain-language explanation built only from the message and chain facts
 *   read through injected readers (`MeIdReader`, `ChainReader`, optionally
 *   `PaymentHistoryReader`), or an explicit "cannot explain" result. Where
 *   a contract's rules differ between its live versions, the sheet follows
 *   the version the contract reports (`ChainReader.contractVersion`).
 * - `canonicalExecute` gives the bytes a signer should send and the message
 *   hash the sheet shows.
 * - `splitHash`, `noteHash` and the split constants match `tab-types` exactly.
 * - `checkAiSummary` keeps an AI-written paragraph from ever supplying a number.
 *
 * Browser-safe: `fetch` is the only platform feature it uses, and only in
 * `restSource`.
 */
export const WORKSPACE_ID = "@trytabai/explain" as const;

export * from "./accounts.js";
export * from "./amounts.js";
export { fromBase64, fromHex, sha256Bytes, sha256Hex, toBase64, toHex, utf8Bytes } from "./bytes.js";
export * from "./canonical.js";
export * from "./consent.js";
export { explain, EXPLAINED_MESSAGES, type ExecuteToSign, type ExplainHost } from "./explain.js";
export * from "./delegation.js";
export {
  CANNOT_EXPLAIN_SENTENCE,
  limitReads,
  type CannotExplain,
  type CannotExplainCode,
  type ExplainedMessage,
  type Explanation,
  type Fact,
  type MeIdView,
  type Network,
  type PersonLine,
  type Warning,
  type WarningLevel,
} from "./explanation.js";
export * from "./me-id.js";
export { decodeVariant, MESSAGES } from "./messages.js";
export {
  CONTRACT_KINDS,
  EXPLAINED_KINDS,
  TabQueries,
  type ChainReader,
  type ContractKind,
  type ContractVersionInfo,
  type Deployment,
  type ExplainedKind,
  type LineState,
  type PaymentHistoryReader,
  type RoundTreeReader,
} from "./queries.js";
export { MERKLE_SAMPLE_SIZE, merkleSample, skipReason } from "./rounds.js";
export * from "./split.js";
export * from "./summary.js";
export { generationOf, RELEASES, versionParts, type Generation, type VersionedKind } from "./versions.js";
export { holderOf, MAX_MESSAGES } from "./chain/draft.js";
export type { AmountLine, ContractCall, ContractExplainer, ContractWords, MeIdBrief, MessageExplanation, PartyLine } from "./chain/draft.js";
export { allowanceWords, authorisationWords, BRIDGE_CHAINS, EXPLAINED_TYPES } from "./chain/messages.js";
export { EXPLAIN_READS, type ChainRead } from "./chain/reads.js";
export { restSource, smartQuery, type ChainSource, type FetchLike, type ReadOptions, type RestAnswer, type RestSourceOptions } from "./chain/source.js";
export { amountsText, type FeeShare, type Transfer } from "./chain/payments.js";
export { explainMessages, explainTransaction } from "./chain/transaction.js";
export type { ExplainOptions, MessagesExplanation, TransactionExplanation, TransactionFee } from "./chain/transaction.js";
export { HEIGHT_HEADER, ME_MAINNET, ME_TESTNET, type MeNetwork, type Result, type TabError } from "@tabai/shared";
