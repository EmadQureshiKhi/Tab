"use client";

/**
 * Who pays an agent's network fees. An agent sends its own transactions, so it
 * needs a little MEC, or an owner who pays its fees from their own balance
 * within a limit. The owner starts and ends that here: right after approving
 * an agent, and later on the agent's page. An allowance outlives the agent
 * being stopped, so the page says so while one is left.
 */

import { MEC, type Result } from "@tabai/shared";
import type { TabBookContractTypes as Book } from "@tabai/chain";

import { feeAllowance, type FeeAllowanceInfo } from "../../../src/chain/reads";
import type { SignRequest } from "../../../src/sheet/model";
import type { Query } from "../../../src/screens/owner";
import { CopyButton } from "../../custom-ui/copy-button";
import { chainNowSeconds, useApp } from "../app-state";
import { ActionButton, Address, Amount, Loading, Panel, ReadError, utcText } from "../kit";
import { useRead } from "../use-read";

/** The most an owner's allowance pays in all: hundreds of contract calls at the network's lowest gas price. */
export const FEE_LIMIT = 5_000_000n;
const YEAR_SECS = 365 * 24 * 3600;

export type Allowance = FeeAllowanceInfo | null | "unread";

/** What the owner signs to pay an agent's fees: until the agent itself ends, and for a year at most. */
export const payFeesRequest = (agent: string, name: string, until: number, now: number): SignRequest => ({
  type: "fee_grant",
  grantee: agent,
  granteeLabel: name === "" ? "this agent" : name,
  terms: { spendLimit: FEE_LIMIT, denom: MEC.denom, expiration: new Date(Math.min(until, now + YEAR_SECS) * 1000) },
  title: "Pay the agent's network fees",
});

export const stopFeesRequest = (agent: string, name: string): SignRequest => ({
  type: "fee_revoke",
  grantee: agent,
  granteeLabel: name === "" ? "this agent" : name,
  title: "Stop paying the agent's network fees",
});

export function AgentFeesPanel(props: {
  readonly agent: string;
  /** The owner's address, which the agent is told so it can name who pays. */
  readonly owner: string;
  readonly allowance: Allowance;
  /** When the agent itself ends. */
  readonly until: number;
  /** Revoked, or past its date. */
  readonly over: boolean;
  /** The connected wallet can sign an allowance. */
  readonly canSign: boolean;
  /** The agent's page shows the address itself. */
  readonly showAddress?: boolean;
  readonly onPay: () => void;
  readonly onStop: () => void;
  readonly onRetry: () => void;
}) {
  const { allowance, over, canSign } = props;
  if (allowance === "unread") return <ReadError what="who pays its network fees" message="ME Network did not answer." onRetry={props.onRetry} />;
  if (over && allowance === null) return null;
  return (
    <Panel title="Network fees">
      <div className="flex flex-col gap-3 text-sm" data-testid="agent-fees">
        {allowance === null ? (
          <>
            <p className="text-muted-foreground">
              The agent pays the small network fee of each transaction it sends, such as authorising a service, so it needs a little MEC.{" "}
              {canSign ? (
                <>
                  Send it some, or pay its fees from your own balance: at most <Amount base={FEE_LIMIT} denom={MEC.denom} /> in all, and for its fees only.
                </>
              ) : (
                "Send it some. With Keplr you can pay its fees from your own balance instead."
              )}
            </p>
            {props.showAddress === true ? (
              <p className="flex items-start gap-1.5">
                <Address address={props.agent} full label="The agent's address" />
                <CopyButton text={props.agent} label="agent's address" />
              </p>
            ) : null}
            {canSign ? (
              <ActionButton variant="outline" onClick={props.onPay} testId="agent-fees-pay">
                Pay its fees
              </ActionButton>
            ) : null}
          </>
        ) : (
          <>
            <p className={over ? "text-status-pending" : "text-muted-foreground"}>
              {over ? "This agent is stopped, and its key can still spend what is left of your fee allowance on contract calls: " : "You pay its network fees: "}
              {allowance.spendLimit === null ? "no limit" : <Amount base={allowance.spendLimit.amount} denom={allowance.spendLimit.denom} />}
              {allowance.spendLimit === null ? "" : " left"}
              {allowance.expiration === null ? "" : `, until ${utcText(Math.floor(Date.parse(allowance.expiration) / 1000))}`}.
            </p>
            {over ? null : (
              <div className="flex flex-col gap-1">
                <p className="text-muted-foreground">Tell the agent who pays, in its settings:</p>
                <p className="flex items-start gap-1.5">
                  <code className="font-mono text-sm break-all">TAB_AGENT_FEE_GRANTER={props.owner}</code>
                  <CopyButton text={`TAB_AGENT_FEE_GRANTER=${props.owner}`} label="setting" />
                </p>
              </div>
            )}
            {canSign ? (
              <ActionButton variant="outline" onClick={props.onStop} testId="agent-fees-stop">
                Stop paying its fees
              </ActionButton>
            ) : (
              <p className="text-xs text-muted-foreground">Connect Keplr with this address to stop paying them.</p>
            )}
          </>
        )}
      </div>
    </Panel>
  );
}

interface Fees {
  readonly agent: Book.AgentInfo;
  readonly allowance: Allowance;
}

/** The same panel for an agent that was just approved, with its own reads. */
export function AgentFees({ agent, book, owner, query }: { readonly agent: string; readonly book: string; readonly owner: string; readonly query: Query }) {
  const app = useApp();
  const now = chainNowSeconds(app.heartbeat) ?? Math.floor(Date.now() / 1000);
  const [fees, reload] = useRead(
    true,
    async (): Promise<Result<Fees>> => {
      const [info, allowance] = await Promise.all([query<Book.AgentResponse>(book, { agent: { agent } }), feeAllowance(app.config, owner, agent)]);
      if (!info.ok) return info;
      return { ok: true, value: { agent: info.value.agent, allowance: allowance.ok ? allowance.value : "unread" } };
    },
    [agent, book, owner],
  );
  if (fees.state === "idle" || fees.state === "loading") return <Loading what="its network fees" />;
  if (fees.state === "error") return <ReadError what="its network fees" message={fees.message} onRetry={reload} />;
  const { label, expiry, revoked } = fees.value.agent;
  return (
    <AgentFeesPanel
      agent={agent}
      owner={owner}
      allowance={fees.value.allowance}
      until={expiry}
      over={revoked || expiry <= now}
      canSign={app.wallet.signer?.supports.feeGranter === true}
      showAddress
      onPay={() => void app.sign(payFeesRequest(agent, label, expiry, now)).then(reload)}
      onStop={() => void app.sign(stopFeesRequest(agent, label)).then(reload)}
      onRetry={reload}
    />
  );
}
