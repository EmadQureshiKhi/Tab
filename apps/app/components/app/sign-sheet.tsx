"use client";

/**
 * The sign sheet: shown before every signature, and kept open after it.
 *
 * Before: one sentence of what happens, every amount in MEC or USDT with its
 * words, each recipient's ME ID status, KYC level and region and whether this
 * is the first payment to them, who pays the fee, any warning, and the message
 * hash. Signing is refused outright when Tab cannot explain the message or the
 * contract will refuse it.
 *
 * After: the transaction hash, and each recipient line moving from pending to
 * included to final, or the failure with its reason and what to do next.
 */

import { Dialog, DialogContent, DialogDescription, DialogTitle } from "../ui/dialog";
import { Button } from "../ui/button";
import { cn } from "../ui/cn";
import type { SheetLine, SheetModel } from "../../src/sheet/model";
import { SIGNER_NAMES, type SignerError, type SignerKind } from "../../src/signer/types";
import { recipientProgress, type RecipientProgress, type TxStatus } from "../../src/tx/tracker";
import { ActionButton, Address, Notice, StateBadge, type Tone } from "./kit";

export interface SignSheetProps {
  readonly open: boolean;
  readonly title: string;
  readonly model: SheetModel | undefined;
  readonly buildError: string | undefined;
  readonly phase: "explaining" | "ready" | "signing" | "tracking" | "done";
  readonly status: TxStatus | undefined;
  readonly error: SignerError | undefined;
  readonly walletName: SignerKind | undefined;
  readonly walletConnected: boolean;
  /** No wallet: the sheet shows what the example account would sign, and cannot be signed. */
  readonly preview?: boolean;
  /** The preview shows a bill already paid, as it stood before it was. */
  readonly pastBill?: boolean;
  readonly explorerUrl: string;
  readonly networkName: string;
  /** Where "first payment" came from: the indexer, or the node with the reason. */
  readonly historySource?: string | undefined;
  /** A one-paragraph AI-written summary that passed every check, shown beside the explanation and never instead of it. */
  readonly aiSummary?: string | undefined;
  readonly onConfirm: () => void;
  readonly onClose: () => void;
}

const PHASE_WORDS: Record<RecipientProgress["state"], { text: string; tone: Tone }> = {
  waiting: { text: "Not sent", tone: "muted" },
  pending: { text: "Pending", tone: "pending" },
  included: { text: "Included", tone: "notice" },
  final: { text: "Final", tone: "settled" },
  failed: { text: "Failed", tone: "danger" },
  not_found: { text: "Not seen yet", tone: "pending" },
  skipped: { text: "Skipped", tone: "muted" },
  paid: { text: "Paid", tone: "settled" },
  untouched: { text: "Not in this call", tone: "muted" },
};

const WARNING_TONE = { refused: "danger", danger: "danger", caution: "pending", info: "notice" } as const;

function Person({ line, progress }: { line: SheetLine; progress: RecipientProgress | undefined }) {
  return (
    <li className="flex flex-col gap-1.5 rounded-md border border-border/70 px-3 py-2.5">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <p className="text-sm font-medium text-foreground">{line.role}</p>
        {progress === undefined ? null : <StateBadge tone={PHASE_WORDS[progress.state].tone}>{PHASE_WORDS[progress.state].text}</StateBadge>}
      </div>
      <Address address={line.address} full />
      {line.amount === null ? null : (
        <p className="text-sm text-foreground">
          <span className="font-mono font-semibold">{line.amount.display}</span>
          <span className="text-muted-foreground"> ({line.amount.words})</span>
        </p>
      )}
      {line.identity === null ? null : (
        <p
          className={cn(
            "text-sm",
            line.identityTone === "settled" && "text-status-settled",
            line.identityTone === "danger" && "text-status-danger",
            line.identityTone === "pending" && "text-status-pending",
            line.identityTone === "muted" && "text-muted-foreground",
          )}
        >
          {line.identity}
        </p>
      )}
      {line.firstPayment === null ? null : (
        <p className="text-xs text-muted-foreground">{line.firstPayment ? "First payment from you to this address." : "You have paid this address before."}</p>
      )}
      {line.note === null ? null : <p className="text-xs text-muted-foreground">{line.note}</p>}
      {progress?.note === undefined ? null : <p className="text-xs text-muted-foreground">{progress.note}</p>}
    </li>
  );
}

/** The sheet's body, without the dialog: what the unit tests render. */
export function SignSheetBody(props: Omit<SignSheetProps, "open" | "onClose"> & { onClose?: () => void }) {
  const { model, phase, status, error, buildError, walletConnected, walletName, explorerUrl, networkName } = props;
  if (buildError !== undefined) {
    return <Notice tone="danger" title="This cannot be signed yet">{buildError}</Notice>;
  }
  if (model === undefined || phase === "explaining") {
    return (
      <p role="status" aria-live="polite" className="flex items-center gap-3 text-sm text-muted-foreground">
        <span aria-hidden="true" className="size-3 animate-spin rounded-full border-2 border-current border-t-transparent" />
        Reading the chain to explain this message…
      </p>
    );
  }
  const sent = status !== undefined;
  const recipientAddresses = model.recipients.map((line) => line.address);
  const progress = sent ? recipientProgress(recipientAddresses, status) : undefined;
  const hash = status?.hash ?? error?.txHash;
  return (
    <div className="flex min-w-0 flex-col gap-4 [overflow-wrap:anywhere]">
      {props.preview === true ? (
        <p className="rounded-md border border-accent/50 px-3 py-2 text-sm text-muted-foreground" data-testid="sheet-preview">
          {props.pastBill === true
            ? "Preview: a real bill of the example account, already paid, shown as it stood before, so its dates are in the past. "
            : "Preview: this is what the example account would read before signing. "}
          &quot;You&quot; is that account, and nothing can be sent from here.
        </p>
      ) : null}
      <p className={cn("text-base leading-relaxed", model.status === "cannot_explain" ? "font-semibold text-status-danger" : "text-foreground")} data-testid="sheet-sentence">
        {model.sentence}
      </p>

      {props.aiSummary === undefined ? null : (
        <aside aria-label="AI-written summary" className="flex flex-col gap-1 rounded-md border border-status-notice/40 px-3 py-2" data-testid="ai-summary">
          <p className="font-mono text-[11px] tracking-widest text-status-notice uppercase">AI-written summary</p>
          <p className="text-sm text-foreground">{props.aiSummary}</p>
          <p className="text-xs text-muted-foreground">Every figure on this sheet comes from the message and the chain, not from this paragraph.</p>
        </aside>
      )}

      {model.amounts.length === 0 ? null : (
        <dl className="grid gap-2">
          {model.amounts.map((amount) => (
            <div key={amount.label} className="flex flex-col rounded-md bg-muted/30 px-3 py-2">
              <dt className="text-xs text-muted-foreground">{amount.label}</dt>
              <dd className="font-mono text-base font-semibold text-foreground">{amount.display}</dd>
              <dd className="text-xs text-muted-foreground">{amount.words}</dd>
            </div>
          ))}
        </dl>
      )}

      {model.warnings.length === 0 ? null : (
        <ul className="flex flex-col gap-2" aria-label="Warnings">
          {model.warnings.map((warning) => (
            <li key={`${warning.code}-${warning.message}`}>
              <Notice tone={WARNING_TONE[warning.level]} title={warning.level === "refused" ? "The contract will refuse this" : warning.level === "info" ? "Good to know" : "Check before signing"}>
                {warning.message}
              </Notice>
            </li>
          ))}
        </ul>
      )}

      {model.recipients.length === 0 ? null : (
        <section aria-label="Who receives money" className="flex flex-col gap-2">
          <h3 className="font-mono text-[11px] tracking-widest text-muted-foreground uppercase">Who receives money</h3>
          <ul className="flex flex-col gap-2">
            {model.recipients.map((line, index) => (
              <Person key={`${line.address}-${index}`} line={line} progress={progress?.[index]} />
            ))}
          </ul>
          {props.historySource === undefined || model.recipients.every((line) => line.firstPayment === null) ? null : (
            <p className="text-xs text-muted-foreground" data-testid="history-source">
              Payment history: {props.historySource}
            </p>
          )}
        </section>
      )}

      {model.parties.length === 0 ? null : (
        <section aria-label="Who else this names" className="flex flex-col gap-2">
          <h3 className="font-mono text-[11px] tracking-widest text-muted-foreground uppercase">Who else this names</h3>
          <ul className="flex flex-col gap-2">
            {model.parties.map((line, index) => (
              <Person key={`${line.address}-${index}`} line={line} progress={undefined} />
            ))}
          </ul>
        </section>
      )}

      {model.facts.length === 0 ? null : (
        <dl className="flex flex-col">
          {model.facts.map((fact) => (
            <div key={fact.label} className="flex flex-col gap-0.5 border-b border-border/60 py-2 last:border-b-0">
              <dt className="text-xs text-muted-foreground">{fact.label}</dt>
              <dd className="text-sm break-words text-foreground">{fact.value}</dd>
            </div>
          ))}
        </dl>
      )}

      <div className="flex flex-col gap-1 text-sm">
        {model.feeSentence === "" ? null : <p className="text-foreground">{model.feeSentence}</p>}
        <p className="text-xs text-muted-foreground">Network: {networkName}</p>
        {model.messageHash === null ? null : (
          <p className="text-xs break-all text-muted-foreground">
            Message hash <span className="font-mono">{model.messageHash}</span>
          </p>
        )}
        {model.complete ? null : <p className="text-xs text-status-pending">Some facts could not be read; the warnings above say which.</p>}
      </div>

      {hash === undefined ? null : (
        <div className="flex flex-col gap-1 rounded-md border border-border px-3 py-2 text-sm" role="status" aria-live="polite">
          <p className="font-medium text-foreground">
            {status === undefined
              ? "Sent"
              : status.phase === "pending"
                ? "Waiting for the chain"
                : status.phase === "included"
                  ? `Included in block ${status.height ?? ""}`
                  : status.phase === "final"
                    ? `Final in block ${status.height ?? ""}`
                    : status.phase === "failed"
                      ? "Failed"
                      : "Not seen on this network yet"}
          </p>
          <a className="font-mono text-xs break-all text-accent underline-offset-2 hover:underline" href={`${explorerUrl}/en-US/transactions/${hash}`} target="_blank" rel="noreferrer">
            {hash}
          </a>
          {status?.phase === "failed" ? <p className="text-sm text-status-danger">Reason: {status.reason}. Only the fee was spent.</p> : null}
          {status?.phase === "not_found" ? (
            <p className="text-sm text-status-pending">
              It has not appeared on {networkName} yet. If your wallet chooses its own network, it may have been sent to the other one: check the
              wallet's activity. Do not send it again until you know.
            </p>
          ) : null}
        </div>
      )}

      {error === undefined ? null : (
        <Notice tone="danger" title={error.message}>
          {error.hint}
          {error.raw === undefined ? null : (
            <details className="mt-2">
              <summary className="min-h-11 cursor-pointer py-2 text-xs">What the wallet answered, word for word</summary>
              <pre className="font-mono text-xs break-all whitespace-pre-wrap" data-testid="sheet-error-raw">
                {error.raw}
              </pre>
            </details>
          )}
        </Notice>
      )}

      {phase === "ready" ? (
        <div className="flex flex-col gap-2 sm:flex-row sm:items-start">
          <ActionButton
            onClick={props.onConfirm}
            testId="sheet-sign"
            disabledReason={
              model.blocked ?? (walletConnected ? undefined : "Connect a wallet to sign.")
            }
          >
            {walletName === undefined ? "Sign" : `Sign with ${SIGNER_NAMES[walletName]}`}
          </ActionButton>
          {props.onClose === undefined ? null : (
            <Button variant="outline" size="lg" onClick={props.onClose} className="w-full sm:w-auto">
              Cancel
            </Button>
          )}
        </div>
      ) : phase === "signing" ? (
        <p role="status" className="text-sm text-muted-foreground">
          Waiting for {walletName === undefined ? "your wallet" : SIGNER_NAMES[walletName]}. Approve or decline it there.
        </p>
      ) : phase === "done" ? (
        <Button variant="customTallPrimary" size="lg" onClick={props.onClose} data-testid="sheet-done" className="w-full sm:w-auto">
          Done
        </Button>
      ) : null}
    </div>
  );
}

export function SignSheet(props: SignSheetProps) {
  return (
    <Dialog open={props.open} onOpenChange={(next) => (next ? undefined : props.phase === "signing" ? undefined : props.onClose())}>
      <DialogContent dismissible={props.phase !== "signing"} className="max-h-[calc(100dvh-2rem)] max-w-xl overflow-y-auto p-5 sm:p-6 [&>*]:min-w-0">
        <div className="flex flex-col gap-1 pr-8">
          <p className="font-mono text-[11px] tracking-widest text-muted-foreground uppercase">Explain before you sign</p>
          <DialogTitle className="font-host text-xl font-semibold text-foreground">{props.title}</DialogTitle>
          <DialogDescription className="text-sm text-muted-foreground">Read what this does. Nothing is sent until you sign.</DialogDescription>
        </div>
        <SignSheetBody {...props} />
      </DialogContent>
    </Dialog>
  );
}
