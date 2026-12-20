"use client";

/**
 * A service owner's change panel: prices, where money goes, the windows and
 * the operator. Each is queued in public and applies only after the
 * registry's timelock; the sign sheet explains the exact `queue_change`.
 */

import { useMemo, useState } from "react";
import type { TabRegistryContractTypes as Registry } from "@tabai/chain";
import type { MeAsset } from "@tabai/shared";

import {
  checkCollectionsChange,
  checkOperatorChange,
  checkPriceChange,
  checkWindowsChange,
  priceRowsOf,
  type ChangeCheck,
  type PriceRow,
} from "../../../src/screens/service-changes";
import { durationWords } from "../../../src/screens/service-rules";
import { assetUnitFor } from "../../custom-ui/format";
import { Button } from "../../ui/button";
import { cn } from "../../ui/cn";
import { Input } from "../../ui/input";
import { ActionButton, Field, Panel } from "../kit";

type Tab = "prices" | "collections" | "windows" | "operator";

const TABS: readonly { id: Tab; label: string }[] = [
  { id: "prices", label: "Prices" },
  { id: "collections", label: "Where money goes" },
  { id: "windows", label: "Windows" },
  { id: "operator", label: "Operator" },
];

export interface ServiceChangesProps {
  readonly service: Registry.ServiceInfo;
  readonly prices: readonly Registry.Price[];
  readonly assets: readonly MeAsset[];
  readonly timelockSecs: number | undefined;
  readonly floors: { readonly settlement?: number | undefined; readonly dispute?: number | undefined };
  readonly maxSettlementSecs: number | undefined;
  readonly onQueue: (msg: NonNullable<ChangeCheck["msg"]>, title: string) => void;
  /** Start on a tab, for tests and screenshots. */
  readonly initialTab?: Tab;
}

const TITLES: Record<Tab, string> = {
  prices: "Queue new prices",
  collections: "Queue new collection addresses",
  windows: "Queue new windows",
  operator: "Queue a new operator",
};

const minutes = (seconds: number) => String(Math.round(seconds / 60));

export function ServiceChangesPanel(props: ServiceChangesProps) {
  const { service, assets } = props;
  const [tab, setTab] = useState<Tab>(props.initialTab ?? "prices");
  const [rows, setRows] = useState<PriceRow[]>(() => priceRowsOf(props.prices, assets));
  const [collections, setCollections] = useState<Record<string, string>>(() => Object.fromEntries(service.collections.map((c) => [c.denom, c.address])));
  const [settlement, setSettlement] = useState(minutes(service.settlement_window_secs));
  const [dispute, setDispute] = useState(minutes(service.dispute_window_secs));
  const [operator, setOperator] = useState(service.operator);
  const [shown, setShown] = useState(false);
  const accepted = service.collections.map((c) => c.denom);
  const check = useMemo((): ChangeCheck => {
    switch (tab) {
      case "prices":
        return checkPriceChange(service.service_id, props.prices, rows, assets, accepted);
      case "collections":
        return checkCollectionsChange(service.service_id, service.collections, collections, assets);
      case "windows":
        return checkWindowsChange(service.service_id, service, settlement, dispute, props.floors, props.maxSettlementSecs);
      case "operator":
        return checkOperatorChange(service.service_id, service.operator, operator);
    }
  }, [tab, rows, collections, settlement, dispute, operator, service, props.prices, props.floors, props.maxSettlementSecs, assets, accepted]);
  const err = (k: string) => (shown ? check.errors[k] : undefined);
  const nothing = Object.values(check.errors).find((message) => /Nothing changed|already the operator/.test(message));
  return (
    <Panel title="Change this service">
      <p className="text-sm text-muted-foreground">
        Changes wait in public for {props.timelockSecs === undefined ? "the registry's timelock" : durationWords(props.timelockSecs)} before anyone may
        apply them, and expire if nobody applies them within seven days after that. Deliveries already recorded keep the terms they were made under.
      </p>
      <div role="tablist" aria-label="What to change" className="flex flex-wrap gap-1">
        {TABS.map((t) => (
          <button
            key={t.id}
            type="button"
            role="tab"
            aria-selected={tab === t.id}
            onClick={() => {
              setTab(t.id);
              setShown(false);
            }}
            className={cn("rounded-md border px-3 py-1.5 text-sm", tab === t.id ? "border-accent text-foreground" : "border-border text-muted-foreground hover:text-foreground")}
          >
            {t.label}
          </button>
        ))}
      </div>
      {tab === "prices" ? (
        <div className="flex flex-col gap-3" role="tabpanel">
          <p className="text-xs text-muted-foreground">Every new, changed and removed price goes in one change. Leave a price empty to remove that tool.</p>
          {rows.map((row, index) => (
            <div key={index} className="grid gap-2 sm:grid-cols-[1fr_8rem_8rem_auto] sm:items-end">
              <Field id={`change-tool-${index}`} label="Tool" error={err(`row:${index}`)}>
                <Input id={`change-tool-${index}`} variant="mono" value={row.tool} onChange={(e) => setRows(rows.map((r, i) => (i === index ? { ...r, tool: e.target.value.toLowerCase() } : r)))} />
              </Field>
              <Field id={`change-price-${index}`} label="Price per call">
                <Input id={`change-price-${index}`} variant="numeric" inputMode="decimal" value={row.price} onChange={(e) => setRows(rows.map((r, i) => (i === index ? { ...r, price: e.target.value } : r)))} placeholder="removed" />
              </Field>
              <Field id={`change-denom-${index}`} label="Currency">
                <select id={`change-denom-${index}`} value={row.denom} onChange={(e) => setRows(rows.map((r, i) => (i === index ? { ...r, denom: e.target.value } : r)))} className="h-9 rounded-[2px] border border-border bg-background px-2 text-sm">
                  {accepted.map((denom) => (
                    <option key={denom} value={denom}>
                      {assetUnitFor(denom).symbol}
                    </option>
                  ))}
                </select>
              </Field>
              <Button variant="ghost" size="sm" onClick={() => setRows(rows.filter((_, i) => i !== index))} aria-label={`Remove ${row.tool || `row ${index + 1}`}`}>
                Remove
              </Button>
            </div>
          ))}
          <Button variant="outline" size="sm" className="w-fit" onClick={() => setRows([...rows, { tool: "", denom: accepted[0] ?? "umec", price: "" }])}>
            Add a tool
          </Button>
        </div>
      ) : tab === "collections" ? (
        <div className="flex flex-col gap-3" role="tabpanel">
          {err("collections") === undefined ? null : <p className="text-xs text-status-danger">{err("collections")}</p>}
          {assets.map((asset) => (
            <Field key={asset.denom} id={`change-collection-${asset.denom}`} label={`Where ${asset.symbol} payments go`} error={err(`collection:${asset.denom}`)} hint={`Leave empty to stop accepting ${asset.symbol}.`}>
              <Input id={`change-collection-${asset.denom}`} variant="mono" value={collections[asset.denom] ?? ""} onChange={(e) => setCollections({ ...collections, [asset.denom]: e.target.value })} placeholder="me1..." />
            </Field>
          ))}
        </div>
      ) : tab === "windows" ? (
        <div className="grid gap-4 sm:grid-cols-2" role="tabpanel">
          <Field id="change-settlement" label="Settlement window (minutes)" error={err("settlement")}>
            <Input id="change-settlement" variant="numeric" inputMode="numeric" value={settlement} onChange={(e) => setSettlement(e.target.value)} />
          </Field>
          <Field id="change-dispute" label="Dispute window (minutes)" error={err("dispute")}>
            <Input id="change-dispute" variant="numeric" inputMode="numeric" value={dispute} onChange={(e) => setDispute(e.target.value)} />
          </Field>
        </div>
      ) : (
        <div role="tabpanel">
          <Field id="change-operator" label="New operator address" error={err("operator")} hint="The key your gateway records deliveries with.">
            <Input id="change-operator" variant="mono" value={operator} onChange={(e) => setOperator(e.target.value)} />
          </Field>
        </div>
      )}
      <ActionButton
        onClick={() => {
          setShown(true);
          if (check.msg !== undefined) props.onQueue(check.msg, TITLES[tab]);
        }}
        disabledReason={nothing}
        testId="queue-change"
      >
        Review and queue
      </ActionButton>
    </Panel>
  );
}
