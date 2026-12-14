"use client";

/**
 * Delegated settlement, on the person's own page: let another address (a
 * spare key, a keeper, a service they trust) settle their tabs on tab-book
 * from their balance, within a budget and until an expiry, through the
 * chain's authz module. The delegate never holds the person's key and pays
 * only its own fees. Every grant and revoke goes through the sign sheet,
 * which explains exactly what the grant allows.
 *
 * Only signers that can sign a message other than a contract call can grant:
 * Keplr and a local key. ME Pass and the Meta Earth Wallet extension sign
 * contract calls only; the panel says so instead of offering a button that
 * cannot work.
 */

import { useCallback, useEffect, useState } from "react";
import { isLegacySettleGrant, settleAllowance, type ContractExecutionGrant } from "@tabai/chain";
import { isMeAddress, MEC, parseDisplayAmount } from "@tabai/shared";

import { settlementGrantsOf } from "../../../src/chain/reads";
import type { SignerKind } from "../../../src/signer/types";
import { Input } from "../../ui/input";
import { useApp, type Loadable } from "../app-state";
import { ActionButton, Address, amountText, EmptyLine, FactRow, Field, Loading, Notice, Panel, ReadError } from "../kit";

const SHORT_REASON = "Needs Keplr.";

/** The form, as typed. */
export interface DelegationForm {
  readonly delegate: string;
  /** In MEC, as typed. */
  readonly budget: string;
  readonly days: string;
  /** Empty for no call count. */
  readonly calls: string;
}

export interface DelegationCheck {
  readonly errors: Partial<Record<keyof DelegationForm, string>>;
  readonly terms?: { readonly delegate: string; readonly budget: bigint; readonly days: number; readonly calls: number | null };
}

/** Checks the form; the sheet explains and checks the rest against the chain. */
export function checkDelegationForm(form: DelegationForm, owner: string): DelegationCheck {
  const errors: Partial<Record<keyof DelegationForm, string>> = {};
  const delegate = form.delegate.trim();
  if (!isMeAddress(delegate)) errors.delegate = "That is not a valid me1 address.";
  else if (delegate === owner) errors.delegate = "That is your own address; a delegate is another address.";
  const budget = parseDisplayAmount(form.budget.trim(), MEC.decimals);
  if (budget === undefined || budget <= 0n) errors.budget = "A budget is an amount of MEC above zero.";
  const days = Number(form.days.trim());
  if (!/^[0-9]{1,3}$/.test(form.days.trim()) || days < 1 || days > 365) errors.days = "Between 1 and 365 days.";
  const calls = form.calls.trim() === "" ? null : Number(form.calls.trim());
  if (calls !== null && (!/^[0-9]{1,6}$/.test(form.calls.trim()) || calls < 1)) errors.calls = "A whole number of calls from 1, or empty for no count.";
  if (Object.keys(errors).length > 0 || budget === undefined) return { errors };
  return { errors, terms: { delegate, budget, days, calls } };
}

/** Why this signer cannot grant, in one sentence, or `undefined` when it can. */
export function grantUnsupportedReason(kind: SignerKind | undefined, canGrant: boolean): string | undefined {
  if (canGrant) return undefined;
  if (kind === "mewallet") return "The Meta Earth Wallet extension signs contract calls only, so it cannot sign a grant. Connect Keplr with this address to grant or revoke.";
  if (kind === "mepass") return "ME Pass signs contract calls only, so it cannot sign a grant. Connect Keplr with this address to grant or revoke.";
  return "Connect a wallet first.";
}

export interface DelegationPanelViewProps {
  readonly owner: string;
  readonly grants: Loadable<readonly ContractExecutionGrant[]>;
  readonly book: string;
  readonly unsupported: string | undefined;
  readonly form: DelegationForm;
  readonly showErrors: boolean;
  readonly busy: boolean;
  readonly onForm: (form: DelegationForm) => void;
  readonly onGrant: () => void;
  readonly onRevoke: (delegate: string) => void;
  readonly onRetry: () => void;
}

export function DelegationPanelView(props: DelegationPanelViewProps) {
  const check = checkDelegationForm(props.form, props.owner);
  const shown = props.showErrors ? check.errors : {};
  const set = (key: keyof DelegationForm) => (event: { target: { value: string } }) => props.onForm({ ...props.form, [key]: event.target.value });
  const mine = props.grants.state === "ready" ? props.grants.value.filter((grant) => grant.grants.some((entry) => entry.contract === props.book)) : [];
  return (
    <Panel title="Delegated settlement" id="delegated-settlement">
      <p className="text-sm text-muted-foreground">
        Let another address, such as a spare key of yours or a keeper you trust, settle your tabs from your balance without ever holding your key. It can
        send only <code>settle_own</code> and <code>settle_batch_own</code> to Tab&apos;s tab-book, which pay your own tabs and no one else&apos;s, at
        most the budget you set in total, until the expiry, and it pays its own network fees. You can revoke it at any time.
      </p>
      {props.unsupported === undefined ? null : (
        <Notice tone="notice" title="This wallet cannot sign a grant">
          {props.unsupported}
        </Notice>
      )}
      {props.grants.state === "loading" || props.grants.state === "idle" ? (
        <Loading what="your settlement grants" />
      ) : props.grants.state === "error" ? (
        <ReadError what="your settlement grants" message={props.grants.message} onRetry={props.onRetry} />
      ) : mine.length === 0 ? (
        <EmptyLine>No address may settle for you.</EmptyLine>
      ) : (
        <ul className="flex flex-col gap-3" data-testid="delegation-grants">
          {mine.map((grant) => {
            const allowance = settleAllowance(grant, props.book, MEC.denom);
            const legacy = isLegacySettleGrant(grant, props.book);
            return (
              <li key={grant.grantee} className="flex flex-col gap-2 rounded-md border border-border p-3">
                {legacy ? (
                  <Notice tone="notice" title="This grant lets the delegate pay anyone's tabs">
                    It lets <code>settle</code> or <code>settle_batch</code> through, so its budget could pay someone else&apos;s tab. Tab&apos;s tools no longer
                    use it: revoke it and grant again, and the new grant pays only your own tabs.
                  </Notice>
                ) : null}
                <dl>
                  <FactRow label="Delegate">
                    <Address address={grant.grantee} />
                  </FactRow>
                  <FactRow label="Budget left">{amountText(allowance.remaining, MEC.denom)}</FactRow>
                  {allowance.callsRemaining === null ? null : <FactRow label="Calls left">{allowance.callsRemaining.toString()}</FactRow>}
                  <FactRow label="Expires">{grant.expiration === null ? "Never" : `${grant.expiration.toISOString().slice(0, 16).replace("T", " ")} UTC`}</FactRow>
                </dl>
                <ActionButton variant="outline" size="sm" onClick={() => props.onRevoke(grant.grantee)} disabledReason={props.unsupported === undefined ? undefined : SHORT_REASON} busy={props.busy} testId="delegation-revoke">
                  Revoke
                </ActionButton>
              </li>
            );
          })}
        </ul>
      )}
      <Field id="delegate-address" label="Delegate address" error={shown.delegate} hint="The address that may settle for you. It needs a little MEC of its own for fees.">
        <Input id="delegate-address" variant="mono" value={props.form.delegate} onChange={set("delegate")} placeholder="me1..." autoComplete="off" spellCheck={false} aria-invalid={shown.delegate === undefined ? undefined : true} />
      </Field>
      <div className="grid gap-4 sm:grid-cols-3">
        <Field id="delegate-budget" label="Budget (MEC)" error={shown.budget} hint="The most it may spend from your balance in total.">
          <Input id="delegate-budget" variant="numeric" inputMode="decimal" value={props.form.budget} onChange={set("budget")} aria-invalid={shown.budget === undefined ? undefined : true} />
        </Field>
        <Field id="delegate-days" label="Expires in (days)" error={shown.days}>
          <Input id="delegate-days" variant="numeric" inputMode="numeric" value={props.form.days} onChange={set("days")} aria-invalid={shown.days === undefined ? undefined : true} />
        </Field>
        <Field id="delegate-calls" label="Most calls (optional)" error={shown.calls}>
          <Input id="delegate-calls" variant="numeric" inputMode="numeric" value={props.form.calls} onChange={set("calls")} placeholder="No count" aria-invalid={shown.calls === undefined ? undefined : true} />
        </Field>
      </div>
      <ActionButton onClick={props.onGrant} disabledReason={props.unsupported === undefined ? undefined : SHORT_REASON} busy={props.busy} testId="delegation-grant">
        Review the grant
      </ActionButton>
    </Panel>
  );
}

/** The panel on the person's page, wired to the wallet, the chain and the sign sheet. */
export function DelegationPanel({ owner }: { owner: string }) {
  const app = useApp();
  const book = app.contracts["tab-book"];
  const [grants, setGrants] = useState<Loadable<readonly ContractExecutionGrant[]>>({ state: "idle" });
  const [nonce, setNonce] = useState(0);
  const [form, setForm] = useState<DelegationForm>({ delegate: "", budget: "0.05", days: "7", calls: "" });
  const [showErrors, setShowErrors] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let stopped = false;
    setGrants((previous) => (previous.state === "ready" ? previous : { state: "loading" }));
    void settlementGrantsOf(app.config, owner).then((read) => {
      if (!stopped) setGrants(read.ok ? { state: "ready", value: read.value } : { state: "error", message: read.error.message });
    });
    return () => {
      stopped = true;
    };
  }, [app.config, owner, nonce]);
  const refresh = useCallback(() => setNonce((n) => n + 1), []);
  if (book === undefined) return null;
  const signer = app.wallet.signer;
  const unsupported = grantUnsupportedReason(signer?.kind, signer?.grantSettlement !== undefined && signer.revokeSettlement !== undefined);
  return (
    <DelegationPanelView
      owner={owner}
      grants={grants}
      book={book}
      unsupported={unsupported}
      form={form}
      showErrors={showErrors}
      busy={busy}
      onForm={setForm}
      onRetry={refresh}
      onGrant={async () => {
        setShowErrors(true);
        const check = checkDelegationForm(form, owner);
        if (check.terms === undefined) return;
        setBusy(true);
        const outcome = await app.sign({
          type: "delegate_grant",
          grantee: check.terms.delegate,
          terms: {
            book,
            budget: check.terms.budget,
            denom: MEC.denom,
            expiration: new Date(Date.now() + check.terms.days * 86_400_000),
            maxCalls: check.terms.calls,
            keys: ["settle_own", "settle_batch_own"],
          },
          title: "Let an address settle your tabs",
        });
        if (outcome.status?.phase === "final" || outcome.status?.phase === "included") {
          setForm((previous) => ({ ...previous, delegate: "" }));
          setShowErrors(false);
        }
        setBusy(false);
        refresh();
      }}
      onRevoke={async (delegate) => {
        setBusy(true);
        await app.sign({ type: "delegate_revoke", grantee: delegate, title: "End a settlement grant" });
        setBusy(false);
        refresh();
      }}
    />
  );
}
