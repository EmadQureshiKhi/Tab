"use client";

/**
 * `/mepass`: the ME Pass check. Everything Tab needs to learn from one run
 * inside the ME Pass app, on one page:
 *
 * 1. What the page finds: the five bridge channels, the WebView, the safe
 *    areas, the theme and the address the page was opened with (secrets masked).
 * 2. The address ME Pass shares (`getUserInfo`; only the address is read), and
 *    that address's ME ID and key type on both networks.
 * 3. One zero-funds contract call through `sendAuthSign`: the probe's `whoami`.
 *    ME Pass signs and does not send, so Tab checks the signed call against
 *    the one it asked for, sends it once on Mainnet (the network ME Pass signs
 *    for) and follows the hash until it lands. An answer that carries a hash
 *    instead (ME Pass sent it itself) is looked up on both networks.
 * 4. The log of every bridge call, word for word with secrets masked, to copy
 *    and send.
 *
 * It never uses the app's sign sheet: the sheet explains a call for the
 * network chosen on the masthead, and this page must not assume one.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isMeAddress } from "@tabai/shared";

import { browserEndpoints, networkOf } from "../../../src/config/endpoints";
import type { NetworkKey } from "../../../src/config/contracts";
import { readConfig } from "../../../src/chain/reads";
import { identityCard } from "../../../src/identity";
import { readMeId } from "@tabai/chain";
import { checkSignedExecute, type SignedTxReading } from "@tabai/chain";
import { addressFromUserInfo, maskBridgeText, MEPASS_NETWORK, readSignAnswer, sharedBridge, type BridgeTraceEntry, type SignAnswer } from "../../../src/signer/mepass";
import { logText, type LogLine } from "../../../src/signer/mepass-log";
import { broadcastOnce, broadcastWords, type BroadcastResult } from "../../../src/signer/mepass-broadcast";
import { appLog, environmentFacts, note, txFacts, type EnvironmentFacts, type TxFacts } from "../../../src/signer/mepass-host";
import { notify } from "../../../src/toast/store";
import { cn } from "../../ui/cn";
import { useApp } from "../app-state";
import { ActionButton, FactRow, Notice, Panel, ScreenHeader, StateBadge } from "../kit";

/* ------------------------------------------------------------------ view model */

export interface UserInfoState {
  readonly status: "idle" | "asking" | "done" | "failed";
  readonly address?: string | undefined;
  /** Every `me1` address in the answer, in case ME Pass shares more than one. */
  readonly addresses?: readonly string[];
  /** Field names in the answer; personal and secret values are never kept. */
  readonly fields?: readonly string[];
  /** Values of the fields that are neither personal nor secret (platform, language, network). */
  readonly safeValues?: readonly (readonly [string, string])[];
  readonly seconds?: string;
  readonly error?: string;
}

export interface AddressFacts {
  readonly meId: string;
  readonly keyType: string;
}

export interface SignState {
  readonly status: "idle" | "waiting" | "answered" | "failed";
  readonly network?: NetworkKey;
  /** The exact string posted to the bridge, masked. */
  readonly request?: string;
  readonly answerRaw?: string;
  readonly reading?: SignAnswer;
  readonly error?: string;
  readonly seconds?: string;
  /** When ME Pass answered with a signed transaction: Tab's check of it against the call it asked for. */
  readonly check?: { readonly ok: true; readonly reading: SignedTxReading } | { readonly ok: false; readonly problems: string };
  /** What the node said when Tab sent the checked transaction. */
  readonly broadcast?: BroadcastResult | "sending";
}

export type LookupState =
  | { readonly status: "idle" }
  | { readonly status: "searching"; readonly checks: number }
  | { readonly status: "found"; readonly facts: TxFacts }
  | { readonly status: "not_found"; readonly checks: number }
  | { readonly status: "unreadable"; readonly message: string };

export interface MePassViewProps {
  readonly facts: EnvironmentFacts | undefined;
  readonly appNetworkName: string;
  readonly probes: Readonly<Partial<Record<NetworkKey, string>>>;
  readonly explorers: Readonly<Record<NetworkKey, string>>;
  readonly timeoutS: number;
  readonly user: UserInfoState;
  readonly addressFacts: Readonly<Partial<Record<NetworkKey, AddressFacts>>>;
  readonly target: NetworkKey;
  readonly feePayerSelf: boolean;
  readonly sign: SignState;
  readonly lookups: Readonly<Record<NetworkKey, LookupState>>;
  readonly hash: string | undefined;
  /** The networks the hash is looked for on: Mainnet only for a transaction Tab sent, both for a hash ME Pass gave. */
  readonly lookOn: readonly NetworkKey[];
  readonly logLines: readonly LogLine[];
  readonly logHeader: readonly string[];
  readonly copyStatus: string | undefined;
  readonly onRefresh: () => void;
  readonly onAskUser: () => void;
  readonly onTarget: (network: NetworkKey) => void;
  readonly onFeePayerSelf: (on: boolean) => void;
  readonly onSign: () => void;
  readonly onCopy: () => void;
  readonly onClear: () => void;
}

const NETWORK_WORDS: Readonly<Record<NetworkKey, string>> = { mainnet: "Mainnet", testnet: "Testnet" };

/* ------------------------------------------------------------------ the view */

export function MePassView(props: MePassViewProps) {
  const { facts, user, sign, lookups, target } = props;
  const channel = facts?.channels.find((c) => c.present);
  const inHost = channel !== undefined;
  const probe = props.probes[target];
  const signDisabled =
    !inHost
      ? "Open this page inside ME Pass to send it."
      : probe === undefined
        ? `The probe is not deployed on ${NETWORK_WORDS[target]}.`
        : undefined;
  return (
    <section className="flex flex-col gap-6" data-testid="mepass-check">
      <ScreenHeader eyebrow="ME Pass" title="ME Pass check">
        One run of this page inside the ME Pass app tells Tab how ME Pass answers. Nothing here moves money: the test call sends zero funds and costs only
        its network fee. Tab reads only the address ME Pass shares, never your name, token or other details.
      </ScreenHeader>

      <Panel title="1. What this page found" aside={<StateBadge tone={inHost ? "settled" : "muted"}>{inHost ? "Inside ME Pass" : "Not inside ME Pass"}</StateBadge>}>
        {facts === undefined ? (
          <p className="text-sm text-muted-foreground">Looking…</p>
        ) : (
          <dl data-testid="mepass-env">
            <FactRow label="Bridge channel">
              <span className="font-mono">{channel?.name ?? "none found"}</span>
            </FactRow>
            <FactRow label="All channels">
              <span className="font-mono text-xs">{facts.channels.map((c) => `${c.name.replace("window.", "")}: ${c.present ? "found" : "no"}`).join("; ")}</span>
            </FactRow>
            <FactRow label="Answers read through">{facts.meConnectInstalled ? "window.MeConnect (installed by Tab)" : "window.MeConnect not installed yet"}</FactRow>
            <FactRow label="Network ME Pass reports">Not reported by the bridge; step 3 finds where the call lands.</FactRow>
            <FactRow label="This app's network">{props.appNetworkName}</FactRow>
            <FactRow label="Viewport">
              {facts.viewport}, pixel ratio {facts.pixelRatio}
            </FactRow>
            <FactRow label="Safe areas">{facts.safeArea}</FactRow>
            <FactRow label="Room kept at the top">{facts.mastheadTop}</FactRow>
            <FactRow label="Colour scheme">
              phone asks for {facts.colorScheme}; page shows {facts.themeInUse}; your saved choice: {facts.savedTheme}
            </FactRow>
            <FactRow label="ME Pass found">{facts.hostFoundBy === "not before the first paint" ? "after the first paint" : `before the first paint, by ${facts.hostFoundBy}`}</FactRow>
            <FactRow label="Opened at">
              <span className="font-mono text-xs break-all">
                {facts.path} ? {facts.query}
              </span>
            </FactRow>
            <FactRow label="Storage and cookies">
              {facts.storage ? "storage works" : "storage blocked"}; {facts.cookies ? "cookies on" : "cookies off"}
            </FactRow>
            <FactRow label="User agent">
              <span className="font-mono text-xs break-all">{facts.userAgent}</span>
            </FactRow>
          </dl>
        )}
        <ActionButton variant="outline" size="default" onClick={props.onRefresh} testId="mepass-refresh">
          Look again
        </ActionButton>
      </Panel>

      <Panel title="2. Your address in ME Pass">
        <p className="text-sm text-muted-foreground">
          Asks ME Pass for the address it shows (<code className="font-mono">getUserInfo</code>). Tab keeps only the address; the other fields are listed by
          name and never kept.
        </p>
        {user.status === "done" && user.address !== undefined ? (
          <dl data-testid="mepass-user">
            <FactRow label="Address">
              <span className="font-mono break-all" data-testid="mepass-address">
                {user.address}
              </span>
            </FactRow>
            {user.addresses !== undefined && user.addresses.length > 1 ? <FactRow label="Other addresses in the answer">{user.addresses.filter((a) => a !== user.address).join(", ")}</FactRow> : null}
            <FactRow label="Answered in">{user.seconds} s</FactRow>
            <FactRow label="Fields in the answer">
              <span className="font-mono text-xs">{(user.fields ?? []).join(", ") || "(none)"}</span>
            </FactRow>
            {(user.safeValues ?? []).map(([key, value]) => (
              <FactRow key={key} label={key}>
                <span className="font-mono text-xs">{value}</span>
              </FactRow>
            ))}
            {(["mainnet", "testnet"] as const).map((network) => {
              const known = props.addressFacts[network];
              return (
                <FactRow key={network} label={`On ${NETWORK_WORDS[network]}`}>
                  {known === undefined ? "reading…" : `${known.meId} Key type: ${known.keyType}.`}
                </FactRow>
              );
            })}
          </dl>
        ) : null}
        {user.status === "failed" ? (
          <Notice tone="danger" title="ME Pass did not share the address">
            {user.error}
          </Notice>
        ) : null}
        <ActionButton
          variant="customTallSecondary"
          onClick={props.onAskUser}
          busy={user.status === "asking"}
          busyLabel="Waiting for ME Pass"
          disabledReason={inHost ? undefined : "Open this page inside ME Pass to ask."}
          testId="mepass-ask-user"
        >
          Ask ME Pass for the address
        </ActionButton>
      </Panel>

      <Panel title="3. Sign one test call">
        <p className="text-sm text-muted-foreground">
          Sends one <code className="font-mono">sendAuthSign</code> asking the probe contract to read your ME ID (<code className="font-mono">{"{\"whoami\":{}}"}</code>)
          with zero funds. ME Pass shows its own confirm screen; approve or decline there. ME Pass only signs and sends nothing itself: Tab checks that the signed call is
          exactly this one, sends it once on {NETWORK_WORDS[MEPASS_NETWORK]} and follows it until it lands. One tap is one request, and Tab never retries a
          signature by itself.
        </p>
        <fieldset className="flex flex-col gap-2">
          <legend className="mb-1 text-sm text-muted-foreground">Which probe</legend>
          {(["mainnet", "testnet"] as const).map((network) => {
            const address = props.probes[network];
            const usable = address !== undefined && network === MEPASS_NETWORK;
            return (
              <label
                key={network}
                className={cn(
                  "flex min-h-11 cursor-pointer items-start gap-3 rounded-md border border-border px-3 py-2.5 text-sm has-[:checked]:border-accent",
                  !usable && "cursor-not-allowed opacity-70",
                )}
              >
                <input
                  type="radio"
                  name="mepass-target"
                  value={network}
                  checked={target === network}
                  disabled={!usable}
                  onChange={() => props.onTarget(network)}
                  className="mt-1 accent-[var(--tab-accent)]"
                  data-testid={`mepass-target-${network}`}
                />
                <span className="flex min-w-0 flex-col gap-0.5">
                  <span className="font-semibold text-foreground">{NETWORK_WORDS[network]} probe</span>
                  {address === undefined ? (
                    <span className="text-muted-foreground" data-testid={`mepass-probe-missing-${network}`}>
                      Probe not deployed.
                    </span>
                  ) : (
                    <span className="font-mono text-xs break-all text-muted-foreground">{address}</span>
                  )}
                  {network !== MEPASS_NETWORK && address !== undefined ? (
                    <span className="text-xs text-muted-foreground" data-testid={`mepass-probe-elsewhere-${network}`}>
                      ME Pass signs for {NETWORK_WORDS[MEPASS_NETWORK]} only, so a call to this probe cannot land through ME Pass.
                    </span>
                  ) : null}
                </span>
              </label>
            );
          })}
        </fieldset>
        <label className="flex min-h-11 cursor-pointer items-start gap-3 text-sm">
          <input type="checkbox" checked={props.feePayerSelf} onChange={(event) => props.onFeePayerSelf(event.target.checked)} className="mt-1 accent-[var(--tab-accent)]" data-testid="mepass-feepayer" />
          <span>
            Also send <code className="font-mono">feePayer</code> set to your own address (optional, harmless: shows where ME Pass puts it).
          </span>
        </label>
        <ActionButton
          variant="customTallPrimary"
          onClick={props.onSign}
          busy={sign.status === "waiting"}
          busyLabel={`Waiting for ME Pass (up to ${props.timeoutS} s)`}
          disabledReason={signDisabled}
          testId="mepass-sign"
        >
          {sign.status === "idle" ? "Send one test call" : "Send another (a new transaction)"}
        </ActionButton>
        {sign.request === undefined ? null : (
          <div className="flex flex-col gap-1">
            <p className="text-xs text-muted-foreground">Exact request sent</p>
            <pre className="max-w-full overflow-x-auto rounded-md border border-border bg-background p-2 font-mono text-xs break-all whitespace-pre-wrap" data-testid="mepass-request">
              {sign.request}
            </pre>
          </div>
        )}
        <SignResult sign={sign} />
        <CheckResult sign={sign} />
        {sign.broadcast === undefined ? null : (
          <div className="flex flex-col gap-1 rounded-md border border-border p-3 text-sm break-words" data-testid="mepass-broadcast">
            <p className="font-semibold text-foreground">Tab sent it to {NETWORK_WORDS[MEPASS_NETWORK]}, once</p>
            {sign.broadcast === "sending" ? (
              <p className="text-muted-foreground">Sending…</p>
            ) : (
              <p>
                {sign.broadcast.accepted ? "Accepted by the node" : sign.broadcast.unanswered === true ? "The node did not answer; following the hash" : "Refused by the node; nothing was sent and no fee was spent"}
                {sign.broadcast.code === undefined ? "" : ` (code ${sign.broadcast.code})`}
                {sign.broadcast.log === "" ? "" : <span className="font-mono text-xs"> {sign.broadcast.log}</span>}
              </p>
            )}
          </div>
        )}
        {props.hash === undefined ? null : <Landed hash={props.hash} lookups={lookups} explorers={props.explorers} />}
        {props.hash === undefined ? null : (
          <div className="flex flex-col gap-3" data-testid="mepass-lookups">
            <p className="text-sm">
              Looking for <span className="font-mono break-all">{props.hash}</span>
              {props.lookOn.length === 1 ? ` on ${NETWORK_WORDS[props.lookOn[0] ?? MEPASS_NETWORK]}.` : " on both networks."}
            </p>
            {props.lookOn.map((network) => (
              <LookupBox key={network} network={network} state={lookups[network]} explorer={props.explorers[network]} hash={props.hash ?? ""} />
            ))}
          </div>
        )}
      </Panel>

      <Panel title="4. Log" aside={<span className="text-xs text-muted-foreground">{props.logLines.length} lines</span>}>
        <p className="text-sm text-muted-foreground">Every call and every answer, word for word, with tokens masked and personal fields left out. Copy it and send it to the team.</p>
        <textarea
          readOnly
          value={logText(props.logLines, props.logHeader)}
          rows={12}
          className="w-full rounded-md border border-border bg-background p-2 font-mono text-[11px] leading-snug text-foreground"
          aria-label="ME Pass log"
          data-testid="mepass-log"
          id="mepass-log"
        />
        <div className="flex flex-col gap-2 sm:flex-row">
          <ActionButton variant="customTallSecondary" onClick={props.onCopy} testId="mepass-copy">
            Copy log
          </ActionButton>
          <ActionButton variant="outline" onClick={props.onClear} testId="mepass-clear">
            Clear log
          </ActionButton>
        </div>
        {props.copyStatus === undefined ? null : (
          <p className="text-sm text-foreground" role="status" data-testid="mepass-copy-status">
            {props.copyStatus}
          </p>
        )}
      </Panel>
    </section>
  );
}

function SignResult({ sign }: { sign: SignState }) {
  if (sign.status === "failed") {
    return (
      <Notice tone="danger" title="No usable answer from ME Pass">
        <span data-testid="mepass-sign-error">{sign.error}</span>
      </Notice>
    );
  }
  if (sign.status !== "answered" || sign.reading === undefined) return null;
  const reading = sign.reading;
  return (
    <div className="flex flex-col gap-3" data-testid="mepass-answer">
      {reading.outcome === "signed" ? (
        <Notice tone="settled" title={`ME Pass signed in ${sign.seconds ?? "?"} s and sent nothing`}>
          txnData was {reading.txnData.words}. Tab checks it, then sends it.
        </Notice>
      ) : reading.outcome === "sent" ? (
        <Notice tone="settled" title={`ME Pass signed and answered in ${sign.seconds ?? "?"} s`}>
          txnData was {reading.txnData.words}.
        </Notice>
      ) : reading.outcome === "refused" ? (
        <Notice tone="danger" title={`ME Pass did not sign: ${reading.reason}`}>
          {reading.code === undefined ? "No code was given." : `Code ${reading.code}.`} Nothing was sent.
        </Notice>
      ) : (
        <Notice tone="pending" title="ME Pass answered, but Tab cannot read a transaction hash from it">
          txnData was {reading.txnData.words}. Check your activity in ME Pass before sending again.
        </Notice>
      )}
      <div className="flex flex-col gap-1">
        <p className="text-xs text-muted-foreground">Raw answer</p>
        <pre className="max-w-full overflow-x-auto rounded-md border border-border bg-background p-2 font-mono text-xs break-all whitespace-pre-wrap" data-testid="mepass-raw-answer">
          {sign.answerRaw}
        </pre>
      </div>
    </div>
  );
}

/** Tab's check of a signed transaction against the call it asked ME Pass to sign. */
function CheckResult({ sign }: { sign: SignState }) {
  const check = sign.check;
  if (check === undefined) return null;
  if (!check.ok) {
    return (
      <Notice tone="danger" title="Not sent: ME Pass signed something other than the call Tab asked for">
        <span data-testid="mepass-check-result">{check.problems}.</span> Nothing was sent and nothing changed on chain.
      </Notice>
    );
  }
  const { reading } = check;
  const call = reading.messages[0];
  const fee = reading.fee.amount.map((coin) => `${coin.amount} ${coin.denom}`).join(", ") || "none";
  return (
    <div className="flex flex-col gap-1 rounded-md border border-border p-3 text-sm break-words" data-testid="mepass-check-result">
      <p className="font-semibold text-foreground">Tab checked it: exactly the call it asked for</p>
      <dl>
        <FactRow label="Call">
          <span className="font-mono text-xs break-all">{call === undefined ? "" : `${JSON.stringify(call.msg)} on ${call.contract}`}</span>
        </FactRow>
        <FactRow label="From">
          <span className="font-mono text-xs break-all">{call?.sender}</span>
        </FactRow>
        <FactRow label="Signing key">
          <span className="font-mono text-xs break-all">
            {reading.signer?.typeUrl}, sequence {reading.signer?.sequence}
          </span>
        </FactRow>
        <FactRow label="Fee ME Pass chose">
          {fee}, gas {reading.fee.gasLimit}
          {reading.fee.granter === "" ? ", no fee granter" : `, fee granter ${reading.fee.granter}`}
        </FactRow>
        <FactRow label="Transaction hash">
          <span className="font-mono text-xs break-all">{reading.hash}</span>
        </FactRow>
      </dl>
    </div>
  );
}

/** The plain outcome once the transaction is found on chain. */
function Landed({ hash, lookups, explorers }: { hash: string; lookups: Readonly<Record<NetworkKey, LookupState>>; explorers: Readonly<Record<NetworkKey, string>> }) {
  const network = (["mainnet", "testnet"] as const).find((key) => lookups[key].status === "found");
  if (network === undefined) return null;
  const state = lookups[network];
  if (state.status !== "found") return null;
  const ok = state.facts.code === 0;
  return (
    <Notice tone={ok ? "settled" : "danger"} title={ok ? `Landed on ${NETWORK_WORDS[network]}` : `Landed on ${NETWORK_WORDS[network]}, but failed (code ${state.facts.code ?? "?"})`}>
      <span className="block" data-testid="mepass-landed">
        <a className="font-mono text-xs break-all text-accent underline underline-offset-2" href={`${explorers[network]}/en-US/transactions/${hash}`} target="_blank" rel="noreferrer">
          {hash}
        </a>
        {state.facts.height === undefined ? null : <span className="block text-xs">Block {state.facts.height}</span>}
      </span>
    </Notice>
  );
}

function LookupBox({ network, state, explorer, hash }: { network: NetworkKey; state: LookupState; explorer: string; hash: string }) {
  const name = NETWORK_WORDS[network];
  return (
    <div className="rounded-md border border-border p-3" data-testid={`mepass-lookup-${network}`}>
      <p className="flex items-center gap-2 text-sm font-semibold text-foreground">
        {name}
        <StateBadge tone={state.status === "found" ? (state.facts.code === 0 ? "settled" : "danger") : state.status === "searching" ? "pending" : "muted"}>
          {state.status === "found"
            ? state.facts.code === 0
              ? "Landed, code 0"
              : `Landed, failed (code ${state.facts.code ?? "?"})`
            : state.status === "searching"
              ? `Searching (${state.checks})`
              : state.status === "not_found"
                ? "Not found"
                : state.status === "unreadable"
                  ? "Cannot read"
                  : "Not looked"}
        </StateBadge>
      </p>
      {state.status === "found" ? (
        <dl className="mt-2">
          <FactRow label="Height">{state.facts.height}</FactRow>
          <FactRow label="Gas">{state.facts.gas}</FactRow>
          <FactRow label="Fee">{state.facts.fee}</FactRow>
          <FactRow label="fee.payer">
            <span className="font-mono text-xs break-all">{state.facts.feePayer}</span>
          </FactRow>
          <FactRow label="fee.granter">
            <span className="font-mono text-xs break-all">{state.facts.feeGranter}</span>
          </FactRow>
          <FactRow label="Signer key type">
            <span className="font-mono text-xs break-all">{state.facts.signerKeyType}</span>
          </FactRow>
          <FactRow label="Message">
            <span className="font-mono text-xs break-all">{state.facts.messageType}</span>
          </FactRow>
          {state.facts.code === 0 ? null : (
            <FactRow label="Why it failed">
              <span className="font-mono text-xs break-all">{state.facts.rawLog}</span>
            </FactRow>
          )}
          {state.facts.contractEvents.length === 0 ? null : (
            <FactRow label="Probe events">
              <span className="font-mono text-xs break-all">{state.facts.contractEvents.join("; ")}</span>
            </FactRow>
          )}
        </dl>
      ) : state.status === "unreadable" ? (
        <p className="mt-1 text-sm text-muted-foreground">{state.message}</p>
      ) : state.status === "not_found" ? (
        <p className="mt-1 text-sm text-muted-foreground">Not on {name} after {state.checks} looks.</p>
      ) : null}
      <a className="mt-2 inline-block font-mono text-xs break-all text-accent underline underline-offset-2" href={`${explorer}/en-US/transactions/${hash}`} target="_blank" rel="noreferrer">
        Open in the {name} explorer
      </a>
    </div>
  );
}

/* ------------------------------------------------------------------ the container */

/** Fields of `getUserInfo` whose values are neither personal nor secret, shown as they come. */
const SAFE_USER_FIELDS = new Set(["result", "code", "message", "way", "langH5", "chainId", "chain_id", "network", "env", "appVersion", "version"]);

/** What the page keeps from a `getUserInfo` answer: the address, field names and the harmless values. */
export function readUserInfo(answer: Record<string, unknown>): Pick<UserInfoState, "address" | "addresses" | "fields" | "safeValues"> {
  const addresses: string[] = [];
  const add = (value: unknown) => {
    if (typeof value === "string" && isMeAddress(value.trim()) && !addresses.includes(value.trim())) addresses.push(value.trim());
  };
  add(answer["address"]);
  for (const value of Object.values(answer)) {
    if (Array.isArray(value)) value.forEach(add);
    else add(value);
  }
  const fields = Object.keys(answer).filter((key) => key !== "data").sort();
  const safeValues = fields.filter((key) => SAFE_USER_FIELDS.has(key)).map((key) => [key, maskBridgeText(answer[key])] as const);
  const primary = typeof answer["address"] === "string" && isMeAddress(answer["address"].trim()) ? answer["address"].trim() : addresses[0];
  return { address: primary, addresses, fields, safeValues };
}

const LOOKUP_EVERY_MS = 3_000;
const LOOKUP_TRIES = 40;

export function MePassScreen({ probes, timeoutS }: { probes: Readonly<Partial<Record<NetworkKey, string>>>; timeoutS: number }) {
  const app = useApp();
  const [facts, setFacts] = useState<EnvironmentFacts | undefined>(undefined);
  const [user, setUser] = useState<UserInfoState>({ status: "idle" });
  const [addressFacts, setAddressFacts] = useState<Partial<Record<NetworkKey, AddressFacts>>>({});
  const [target, setTarget] = useState<NetworkKey>(MEPASS_NETWORK);
  const [feePayerSelf, setFeePayerSelf] = useState(false);
  const [sign, setSign] = useState<SignState>({ status: "idle" });
  const [hash, setHash] = useState<string | undefined>(undefined);
  const [lookOn, setLookOn] = useState<readonly NetworkKey[]>(["mainnet", "testnet"]);
  const [lookups, setLookups] = useState<Record<NetworkKey, LookupState>>({ mainnet: { status: "idle" }, testnet: { status: "idle" } });
  const [logLines, setLogLines] = useState<readonly LogLine[]>([]);
  const [copyStatus, setCopyStatus] = useState<string | undefined>(undefined);
  const stopped = useRef(false);

  const origin = typeof window === "undefined" ? "http://localhost:44000" : window.location.origin;
  const configs = useMemo(
    () => ({ mainnet: readConfig(browserEndpoints("mainnet", origin)), testnet: readConfig(browserEndpoints("testnet", origin)) }),
    [origin],
  );
  const rests = useMemo(() => ({ mainnet: browserEndpoints("mainnet", origin).restUrl, testnet: browserEndpoints("testnet", origin).restUrl }), [origin]);
  const explorers = useMemo(() => ({ mainnet: networkOf("mainnet").explorerUrl, testnet: networkOf("testnet").explorerUrl }), []);

  const look = useCallback(() => {
    // The shared bridge installs window.MeConnect, so it is made before the facts are read.
    sharedBridge(window);
    const found = environmentFacts(window);
    setFacts(found);
    return found;
  }, []);

  useEffect(() => {
    stopped.current = false;
    const log = appLog();
    setLogLines(log.lines);
    const unsubscribe = log.subscribe(setLogLines);
    const first = look();
    note("page", `ME Pass check opened; channel ${first.channels.find((c) => c.present)?.name ?? "none"}; viewport ${first.viewport}; safe areas ${first.safeArea}; theme ${first.themeInUse} (phone ${first.colorScheme}; ME Pass found by ${first.hostFoundBy}; saved choice ${first.savedTheme}); query ${first.query}; user agent ${first.userAgent}`);
    const onReady = () => look();
    window.addEventListener("flutterInAppWebViewPlatformReady", onReady);
    const later = window.setTimeout(look, 1_500);
    return () => {
      stopped.current = true;
      unsubscribe();
      window.removeEventListener("flutterInAppWebViewPlatformReady", onReady);
      window.clearTimeout(later);
    };
  }, [look]);

  const readAddressFacts = useCallback(
    (address: string) => {
      for (const network of ["mainnet", "testnet"] as const) {
        void (async () => {
          const lookup = await readMeId(configs[network], address);
          const meId = lookup.ok ? `${identityCard(lookup.value).headline}` : `ME ID read failed: ${lookup.error.message}.`;
          let keyType = "unknown";
          try {
            const response = await fetch(`${rests[network]}/cosmos/auth/v1beta1/accounts/${address}`, { cache: "no-store" });
            const body = (await response.json()) as { account?: { pub_key?: { "@type"?: string } | null; base_account?: { pub_key?: { "@type"?: string } | null } } };
            const key = body.account?.pub_key ?? body.account?.base_account?.pub_key;
            keyType = response.status === 200 ? (key?.["@type"] ?? "none yet (the account has never signed)") : `no account (HTTP ${response.status})`;
          } catch (error) {
            keyType = `read failed (${error instanceof Error ? error.message : String(error)})`;
          }
          if (stopped.current) return;
          setAddressFacts((previous) => ({ ...previous, [network]: { meId, keyType } }));
          note("lookup", `${NETWORK_WORDS[network]}: ${meId} Key type: ${keyType}.`);
        })();
      }
    },
    [configs, rests],
  );

  const askUser = useCallback(() => {
    const bridge = sharedBridge(window);
    if (bridge === undefined) return;
    setUser({ status: "asking" });
    setAddressFacts({});
    const started = Date.now();
    bridge.call("getUserInfo", {}, { timeoutMs: Math.min(timeoutS, 30) * 1000 }).then(
      (answer) => {
        const read = readUserInfo(answer);
        const seconds = ((Date.now() - started) / 1000).toFixed(1);
        if (read.address === undefined) {
          setUser({ status: "failed", error: `The answer held no me1 address. Fields: ${(read.fields ?? []).join(", ") || "(none)"}.` });
          return;
        }
        setUser({ status: "done", ...read, seconds });
        readAddressFacts(read.address);
      },
      (error: unknown) => setUser({ status: "failed", error: error instanceof Error ? error.message : String(error) }),
    );
  }, [readAddressFacts, timeoutS]);

  const lookUp = useCallback(
    (txHash: string, networks: readonly NetworkKey[]) => {
      setLookOn(networks);
      for (const network of networks) {
        void (async () => {
          for (let checks = 1; checks <= LOOKUP_TRIES; checks += 1) {
            if (stopped.current) return;
            setLookups((previous) => ({ ...previous, [network]: { status: "searching", checks } }));
            try {
              const response = await fetch(`${rests[network]}/cosmos/tx/v1beta1/txs/${txHash}`, { cache: "no-store" });
              if (response.status === 200) {
                const facts = txFacts(await response.json());
                if (facts === undefined) {
                  setLookups((previous) => ({ ...previous, [network]: { status: "unreadable", message: "The node answered with an unknown shape." } }));
                  note("lookup", `${NETWORK_WORDS[network]}: ${txHash} answered with an unknown shape`);
                  return;
                }
                setLookups((previous) => ({ ...previous, [network]: { status: "found", facts } }));
                note("lookup", `${NETWORK_WORDS[network]}: ${txHash} landed at height ${facts.height ?? "?"}, code ${facts.code ?? "?"}, gas ${facts.gas}, fee ${facts.fee}, fee.payer ${facts.feePayer}, fee.granter ${facts.feeGranter}, signer key ${facts.signerKeyType}, message ${facts.messageType}${facts.code === 0 ? "" : `, log ${facts.rawLog}`}${facts.contractEvents.length === 0 ? "" : `, events ${facts.contractEvents.join("; ")}`}`);
                return;
              }
            } catch {
              // A failed lookup is not a missing transaction; look again.
            }
            await new Promise((done) => setTimeout(done, LOOKUP_EVERY_MS));
          }
          if (stopped.current) return;
          setLookups((previous) => ({ ...previous, [network]: { status: "not_found", checks: LOOKUP_TRIES } }));
          note("lookup", `${NETWORK_WORDS[network]}: ${txHash} not found after ${LOOKUP_TRIES} looks`);
        })();
      }
    },
    [rests],
  );

  const sendSign = useCallback(() => {
    const bridge = sharedBridge(window);
    const contract = probes[target];
    if (bridge === undefined || contract === undefined) return;
    let request: string | undefined;
    const stop = bridge.observe((entry: BridgeTraceEntry) => {
      if (entry.kind === "sent" && entry.method === "sendAuthSign" && request === undefined) {
        request = entry.raw;
        setSign((previous) => ({ ...previous, request: entry.raw ?? "" }));
      }
    });
    setSign({ status: "waiting", network: target });
    setHash(undefined);
    setLookups({ mainnet: { status: "idle" }, testnet: { status: "idle" } });
    const msg = { whoami: {} };
    const fail = (error: unknown) => {
      stop();
      const message = error instanceof Error ? `${error.message}${"hint" in error ? ` ${String((error as { hint: unknown }).hint)}` : ""}` : String(error);
      setSign({ status: "failed", network: target, ...(request === undefined ? {} : { request }), error: message });
    };
    void (async () => {
      // The signed call must come from the address ME Pass shares, so it is read first when the page has not asked yet.
      let sender = user.address ?? (app.wallet.signer?.kind === "mepass" ? app.wallet.address : undefined);
      if (sender === undefined) {
        try {
          sender = addressFromUserInfo(await bridge.call("getUserInfo", {}, { timeoutMs: Math.min(timeoutS, 30) * 1000 }));
        } catch (error) {
          fail(error);
          return;
        }
      }
      const params: Record<string, unknown> = { type: "MsgExecuteContract", contract, msg, funds: [] };
      if (feePayerSelf) params["feePayer"] = sender;
      note("page", `sending sendAuthSign to the ${NETWORK_WORDS[target]} probe ${contract} from ${sender}${params["feePayer"] === undefined ? "" : " with feePayer set to that address"}`);
      const started = Date.now();
      let answer: Record<string, unknown>;
      try {
        answer = await bridge.call("sendAuthSign", params, { timeoutMs: timeoutS * 1000 });
      } catch (error) {
        fail(error);
        return;
      }
      stop();
      const reading = readSignAnswer(answer);
      const seconds = ((Date.now() - started) / 1000).toFixed(1);
      setSign({ status: "answered", network: target, ...(request === undefined ? {} : { request }), answerRaw: maskBridgeText(answer), reading, seconds });
      note(
        "page",
        `Tab reads the answer as: ${
          reading.outcome === "signed"
            ? `signed and not sent, hash ${reading.txHash} (txnData was ${reading.txnData.words})`
            : reading.outcome === "sent"
              ? `sent by ME Pass, hash ${reading.txHash} (txnData was ${reading.txnData.words})`
              : reading.outcome === "refused"
                ? `refused: ${reading.reason}${reading.code === undefined ? "" : ` (code ${reading.code})`}; nothing was sent`
                : `unknown (txnData was ${reading.txnData.words}); Tab sent nothing`
        }`,
      );
      if (reading.outcome === "sent") {
        setHash(reading.txHash);
        lookUp(reading.txHash, ["mainnet", "testnet"]);
        return;
      }
      if (reading.outcome !== "signed") return;
      // Signed and not sent: check it is exactly the call asked for, then send it once where ME Pass signed it.
      const checked = checkSignedExecute(reading.parts, { sender, contract, msg, funds: [] });
      if (!checked.ok) {
        const problems = String(checked.error.details?.["problems"] ?? checked.error.message);
        setSign((previous) => ({ ...previous, check: { ok: false, problems } }));
        note("page", `Tab did not send it: ${problems}`);
        return;
      }
      setSign((previous) => ({ ...previous, check: { ok: true, reading: checked.value }, broadcast: "sending" }));
      const sendTo = { network: MEPASS_NETWORK, rpcUrl: browserEndpoints(MEPASS_NETWORK, origin).rpcUrl };
      const once = broadcastOnce(checked.value.hash, checked.value.txBytes, sendTo, (url, init) => fetch(url, init));
      const result = await once.result;
      if (stopped.current) return;
      setSign((previous) => ({ ...previous, broadcast: result }));
      note("page", `Tab ${once.repeat ? "had already sent" : "sent"} ${checked.value.hash} once: ${broadcastWords([result])}`);
      if (result.accepted || result.unanswered === true) {
        setHash(checked.value.hash);
        lookUp(checked.value.hash, [MEPASS_NETWORK]);
      }
    })();
  }, [probes, target, feePayerSelf, user.address, app.wallet.signer, app.wallet.address, timeoutS, lookUp, origin]);

  const header = useMemo(
    () => [
      "Tab ME Pass check",
      `page ${facts?.path ?? "?"}; app network ${app.networkName}; probes mainnet ${probes.mainnet ?? "not deployed"}, testnet ${probes.testnet ?? "not deployed"}; timeout ${timeoutS} s`,
      `channel ${facts?.channels.find((c) => c.present)?.name ?? "none"}; user agent ${facts?.userAgent ?? "?"}`,
    ],
    [facts, app.networkName, probes, timeoutS],
  );

  const copy = useCallback(async () => {
    const text = logText(appLog().lines, header);
    try {
      await navigator.clipboard.writeText(text);
      setCopyStatus("Copied. Paste it into a message to the team.");
      notify({ tone: "success", title: "Log copied", body: "Paste it into a message to the team." });
      return;
    } catch {
      // Clipboard access is often off inside an app's WebView; select the text instead.
    }
    const area = document.getElementById("mepass-log") as HTMLTextAreaElement | null;
    if (area !== null) {
      area.focus();
      area.select();
      area.setSelectionRange(0, area.value.length);
      let copied = false;
      try {
        copied = document.execCommand("copy");
      } catch {
        copied = false;
      }
      setCopyStatus(copied ? "Copied. Paste it into a message to the team." : "The log is selected: use your phone's Copy, then paste it into a message to the team.");
      notify(
        copied
          ? { tone: "success", title: "Log copied", body: "Paste it into a message to the team." }
          : { tone: "info", title: "The log is selected", body: "Use your phone's Copy, then paste it into a message to the team." },
      );
      return;
    }
    setCopyStatus("Copying is blocked here: press and hold the log to select it, then copy.");
    notify({ tone: "warning", title: "Copying is blocked here", body: "Press and hold the log to select it, then copy." });
  }, [header]);

  return (
    <>
      <MePassView
        facts={facts}
        appNetworkName={app.networkName}
        probes={probes}
        explorers={explorers}
        timeoutS={timeoutS}
        user={user}
        addressFacts={addressFacts}
        target={target}
        feePayerSelf={feePayerSelf}
        sign={sign}
        lookups={lookups}
        hash={hash}
        lookOn={lookOn}
        logLines={logLines}
        logHeader={header}
        copyStatus={copyStatus}
        onRefresh={() => {
          const found = look();
          note("page", `looked again: channel ${found.channels.find((c) => c.present)?.name ?? "none"}; viewport ${found.viewport}; safe areas ${found.safeArea}`);
        }}
        onAskUser={askUser}
        onTarget={setTarget}
        onFeePayerSelf={setFeePayerSelf}
        onSign={sendSign}
        onCopy={() => void copy()}
        onClear={() => {
          appLog().clear();
          setCopyStatus(undefined);
        }}
      />
      <p className="mt-6 text-sm">
        <a href="/connect" className="inline-flex min-h-11 items-center text-accent underline underline-offset-2">
          Back to Connect
        </a>
      </p>
    </>
  );
}
