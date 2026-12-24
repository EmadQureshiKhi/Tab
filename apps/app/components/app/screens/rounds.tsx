"use client";

/**
 * Payout rounds: create one with a pool, upload task records, review the AI
 * draft (flagged lines and the reason each was left out), propose, add the
 * lines, seal, approvals on a phone, payout progress, receipts by address,
 * and close.
 *
 * The AI only drafts. Code checks every line, the creator reviews the exact
 * split, a quorum of verified approvers approves that split's hash, and the
 * contract pays only active ME IDs of the round's region.
 */

import { useEffect, useMemo, useState } from "react";
import type { TabRoundsContractTypes as Rounds } from "@tabai/chain";
import { sha256Hex } from "@trytabai/explain";
import { isMeAddress, ok, parseDisplayAmount, preferredTreeVersion, treeDocument, type MeAsset, type MerkleTree, type Result } from "@tabai/shared";

import { MAX_APPROVE_WINDOW_SECS, MAX_PAY_WINDOW_SECS, MIN_PAY_WINDOW_SECS, MIN_QUORUM, roundActions } from "../../../src/rounds/rules";

/** The one rule for the payout deadline, as the hint and as the error: the contract's 60 s floor and 7 day cap after the approval deadline. */
const PAY_BY_RULE = "A minute to 7 days after the approval deadline.";
import { recordsNaming, draftMessages, FLAG_WORDS, merkleSteps, requestDraft, requestMerkleDraft, type CheckedMerkleDraft, type DraftAnswer } from "../../../src/rounds/draft";
import { treeFileName, treeFileText } from "../../../src/rounds/tree";
import { utcInputValue } from "../../../src/screens/agent-input";
import type { Query } from "../../../src/screens/owner";
import { regionName } from "../../../src/sheet/model";
import { searchTxs } from "../../../src/chain/reads";
import { readWithFallback, type PayeeReceipt, type ReadSource } from "../../../src/indexer/client";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { cn } from "../../ui/cn";
import { useApp, type Loadable } from "../app-state";
import { ActionButton, Address, Amount, amountText, EmptyLine, FactRow, Field, HashLine, Loading, NotDeployed, Notice, Panel, ReadError, ScreenHeader, SourceLine, StateBadge, type Tone } from "../kit";
import { useQuery } from "../owner-gate";
import { useRead } from "../use-read";
import { assetUnitFor } from "../../custom-ui/format";
import { ClaimPanel, downloadText, MerkleDraftReview, TreePanel, treeApprovalBlock, type ClaimView, type PublishView, type TreeView } from "./merkle";
import { sheetTree, useMerkleRound } from "./merkle-state";
import { proRataShares, returnsProRata, type Contribution } from "../../../src/screens/v2";

const fmt = (seconds: number) => `${new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;

/**
 * Where a round's money that is not paid goes, in words: to its funders in
 * proportion for a round created on tab-rounds 0.4.0 (`return_rule`
 * `pro_rata`), else all of it to the refund address, as every round created
 * before keeps for good.
 */
export function returnWords(round: { readonly return_rule?: string | null }): string {
  return returnsProRata(round) ? "its funders, in proportion to what each added" : "the refund address";
}

/** Most funders a pro rata round holds, its creator included (tab-rounds 0.4.0). */
export const MAX_FUNDERS = 50;

const STATUS: Record<Rounds.RoundStatus, { text: string; tone: Tone }> = {
  open: { text: "Open", tone: "notice" },
  drafting: { text: "Drafting", tone: "notice" },
  sealed: { text: "Waiting for approvals", tone: "pending" },
  approved: { text: "Approved, paying", tone: "pending" },
  closed: { text: "Closed", tone: "settled" },
  cancelled: { text: "Cancelled", tone: "muted" },
};

const STEPS: readonly Rounds.RoundStatus[] = ["open", "drafting", "sealed", "approved", "closed"];

export function lineStateWords(state: Rounds.LineState): { text: string; tone: Tone } {
  if (state === "pending") return { text: "Waiting", tone: "pending" };
  if (state === "paid") return { text: "Paid", tone: "settled" };
  const reason = state.skipped.reason;
  return { text: reason === "no_id" ? "Skipped: no ME ID" : reason === "inactive" ? "Skipped: ME ID inactive" : reason === "region" ? "Skipped: outside the region" : "Skipped: KYC too low", tone: "muted" };
}

/* ------------------------------------------------------------------ list */

async function listRounds(query: Query, contract: string): Promise<Result<Rounds.RoundInfo[]>> {
  const out: Rounds.RoundInfo[] = [];
  let after: number | undefined;
  for (;;) {
    const page = await query<Rounds.RoundsResponse>(contract, { rounds: { limit: 30, ...(after === undefined ? {} : { start_after: after }) } });
    if (!page.ok) return page;
    out.push(...page.value.rounds);
    const last = page.value.rounds.at(-1);
    if (page.value.rounds.length < 30 || last === undefined || out.length >= 300) return ok(out);
    after = last.id;
  }
}

export function RoundsListView({ networkName, rounds, onRetry }: { networkName: string; rounds: Loadable<readonly Rounds.RoundInfo[]> | "not-deployed"; onRetry: () => void }) {
  return (
    <section className="flex flex-col gap-6">
      <ScreenHeader
        eyebrow={networkName}
        title="Payout rounds"
        actions={
          <Button asChild variant="customTallPrimary" size="sm">
            <a href="/rounds/new" className="no-underline">
              Create a round
            </a>
          </Button>
        }
      >
        A community confirms a split of rewards: an AI drafts it from task records, a quorum of verified members approves that exact split, and the
        contract pays only active ME IDs of the round's region at its KYC level or above.
      </ScreenHeader>
      {rounds === "not-deployed" ? (
        <NotDeployed contract="the payout rounds contract" network={networkName} />
      ) : rounds.state === "idle" || rounds.state === "loading" ? (
        <Loading what="the rounds" />
      ) : rounds.state === "error" ? (
        <ReadError what="the rounds" message={rounds.message} onRetry={onRetry} />
      ) : rounds.value.length === 0 ? (
        <EmptyLine>No rounds on {networkName} yet.</EmptyLine>
      ) : (
        <ul className="flex flex-col gap-3">
          {[...rounds.value].reverse().map((round) => (
            <li key={round.id}>
              <a href={`/rounds/${round.id}`} className="raised-panel flex flex-col gap-2 rounded-lg p-4 no-underline hover:border-accent/60 sm:flex-row sm:items-center sm:justify-between">
                <div className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-sm font-semibold text-foreground">
                    #{round.id} {round.title}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {regionName(round.region)}, {round.line_count.toLocaleString("en-US")} payee{round.line_count === 1 ? "" : "s"}
                    {round.mode === "merkle" ? " in a Merkle tree" : ""}, {round.approvals} of {round.quorum} approvals
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <Amount base={round.pool} denom={round.denom} strong />
                  <StateBadge tone={STATUS[round.status].tone}>{STATUS[round.status].text}</StateBadge>
                </div>
              </a>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function RoundsListScreen() {
  const app = useApp();
  const query = useQuery();
  const contract = app.contracts["tab-rounds"];
  const [rounds, reload] = useRead(contract !== undefined, () => listRounds(query, contract ?? ""), [contract]);
  return <RoundsListView networkName={app.networkName} rounds={contract === undefined ? "not-deployed" : rounds} onRetry={reload} />;
}

/* ------------------------------------------------------------------ create */

export interface RoundForm {
  readonly title: string;
  readonly purpose: string;
  readonly region: string;
  readonly minKyc: string;
  readonly pool: string;
  readonly denom: string;
  readonly approvers: string;
  readonly quorum: string;
  readonly approveBy: string;
  readonly payBy: string;
  readonly refundTo: string;
  /** `lines`: up to 200 payees, lines on chain; `merkle`: a Merkle tree of up to 65,536 payees who claim. Absent is lines. */
  readonly mode?: "lines" | "merkle";
}

export function checkRoundForm(form: RoundForm, assets: readonly MeAsset[], nowSeconds: number) {
  const errors: Record<string, string> = {};
  if (form.title.trim() === "" || form.title.length > 100) errors["title"] = "Give the round a short title.";
  if (!/^[a-z0-9_]{1,32}$/.test(form.region.trim())) errors["region"] = "A region id such as ken, nga or me_earth.";
  const minKyc = Number(form.minKyc);
  if (!Number.isInteger(minKyc) || minKyc < 1 || minKyc > 5) errors["minKyc"] = "1 to 5.";
  const asset = assets.find((a) => a.denom === form.denom);
  const pool = asset === undefined ? undefined : parseDisplayAmount(form.pool, asset.decimals);
  if (pool === undefined || pool === 0n) errors["pool"] = "Type the pool amount.";
  const approvers = form.approvers.split(/[\s,]+/).map((a) => a.trim()).filter((a) => a !== "");
  if (approvers.length < 2 || approvers.length > 9) errors["approvers"] = "Two to nine approver addresses.";
  else if (approvers.some((a) => !isMeAddress(a))) errors["approvers"] = "Every approver must be a valid me1 address.";
  else if (new Set(approvers).size !== approvers.length) errors["approvers"] = "An approver is listed twice.";
  const quorum = Number(form.quorum);
  if (!Number.isInteger(quorum) || quorum < MIN_QUORUM || quorum > approvers.length) errors["quorum"] = "At least 2, at most the number of approvers.";
  const approveBy = Date.parse(`${form.approveBy}:00Z`) / 1000;
  const payBy = Date.parse(`${form.payBy}:00Z`) / 1000;
  if (!Number.isFinite(approveBy) || approveBy <= nowSeconds) errors["approveBy"] = "A time in the future.";
  else if (approveBy > nowSeconds + MAX_APPROVE_WINDOW_SECS) errors["approveBy"] = "At most 21 days from now.";
  if (!Number.isFinite(payBy) || payBy < approveBy + MIN_PAY_WINDOW_SECS || payBy > approveBy + MAX_PAY_WINDOW_SECS) errors["payBy"] = PAY_BY_RULE;
  if (!isMeAddress(form.refundTo.trim())) errors["refundTo"] = "Where anything unpaid goes back to.";
  if (Object.keys(errors).length > 0 || pool === undefined) return { errors, msg: undefined, funds: undefined };
  return {
    errors,
    msg: {
      create_round: {
        title: form.title.trim(),
        purpose_hash: sha256Hex(form.purpose.trim()),
        region: form.region.trim(),
        min_kyc: minKyc,
        denom: form.denom,
        approvers,
        quorum,
        approve_by: approveBy,
        pay_by: payBy,
        refund_to: form.refundTo.trim(),
        // Only a Merkle round names its mode, so a standard round's message is exactly what it always was.
        ...(form.mode === "merkle" ? { mode: "merkle" as const } : {}),
      },
    },
    funds: [{ denom: form.denom, amount: pool.toString() }],
  };
}

const ROUND_MODES = [
  { mode: "lines", title: "Standard (up to 200 payees, lines on chain)", detail: "Every line is written to the chain, and the round pays them in groups of 50." },
  {
    mode: "merkle",
    title: "Large (Merkle tree, up to 65,536 payees, payees claim)",
    detail: "The chain holds one root; the full list is published beside it, and each payee, or anyone for them, claims their line with a proof.",
  },
] as const;

export function CreateRoundView(props: {
  networkName: string;
  assets: readonly MeAsset[];
  form: RoundForm;
  errors: Record<string, string>;
  showErrors: boolean;
  deployed: boolean;
  connected: boolean;
  /** The contract returns a new round's unpaid money to its funders pro rata (tab-rounds 0.4.0); unknown while its version is. */
  proRata?: boolean | undefined;
  onChange: (form: RoundForm) => void;
  onSubmit: () => void;
}) {
  const { form } = props;
  const err = (key: string) => (props.showErrors ? props.errors[key] : undefined);
  const set = (patch: Partial<RoundForm>) => props.onChange({ ...form, ...patch });
  return (
    <section className="flex flex-col gap-6">
      <ScreenHeader eyebrow={props.networkName} title="Create a round">
        {props.proRata === true
          ? "The pool goes into the contract now. Anything not paid, a skipped payee or an unused share, goes back at close to whoever funded the round, in proportion to what each added; your part goes to the refund address."
          : props.proRata === false
            ? "The pool goes into the contract now. Anything not paid, a skipped payee or an unused share, goes back to the refund address at close."
            : "The pool goes into the contract now. Anything not paid, a skipped payee or an unused share, goes back at close."}
      </ScreenHeader>
      {!props.deployed ? <NotDeployed contract="the payout rounds contract" network={props.networkName} /> : null}
      <Panel title="What it is for">
        <Field id="round-title" label="Title" error={err("title")}>
          <Input id="round-title" value={form.title} onChange={(e) => set({ title: e.target.value })} placeholder="Community helpers, December" maxLength={100} />
        </Field>
        <Field id="round-purpose" label="Purpose" hint="Only its hash goes on chain.">
          <textarea id="round-purpose" rows={2} value={form.purpose} onChange={(e) => set({ purpose: e.target.value })} className="w-full rounded-[2px] border border-border bg-background px-3 py-2 text-sm" />
        </Field>
      </Panel>
      <Panel title="Size">
        <fieldset className="flex flex-col gap-2" data-testid="round-mode">
          <legend className="sr-only">How the round holds its payees</legend>
          {ROUND_MODES.map((option) => {
            const checked = (form.mode ?? "lines") === option.mode;
            return (
              <label
                key={option.mode}
                className={cn(
                  "flex cursor-pointer items-start gap-3 rounded-md border px-3 py-3 transition-colors has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-accent/60",
                  checked ? "border-accent bg-accent/5" : "border-border hover:border-accent/50",
                )}
              >
                <input type="radio" name="round-mode" value={option.mode} checked={checked} onChange={() => set({ mode: option.mode })} className="mt-1 size-4 shrink-0 accent-current" data-testid={`round-mode-${option.mode}`} />
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="text-sm font-semibold text-foreground">{option.title}</span>
                  <span className="text-xs text-muted-foreground">{option.detail}</span>
                </span>
              </label>
            );
          })}
        </fieldset>
      </Panel>
      <Panel title="Who can be paid">
        <div className="grid gap-4 sm:grid-cols-2">
          <Field id="round-region" label="Region" error={err("region")} hint="Only ME IDs of this region are paid.">
            <Input id="round-region" variant="mono" list="regions" value={form.region} onChange={(e) => set({ region: e.target.value.toLowerCase() })} />
          </Field>
          <Field id="round-kyc" label="Lowest KYC level" error={err("minKyc")}>
            <Input id="round-kyc" variant="numeric" inputMode="numeric" value={form.minKyc} onChange={(e) => set({ minKyc: e.target.value })} />
          </Field>
        </div>
        <datalist id="regions">
          {["ken", "nga", "pak", "phl", "bgd", "eth", "idn", "ind", "chn", "usa", "gha", "uga", "tza", "zaf", "egy", "vnm", "me_earth", "experience_region"].map((id) => (
            <option key={id} value={id}>
              {regionName(id)}
            </option>
          ))}
        </datalist>
      </Panel>
      <Panel title="Pool">
        <div className="grid gap-4 sm:grid-cols-[1fr_8rem]">
          <Field id="round-pool" label="Amount" error={err("pool")}>
            <Input id="round-pool" variant="numeric" inputMode="decimal" value={form.pool} onChange={(e) => set({ pool: e.target.value })} placeholder="Amount" />
          </Field>
          <Field id="round-denom" label="Currency">
            <select id="round-denom" value={form.denom} onChange={(e) => set({ denom: e.target.value })} className="h-9 rounded-[2px] border border-border bg-background px-2 text-sm">
              {props.assets.map((asset) => (
                <option key={asset.denom} value={asset.denom}>
                  {asset.symbol}
                </option>
              ))}
            </select>
          </Field>
        </div>
        <Field
          id="round-refund"
          label="Refund address"
          error={err("refundTo")}
          hint={
            props.proRata === true
              ? "Your part of anything not paid goes back here at close. Yours by default."
              : props.proRata === false
                ? "Unpaid and skipped shares go back here at close. Yours by default."
                : "Used at close for what the round does not pay. Yours by default."
          }
        >
          <Input id="round-refund" variant="mono" value={form.refundTo} onChange={(e) => set({ refundTo: e.target.value })} />
        </Field>
      </Panel>
      <Panel title="Approvers">
        <Field id="round-approvers" label="Approver addresses" error={err("approvers")} hint="Two to nine verified members, one per line. Each approves the exact split on their phone.">
          <textarea id="round-approvers" rows={3} value={form.approvers} onChange={(e) => set({ approvers: e.target.value })} className="w-full rounded-[2px] border border-border bg-background px-3 py-2 font-mono text-sm" spellCheck={false} />
        </Field>
        <div className="grid gap-4 sm:grid-cols-3">
          <Field id="round-quorum" label="Approvals needed" error={err("quorum")}>
            <Input id="round-quorum" variant="numeric" inputMode="numeric" value={form.quorum} onChange={(e) => set({ quorum: e.target.value })} />
          </Field>
          <Field id="round-approve-by" label="Approve by (UTC)" error={err("approveBy")} hint="Within 21 days.">
            <Input id="round-approve-by" type="datetime-local" value={form.approveBy} onChange={(e) => set({ approveBy: e.target.value })} />
          </Field>
          <Field id="round-pay-by" label="Pay by (UTC)" error={err("payBy")} hint={PAY_BY_RULE}>
            <Input id="round-pay-by" type="datetime-local" value={form.payBy} onChange={(e) => set({ payBy: e.target.value })} />
          </Field>
        </div>
      </Panel>
      <ActionButton onClick={props.onSubmit} disabledReason={!props.deployed ? `The payout rounds contract is not deployed on ${props.networkName}.` : !props.connected ? "Connect a wallet first." : undefined}>
        Review and create
      </ActionButton>
    </section>
  );
}

export function CreateRoundScreen() {
  const app = useApp();
  const contract = app.contracts["tab-rounds"];
  const assets = app.endpoints.network.assets;
  const now = app.heartbeat.latest === undefined ? Math.floor(Date.now() / 1000) : Math.floor(app.heartbeat.latest.timeMs / 1000);
  const [form, setForm] = useState<RoundForm>(() => ({
    title: "",
    purpose: "",
    region: "me_earth",
    minKyc: "1",
    pool: "",
    denom: "umec",
    approvers: "",
    quorum: "2",
    approveBy: utcInputValue(now + 24 * 3600),
    payBy: utcInputValue(now + 3 * 24 * 3600),
    refundTo: app.wallet.address ?? "",
    mode: "lines",
  }));
  const [showErrors, setShowErrors] = useState(false);
  // The wallet reconnects after the first render; take its address as the refund address unless one was typed.
  const me = app.wallet.address;
  useEffect(() => {
    if (me !== undefined) setForm((current) => (current.refundTo === "" ? { ...current, refundTo: me } : current));
  }, [me]);
  const check = useMemo(() => checkRoundForm(form, assets, now), [form, assets, now]);
  return (
    <CreateRoundView
      networkName={app.networkName}
      assets={assets}
      form={form}
      errors={check.errors}
      showErrors={showErrors}
      deployed={contract !== undefined}
      connected={app.wallet.status === "connected"}
      proRata={app.features.roundsKnown ? app.features.roundsProRata : undefined}
      onChange={setForm}
      onSubmit={() => {
        setShowErrors(true);
        if (check.msg === undefined || contract === undefined) return;
        void app.sign({ type: "execute", kind: "tab-rounds", contract, msg: check.msg, funds: check.funds, title: "Create a round" }).then(async (outcome) => {
          const id = outcome.status?.events
            ?.find((event) => event.type === "wasm-tab_round_created")
            ?.attributes.find((a) => a.key === "round_id")?.value;
          if (id !== undefined && /^[0-9]+$/.test(id)) window.location.assign(`/rounds/${id}`);
        });
      }}
    />
  );
}

/* ------------------------------------------------------------------ one round */

export interface RoundData {
  readonly round: Rounds.RoundInfo;
  readonly lines: readonly Rounds.Line[];
  readonly approvals: readonly Rounds.Approval[];
  /** A pro rata round's funders (tab-rounds 0.4.0), with what each got back once it ended; absent for any other round. */
  readonly contributions?: readonly Contribution[];
}

export async function loadRound(query: Query, contract: string, id: number): Promise<Result<RoundData>> {
  const [round, approvals] = await Promise.all([
    query<Rounds.RoundResponse>(contract, { round: { round_id: id } }),
    query<Rounds.ApprovalsResponse>(contract, { approvals: { round_id: id } }),
  ]);
  if (!round.ok) return round;
  if (!approvals.ok) return approvals;
  const lines: Rounds.Line[] = [];
  let after: number | undefined;
  // A Merkle round lists no lines on chain; its lines are in the published tree.
  while (round.value.round.mode !== "merkle") {
    const page = await query<Rounds.LinesResponse>(contract, { lines: { round_id: id, limit: 100, ...(after === undefined ? {} : { start_after: after }) } });
    if (!page.ok) return page;
    lines.push(...page.value.lines);
    const last = page.value.lines.at(-1);
    if (page.value.lines.length < 100 || last === undefined || lines.length >= 200) break;
    after = last.index;
  }
  const contributions = round.value.contributions ?? undefined;
  return ok({
    round: round.value.round,
    lines,
    approvals: approvals.value.approvals.filter((a) => a.split_version === round.value.round.split_version),
    ...(contributions === undefined || contributions === null ? {} : { contributions }),
  });
}

export interface RoundViewProps {
  readonly networkName: string;
  readonly explorerUrl: string;
  readonly data: Loadable<RoundData>;
  readonly me: string | undefined;
  readonly nowSeconds: number | undefined;
  readonly aiConfigured: boolean;
  readonly csv: string;
  readonly rule: string;
  readonly draft: Loadable<DraftAnswer>;
  readonly proposing: { step: number; of: number; title: string } | undefined;
  readonly onCsv: (text: string) => void;
  readonly onRule: (text: string) => void;
  readonly onDraft: () => void;
  readonly onPropose: () => void;
  readonly onApprove: () => void;
  readonly onPay: () => void;
  readonly onPayLines: (indices: readonly number[], title: string) => void;
  readonly onClose: () => void;
  readonly onCancel: () => void;
  /** Adds `amount` base units to the pool (`fund`). */
  readonly onFund?: (amount: string) => void;
  readonly onRetry: () => void;
  /** What a Merkle-mode round adds; a lines-mode round never reads it. */
  readonly merkle?: MerkleRoundProps;
}

export interface MerkleRoundProps {
  readonly draft: Loadable<CheckedMerkleDraft>;
  readonly proposeError: string | undefined;
  readonly tree: TreeView;
  readonly publish: PublishView;
  readonly claim: ClaimView;
  readonly onFetchTree: () => void;
  readonly onLoadTreeFile: (text: string) => void;
  readonly onPublish: () => void;
  readonly onDownloadTree: (tree: MerkleTree) => void;
  readonly onDownloadDraft: () => void;
  readonly onClaim: () => void;
  readonly onRetryClaim: () => void;
}

const NO_MERKLE: MerkleRoundProps = {
  draft: { state: "idle" },
  proposeError: undefined,
  tree: { state: "idle" },
  publish: { state: "idle" },
  claim: { state: "idle" },
  onFetchTree: () => undefined,
  onLoadTreeFile: () => undefined,
  onPublish: () => undefined,
  onDownloadTree: () => undefined,
  onDownloadDraft: () => undefined,
  onClaim: () => undefined,
  onRetryClaim: () => undefined,
};

export function RoundView(props: RoundViewProps) {
  const { data } = props;
  if (data.state !== "ready") {
    return (
      <section className="flex flex-col gap-6">
        <ScreenHeader eyebrow={props.networkName} title="Payout round" />
        {data.state === "error" ? <ReadError what="the round" message={data.message} onRetry={props.onRetry} /> : <Loading what="the round" />}
      </section>
    );
  }
  const { round, lines, approvals } = data.value;
  const creator = props.me !== undefined && props.me === round.creator;
  const approver = props.me !== undefined && round.approvers.some((a) => a.address === props.me);
  const approved = approvals.some((a) => a.address === props.me);
  const canDraft = creator && (round.status === "open" || round.status === "drafting");
  const now = props.nowSeconds;
  const actions = roundActions(round, lines, now);
  const processed = Math.min(round.processed, round.line_count);
  const step = STEPS.indexOf(round.status);
  const isMerkle = round.mode === "merkle";
  const merkle = props.merkle ?? NO_MERKLE;
  const sealedTree = isMerkle && (round.status === "sealed" || round.status === "approved" || round.status === "closed") && round.root !== null && round.root !== undefined;
  const approveBlock = approved ? "You approved this split." : isMerkle ? treeApprovalBlock(merkle.tree) : undefined;
  return (
    <section className="flex flex-col gap-6">
      <ScreenHeader eyebrow={`${props.networkName} round #${round.id}`} title={round.title}>
        {regionName(round.region)}, KYC level {round.min_kyc} or more. Pool <Amount base={round.pool} denom={round.denom} />.
        {isMerkle ? " A large round: the chain holds one Merkle root, and each payee claims their line with a proof." : null}
      </ScreenHeader>
      <ol className="grid grid-cols-5 gap-1" aria-label="Round progress">
        {STEPS.map((status, index) => (
          <li key={status} className="flex flex-col gap-1">
            <span className={cn("h-1.5 rounded-full", round.status === "cancelled" ? "bg-status-muted" : index <= step ? "bg-accent" : "bg-muted")} />
            <span className={cn("text-[11px]", index === step ? "font-semibold text-foreground" : "text-muted-foreground")}>{status === "approved" ? "paying" : status}</span>
          </li>
        ))}
      </ol>
      {round.status === "cancelled" ? (
        <Notice tone="muted" title="Cancelled">
          {returnsProRata(round) ? "The pool went back to its funders, each exactly what it added; the creator's part went to the refund address." : "The pool went back to the refund address."}
        </Notice>
      ) : null}

      {canDraft ? (
        <Panel title="Draft the split">
          {!props.aiConfigured ? (
            <Notice tone="muted" title="Drafting is off on this deployment">It has no AI service configured, so a split cannot be drafted here.</Notice>
          ) : (
            <>
              <Field
                id="csv"
                label="Task records (CSV)"
                hint={
                  isMerkle
                    ? "A header row, then one record per row, up to 5,000 records. Upload a file or paste it. Only its hash goes on chain."
                    : "Who did what. Upload a file or paste it. Only its hash goes on chain."
                }
              >
                <input
                  id="csv-file"
                  type="file"
                  accept=".csv,text/csv,text/plain"
                  aria-label="Upload task records"
                  onChange={(event) => {
                    const file = event.target.files?.[0];
                    if (file !== undefined) void file.text().then(props.onCsv);
                  }}
                  className="text-sm file:mr-3 file:rounded-[2px] file:border file:border-border file:bg-background file:px-3 file:py-1.5 file:text-sm"
                />
                <textarea id="csv" rows={5} value={props.csv} onChange={(e) => props.onCsv(e.target.value)} className="w-full rounded-[2px] border border-border bg-background px-3 py-2 font-mono text-xs" spellCheck={false} placeholder={"address,task,hours\nme1...,cleanup,4"} />
              </Field>
              <Field id="rule" label="The rule, in words" hint='For example "equal shares, organisers 10 percent".'>
                <Input id="rule" value={props.rule} onChange={(e) => props.onRule(e.target.value)} maxLength={1000} />
              </Field>
              <ActionButton
                onClick={props.onDraft}
                busy={(isMerkle ? merkle.draft.state : props.draft.state) === "loading"}
                busyLabel={isMerkle ? "Drafting the tree" : "Drafting"}
                disabledReason={props.csv.trim() === "" || props.rule.trim() === "" ? "Add the records and the rule first." : undefined}
                testId="draft-request"
              >
                Draft the split
              </ActionButton>
            </>
          )}
          {isMerkle ? (
            <>
              {merkle.draft.state === "error" ? <Notice tone="danger" title="No draft">{merkle.draft.message}</Notice> : null}
              {merkle.draft.state === "ready" ? (
                <MerkleDraftReview draft={merkle.draft.value} proposing={props.proposing} proposeError={merkle.proposeError} onPropose={props.onPropose} onDownload={merkle.onDownloadDraft} proRata={returnsProRata(round)} />
              ) : null}
            </>
          ) : (
            <>
              {props.draft.state === "error" ? <Notice tone="danger" title="No draft">{props.draft.message}</Notice> : null}
              {props.draft.state === "ready" ? <DraftReview draft={props.draft.value} csv={props.csv} proposing={props.proposing} onPropose={props.onPropose} proRata={returnsProRata(round)} /> : null}
            </>
          )}
        </Panel>
      ) : null}

      {/* A payee comes for their own line first; the tree is there for anyone who wants every line. */}
      {isMerkle && (round.status === "approved" || round.status === "closed") ? (
        <Panel title="Your line">
          <ClaimPanel round={round} me={props.me} claim={merkle.claim} nowSeconds={now} onClaim={merkle.onClaim} onRetry={merkle.onRetryClaim} />
        </Panel>
      ) : null}

      {sealedTree ? (
        <Panel title="The tree" aside={<span className="text-sm text-muted-foreground">{treeAside(round)}</span>}>
          <TreePanel
            round={round}
            tree={merkle.tree}
            publish={merkle.publish}
            onFetch={merkle.onFetchTree}
            onLoadFile={merkle.onLoadTreeFile}
            onPublish={merkle.onPublish}
            onDownload={merkle.onDownloadTree}
          />
        </Panel>
      ) : null}


      <Panel title="Approvals" aside={<span className="text-sm text-muted-foreground">{round.approvals} of {round.quorum} needed</span>}>
        {round.split_hash === null || round.split_hash === undefined ? (
          <EmptyLine>Approvals open once the split is sealed.</EmptyLine>
        ) : isMerkle ? (
          <HashLine label="Split hash" value={round.split_hash} />
        ) : (
          <p className="text-xs break-all text-muted-foreground">
            Split hash <span className="font-mono text-foreground">{round.split_hash}</span>
          </p>
        )}
        <ul className="flex flex-col gap-2">
          {round.approvers.map((a) => {
            const has = approvals.some((x) => x.did === a.did);
            return (
              <li key={a.address} className="flex items-center justify-between gap-2 text-sm">
                <Address address={a.address} />
                <StateBadge tone={has ? "settled" : "muted"}>{has ? "Approved" : "Not yet"}</StateBadge>
              </li>
            );
          })}
        </ul>
        {approver && round.status === "sealed" ? (
          <div className={cn("flex flex-col gap-2", approveBlock === undefined ? "sm:flex-row sm:items-start" : "sm:items-start")}>
            <ActionButton onClick={props.onApprove} disabledReason={approveBlock} testId="approve-split">
              Approve this split
            </ActionButton>
            <Button asChild variant="outline" size="lg">
              <a className="no-underline" href={`/rounds/${round.id}/approve`}>
                Phone view
              </a>
            </Button>
          </div>
        ) : null}
      </Panel>

      <Panel title="Payout" aside={round.line_count === 0 ? undefined : <span className="text-sm text-muted-foreground">{processed.toLocaleString("en-US")} of {round.line_count.toLocaleString("en-US")} processed</span>}>
        {round.line_count === 0 ? (
          <EmptyLine>No lines yet.</EmptyLine>
        ) : (
          <>
            <div className="h-2 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuemin={0} aria-valuemax={round.line_count} aria-valuenow={processed} aria-label="Lines processed">
              <div className="h-full bg-accent" style={{ width: `${(processed / round.line_count) * 100}%` }} />
            </div>
            <dl>
              <FactRow label="Paid">
                <Amount base={round.paid} denom={round.denom} />
              </FactRow>
              <FactRow label="Held for skipped lines">
                <Amount base={round.skipped} denom={round.denom} />
              </FactRow>
              <FactRow label={returnsProRata(round) ? "Returned to its funders" : "Refunded"}>
                <Amount base={round.refunded} denom={round.denom} />
              </FactRow>
              <FactRow label="Deadlines">
                approve by {fmt(round.approve_by)}, pay by {fmt(round.pay_by)}
              </FactRow>
            </dl>
            {isMerkle ? (
              <p className="text-xs text-muted-foreground">
                Each line is paid by a claim with its proof: the payee claims it on this page, or anyone claims it for them, up to 50 lines at a time.
              </p>
            ) : (
            <ul className="flex flex-col divide-y divide-border/60">
              {lines.map((line) => {
                const words = lineStateWords(line.state);
                return (
                  <li key={line.index} className="flex flex-col gap-1 py-2 sm:flex-row sm:items-center sm:justify-between">
                    <a href={`/receipts/${line.address}`} className="no-underline">
                      <Address address={line.address} />
                    </a>
                    <span className="flex flex-wrap items-center gap-2">
                      <Amount base={line.amount} denom={round.denom} />
                      <StateBadge tone={words.tone}>{words.text}</StateBadge>
                      {actions.retrySkipped.includes(line.index) ? (
                        <Button variant="outline" size="xs" onClick={() => props.onPayLines([line.index], "Pay a skipped line again")} data-testid="retry-line">
                          Try again
                        </Button>
                      ) : null}
                    </span>
                  </li>
                );
              })}
            </ul>
            )}
          </>
        )}
        {round.skipped === "0" || round.status === "closed" ? null : (
          <p className="text-xs text-muted-foreground">
            A skipped payee can still be paid until the pay-by deadline, for example once their ME ID is active again. Whatever stays skipped goes back
            to {returnWords(round)} at close.
          </p>
        )}
        <div className="flex flex-col gap-2 sm:flex-row sm:flex-wrap sm:items-start">
          {actions.pay ? (
            <ActionButton onClick={props.onPay} testId="round-pay">
              Pay the next 50
            </ActionButton>
          ) : null}
          {actions.retrySkipped.length > 1 ? (
            <ActionButton variant="outline" onClick={() => props.onPayLines(actions.retrySkipped, "Pay skipped lines again")}>
              Try every skipped line again
            </ActionButton>
          ) : null}
          {actions.payAround.length > 0 ? (
            <ActionButton variant="outline" onClick={() => props.onPayLines(actions.payAround, "Pay the lines after a stuck one")}>
              Pay around a stuck line
            </ActionButton>
          ) : null}
          {actions.close.allowed || actions.close.reason !== undefined ? (
            <ActionButton variant="outline" onClick={props.onClose} disabledReason={actions.close.allowed ? undefined : actions.close.reason} testId="round-close">
              Close the round
            </ActionButton>
          ) : null}
          {creator && (round.status === "open" || round.status === "drafting" || round.status === "sealed") ? (
            <ActionButton variant="outline" onClick={props.onCancel}>
              Cancel and refund
            </ActionButton>
          ) : null}
        </div>
      </Panel>
      {/* Who funded it sits beside the payout it is returned from; a creator drafting sees the draft first. */}
      <FundingPanel round={round} contributions={data.value.contributions} me={props.me} nowSeconds={now} onFund={props.onFund} />
    </section>
  );
}

/**
 * Who funded a round, what each got back once it ended (a pro rata round,
 * tab-rounds 0.4.0), and adding to the pool while it may still take funds:
 * before quorum and before `approve_by`. A round created before 0.4.0 takes
 * funds too, but returns everything it does not pay to its refund address,
 * and says so before anyone adds.
 */
export function FundingPanel({
  round,
  contributions,
  me,
  nowSeconds,
  onFund,
}: {
  round: Rounds.RoundInfo;
  contributions: readonly Contribution[] | undefined;
  me: string | undefined;
  nowSeconds: number | undefined;
  onFund: ((amount: string) => void) | undefined;
}) {
  const [amount, setAmount] = useState("");
  const proRata = returnsProRata(round);
  const open = (round.status === "open" || round.status === "drafting" || round.status === "sealed") && nowSeconds !== undefined && nowSeconds < round.approve_by;
  if (!proRata && (!open || onFund === undefined)) return null;
  const ended = round.status === "closed" || round.status === "cancelled";
  const decimals = assetUnitFor(round.denom).decimals;
  const base = parseDisplayAmount(amount, decimals);
  const funders = contributions?.length ?? round.funders ?? 0;
  const full = proRata && funders >= MAX_FUNDERS && !(contributions ?? []).some((c) => c.funder === me);
  return (
    <Panel title={proRata ? "Who funded it" : "Add to the pool"}>
      {proRata ? (
        <>
          <p className="text-sm text-muted-foreground">
            This round returns what it does not pay to the people who funded it, in proportion to what each added: each funder gets its share at its own
            address, and the creator&apos;s share, with every rounding remainder, goes to the refund address.
          </p>
          {contributions === undefined ? (
            <EmptyLine>The contributions could not be read.</EmptyLine>
          ) : (
            <ul className="flex flex-col divide-y divide-border/60" data-testid="round-contributions">
              {contributions.map((c) => (
                <li key={c.funder} className="flex flex-col gap-1 py-2 text-sm sm:flex-row sm:items-center sm:justify-between" data-testid="round-contribution">
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <Address address={c.funder} />
                    {c.funder === round.creator || c.funder === me ? (
                      <span className="text-xs text-muted-foreground">{[c.funder === round.creator ? "The creator" : "", c.funder === me ? "You" : ""].filter((part) => part !== "").join(", ")}</span>
                    ) : null}
                  </span>
                  <span className="flex flex-col text-right">
                    <span>
                      Added <Amount base={c.amount} denom={round.denom} strong />
                    </span>
                    {ended && c.returned !== null && c.returned !== undefined ? (
                      <span className="text-xs text-muted-foreground">
                        Got back <Amount base={c.returned} denom={round.denom} />
                        {c.returned_to !== null && c.returned_to !== undefined && c.returned_to !== c.funder ? " at the refund address" : ""}
                      </span>
                    ) : null}
                  </span>
                </li>
              ))}
            </ul>
          )}
          {!ended && contributions !== undefined && BigInt(round.paid) > 0n ? (
            <p className="text-xs text-muted-foreground" data-testid="round-return-now">
              {(() => {
                const left = BigInt(round.pool) - BigInt(round.paid);
                const shares = proRataShares(round, contributions, left);
                const mine = shares.find((share) => share.funder === me);
                const yours = mine === undefined ? "" : mine.to === me ? `, ${amountText(mine.amount.toString(), round.denom)} of it to you` : `, ${amountText(mine.amount.toString(), round.denom)} of it as your share, to the refund address`;
                return `If it closed now, ${amountText(left.toString(), round.denom)} would go back${yours}.`;
              })()}
            </p>
          ) : null}
        </>
      ) : null}
      {open && onFund !== undefined ? (
        <div className={cn("flex flex-col gap-2", proRata ? "border-t border-border/60 pt-3" : "")} data-testid="round-fund">
          {proRata ? <h3 className="font-mono text-[11px] tracking-widest text-muted-foreground uppercase">Add to the pool</h3> : null}
          <p className="text-xs text-muted-foreground">
            {proRata
              ? "Anyone may add to the pool until the split is approved or the approval deadline passes. You would get back your share of whatever the round does not pay, at your own address."
              : "Anyone may add to the pool until the split is approved or the approval deadline passes. On this round, whatever is not paid goes back to its refund address, not to whoever added it."}
          </p>
          {proRata ? null : <Address address={round.refund_to} />}
          <div className="grid gap-2 sm:grid-cols-[1fr_auto] sm:items-end">
            <Field id="round-fund-amount" label={`Amount in ${assetUnitFor(round.denom).symbol}`}>
              <Input id="round-fund-amount" variant="numeric" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="Amount" />
            </Field>
            <ActionButton
              size="default"
              variant="customTallSecondary"
              onClick={() => (base === undefined || base === 0n ? undefined : onFund(base.toString()))}
              disabledReason={full ? `This round already has ${MAX_FUNDERS} funders, the most it holds.` : base === undefined || base === 0n ? "Type an amount." : undefined}
              testId="round-fund-review"
            >
              Review the addition
            </ActionButton>
          </div>
        </div>
      ) : null}
    </Panel>
  );
}

export function DraftReview({
  draft,
  csv = "",
  proposing,
  onPropose,
  proRata = false,
}: {
  draft: DraftAnswer;
  /** The pasted records, shown beside each amount. */
  csv?: string;
  proposing: { step: number; of: number; title: string } | undefined;
  onPropose: () => void;
  /** The round returns what it does not pay to its funders pro rata (tab-rounds 0.4.0). */
  proRata?: boolean;
}) {
  return (
    <div className="flex flex-col gap-4 border-t border-border pt-4" data-testid="draft-review">
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <h3 className="font-host text-base font-semibold">The draft</h3>
        <span className="text-xs text-muted-foreground">
          Amounts drafted by AI; addresses, ME IDs and the total checked by code{draft.model === undefined ? "" : ` (${draft.model.served_by})`}
        </span>
      </div>
      <dl className="grid grid-cols-2 gap-3 sm:grid-cols-3">
        <div>
          <dt className="text-xs text-muted-foreground">Payees</dt>
          <dd className="font-semibold">{draft.lines.length}</dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">Allocated</dt>
          <dd>
            <Amount base={draft.allocated} denom={draft.denom} strong />
          </dd>
        </div>
        <div>
          <dt className="text-xs text-muted-foreground">{proRata ? "Back to its funders" : "Back to refund address"}</dt>
          <dd>
            <Amount base={draft.unallocated} denom={draft.denom} />
          </dd>
        </div>
      </dl>
      {draft.warnings.map((warning) => (
        <Notice key={warning} tone="pending" title="Check this">
          {warning}
        </Notice>
      ))}
      {draft.flagged.length === 0 ? null : (
        <div className="flex flex-col gap-2">
          <h4 className="font-mono text-[11px] tracking-widest text-status-danger uppercase">Left out ({draft.flagged.length})</h4>
          <ul className="flex flex-col gap-2">
            {draft.flagged.map((line) => (
              <li key={`${line.index}-${line.address}`} className="flex flex-col gap-0.5 rounded-md border border-status-danger/40 px-3 py-2" data-testid="flagged-line">
                <span className="text-sm font-medium text-status-danger">{FLAG_WORDS[line.flag] ?? line.flag}</span>
                <span className="font-mono text-xs break-all">{line.address}</span>
                <span className="text-xs text-muted-foreground">{line.message ?? line.reason}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
      <p className="text-sm text-foreground">Compare each amount with the rule and with that person's own records before you propose it: the amounts are the AI's suggestion, and you decide.</p>
      <ul className="flex flex-col divide-y divide-border/60">
        {draft.lines.map((line) => (
          <li key={line.address} className="flex flex-col gap-0.5 py-2" data-testid="draft-line">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <Address address={line.address} />
              <Amount base={line.amount} denom={draft.denom} strong />
            </div>
            <span className="text-xs text-muted-foreground">
              {line.reason}
              {line.me_id === undefined ? "" : ` · ME ID ${line.me_id.did}, KYC ${line.me_id.kyc_level}, ${regionName(line.me_id.region)}`}
            </span>
            {recordsNaming(csv, line.address).map((record) => (
              <span key={record} className="text-xs text-foreground/80" data-testid="draft-record">
                From your records: {record}
              </span>
            ))}
          </li>
        ))}
      </ul>
      <p className="text-xs break-all text-muted-foreground">
        Split hash <span className="font-mono">{draft.split_hash}</span>
      </p>
      {proposing === undefined ? null : (
        <p role="status" className="text-sm text-foreground">
          Step {proposing.step} of {proposing.of}: {proposing.title}
        </p>
      )}
      <ActionButton onClick={onPropose} busy={proposing !== undefined} busyLabel="Signing the steps" disabledReason={draft.lines.length === 0 ? "No line can be paid." : undefined} testId="draft-propose">
        Propose this split
      </ActionButton>
      <p className="text-xs text-muted-foreground">You sign the proposal, then the lines in groups of 50, then the seal; each with its own explanation.</p>
    </div>
  );
}

export function RoundScreen({ id }: { id: number }) {
  const app = useApp();
  const query = useQuery();
  const contract = app.contracts["tab-rounds"];
  const [data, reload] = useRead(contract !== undefined, () => loadRound(query, contract ?? "", id), [contract, id]);
  const [csv, setCsv] = useState("");
  const [rule, setRule] = useState("equal shares");
  const [draft, setDraft] = useState<Loadable<DraftAnswer>>({ state: "idle" });
  const [merkleDraft, setMerkleDraft] = useState<Loadable<CheckedMerkleDraft>>({ state: "idle" });
  const [proposeError, setProposeError] = useState<string | undefined>(undefined);
  const [proposing, setProposing] = useState<{ step: number; of: number; title: string } | undefined>(undefined);
  const round = data.state === "ready" ? data.value.round : undefined;
  const merkle = useMerkleRound({ round, network: app.network, indexerConfigured: app.indexerConfigured, contract, query, me: app.wallet.address, autoFetch: true });
  if (contract === undefined) return <NotDeployed contract="the payout rounds contract" network={app.networkName} />;
  const sign = (title: string, msg: object, tree?: { roundId: number; document: unknown }) =>
    app.sign({ type: "execute", kind: "tab-rounds", contract, msg, funds: [], title, ...(tree === undefined ? {} : { tree }) });
  const landed = (outcome: Awaited<ReturnType<typeof app.sign>>) => outcome.status?.phase === "final" || outcome.status?.phase === "included";
  const readRound = async () => {
    const answer = await query<Rounds.RoundResponse>(contract, { round: { round_id: id } });
    return answer.ok ? answer.value.round : undefined;
  };

  /** Propose and seal a Merkle draft, finishing where an earlier attempt stopped, then publish the tree. */
  const proposeMerkle = async (checked: CheckedMerkleDraft) => {
    setProposeError(undefined);
    const before = await readRound();
    if (before === undefined) return setProposeError("The round could not be read, so nothing was signed. Try again.");
    const planned = merkleSteps(before, checked);
    if (!planned.ok) return setProposeError(planned.error.message);
    for (const [index, step] of planned.value.entries()) {
      if (step.kind === "seal") {
        // The proposal just landed (or landed earlier): the seal must still be the one step left.
        const now = await readRound();
        const left = now === undefined ? undefined : merkleSteps(now, checked);
        if (left === undefined || !left.ok || left.value.length !== 1 || left.value[0]?.kind !== "seal") {
          setProposeError(left !== undefined && !left.ok ? left.error.message : "The round did not take the proposal, so the tree was not sealed.");
          return;
        }
      }
      setProposing({ step: index + 1, of: planned.value.length, title: step.title });
      const outcome = await sign(step.title, step.msg, step.kind === "seal" ? sheetTree(checked.tree) : undefined);
      if (!landed(outcome)) {
        setProposing(undefined);
        reload();
        return;
      }
    }
    setProposing(undefined);
    reload();
    await merkle.publishSealed(checked.tree);
  };

  return (
    <RoundView
      networkName={app.networkName}
      explorerUrl={app.explorerUrl}
      data={data}
      me={app.wallet.address}
      nowSeconds={app.heartbeat.latest === undefined ? undefined : Math.floor(app.heartbeat.latest.timeMs / 1000)}
      aiConfigured={app.aiConfigured}
      csv={csv}
      rule={rule}
      draft={draft}
      proposing={proposing}
      onCsv={setCsv}
      onRule={setRule}
      onRetry={reload}
      onDraft={() => {
        if (data.state !== "ready") return;
        const round = data.value.round;
        const body = { csv, rule, pool: round.pool, denom: round.denom, region: round.region, min_kyc: round.min_kyc, round_id: round.id, split_version: round.split_version + 1, chain_id: app.chainId };
        if (round.mode === "merkle") {
          setMerkleDraft({ state: "loading" });
          setProposeError(undefined);
          void (async () => {
            // The tree version comes from the rounds contract itself, never from the network's name.
            const config = await query<Rounds.ConfigResponse>(contract, { config: {} });
            if (!config.ok) {
              setMerkleDraft({ state: "error", message: `The rounds contract's settings could not be read, so no tree was drafted: ${config.error.message}` });
              return;
            }
            const version = preferredTreeVersion(config.value);
            const result = await requestMerkleDraft(version === 2 ? { ...body, tree_version: 2 } : body);
            setMerkleDraft(result.ok ? { state: "ready", value: result.value } : { state: "error", message: result.error.message });
          })();
          return;
        }
        setDraft({ state: "loading" });
        void requestDraft(body).then((result) => setDraft(result.ok ? { state: "ready", value: result.value } : { state: "error", message: result.error.message }));
      }}
      onPropose={() => {
        if (round?.mode === "merkle") {
          if (merkleDraft.state === "ready") void proposeMerkle(merkleDraft.value);
          return;
        }
        if (draft.state !== "ready") return;
        const steps = draftMessages(draft.value);
        void (async () => {
          for (const [index, step] of steps.entries()) {
            setProposing({ step: index + 1, of: steps.length, title: step.title });
            const outcome = await sign(step.title, step.msg);
            if (!landed(outcome)) break;
          }
          setProposing(undefined);
          reload();
        })();
      }}
      onApprove={() => {
        if (data.state !== "ready" || data.value.round.split_hash === null || data.value.round.split_hash === undefined) return;
        const approving = { approve_split: { round_id: id, split_hash: data.value.round.split_hash } };
        if (data.value.round.mode === "merkle") {
          // Offered only for a tree checked here; the sheet checks that same tree.
          if (merkle.tree.state !== "ready") return;
          void sign("Approve the split", approving, sheetTree(merkle.tree.tree)).then(reload);
          return;
        }
        void sign("Approve the split", approving).then(reload);
      }}
      onPay={() => void sign("Pay the next lines", { pay: { round_id: id, limit: 50 } }).then(reload)}
      onPayLines={(indices, title) => void sign(title, { pay_lines: { round_id: id, indices: [...indices] } }).then(reload)}
      onClose={() => void sign("Close the round", { close_round: { round_id: id } }).then(reload)}
      onCancel={() => void sign("Cancel the round", { cancel_round: { round_id: id } }).then(reload)}
      onFund={(amount) =>
        data.state === "ready"
          ? void app.sign({ type: "execute", kind: "tab-rounds", contract, msg: { fund: { round_id: id } }, funds: [{ denom: data.value.round.denom, amount }], title: "Add to the pool" }).then(reload)
          : undefined
      }
      merkle={{
        draft: merkleDraft,
        proposeError,
        tree: merkle.tree,
        publish: merkle.publish,
        claim: merkle.claim,
        onFetchTree: merkle.fetchTree,
        onLoadTreeFile: merkle.loadFile,
        onPublish: merkle.publish_,
        onDownloadTree: (tree) => downloadText(treeFileName(treeDocument(tree)), treeFileText(tree)),
        onDownloadDraft: () => {
          if (merkleDraft.state === "ready") downloadText(treeFileName(merkleDraft.value.document), treeFileText(merkleDraft.value.tree));
        },
        onClaim: () => {
          if (merkle.claim.state !== "ready") return;
          void sign("Claim your line", { claim: { round_id: id, claims: [merkle.claim.leaf.claim] } }).then(() => {
            reload();
            merkle.refreshClaim();
          });
        },
        onRetryClaim: merkle.refreshClaim,
      }}
    />
  );
}

/* ------------------------------------------------------------------ phone approval */

export function ApproveView({
  data,
  me,
  tree = { state: "idle" },
  onApprove,
  onRetry,
  onFetchTree = () => undefined,
  onLoadTreeFile = () => undefined,
  publish = { state: "idle" },
  onPublish = () => undefined,
  onDownloadTree = () => undefined,
}: {
  data: Loadable<RoundData>;
  me: string | undefined;
  /** A Merkle round's tree, checked against the round; approval is offered only when it matches. */
  tree?: TreeView;
  onApprove: () => void;
  onRetry: () => void;
  onFetchTree?: () => void;
  onLoadTreeFile?: (text: string) => void;
  publish?: PublishView;
  onPublish?: () => void;
  onDownloadTree?: (tree: MerkleTree) => void;
}) {
  if (data.state === "idle" || data.state === "loading") return <Loading what="the round" />;
  if (data.state === "error") return <ReadError what="the round" message={data.message} onRetry={onRetry} />;
  const { round, lines, approvals } = data.value;
  const isMerkle = round.mode === "merkle";
  const approver = me !== undefined && round.approvers.some((a) => a.address === me);
  const done = approvals.some((a) => a.address === me);
  const reason =
    me === undefined
      ? "Connect the wallet you were named with."
      : !approver
        ? "This address is not an approver of this round."
        : round.status !== "sealed"
          ? "This round is not waiting for approvals."
          : done
            ? "You approved this split."
            : isMerkle
              ? treeApprovalBlock(tree)
              : undefined;
  return (
    <section className="mx-auto flex w-full max-w-md flex-col gap-5">
      <ScreenHeader eyebrow={`Round #${round.id}`} title="Approve the split" />
      <Panel>
        <p className="text-base font-semibold">{round.title}</p>
        <dl>
          <FactRow label="Pays">
            {round.line_count.toLocaleString("en-US")} {round.line_count === 1 ? "person" : "people"} in {regionName(round.region)}
          </FactRow>
          <FactRow label="Total">
            <Amount base={round.total} denom={round.denom} strong />
          </FactRow>
          <FactRow label="Pool">
            <Amount base={round.pool} denom={round.denom} />
          </FactRow>
          <FactRow label="Approvals">
            {round.approvals} of {round.quorum}
          </FactRow>
        </dl>
        {isMerkle ? (
          <>
            <p className="text-xs text-muted-foreground">You approve exactly this split: a Merkle tree under this root.</p>
            <TreePanel round={round} tree={tree} showTotals={false} publish={publish} onFetch={onFetchTree} onLoadFile={onLoadTreeFile} onPublish={onPublish} onDownload={onDownloadTree} />
          </>
        ) : (
          <>
            <p className="text-xs break-all text-muted-foreground">
              You approve exactly this split: <span className="font-mono text-foreground">{round.split_hash ?? "not sealed yet"}</span>
            </p>
            <details className="text-sm">
              <summary className="cursor-pointer text-accent">See every line</summary>
              <ul className="mt-2 flex flex-col gap-1">
                {lines.map((line) => (
                  <li key={line.index} className="flex justify-between gap-2">
                    <Address address={line.address} />
                    <Amount base={line.amount} denom={round.denom} />
                  </li>
                ))}
              </ul>
            </details>
          </>
        )}
      </Panel>
      <ActionButton onClick={onApprove} disabledReason={reason} testId="approve-phone">
        Approve
      </ActionButton>
    </section>
  );
}

export function ApproveScreen({ id }: { id: number }) {
  const app = useApp();
  const query = useQuery();
  const contract = app.contracts["tab-rounds"];
  const [data, reload] = useRead(contract !== undefined, () => loadRound(query, contract ?? "", id), [contract, id]);
  const round = data.state === "ready" ? data.value.round : undefined;
  const merkle = useMerkleRound({ round, network: app.network, indexerConfigured: app.indexerConfigured, contract, query, me: undefined, autoFetch: true });
  if (contract === undefined) return <NotDeployed contract="the payout rounds contract" network={app.networkName} />;
  return (
    <ApproveView
      data={data}
      me={app.wallet.address}
      tree={merkle.tree}
      onRetry={reload}
      onFetchTree={merkle.fetchTree}
      onLoadTreeFile={merkle.loadFile}
      publish={merkle.publish}
      onPublish={merkle.publish_}
      onDownloadTree={(tree) => downloadText(treeFileName(treeDocument(tree)), treeFileText(tree))}
      onApprove={() => {
        if (data.state !== "ready" || data.value.round.split_hash === null || data.value.round.split_hash === undefined) return;
        const merkleRound = data.value.round.mode === "merkle";
        if (merkleRound && merkle.tree.state !== "ready") return;
        void app
          .sign({
            type: "execute",
            kind: "tab-rounds",
            contract,
            msg: { approve_split: { round_id: id, split_hash: data.value.round.split_hash } },
            funds: [],
            title: "Approve the split",
            ...(merkleRound && merkle.tree.state === "ready" ? { tree: sheetTree(merkle.tree.tree) } : {}),
          })
          .then(reload);
      }}
    />
  );
}

/* ------------------------------------------------------------------ receipts */

export type { PayeeReceipt as Receipt };

/** A payee's receipts and where they were read from: one source for the whole list. */
export interface ReceiptList {
  readonly receipts: readonly PayeeReceipt[];
  readonly source: ReadSource;
}

/** CometBFT's `tx_search` over RPC (contract events have hyphenated types the REST search refuses). */
export type TxSearch = (events: readonly string[], limit: number) => ReturnType<typeof searchTxs>;

interface Outcome {
  readonly roundId: number;
  readonly index: number;
  readonly amount: string;
  paid: string | undefined;
  /** The newest skip of the line (a retry that skips it again emits the event again). */
  skipped: string | undefined;
}

const attribute = (event: { attributes: readonly { key: string; value: string }[] }, key: string): string | undefined => event.attributes.find((a) => a.key === key)?.value;

/**
 * Every `tab_line_paid` and `tab_line_skipped` that names `address` on the
 * rounds contract, by round and line or leaf index: the transaction that paid
 * it and the newest one that skipped it.
 */
async function outcomesOnNode(search: TxSearch, contract: string, address: string): Promise<Result<Map<string, Outcome>>> {
  const outcomes = new Map<string, Outcome>();
  for (const kind of ["paid", "skipped"] as const) {
    const type = `wasm-tab_line_${kind}`;
    const found = await search([`${type}.address='${address}'`], 100);
    if (!found.ok) return found;
    // Newest first, so the first skip seen for a line is its latest.
    for (const tx of found.value) {
      for (const event of tx.events) {
        if (event.type !== type || attribute(event, "_contract_address") !== contract || attribute(event, "address") !== address) continue;
        const roundId = Number(attribute(event, "round_id"));
        const index = Number(attribute(event, "index"));
        const amount = attribute(event, "amount") ?? "";
        if (!Number.isSafeInteger(roundId) || !Number.isSafeInteger(index) || !/^\d+$/.test(amount)) continue;
        const key = `${roundId}:${index}`;
        const outcome = outcomes.get(key) ?? { roundId, index, amount, paid: undefined, skipped: undefined };
        if (kind === "paid") outcome.paid ??= tx.hash;
        else outcome.skipped ??= tx.hash;
        outcomes.set(key, outcome);
      }
    }
  }
  return ok(outcomes);
}

/**
 * The same receipts read from the node, newest round first. Lines-mode lines
 * come from each round's lines; Merkle leaves (which the contract lists by
 * index only) from the leaf events that name the address, with each leaf's
 * state read back from the contract. A Merkle leaf no claim has reached yet is
 * known only from the round's published tree, which the indexer holds, so it
 * is not listed here.
 */
export async function receiptsFromNode(query: Query, contract: string, address: string, search: TxSearch): Promise<Result<PayeeReceipt[]>> {
  const rounds = await listRounds(query, contract);
  if (!rounds.ok) return rounds;
  const outcomes = await outcomesOnNode(search, contract, address);
  if (!outcomes.ok) return outcomes;
  const out: PayeeReceipt[] = [];
  for (const round of [...rounds.value].sort((a, b) => b.id - a.id)) {
    const base = { roundId: round.id, title: round.title, mode: round.mode ?? "lines", roundStatus: round.status, denom: round.denom, payBy: round.pay_by } as const;
    if (round.mode === "merkle") {
      const leaves = [...outcomes.value.values()].filter((o) => o.roundId === round.id).sort((a, b) => a.index - b.index);
      for (const leaf of leaves) {
        const claim = await query<Rounds.ClaimStateResponse>(contract, { claim_state: { round_id: round.id, index: leaf.index } });
        if (!claim.ok) return claim;
        const state = claim.value.state;
        out.push({ ...base, index: leaf.index, amount: leaf.amount, state, txHash: state === "paid" ? leaf.paid : state === "pending" ? undefined : leaf.skipped });
      }
      continue;
    }
    if (round.line_count === 0) continue;
    const data = await loadRound(query, contract, round.id);
    if (!data.ok) return data;
    for (const line of data.value.lines) {
      if (line.address !== address) continue;
      const outcome = outcomes.value.get(`${round.id}:${line.index}`);
      const txHash = line.state === "paid" ? outcome?.paid : line.state === "pending" ? undefined : outcome?.skipped;
      out.push({ ...base, index: line.index, amount: line.amount, state: line.state, txHash });
    }
  }
  return ok(out);
}

/** What a receipt's state means for the payee now: the badge, and the sentence under it. */
export function receiptWords(receipt: PayeeReceipt, nowSeconds: number | undefined): { text: string; tone: Tone; note: string | undefined } {
  const merkle = receipt.mode === "merkle";
  const open = nowSeconds === undefined || nowSeconds < receipt.payBy;
  const finished = receipt.roundStatus === "closed" || receipt.roundStatus === "cancelled";
  const ended = receipt.roundStatus === "closed" ? "The round closed" : "The round was cancelled";
  if (receipt.state === "paid") return { text: "Paid", tone: "settled", note: undefined };
  if (receipt.state !== "pending") {
    const note = finished
      ? `${ended} and this amount was returned with the rest of what it did not pay.`
      : open
        ? `Retryable until ${fmt(receipt.payBy)}: ${merkle ? "a new claim" : "a later payout"} pays it once the reason no longer applies.`
        : `The payout window ended ${fmt(receipt.payBy)}; this amount is returned with the rest of what the round did not pay when it closes.`;
    return { ...lineStateWords(receipt.state), note };
  }
  if (finished) return { text: "Not paid", tone: "muted", note: `${ended} before this was paid.` };
  if (receipt.roundStatus !== "approved") return { text: "Waiting for approval", tone: "pending", note: "The round's split is not approved yet." };
  return open
    ? { text: "Waiting", tone: "pending", note: merkle ? `Not claimed yet: anyone can claim it until ${fmt(receipt.payBy)}.` : `Not paid yet: the round pays it until ${fmt(receipt.payBy)}.` }
    : { text: "Not paid", tone: "muted", note: `The payout window ended ${fmt(receipt.payBy)} before this was paid.` };
}

export function ReceiptsView({
  networkName,
  explorerUrl,
  address,
  receipts,
  nowSeconds,
  onRetry,
}: {
  networkName: string;
  explorerUrl: string;
  address: string;
  receipts: Loadable<ReceiptList> | "not-deployed" | "bad-address";
  nowSeconds: number | undefined;
  onRetry: () => void;
}) {
  return (
    <section className="flex flex-col gap-6">
      <ScreenHeader eyebrow={networkName} title="Receipts">
        Payout rounds that named <span className="font-mono break-all text-foreground">{address}</span>, in either mode.
      </ScreenHeader>
      {receipts === "bad-address" ? (
        <Notice tone="danger" title="That is not an ME address">A receipt link ends in an address starting with me1.</Notice>
      ) : receipts === "not-deployed" ? (
        <NotDeployed contract="the payout rounds contract" network={networkName} />
      ) : receipts.state === "idle" || receipts.state === "loading" ? (
        <Loading what="the rounds" />
      ) : receipts.state === "error" ? (
        <ReadError what="the receipts" message={receipts.message} onRetry={onRetry} />
      ) : (
        <div className="flex flex-col gap-3">
          {receipts.value.receipts.length === 0 ? (
            <EmptyLine>No round has named this address on {networkName}.</EmptyLine>
          ) : (
            <ul className="flex flex-col gap-3">
              {receipts.value.receipts.map((receipt) => {
                const words = receiptWords(receipt, nowSeconds);
                const where = receipt.mode === "merkle" ? `Merkle leaf #${receipt.index + 1}` : `Line #${receipt.index + 1}`;
                return (
                  <li key={`${receipt.roundId}-${receipt.index}`} className="raised-panel flex min-w-0 flex-col gap-2 rounded-lg p-4" data-testid="receipt">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <a href={`/rounds/${receipt.roundId}`} className="min-w-0 text-sm font-semibold break-words text-foreground">
                        #{receipt.roundId} {receipt.title}
                      </a>
                      <StateBadge tone={words.tone}>{words.text}</StateBadge>
                    </div>
                    <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
                      <Amount base={receipt.amount} denom={receipt.denom} strong />
                      <span className="text-xs text-muted-foreground" data-testid="receipt-where">
                        {where}
                      </span>
                    </div>
                    {words.note === undefined ? null : (
                      <p className="text-xs text-muted-foreground" data-testid="receipt-note">
                        {words.note}
                      </p>
                    )}
                    {receipt.txHash === undefined ? null : (
                      <p className="flex min-w-0 flex-col gap-0.5 text-xs">
                        <span className="text-muted-foreground">{receipt.state === "paid" ? "Paid in" : "Last skipped in"}</span>
                        <a className="font-mono break-all text-accent" href={`${explorerUrl}/en-US/transactions/${receipt.txHash}`} target="_blank" rel="noreferrer" data-testid="receipt-tx">
                          {receipt.txHash}
                        </a>
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
          )}
          <SourceLine source={receipts.value.source} />
          {receipts.value.source.kind === "node" ? (
            <p className="text-xs text-muted-foreground" data-testid="receipts-node-note">
              Merkle leaves are listed here once a claim has paid or skipped them; a leaf still waiting is known only from the round's published tree, which the indexer holds.
            </p>
          ) : null}
        </div>
      )}
    </section>
  );
}

export function ReceiptsScreen({ address }: { address: string }) {
  const app = useApp();
  const query = useQuery();
  const contract = app.contracts["tab-rounds"];
  const valid = isMeAddress(address);
  const [receipts, reload] = useRead(
    contract !== undefined && valid && app.indexerHealth.state !== "checking",
    async (): Promise<Result<ReceiptList>> => {
      // One source for the whole list: the indexer (which also holds the published trees, so it knows waiting Merkle leaves), else the node.
      const read = await readWithFallback(
        app.indexerHealth,
        () => app.indexer.payeeReceipts(address),
        () => receiptsFromNode(query, contract ?? "", address, (events, limit) => searchTxs(app.config, events, limit)),
      );
      return read.ok ? ok({ receipts: read.value.value, source: read.value.source }) : read;
    },
    [contract, address, app.indexerHealth.state],
  );
  const nowSeconds = app.heartbeat.latest === undefined ? undefined : Math.floor(app.heartbeat.latest.timeMs / 1000);
  return (
    <ReceiptsView
      networkName={app.networkName}
      explorerUrl={app.explorerUrl}
      address={address}
      receipts={!valid ? "bad-address" : contract === undefined ? "not-deployed" : receipts}
      nowSeconds={nowSeconds}
      onRetry={reload}
    />
  );
}

/**
 * The tree panel's note: which tree version the round sealed (a version 2 tree
 * also commits to each line's amount and the total; a round without the field,
 * from tab-rounds 0.3.0, sealed version 1) and which split version it is at.
 */
export function treeAside(round: { readonly tree_version?: number | null; readonly split_version: number }): string {
  return `tree version ${round.tree_version ?? 1}, split version ${round.split_version}`;
}
