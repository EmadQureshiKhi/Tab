/**
 * The contracts the app talks to, by kind.
 *
 * The Tab contracts are the ones `@trytabai/explain` explains: the four, plus
 * Tab Vault (phase two, testnet only). The probe is the small `whoami`
 * contract a person can sign against to test a wallet without moving money.
 */

import type { ExplainedKind } from "@trytabai/explain";

export type AppContractKind = ExplainedKind | "probe";

export const APP_CONTRACT_KINDS: readonly AppContractKind[] = ["tab-book", "tab-registry", "tab-bond", "tab-rounds", "tab-vault", "probe"];

/** Addresses per kind on one network; a missing kind is not deployed there. */
export type ContractAddresses = Partial<Record<AppContractKind, string>>;

export type DeploymentTable = Readonly<Record<"testnet" | "mainnet", ContractAddresses>>;

/** What a person reads for each kind. */
export const CONTRACT_NAMES: Readonly<Record<AppContractKind, string>> = {
  "tab-book": "the tab book",
  "tab-registry": "the service registry",
  "tab-bond": "the Bond contract",
  "tab-rounds": "the payout rounds contract",
  "tab-vault": "Tab Vault",
  probe: "the probe contract",
};
