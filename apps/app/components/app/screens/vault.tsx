"use client";

/**
 * Tab Vault (phase two, testnet only). Lenders deposit for shares; a curated
 * service sells a person's approved, unsettled deliveries for cash now; the
 * person's settlement repays the vault; a loss is covered from the service's
 * holdback, then its Bond, and only the rest lowers the share price.
 *
 * Every figure is realised and read from chain: the pool, the share price
 * the contract reports and its recorded history, exposure by service and the
 * Bond behind it. No yield is projected anywhere. Every action opens the
 * sign sheet, which explains the exact message first.
 */

import { useState } from "react";
import type { TabVaultContractTypes as Vault } from "@tabai/chain";
import { isServiceId, parseDisplayAmount } from "@tabai/shared";

import {
  coverUsedBps,
  decimalAtoms,
  groupDigits,
  loadFinancing,
  loadVault,
  priceText,
  realisedChangeBps,
  redeemBlocked,
  type FinancingView,
  type VaultSnapshot,
} from "../../../src/screens/vault";
import { assetUnitFor } from "../../custom-ui/format";
import { Input } from "../../ui/input";
import { useApp, type Loadable } from "../app-state";
import {
  ActionButton,
  Address,
  Amount,
  EmptyLine,
  FactRow,
  Field,
  Loading,
  NotDeployed,
  Notice,
  Panel,
  ReadError,
  ScreenHeader,
  Stat,
  StatGrid,
  StateBadge,
} from "../kit";
import { useQuery } from "../owner-gate";
import { useRead } from "../use-read";

const fmt = (seconds: number) => `${new Date(seconds * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;
const bpsText = (bps: bigint | number) => {
  const value = BigInt(bps);
  const sign = value < 0n ? "-" : "";
  const abs = value < 0n ? -value : value;
  return `${sign}${abs / 100n}.${(abs % 100n).toString().padStart(2, "0")}%`;
};

/** The phase-two label every vault surface carries. */
export function PhaseTwoBadge() {
  return <StateBadge tone="notice">Phase two, testnet</StateBadge>;
}

/* ------------------------------------------------------------------ share price history */

/**
 * The realised share price at each block where income or a loss was
 * realised: one series, a 2 px line with its points, every point's value on
 * hover and in the table below. Nothing is drawn past the last point.
 */
export function PriceHistoryChart({ points }: { points: readonly Vault.PricePoint[] }) {
  if (points.length === 0) {
    return <EmptyLine>No price point yet: the share price moves only when a settlement realises income or a loss is realised.</EmptyLine>;
  }
  const W = 640;
  const H = 200;
  const pad = { left: 10, right: 10, top: 10, bottom: 10 };
  const atoms = points.map((p) => decimalAtoms(p.share_price));
  let lo = atoms.reduce((a, b) => (b < a ? b : a));
  let hi = atoms.reduce((a, b) => (b > a ? b : a));
  if (hi === lo) {
    // A flat history still gets a visible band around it.
    const margin = lo / 10_000n > 0n ? lo / 10_000n : 1n;
    lo -= margin;
    hi += margin;
  }
  const t0 = points[0]?.at ?? 0;
  const t1 = points.at(-1)?.at ?? t0;
  const span = Math.max(1, t1 - t0);
  const x = (at: number) => pad.left + (points.length === 1 ? (W - pad.left - pad.right) / 2 : ((at - t0) / span) * (W - pad.left - pad.right));
  // Scaled in bigint, then to a pixel: no float touches the price itself.
  const y = (value: bigint) => pad.top + Number(((hi - value) * 10_000n) / (hi - lo)) * ((H - pad.top - pad.bottom) / 10_000);
  const path = points.map((p, i) => `${i === 0 ? "M" : "L"}${x(p.at).toFixed(1)},${y(atoms[i] ?? 0n).toFixed(1)}`).join(" ");
  const label = (value: bigint) => priceText(`${value / 10n ** 18n}.${(value % 10n ** 18n).toString().padStart(18, "0")}`);
  return (
    <figure className="flex flex-col gap-2" data-testid="price-history">
      <div className="grid grid-cols-[auto_1fr] gap-2">
        <div className="flex flex-col justify-between py-0.5 text-right font-mono text-[11px] text-muted-foreground" aria-hidden="true">
          <span>{label(hi)}</span>
          <span>{label(lo)}</span>
        </div>
        {/* The line stretches to the box; its stroke and the points keep their size at every width. */}
        <div className="relative h-40 sm:h-52">
          <svg
            viewBox={`0 0 ${W} ${H}`}
            preserveAspectRatio="none"
            role="img"
            aria-label={`Realised share price, ${points.length} points from ${fmt(t0)} to ${fmt(t1)}`}
            className="absolute inset-0 h-full w-full"
          >
            {[hi, lo].map((value, i) => (
              <line key={i} x1={pad.left} x2={W - pad.right} y1={y(value)} y2={y(value)} className="stroke-border" strokeWidth={1} vectorEffect="non-scaling-stroke" />
            ))}
            <path d={path} fill="none" className="stroke-accent" strokeWidth={2} strokeLinejoin="round" strokeLinecap="round" vectorEffect="non-scaling-stroke" />
          </svg>
          {points.map((p, i) => (
            <span
              key={p.index}
              title={`${fmt(p.at)}: ${priceText(p.share_price)} per share (block ${p.height})`}
              className="absolute flex size-5 -translate-x-1/2 -translate-y-1/2 items-center justify-center"
              style={{ left: `${(x(p.at) / W) * 100}%`, top: `${(y(atoms[i] ?? 0n) / H) * 100}%` }}
            >
              <span aria-hidden="true" className="size-2.5 rounded-full border-2 border-background bg-accent" />
            </span>
          ))}
        </div>
      </div>
      <div className={`flex gap-2 pl-14 font-mono text-[11px] text-muted-foreground ${points.length === 1 ? "justify-center" : "justify-between"}`} aria-hidden="true">
        {/* Month and day are enough on the axis; the table and each point's title carry the year. */}
        <span className="whitespace-nowrap">{fmt(t0).slice(5)}</span>
        {points.length > 1 ? <span className="whitespace-nowrap">{fmt(t1).slice(5)}</span> : null}
      </div>
      <figcaption className="text-xs text-muted-foreground">
        {points.length === 1 ? "One realised point so far: the price moves only when a settlement or a loss is realised. " : ""}
        Base units of the vault's denom per share, as the contract recorded them at that block. Past points only; nothing here forecasts the next.
      </figcaption>
      <details className="text-sm">
        <summary className="cursor-pointer text-muted-foreground">Show as a table</summary>
        <table className="mt-2 w-full text-left text-xs">
          <thead>
            <tr className="text-muted-foreground">
              <th className="py-1 font-normal">When</th>
              <th className="py-1 font-normal">Block</th>
              <th className="py-1 text-right font-normal">Share price</th>
            </tr>
          </thead>
          <tbody>
            {points.map((p) => (
              <tr key={p.index} className="border-t border-border/60">
                <td className="py-1">{fmt(p.at)}</td>
                <td className="py-1 font-mono">{p.height}</td>
                <td className="py-1 text-right font-mono">{priceText(p.share_price)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    </figure>
  );
}

/* ------------------------------------------------------------------ the Vault screen */

export interface VaultViewProps {
  readonly networkName: string;
  readonly explorerUrl: string;
  readonly vaultAddress: string;
  readonly snapshot: Loadable<VaultSnapshot>;
  readonly connected: boolean;
  readonly depositAmount: string;
  readonly redeemShares: string;
  readonly onDepositAmount: (value: string) => void;
  readonly onRedeemShares: (value: string) => void;
  readonly onDeposit: () => void;
  readonly onRedeem: () => void;
  readonly onWithdraw: () => void;
  readonly onClaim: (writeDownId: number) => void;
  readonly onProcessQueue: () => void;
  readonly onRetry: () => void;
}

export function VaultView(props: VaultViewProps) {
  const { snapshot } = props;
  const header = (
    <ScreenHeader eyebrow={`${props.networkName} - phase two`} title="Tab Vault" actions={<PhaseTwoBadge />}>
      Lenders pay services now for deliveries a person's agents signed for and nobody has disputed, before the person settles. The service's holdback, then
      its Bond, take the first loss. Every figure here is realised:
      income counts when a settlement pays it, a loss when it happens, and nothing predicts a yield.
    </ScreenHeader>
  );
  if (snapshot.state !== "ready") {
    return (
      <section className="flex flex-col gap-6">
        {header}
        {snapshot.state === "error" ? <ReadError what="Tab Vault" message={snapshot.message} onRetry={props.onRetry} /> : <Loading what="Tab Vault" />}
      </section>
    );
  }
  const { config, pool, token, history, services, lender, recoveries, writeDowns } = snapshot.value;
  const denom = config.denom;
  const asset = assetUnitFor(denom);
  const change = realisedChangeBps(history);
  const depositBase = parseDisplayAmount(props.depositAmount, asset.decimals);
  const sharesWanted = /^\d{1,30}$/.test(props.redeemShares.trim()) ? BigInt(props.redeemShares.trim()) : undefined;
  const queued = BigInt(pool.queued_shares) > 0n;
  return (
    <section className="flex flex-col gap-6">
      {header}
      <Notice tone="notice" title="Testnet in this release">
        Tab Vault runs on Testnet in this release: lenders deposit testnet {asset.symbol}, and every figure below is realised from chain. Its shares
        ({token.symbol}) are a token on the vault's own address.
      </Notice>

      <Panel title="The pool" aside={<span className="font-mono text-xs text-muted-foreground">{token.name}</span>}>
        <StatGrid>
          <Stat label="Total assets" value={<Amount base={pool.total_assets} denom={denom} strong />} hint="Idle plus advanced plus clawback" />
          <Stat label="Idle" value={<Amount base={pool.idle} denom={denom} />} hint="Free to fill redemptions or to advance" />
          <Stat label="Advanced" value={<Amount base={pool.advanced} denom={denom} />} hint="Paid to services, not yet repaid" />
          <Stat label="Realised income" value={<Amount base={pool.income} denom={denom} />} hint="Discounts kept as settlements paid" />
          <Stat label="Realised losses" value={<Amount base={pool.losses} denom={denom} />} hint="Beyond holdback and Bond" />
          <Stat label="Share price" value={<span className="font-mono">{priceText(pool.share_price)}</span>} hint={`${groupDigits(pool.total_shares)} shares`} />
        </StatGrid>
        {queued ? (
          <Notice
            tone="pending"
            title="Redemptions are waiting"
            action={
              <ActionButton
                size="sm"
                variant="outline"
                onClick={props.onProcessQueue}
                disabledReason={BigInt(pool.idle) === 0n ? "No idle cash to fill them yet." : undefined}
              >
                Fill the queue
              </ActionButton>
            }
          >
            {groupDigits(pool.queued_shares)} {pool.queued_shares === "1" ? "share is" : "shares are"} queued. Every cash arrival fills them first, and no advance is made while any wait.
          </Notice>
        ) : null}
      </Panel>

      <Panel
        title="Realised share price"
        aside={change === null ? null : <span className="font-mono text-xs text-muted-foreground">{bpsText(change)} since the first point</span>}
      >
        <PriceHistoryChart points={history} />
      </Panel>

      <Panel title="Exposure by service">
        {services.length === 0 ? (
          <EmptyLine>Nothing is advanced right now.</EmptyLine>
        ) : (
          <ul className="flex flex-col divide-y divide-border/60">
            {services.map(({ exposure, freeBond }) => {
              const used = coverUsedBps({ exposure, freeBond });
              return (
                <li key={exposure.service_id} className="flex flex-col gap-2 py-3" data-testid="vault-service">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <a
                      href={`/services/${encodeURIComponent(exposure.service_id)}`}
                      className="font-mono text-sm text-accent underline-offset-2 hover:underline"
                    >
                      {exposure.service_id}
                    </a>
                    {used === null ? (
                      <StateBadge tone="muted">Bond not read</StateBadge>
                    ) : (
                      <StateBadge tone={used >= 9_000n ? "pending" : "settled"}>{bpsText(used)} of free Bond used</StateBadge>
                    )}
                  </div>
                  <dl className="grid grid-cols-2 gap-4 lg:grid-cols-4">
                    <Stat label="Advanced" value={<Amount base={exposure.advanced} denom={denom} />} />
                    <Stat label="Holdback owed" value={<Amount base={exposure.holdback} denom={denom} />} />
                    <Stat label="Bond it must keep" value={<Amount base={exposure.required_bond} denom={denom} />} />
                    <Stat label="Free Bond" value={freeBond === null ? "Not read" : <Amount base={freeBond} denom={denom} />} />
                  </dl>
                </li>
              );
            })}
          </ul>
        )}
        <p className="text-xs text-muted-foreground">
          A service's advanced cash plus what it owes back stays within {bpsText(config.params.bond_cover_bps)} of its free Bond, so its Bond covers a loss
          before lenders do. One person's advanced cash stays within {bpsText(config.params.did_cap_bps)} of the vault's assets.
        </p>
      </Panel>

      <Panel title="Lend">
        {!props.connected ? (
          <Notice tone="muted" title="Connect a wallet to lend">
            Anyone may deposit; no ME ID is needed to lend or to leave.
          </Notice>
        ) : (
          <>
            {lender === null ? null : (
              <StatGrid>
                <Stat
                  label="Your shares"
                  value={<span className="font-mono">{groupDigits(lender.shares)}</span>}
                  hint={
                    <>
                      Worth <Amount base={lender.value} denom={denom} /> now
                    </>
                  }
                />
                <Stat label="Queued" value={<span className="font-mono">{groupDigits(lender.queued)}</span>} hint="Filled as cash returns" />
                <Stat label="Ready to withdraw" value={<Amount base={lender.claimable} denom={denom} />} />
              </StatGrid>
            )}
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="flex flex-col gap-3">
                <Field
                  id="vault-deposit"
                  label={`Deposit (${asset.symbol})`}
                  hint={`Shares at the realised price, rounded down. The shares a deposit mints can be queued for redemption ${Math.round(
                    config.params.min_hold_secs / 60
                  )} minutes after it.`}
                >
                  <Input
                    id="vault-deposit"
                    variant="numeric"
                    inputMode="decimal"
                    value={props.depositAmount}
                    onChange={(e) => props.onDepositAmount(e.target.value)}
                    placeholder="Amount"
                  />
                </Field>
                <ActionButton
                  onClick={props.onDeposit}
                  disabledReason={depositBase === undefined || depositBase === 0n ? "Enter an amount above zero." : undefined}
                  testId="vault-deposit"
                >
                  Review and deposit
                </ActionButton>
              </div>
              <div className="flex flex-col gap-3">
                <Field id="vault-redeem" label="Redeem (shares)" hint="Joins the queue; filled at once from idle cash, the rest as settlements return cash.">
                  <Input
                    id="vault-redeem"
                    variant="numeric"
                    inputMode="numeric"
                    value={props.redeemShares}
                    onChange={(e) => props.onRedeemShares(e.target.value)}
                    placeholder="Shares"
                  />
                </Field>
                <ActionButton onClick={props.onRedeem} variant="customTallSecondary" disabledReason={redeemBlocked(lender, sharesWanted)} testId="vault-redeem">
                  Review and request
                </ActionButton>
              </div>
            </div>
            {lender !== null && BigInt(lender.claimable) > 0n ? (
              <ActionButton onClick={props.onWithdraw} variant="customTallAccent" testId="vault-withdraw">
                Withdraw <Amount base={lender.claimable} denom={denom} />
              </ActionButton>
            ) : null}
          </>
        )}
      </Panel>

      <Panel title="Losses and recoveries">
        {writeDowns.length === 0 ? (
          <EmptyLine>No loss has reached lenders. Losses so far were covered by holdback or the service's Bond, or there were none.</EmptyLine>
        ) : (
          <ul className="flex flex-col divide-y divide-border/60">
            {writeDowns.map((w) => {
              const mine = recoveries.find((r) => r.writeDown.id === w.id);
              return (
                <li key={w.id} className="flex flex-col gap-2 py-3 sm:flex-row sm:items-center sm:justify-between">
                  <div className="flex flex-col gap-0.5 text-sm">
                    <span>
                      Loss {w.id}: <Amount base={w.loss} denom={denom} /> on {w.service_id} (
                      {w.cause === "dispute" ? "a dispute the owner won" : "written down"}
                      ), {fmt(w.at)}
                    </span>
                    <span className="text-xs text-muted-foreground">
                      Recovered since: <Amount base={w.recovered} denom={denom} />, to the lenders who held shares then.
                    </span>
                  </div>
                  {mine === undefined ? null : (
                    <ActionButton size="sm" variant="outline" onClick={() => props.onClaim(w.id)} testId="vault-claim">
                      Claim <Amount base={mine.claimable} denom={denom} />
                    </ActionButton>
                  )}
                </li>
              );
            })}
          </ul>
        )}
      </Panel>

      <Panel title="Rules in force">
        <dl>
          <FactRow label="Paid to a service now">
            {bpsText(config.params.advance_bps)} of face, minus a {bpsText(config.params.discount_bps)} discount
          </FactRow>
          <FactRow label="Holdback">{bpsText(10_000 - config.params.advance_bps)} of face, paid to the service once the person pays</FactRow>
          <FactRow label="Discount to the treasury">{bpsText(config.params.treasury_share_bps)} of each realised discount</FactRow>
          <FactRow label="Write-down">{config.params.write_down_windows} settlement windows after the oldest unpaid financed delivery</FactRow>
          <FactRow label="Least hold before redeeming">{Math.round(config.params.min_hold_secs / 60)} minutes</FactRow>
          <FactRow label="Changes">
            Only curation, after the registry's timelock
            {config.pending_params === null || config.pending_params === undefined ? "" : `; new rules proposed for ${fmt(config.pending_params.eta)}`}
          </FactRow>
          <FactRow label="Contract">
            <Address address={props.vaultAddress} href={`${props.explorerUrl}/en-US/accountDetails/${props.vaultAddress}`} />
          </FactRow>
        </dl>
      </Panel>
    </section>
  );
}

export function VaultScreen() {
  const app = useApp();
  const query = useQuery();
  const vault = app.contracts["tab-vault"];
  const bond = app.contracts["tab-bond"];
  const me = app.wallet.address;
  const [depositAmount, setDepositAmount] = useState("");
  const [redeemShares, setRedeemShares] = useState("");
  const [snapshot, reload] = useRead(vault !== undefined, () => loadVault(query, { vault: vault ?? "", bond }, me), [vault, bond, me]);
  if (vault === undefined) {
    return (
      <section className="flex flex-col gap-6">
        <ScreenHeader eyebrow={`${app.networkName} - phase two`} title="Tab Vault" actions={<PhaseTwoBadge />} />
        <Notice tone="muted" title="Tab Vault runs on Testnet">
          Tab Vault is phase two and runs on ME Network Testnet only. Switch to Testnet to see the pool, its share price and its lending.
        </Notice>
      </section>
    );
  }
  const denom = snapshot.state === "ready" ? snapshot.value.config.denom : "umec";
  const sign = (msg: object, title: string, funds: { denom: string; amount: string }[] = []) =>
    void app
      .sign({
        type: "execute",
        kind: "tab-vault",
        contract: vault,
        msg,
        funds,
        title,
      })
      .then(reload);
  return (
    <VaultView
      vaultAddress={vault}
      networkName={app.networkName}
      explorerUrl={app.explorerUrl}
      snapshot={snapshot}
      connected={me !== undefined}
      depositAmount={depositAmount}
      redeemShares={redeemShares}
      onDepositAmount={setDepositAmount}
      onRedeemShares={setRedeemShares}
      onRetry={reload}
      onDeposit={() => {
        const base = parseDisplayAmount(depositAmount, assetUnitFor(denom).decimals);
        if (base === undefined || base === 0n) return;
        sign({ deposit: {} }, "Lend to Tab Vault", [{ denom, amount: base.toString() }]);
      }}
      onRedeem={() => {
        if (!/^\d{1,30}$/.test(redeemShares.trim())) return;
        sign({ request_redeem: { shares: redeemShares.trim() } }, "Request a redemption");
      }}
      onWithdraw={() => sign({ withdraw: { limit: null } }, "Withdraw from Tab Vault")}
      onClaim={(id) => sign({ claim_recovery: { write_down_id: id } }, "Claim a recovery")}
      onProcessQueue={() => sign({ process_queue: { limit: null } }, "Fill the redemption queue")}
    />
  );
}

/* ------------------------------------------------------------------ a service's financing panel */

export interface FinancingPanelProps {
  readonly serviceId: string;
  readonly denom: string;
  /** What the vault owes this service now (`pay_service` pays it), or `null` when unread. */
  readonly payable: string | null;
  readonly did: string;
  readonly onDid: (value: string) => void;
  readonly onRead: () => void;
  readonly view: Loadable<FinancingView>;
  readonly onAdvance: (throughSeq: number) => void;
  readonly onPayService: () => void;
}

/** For a curated service's owner or operator: sell a person's approved, unsettled deliveries to the vault for cash now. */
export function FinancingPanel(props: FinancingPanelProps) {
  const { view, denom } = props;
  return (
    <Panel title="Get paid now (Tab Vault)" aside={<PhaseTwoBadge />}>
      <p className="text-sm text-muted-foreground">
        Deliveries a person's agents signed for and nobody disputes can be sold to the vault: you are paid most of their face value now, and the rest (the
        holdback) when the person settles. If the person wins a dispute on one, the loss comes out of your holdback first, then your Bond.
      </p>
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end">
        <div className="flex-1">
          <Field id="finance-did" label="The person's ME ID (DID)">
            <Input
              id="finance-did"
              variant="mono"
              value={props.did}
              onChange={(e) => props.onDid(e.target.value)}
              inputMode="numeric"
              placeholder="Their ME ID number"
              autoComplete="off"
            />
          </Field>
        </div>
        <ActionButton
          size="sm"
          variant="outline"
          onClick={props.onRead}
          disabledReason={props.did.trim() === "" ? "Enter their ME ID number." : !/^\d+$/.test(props.did.trim()) ? "An ME ID is a number: digits only." : undefined}
          testId="finance-read"
        >
          Read the tab
        </ActionButton>
      </div>
      {view.state === "idle" ? null : view.state === "loading" ? (
        <Loading what="the tab" />
      ) : view.state === "error" ? (
        <ReadError what="the tab" message={view.message} onRetry={props.onRead} />
      ) : view.value.throughSeq === null ? (
        <EmptyLine>Nothing on this tab can be financed now: no open, undisputed delivery above what is settled or already financed.</EmptyLine>
      ) : (
        <div className="flex flex-col gap-3" data-testid="financing-offer">
          <dl>
            <FactRow label="Deliveries">
              {Math.max(view.value.tab.settled_seq, view.value.tab.financed_seq) + 1} to {view.value.throughSeq}
              {view.value.openCount < view.value.throughSeq - Math.max(view.value.tab.settled_seq, view.value.tab.financed_seq)
                ? `, ${view.value.openCount} open (disputed and prepaid ones are not financed)`
                : ""}
            </FactRow>
            <FactRow label="Face value">
              <Amount base={view.value.face} denom={denom} />
            </FactRow>
            <FactRow label="Paid to you now">
              <Amount base={view.value.paid} denom={denom} strong />
            </FactRow>
            <FactRow label="Holdback, when the person pays">
              <Amount base={view.value.holdback} denom={denom} />
            </FactRow>
            <FactRow label="Discount kept by lenders">
              <Amount base={view.value.discount} denom={denom} />
            </FactRow>
          </dl>
          <ActionButton onClick={() => props.onAdvance(view.value.throughSeq as number)} testId="finance-advance">
            Review and take the advance
          </ActionButton>
        </div>
      )}
      <div className="flex flex-col gap-2 border-t border-border/60 pt-3 sm:flex-row sm:items-center sm:justify-between">
        <p className="text-sm">
          Holdback owed to {props.serviceId} now: {props.payable === null ? "not read" : <Amount base={props.payable} denom={denom} strong />}
        </p>
        <ActionButton
          size="sm"
          variant="outline"
          onClick={props.onPayService}
          disabledReason={props.payable === null || BigInt(props.payable) === 0n ? "Nothing is owed right now." : undefined}
          testId="finance-pay"
        >
          Pay it out
        </ActionButton>
      </div>
    </Panel>
  );
}

/** The financing panel wired to the chain, for a service's detail screen. Renders nothing where there is no vault. */
export function ServiceFinancing({ serviceId, show }: { serviceId: string; show: boolean }) {
  const app = useApp();
  const query = useQuery();
  const vault = app.contracts["tab-vault"];
  const book = app.contracts["tab-book"];
  const [did, setDid] = useState("");
  const [asked, setAsked] = useState<string | undefined>(undefined);
  const enabled = show && vault !== undefined && book !== undefined && isServiceId(serviceId);
  const [config] = useRead(enabled, () => query<Vault.ConfigResponse>(vault ?? "", { config: {} }), [vault]);
  const [exposure, reloadExposure] = useRead(
    enabled,
    () =>
      query<Vault.ServiceExposureResponse>(vault ?? "", {
        service: { service_id: serviceId },
      }),
    [vault, serviceId]
  );
  const [view, reloadView] = useRead(
    enabled && asked !== undefined && config.state === "ready",
    async () => {
      if (config.state !== "ready" || asked === undefined)
        return {
          ok: false as const,
          error: {
            category: "VALIDATION" as const,
            code: "NOT_READY",
            message: "not ready",
            retryable: true,
          },
        };
      return loadFinancing(query, { book: book ?? "" }, config.value, asked, serviceId);
    },
    [asked, config.state, serviceId]
  );
  if (!enabled || vault === undefined) return null;
  const denom = config.state === "ready" ? config.value.denom : "umec";
  const after = () => {
    reloadView();
    reloadExposure();
  };
  return (
    <FinancingPanel
      serviceId={serviceId}
      denom={denom}
      payable={exposure.state === "ready" ? exposure.value.payable : null}
      did={did}
      onDid={setDid}
      onRead={() => (asked === did.trim() ? reloadView() : setAsked(did.trim()))}
      view={asked === undefined ? { state: "idle" } : view}
      onAdvance={(throughSeq) =>
        void app
          .sign({
            type: "execute",
            kind: "tab-vault",
            contract: vault,
            msg: {
              advance: {
                service_id: serviceId,
                did: asked ?? did.trim(),
                denom,
                through_seq: throughSeq,
              },
            },
            funds: [],
            title: "Take an advance from Tab Vault",
          })
          .then(after)
      }
      onPayService={() =>
        void app
          .sign({
            type: "execute",
            kind: "tab-vault",
            contract: vault,
            msg: { pay_service: { service_id: serviceId } },
            funds: [],
            title: "Pay out holdback",
          })
          .then(after)
      }
    />
  );
}
