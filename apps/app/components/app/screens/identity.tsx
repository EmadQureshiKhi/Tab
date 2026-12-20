"use client";

/**
 * The identity card, read live from `Did` on chain, and registering as an
 * owner. A refused address is told exactly why and what still works.
 */

import { useState, type ReactNode } from "react";
import type { MeIdLookup } from "@tabai/chain";
import { isMeAddress } from "@tabai/shared";

import { identityCard, type IdentityCard } from "../../../src/identity";
import { Button } from "../../ui/button";
import { Input } from "../../ui/input";
import { cn } from "../../ui/cn";
import { useApp, type Loadable, type OwnerRecord } from "../app-state";
import { ActionButton, Address, FactRow, Field, Loading, NotDeployed, Notice, Panel, ReadError, ScreenHeader, StateBadge } from "../kit";
import { useNetworkChoice } from "../../shell/network-switch";
import { ExampleBanner, ExampleElsewhere, useExampleAccount } from "../example-owner";
import { exampleGate } from "../owner-gate";
import { DelegationPanel } from "./delegation";

export interface IdentityViewProps {
  readonly networkName: string;
  readonly address: string | undefined;
  readonly identity: Loadable<MeIdLookup>;
  readonly owner: Loadable<OwnerRecord>;
  readonly bookDeployed: boolean;
  readonly guardian: string;
  readonly onGuardian: (value: string) => void;
  readonly onRegister: () => void;
  readonly onRetry: () => void;
  /** A guardian freezing the person they guard: that person's ME ID. */
  readonly guardDid?: string;
  readonly onGuardDid?: (value: string) => void;
  readonly onGuardFreeze?: () => void;
  /** Shown under the owner record of a registered owner: delegated settlement. */
  readonly ownerExtras?: ReactNode;
  /**
   * ME Pass on Testnet: its ME ID read on Mainnet, where ME Pass signs. Set,
   * the screen shows that read and the way to Mainnet instead of the Testnet
   * card, and offers nothing ME Pass could not sign.
   */
  readonly mepassMainnet?: MePassMainnet | undefined;
  /** The example account, shown with no wallet connected: looked at, not acted for. */
  readonly example?: boolean | undefined;
}

export interface MePassMainnet {
  readonly identity: Loadable<MeIdLookup>;
  readonly mainnetLive: boolean;
  readonly switching: boolean;
  readonly onSwitch: () => void;
}

/** A guardian can freeze every agent of the person they guard, and nothing else. */
export function GuardianPanel({ did, onDid, onFreeze }: { did: string; onDid: (value: string) => void; onFreeze: () => void }) {
  const bad = did.trim() !== "" && !/^[0-9]{1,30}$/.test(did.trim());
  return (
    <Panel title="Guarding someone?">
      <p className="text-sm text-muted-foreground">
        If a person named this address their guardian, you can freeze every agent they run, for example when they have lost their key. Only they can
        unfreeze. Nothing else is open to a guardian, and no money moves.
      </p>
      <Field id="guard-did" label="Their ME ID" error={bad ? "An ME ID is a number." : undefined}>
        <Input id="guard-did" variant="numeric" inputMode="numeric" value={did} onChange={(e) => onDid(e.target.value)} placeholder="Their ME ID number" />
      </Field>
      <ActionButton variant="outline" onClick={onFreeze} disabledReason={did.trim() === "" ? "Type their ME ID first." : bad ? "An ME ID is a number." : undefined}>
        Freeze their agents
      </ActionButton>
    </Panel>
  );
}

const CARD_TONE: Record<IdentityCard["tone"], string> = {
  settled: "border-status-settled/60",
  pending: "border-status-pending/60",
  danger: "border-status-danger/70",
};

export function IdentityCardView({ card, address, source = "ME ID, read on chain", detail }: { card: IdentityCard; address: string; source?: string; detail?: string | undefined }) {
  return (
    <article className={cn("flex flex-col gap-4 rounded-lg border-2 bg-background p-5", CARD_TONE[card.tone])} data-testid="identity-card" aria-label="ME ID card">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="font-mono text-[11px] tracking-widest text-muted-foreground uppercase">{source}</p>
        <StateBadge tone={card.tone}>{card.kind === "credit" ? "Credit" : card.kind === "verified" ? "Prepaid only" : "Refused"}</StateBadge>
      </div>
      <p
        className={cn(
          "font-host text-lg font-semibold",
          card.tone === "danger" ? "text-status-danger" : card.tone === "pending" ? "text-status-pending" : "text-status-settled",
        )}
      >
        {card.headline}
      </p>
      <p className="text-sm text-foreground/90">{detail ?? card.detail}</p>
      <dl>
        <FactRow label="Address">
          <Address address={address} full />
        </FactRow>
        {card.did === undefined ? null : <FactRow label="ME ID">{card.did}</FactRow>}
        {card.kycLevel === undefined ? null : <FactRow label="KYC level">{card.kycLevel}</FactRow>}
        {card.region === undefined ? null : <FactRow label="Region">{card.region}</FactRow>}
        <FactRow label="Tab tier">{card.tier === 2 ? "2: credit" : card.tier === 1 ? "1: verified, prepaid and payouts" : "0: refused"}</FactRow>
      </dl>
    </article>
  );
}

/**
 * ME Pass on Testnet: ME Pass signs only on Mainnet, so the ME ID that counts
 * is the one read there. Shows it, says plainly why Testnet is out of reach
 * for ME Pass, and offers Mainnet and the wallet test.
 */
export function MePassMainnetPanel({ mainnet, address }: { mainnet: MePassMainnet; address: string }) {
  const { identity } = mainnet;
  const detail = mainnet.mainnetLive
    ? "Tab is live on Mainnet: switch to Mainnet to register and use Tab with ME Pass."
    : "This app runs on Testnet, which ME Pass cannot sign for; the wallet test works on Mainnet.";
  return (
    <Panel title="ME Pass signs on Mainnet" aside={<StateBadge tone="accent">ME Pass</StateBadge>}>
      <p className="text-sm text-muted-foreground" data-testid="mepass-mainnet-note">
        This page shows Tab on Testnet, but ME Pass signs only on ME Network Mainnet, so your ME ID is read there. Nothing on Testnet is offered
        to ME Pass, because it could not sign it.
      </p>
      {identity.state === "loading" || identity.state === "idle" ? (
        <Loading what="your ME ID on Mainnet" />
      ) : identity.state === "error" ? (
        <Notice tone="pending" title="Your ME ID on Mainnet could not be read just now">
          {identity.message} Nothing has been refused: try again in a moment.
        </Notice>
      ) : (
        <IdentityCardView card={identityCard(identity.value)} address={address} source="ME ID, read on Mainnet" detail={identity.value.found ? detail : undefined} />
      )}
      <div className="flex flex-col gap-3 sm:flex-row sm:items-start">
        <ActionButton onClick={mainnet.onSwitch} busy={mainnet.switching} busyLabel="Switching to Mainnet" testId="identity-switch-mainnet">
          Switch to Mainnet
        </ActionButton>
        <Button asChild variant="outline" size="lg" className="w-full sm:w-auto">
          <a href="/connect#test-wallet" className="no-underline">
            Test this wallet
          </a>
        </Button>
      </div>
    </Panel>
  );
}

export function IdentityView(props: IdentityViewProps) {
  const { identity, owner, address } = props;
  const guardianError = props.guardian.trim() !== "" && !isMeAddress(props.guardian.trim()) ? "That is not a valid me1 address." : undefined;
  return (
    <section className="flex flex-col gap-6">
      <ScreenHeader eyebrow={props.networkName} title={props.example === true ? "ME ID" : "Your ME ID"}>
        Tab reads your ME ID directly from ME Network, so credit, caps and delinquency follow you as a verified person rather than a key.
      </ScreenHeader>
      {address === undefined ? (
        <Notice
          tone="muted"
          title="No wallet connected"
          action={
            <Button asChild variant="customTallPrimary" size="sm">
              <a href="/connect" className="no-underline">
                Connect
              </a>
            </Button>
          }
        >
          Connect the wallet that holds your main ME Pass address to read your ME ID.
        </Notice>
      ) : props.mepassMainnet !== undefined ? (
        <>
          <MePassMainnetPanel mainnet={props.mepassMainnet} address={address} />
          {owner.state === "ready" && owner.value !== null ? (
            <Panel title="Registered owner on Testnet" aside={<StateBadge tone={owner.value.frozen ? "danger" : "settled"}>{owner.value.frozen ? "Frozen" : "Active"}</StateBadge>}>
              <p className="text-sm text-muted-foreground">This address is registered on Testnet too. You can look at it here; signing for it needs a browser wallet on Testnet.</p>
            </Panel>
          ) : null}
        </>
      ) : identity.state === "loading" || identity.state === "idle" ? (
        <Loading what="your ME ID" />
      ) : identity.state === "error" ? (
        <ReadError what="your ME ID" message={`${identity.message} Nothing has been refused: Tab only decides once it can read.`} onRetry={props.onRetry} />
      ) : (
        (() => {
          const card = identityCard(identity.value);
          return (
            <>
              <IdentityCardView card={card} address={address} />
              {!props.bookDeployed ? (
                <NotDeployed contract="the tab book" network={props.networkName} />
              ) : owner.state === "loading" || owner.state === "idle" ? (
                <Loading what="your owner record" />
              ) : owner.state === "error" ? (
                <ReadError what="your owner record" message={owner.message} onRetry={props.onRetry} />
              ) : owner.value !== null ? (
                <>
                <Panel title="Registered owner" aside={<StateBadge tone={owner.value.frozen ? "danger" : "settled"}>{owner.value.frozen ? "Frozen" : "Active"}</StateBadge>}>
                  <dl>
                    <FactRow label="Registered">{new Date(owner.value.registered_at * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC</FactRow>
                    <FactRow label="Guardian">{owner.value.guardian === null || owner.value.guardian === undefined ? "None" : <Address address={owner.value.guardian} />}</FactRow>
                  </dl>
                  <Button asChild variant="customTallPrimary" size="lg" className="w-full sm:w-auto">
                    <a href="/home" className="no-underline">
                      {props.example === true ? "See its credit and tabs" : "Go to your home"}
                    </a>
                  </Button>
                </Panel>
                {props.ownerExtras}
                </>
              ) : !card.canRegister ? null : (
                <Panel title="Register as an owner">
                  <p className="text-sm text-muted-foreground">
                    Registering records your ME ID as the owner of the agents you name. It moves no money. A guardian is optional: it can freeze
                    your agents if you lose your key, and nothing else.
                  </p>
                  <Field id="guardian" label="Guardian address (optional)" error={guardianError} hint="A second address you trust, such as another of your wallets.">
                    <Input
                      id="guardian"
                      variant="mono"
                      value={props.guardian}
                      onChange={(event) => props.onGuardian(event.target.value)}
                      placeholder="me1..."
                      aria-invalid={guardianError === undefined ? undefined : true}
                      autoComplete="off"
                      spellCheck={false}
                    />
                  </Field>
                  <ActionButton
                    onClick={props.onRegister}
                    testId="register-owner"
                    disabledReason={guardianError}
                  >
                    Register
                  </ActionButton>
                </Panel>
              )}
              {props.bookDeployed && props.onGuardFreeze !== undefined && props.onGuardDid !== undefined ? (
                <GuardianPanel did={props.guardDid ?? ""} onDid={props.onGuardDid} onFreeze={props.onGuardFreeze} />
              ) : null}
            </>
          );
        })()
      )}
    </section>
  );
}

export function IdentityScreen() {
  const app = useApp();
  const { pending: switching, choose } = useNetworkChoice(app.network);
  const connected = app.wallet.status === "connected" && app.wallet.address !== undefined;
  const bookDeployed = app.contracts["tab-book"] !== undefined;
  const account = useExampleAccount(!connected && app.walletSettled && bookDeployed);
  // As on the other screens: the example once it is read, "no wallet" when it cannot be.
  const gate = connected || !bookDeployed || account === undefined ? undefined : exampleGate(app, account, app.contracts["tab-book"] ?? "");
  const viaMePass = app.wallet.status === "connected" && app.wallet.signer?.kind === "mepass" && app.network === "testnet";
  const [guardian, setGuardian] = useState("");
  const [guardDid, setGuardDid] = useState("");
  const book = app.contracts["tab-book"];
  if (gate?.kind === "loading") {
    return (
      <section className="flex flex-col gap-6">
        <ScreenHeader eyebrow={app.networkName} title="ME ID" />
        <Loading what="a live example" />
      </section>
    );
  }
  if (gate?.kind === "ready" && account !== undefined) {
    return (
      <div className="flex flex-col gap-6">
        <ExampleBanner did={gate.did} />
        <IdentityView
          example
          networkName={app.networkName}
          address={account.address}
          identity={account.identity}
          owner={account.owner}
          bookDeployed
          guardian=""
          onGuardian={() => undefined}
          onRegister={() => undefined}
          onRetry={() => undefined}
        />
      </div>
    );
  }
  const view = (
    <IdentityView
      networkName={app.networkName}
      address={app.wallet.status === "connected" ? app.wallet.address : undefined}
      identity={app.identity}
      owner={app.owner}
      bookDeployed={book !== undefined}
      mepassMainnet={viaMePass ? { identity: app.signerIdentity, mainnetLive: app.mainnetLive, switching, onSwitch: () => choose("mainnet") } : undefined}
      guardian={guardian}
      onGuardian={setGuardian}
      onRetry={app.refreshIdentity}
      guardDid={guardDid}
      ownerExtras={app.wallet.status === "connected" && app.wallet.address !== undefined ? <DelegationPanel owner={app.wallet.address} /> : null}
      onGuardDid={setGuardDid}
      onGuardFreeze={() => {
        if (book === undefined || !/^[0-9]{1,30}$/.test(guardDid.trim())) return;
        void app.sign({ type: "execute", kind: "tab-book", contract: book, msg: { freeze: { did: guardDid.trim() } }, funds: [], title: "Freeze as a guardian" });
      }}
      onRegister={() => {
        if (book === undefined) return;
        const g = guardian.trim();
        void app.sign({ type: "execute", kind: "tab-book", contract: book, msg: { register_owner: g === "" ? {} : { guardian: g } }, funds: [], title: "Register as an owner" });
      }}
    />
  );
  if (connected) return view;
  return (
    <div className="flex flex-col gap-6">
      {view}
      <ExampleElsewhere />
    </div>
  );
}
