/**
 * What the sign sheet shows, built before every signature.
 *
 * Tab's contracts (tab-book, tab-registry, tab-bond, tab-rounds, and tab-vault
 * on testnet) are explained by `@trytabai/explain`, deterministically
 * from the exact message and live chain reads. Two things the app signs are
 * not Tab contract calls, so they are explained here in the same shape:
 * - the probe's `whoami`, a harmless call that tests a wallet;
 * - a fee allowance (gas sponsorship), which is a feegrant message, not a
 *   contract call.
 * Delegated settlement (an authz grant or revoke) is explained by
 * `@trytabai/explain`'s `explainDelegation`, with the grant in force read live.
 *
 * The message the signer sends is always `JSON.parse(msg_json)` of the
 * canonical form, so the hash on the sheet is the bytes on chain.
 */

import {
  canonicalExecute,
  DELEGATE_ROLES,
  explainDelegation,
  explain,
  symbolOf,
  type DelegationReader,
  type DelegationToSign,
  type ExecuteToSign,
  type ExplainedKind,
  type ExplainHost,
  type Explanation,
  type MeIdView,
  type PersonLine,
  type Warning,
} from "@trytabai/explain";
import { networkFor } from "@tabai/shared";

import type { FeeGrantTerms, SettlementGrantTerms } from "../signer/grants";
import type { PastBill } from "./past";

export interface Coin {
  readonly denom: string;
  readonly amount: string;
}

/** Something a screen asks the person to sign. */
export type SignRequest =
  | {
      readonly type: "execute";
      readonly kind: ExplainedKind;
      readonly contract: string;
      readonly msg: object;
      readonly funds: readonly Coin[];
      /** What the screen calls this action, for the sheet's title. */
      readonly title: string;
      readonly feeGranter?: string;
      /**
       * A Merkle round's tree document the screen already checked (the drafted
       * tree before `seal_tree`, or the tree an approver checked), handed to
       * the explainer's `RoundTreeReader` so the sheet checks the same lines.
       */
      readonly tree?: { readonly roundId: number; readonly document: unknown };
      /** A preview of a bill already paid, explained as it stood then (`past.ts`). Never read once a wallet is connected. */
      readonly asOf?: PastBill;
    }
  | { readonly type: "probe"; readonly contract: string; readonly title: string; readonly network?: "testnet" | "mainnet" }
  | { readonly type: "fee_grant"; readonly grantee: string; readonly granteeLabel: string; readonly terms: FeeGrantTerms; readonly title: string }
  /** End it (`MsgRevokeAllowance`). */
  | { readonly type: "fee_revoke"; readonly grantee: string; readonly granteeLabel: string; readonly title: string }
  /** Delegated settlement: let `grantee` settle the person's tabs from their balance (authz `MsgGrant`). */
  | { readonly type: "delegate_grant"; readonly grantee: string; readonly terms: SettlementGrantTerms; readonly title: string }
  /** End it (authz `MsgRevoke`). */
  | { readonly type: "delegate_revoke"; readonly grantee: string; readonly title: string };

export interface SheetAmount {
  readonly label: string;
  readonly display: string;
  readonly words: string;
}

export interface SheetLine {
  readonly role: string;
  readonly address: string;
  readonly amount: SheetAmount | null;
  /** In words: "Verified human, KYC level 2, region Kenya (ken)", "No ME ID", ... */
  readonly identity: string | null;
  readonly identityTone: "settled" | "danger" | "pending" | "muted";
  readonly firstPayment: boolean | null;
  readonly note: string | null;
}

/** What the wallet is asked to sign once the person approves the sheet. */
export type SheetSend =
  | { readonly type: "execute"; readonly contract: string; readonly msg: object; readonly funds: readonly Coin[]; readonly feeGranter: string | undefined }
  | { readonly type: "fee_grant"; readonly grantee: string; readonly terms: FeeGrantTerms }
  | { readonly type: "fee_revoke"; readonly grantee: string }
  | { readonly type: "delegate_grant"; readonly grantee: string; readonly terms: SettlementGrantTerms }
  | { readonly type: "delegate_revoke"; readonly grantee: string };

export interface SheetModel {
  readonly status: "explained" | "cannot_explain";
  readonly title: string;
  readonly sentence: string;
  readonly amounts: readonly SheetAmount[];
  readonly recipients: readonly SheetLine[];
  readonly parties: readonly SheetLine[];
  readonly facts: readonly { readonly label: string; readonly value: string }[];
  readonly warnings: readonly Warning[];
  readonly feeSentence: string;
  readonly messageHash: string | null;
  readonly complete: boolean;
  /** Why signing is blocked, when it is. */
  readonly blocked: string | undefined;
  /** For a Tab contract message: what was explained and the explanation, for the optional AI summary. */
  readonly explained?: { readonly input: ExecuteToSign; readonly explanation: Explanation } | undefined;
  /** What the signer sends. */
  readonly send: SheetSend | undefined;
}

/** What the sheet's host provides: the explainer's readers, plus the grant reader for delegated settlement. */
export type SheetHost = ExplainHost & { readonly delegation?: DelegationReader };

/** Region ids in words; an unknown id is shown as itself. */
const REGIONS: Readonly<Record<string, string>> = {
  ken: "Kenya",
  nga: "Nigeria",
  pak: "Pakistan",
  phl: "Philippines",
  bgd: "Bangladesh",
  eth: "Ethiopia",
  idn: "Indonesia",
  ind: "India",
  chn: "China",
  usa: "United States",
  gha: "Ghana",
  uga: "Uganda",
  tza: "Tanzania",
  zaf: "South Africa",
  egy: "Egypt",
  vnm: "Vietnam",
  me_earth: "ME Earth",
  experience_region: "Experience region",
};

export const regionName = (id: string): string => (id === "" ? "no region" : `${REGIONS[id] ?? id.toUpperCase()} (${id})`);

/** An ME ID view in words, with its tone. */
export function identityWords(view: MeIdView | null): { text: string | null; tone: SheetLine["identityTone"] } {
  if (view === null) return { text: null, tone: "muted" };
  switch (view.status) {
    case "none":
      return { text: "No ME ID", tone: "danger" };
    case "unread":
      return { text: `ME ID not read: ${view.reason}`, tone: "pending" };
    case "inactive":
      return { text: `ME ID ${view.did} is inactive`, tone: "danger" };
    case "active":
      return { text: `Verified human, KYC level ${view.kyc_level}, region ${regionName(view.region)}`, tone: "settled" };
  }
}

/** The delegate's roles on a settlement grant or revoke sheet: a key there needs no ME ID. */
const DELEGATE_ROLE_SET: ReadonlySet<string> = new Set(Object.values(DELEGATE_ROLES));

function line(person: PersonLine): SheetLine {
  const identity =
    person.holder === "tab_contract"
      ? { text: "A Tab contract, which holds the money under its rules", tone: "muted" as const }
      : person.holder === "account"
      ? { text: "An ordinary account named in the contract's settings", tone: "muted" as const }
      : person.holder === "agent_key"
        ? { text: DELEGATE_ROLE_SET.has(person.role) ? "A key (a delegate needs no ME ID)" : "An agent key (keys hold no ME ID)", tone: "muted" as const }
        : person.holder === "module_account"
          ? { text: "A module account the bank refuses to pay", tone: "danger" as const }
          : person.holder === "invalid"
            ? { text: "Not a valid ME address", tone: "danger" as const }
            : identityWords(person.me_id);
  return {
    role: person.role,
    address: person.address,
    amount: person.amount === null ? null : { label: person.role, display: person.amount.display, words: person.amount.words },
    identity: identity.text,
    identityTone: identity.tone,
    firstPayment: person.first_payment,
    note: person.note,
  };
}

/** The sheet for an explanation from `@trytabai/explain`. */
export function sheetFromExplanation(explanation: Explanation, title: string, funds: readonly Coin[], feeGranter: string | undefined): SheetModel {
  if (explanation.status === "cannot_explain") {
    return {
      status: "cannot_explain",
      title,
      sentence: explanation.sentence,
      amounts: [],
      recipients: [],
      parties: [],
      facts: [{ label: "Why", value: explanation.reason }],
      warnings: [],
      feeSentence: "",
      messageHash: explanation.message_hash,
      complete: false,
      blocked: "Tab could not explain this message, so it will not ask you to sign it.",
      send: undefined,
    };
  }
  const refused = explanation.warnings.find((warning) => warning.level === "refused");
  return {
    status: "explained",
    title,
    sentence: readableTimes(explanation.sentence),
    amounts: explanation.amounts.map((entry) => ({ label: entry.label, display: entry.amount.display, words: entry.amount.words })),
    recipients: explanation.recipients.map(line),
    parties: explanation.parties.map(line),
    facts: explanation.facts.map((fact) => ({ label: fact.label, value: readableTimes(fact.value) })),
    warnings: explanation.warnings.map((warning) => ({ ...warning, message: readableTimes(warning.message) })),
    feeSentence: explanation.fee.sentence,
    messageHash: explanation.canonical.message_hash,
    complete: explanation.complete,
    blocked: refused === undefined ? undefined : `The contract will refuse this, so signing would only spend the fee: ${refused.message}`,
    send: {
      type: "execute",
      contract: explanation.contract_address,
      msg: JSON.parse(explanation.canonical.msg_json) as object,
      funds,
      feeGranter,
    },
  };
}

/** Chain times in a fact (`2026-12-11T09:25:38Z`) as a person reads them: `2026-12-11 09:25 UTC`. */
export function readableTimes(text: string): string {
  return text.replace(/\b(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::\d{2}(?:\.\d+)?)?Z\b/g, "$1 $2 UTC");
}

/** The sheet for delegated settlement, explained by `@trytabai/explain`'s `explainDelegation`. */
export async function delegationSheet(
  request: Extract<SignRequest, { type: "delegate_grant" | "delegate_revoke" }>,
  sender: string,
  chainId: string,
  host: SheetHost,
): Promise<SheetModel> {
  const delegation: DelegationReader = host.delegation ?? {
    grant: async () => ({ ok: false, error: { category: "UPSTREAM", code: "READ_FAILED", message: "no grant reader is configured", retryable: false } }),
  };
  const input: DelegationToSign =
    request.type === "delegate_grant"
      ? {
          type: "grant",
          chain_id: chainId,
          sender,
          grantee: request.grantee,
          contract: request.terms.book,
          keys: request.terms.keys,
          max_funds: [{ denom: request.terms.denom, amount: request.terms.budget.toString(10) }],
          max_calls: request.terms.maxCalls,
          expiration: Math.floor(request.terms.expiration.getTime() / 1000),
        }
      : { type: "revoke", chain_id: chainId, sender, grantee: request.grantee };
  const explanation = await explainDelegation(input, { ...host, delegation });
  if (explanation.status === "cannot_explain") {
    return {
      status: "cannot_explain",
      title: request.title,
      sentence: explanation.sentence,
      amounts: [],
      recipients: [],
      parties: [],
      facts: [{ label: "Why", value: explanation.reason }],
      warnings: [],
      feeSentence: "",
      messageHash: null,
      complete: false,
      blocked: "Tab could not explain this message, so it will not ask you to sign it.",
      send: undefined,
    };
  }
  const refused = explanation.warnings.find((warning) => warning.level === "refused");
  return {
    status: "explained",
    title: request.title,
    sentence: readableTimes(explanation.sentence),
    amounts: explanation.amounts.map((entry) => ({ label: entry.label, display: entry.amount.display, words: entry.amount.words })),
    recipients: explanation.recipients.map(line),
    parties: explanation.parties.map(line),
    facts: [...explanation.facts.map((fact) => ({ label: fact.label, value: readableTimes(fact.value) })), { label: "Message", value: explanation.type_url }],
    warnings: explanation.warnings.map((warning) => ({ ...warning, message: readableTimes(warning.message) })),
    feeSentence: explanation.fee.sentence,
    messageHash: null,
    complete: explanation.complete,
    blocked: refused === undefined ? undefined : `The chain will refuse this, so signing would only spend the fee: ${refused.message}`,
    send: request.type === "delegate_grant" ? { type: "delegate_grant", grantee: request.grantee, terms: request.terms } : { type: "delegate_revoke", grantee: request.grantee },
  };
}

/** Builds the sheet for any request. Never throws. */
export async function buildSheet(request: SignRequest, sender: string, chainId: string, host: SheetHost): Promise<SheetModel> {
  if (request.type === "delegate_grant" || request.type === "delegate_revoke") return delegationSheet(request, sender, chainId, host);
  if (request.type === "execute") {
    const input: ExecuteToSign = {
      chain_id: chainId,
      contract: request.contract,
      kind: request.kind,
      sender,
      msg: request.msg,
      funds: request.funds,
      fee_granter: request.feeGranter ?? null,
    };
    const explanation = await explain(input, host);
    return { ...sheetFromExplanation(explanation, request.title, request.funds, request.feeGranter), explained: { input, explanation } };
  }
  if (request.type === "probe") return probeSheet(request.contract, sender, chainId, request.title, host);
  if (request.type === "fee_revoke") return feeRevokeSheet(request, sender, chainId);
  return feeGrantSheet(request, sender, chainId);
}

async function probeSheet(contract: string, sender: string, chainId: string, title: string, host: ExplainHost): Promise<SheetModel> {
  const msg = { whoami: {} };
  const canonical = canonicalExecute({ chainId, contract, sender, funds: [], msg });
  const me = await host.meId.read(sender);
  const view: MeIdView = !me.ok ? { status: "unread", reason: me.error.message } : !me.value.found ? { status: "none" } : {
    status: me.value.record.status,
    did: me.value.record.did,
    kyc_level: me.value.record.kyc_level,
    region: me.value.record.region,
    tier: me.value.record.status !== "active" || me.value.record.kyc_level === 0 ? 0 : me.value.record.kyc_level === 1 ? 1 : 2,
  };
  const words = identityWords(view);
  const network = networkFor(chainId);
  return {
    status: "explained",
    title,
    sentence: "You ask the probe contract to read your ME ID on chain and write what it found into the transaction's events. No money moves.",
    amounts: [],
    recipients: [],
    parties: [{ role: "You, as the probe will see you", address: sender, amount: null, identity: words.text, identityTone: words.tone, firstPayment: null, note: null }],
    facts: [
      { label: "Contract", value: `The probe on ${network?.name ?? chainId}: ${contract}` },
      { label: "Why", value: "It proves this wallet can sign on ME Network before anything that moves money." },
    ],
    warnings: [],
    feeSentence: "You pay the network fee in MEC from this address.",
    messageHash: canonical.ok ? canonical.value.message_hash : null,
    complete: me.ok,
    blocked: canonical.ok ? undefined : "The message could not be written canonically.",
    send: canonical.ok ? { type: "execute", contract, msg: JSON.parse(canonical.value.msg_json) as object, funds: [], feeGranter: undefined } : undefined,
  };
}

function feeGrantSheet(request: Extract<SignRequest, { type: "fee_grant" }>, sender: string, chainId: string): SheetModel {
  const symbol = symbolOf(request.terms.denom);
  const limit = formatUnits(request.terms.spendLimit, request.terms.denom);
  const until = request.terms.expiration.toISOString().slice(0, 16).replace("T", " ");
  const network = networkFor(chainId);
  return {
    status: "explained",
    title: request.title,
    sentence: `You let ${request.granteeLabel} pay its network fees from your balance, up to ${limit} ${symbol} in total until ${until} UTC, and only for contract calls.`,
    amounts: [{ label: "Most it can spend on fees", display: `${limit} ${symbol}`, words: `at most ${limit} ${symbol}` }],
    recipients: [],
    parties: [{ role: "Agent key that may spend your fee allowance", address: request.grantee, amount: null, identity: "An agent key (keys hold no ME ID)", identityTone: "muted", firstPayment: null, note: "It can only pay fees, never take your money." }],
    facts: [
      { label: "Allowed messages", value: "Contract calls only (/cosmwasm.wasm.v1.MsgExecuteContract)" },
      { label: "Network", value: network?.name ?? chainId },
      { label: "Undo", value: "You can revoke the allowance at any time from the agent's page." },
    ],
    warnings: [{ level: "caution", code: "FEE_ALLOWANCE", message: "Fees the agent spends come out of your balance as it works." }],
    feeSentence: `You pay the network fee for this grant from ${sender}.`,
    messageHash: null,
    complete: true,
    blocked: undefined,
    send: { type: "fee_grant", grantee: request.grantee, terms: request.terms },
  };
}

function feeRevokeSheet(request: Extract<SignRequest, { type: "fee_revoke" }>, sender: string, chainId: string): SheetModel {
  return {
    status: "explained",
    title: request.title,
    sentence: `You stop paying the network fees of ${request.granteeLabel}. From then on it pays its own.`,
    amounts: [],
    recipients: [],
    parties: [{ role: "Agent key that loses your fee allowance", address: request.grantee, amount: null, identity: "An agent key (keys hold no ME ID)", identityTone: "muted", firstPayment: null, note: "Its caps and what it may buy stay as they are." }],
    facts: [{ label: "Network", value: networkFor(chainId)?.name ?? chainId }],
    warnings: [],
    feeSentence: `You pay the network fee for this from ${sender}.`,
    messageHash: null,
    complete: true,
    blocked: undefined,
    send: { type: "fee_revoke", grantee: request.grantee },
  };
}

function formatUnits(base: bigint, denom: string): string {
  const decimals = denom === "umec" ? 8 : denom === "uusdt" ? 6 : 0;
  if (decimals === 0) return base.toString();
  const scale = 10n ** BigInt(decimals);
  const fraction = (base % scale).toString().padStart(decimals, "0").replace(/0+$/, "");
  return `${base / scale}${fraction === "" ? "" : `.${fraction}`}`;
}
