"use client";

/**
 * The app's client state: the network and its contracts, the connected
 * wallet, the person's ME ID and owner record, the chain's heartbeat, and the
 * one sign sheet every screen asks for a signature through.
 *
 * The server resolves the network and the contract addresses and hands them
 * in; nothing about them is decided in the browser. Reads run in effects only,
 * so a server render never waits on the chain.
 */

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { readMeId, restGet, type MeChainConfig, type MeIdLookup, type TabBookContractTypes } from "@tabai/chain";
import type { ExplainHost } from "@trytabai/explain";
import { isMeAddress, ok } from "@tabai/shared";

import type { ContractAddresses } from "../../src/config/contract-kinds";
import type { NetworkKey } from "../../src/config/contracts";
import { browserEndpoints, networkOf, type BrowserEndpoints } from "../../src/config/endpoints";
import { exampleOwner } from "../../src/config/example-owner";
import { chainReaderFor, delegationReaderFor, isNotFoundError, latestBlock, meIdReaderFor, paymentHistoryReaderFor, readConfig, smartQuery, type LatestBlock } from "../../src/chain/reads";
import { buildSheet, type SheetHost, type SheetModel, type SignRequest } from "../../src/sheet/model";
import { pastNow, readerAsOf } from "../../src/sheet/past";
import { requestSummary } from "../../src/sheet/summary";
import { detectSigners, type DetectedSigner } from "../../src/signer/detect";
import { HOST_ATTRIBUTE } from "../../src/signer/mepass-host";
import type { AddressStyle } from "../../src/signer/keplr";
import { isSignerError, SignerError, type TabSigner } from "../../src/signer/types";
import { trackTx, type TxStatus } from "../../src/tx/tracker";
import { IndexerClient, readWithFallback, sourceWords, type IndexerHealth, type ReadSource } from "../../src/indexer/client";
import { fetchTree, treeSource } from "../../src/rounds/tree";
import { NO_VERSIONS, readTabVersions, tabFeatures, type TabFeatures, type TabVersions } from "../../src/chain/versions";
import { networkCookieAssignment } from "../../src/dashboard/network";
import { forgetShown, notify, notifySparingly } from "../../src/toast/store";
import { SignSheet } from "./sign-sheet";
import { signerErrorToast, txToast } from "../../src/toast/words";

/* ------------------------------------------------------------------ types */

export type Loadable<T> =
  | { readonly state: "idle" }
  | { readonly state: "loading" }
  | { readonly state: "ready"; readonly value: T }
  | { readonly state: "error"; readonly message: string };

export interface WalletState {
  readonly status: "disconnected" | "connecting" | "connected" | "error";
  /** While connecting: the wallet being connected, so only its button shows it. */
  readonly connecting?: DetectedSigner["kind"];
  readonly signer?: TabSigner;
  readonly address?: string;
  readonly error?: SignerError;
  /** Keplr: the style asked for and the style the wallet actually uses. */
  readonly styles?: { readonly requested: AddressStyle; readonly actual: AddressStyle };
}

export type OwnerRecord = TabBookContractTypes.Owner | null;

export interface Heartbeat {
  readonly latest: LatestBlock | undefined;
  /** When a new height was last seen, by this browser's clock. */
  readonly lastNewBlockAt: number | undefined;
  readonly paused: boolean;
  readonly error: string | undefined;
}

export interface SignOutcome {
  readonly status: TxStatus | undefined;
  readonly error: SignerError | undefined;
}

export interface AppState {
  readonly network: NetworkKey;
  readonly networkName: string;
  readonly chainId: string;
  readonly explorerUrl: string;
  readonly contracts: ContractAddresses;
  readonly aiConfigured: boolean;
  /** Whether this deployment names an indexer for this network. */
  readonly indexerConfigured: boolean;
  readonly endpoints: BrowserEndpoints;
  readonly config: MeChainConfig;
  readonly detected: readonly DetectedSigner[];
  readonly wallet: WalletState;
  /**
   * Whether it is known that no wallet is about to connect on its own, so a
   * screen may show the example account. False while a stored wallet or ME Pass
   * is still being reconnected after a page load.
   */
  readonly walletSettled: boolean;
  readonly identity: Loadable<MeIdLookup>;
  /**
   * The ME ID read on Mainnet for a ME Pass wallet while the page shows
   * Testnet: ME Pass signs only on Mainnet, so that is where its ME ID is.
   * Idle otherwise.
   */
  readonly signerIdentity: Loadable<MeIdLookup>;
  /** Whether Tab's contracts are live on Mainnet. */
  readonly mainnetLive: boolean;
  /** Whether the page runs inside ME Pass (its bridge was found) while it shows Testnet, where ME Pass cannot sign. */
  readonly mepassOnTestnet: boolean;
  readonly owner: Loadable<OwnerRecord>;
  readonly heartbeat: Heartbeat;
  /** The indexer's health; `unset` when the deployment has none. */
  readonly indexerHealth: IndexerHealth;
  /** The indexer behind this app's own route, for the reads that need it. */
  readonly indexer: IndexerClient;
  /** The version each Tab contract on this network reports, read once per page from its cw2 record. */
  readonly versions: Loadable<TabVersions>;
  /** What those versions do; every entry is false until they are read, or where one cannot be. */
  readonly features: TabFeatures;
  connect(kind: DetectedSigner["kind"], options?: { style?: AddressStyle; address?: string }): Promise<void>;
  disconnect(): void;
  refreshIdentity(): void;
  /**
   * Opens the sign sheet for `request`; resolves when the person closes it.
   * With no wallet on Testnet it is a preview: the sheet explains what the
   * example account would sign, and offers no signature.
   */
  sign(request: SignRequest): Promise<SignOutcome>;
  explainHost(): SheetHost;
}

const Context = createContext<AppState | undefined>(undefined);

export function useApp(): AppState {
  const value = useContext(Context);
  if (value === undefined) throw new Error("useApp must be used inside AppProvider");
  return value;
}

/** The latest known block time in seconds, when it is fresh enough to check deadlines against. */
export function chainNowSeconds(heartbeat: Heartbeat): number | undefined {
  if (heartbeat.latest === undefined) return undefined;
  return Math.floor(heartbeat.latest.timeMs / 1000);
}

/* ------------------------------------------------------------------ provider */

const WALLET_KEY = "tab-wallet";
export const PAUSE_AFTER_MS = 120_000;
/** How long a stored wallet, or ME Pass, gets to reconnect before a page counts as having none. */
const RECONNECT_GRACE_MS = 4_000;
const HEARTBEAT_EVERY_MS = 15_000;
/** How many times the contracts' versions are read before the page settles for what it has. */
const VERSION_ATTEMPTS = 4;

interface Stored {
  readonly kind: DetectedSigner["kind"];
  readonly style?: AddressStyle;
  /** The extension's address, so a later page load need not open its window again. */
  readonly address?: string;
}

function readStored(): Stored | undefined {
  try {
    const raw = localStorage.getItem(WALLET_KEY);
    if (raw === null) return undefined;
    const parsed = JSON.parse(raw) as Stored;
    return ["mepass", "mewallet", "keplr"].includes(parsed.kind) ? parsed : undefined;
  } catch {
    return undefined;
  }
}

/** Whether the person disconnected on purpose, so nothing connects on its own. */
function turnedOff(): boolean {
  try {
    const raw = localStorage.getItem(WALLET_KEY);
    return raw !== null && (JSON.parse(raw) as { kind?: unknown }).kind === "off";
  } catch {
    return false;
  }
}

interface OpenSheet {
  readonly request: SignRequest;
  /** No wallet was connected: explained as the example account, never signable. */
  readonly preview: boolean;
  readonly model: SheetModel | undefined;
  readonly buildError: string | undefined;
  readonly phase: "explaining" | "ready" | "signing" | "tracking" | "done";
  readonly status: TxStatus | undefined;
  readonly error: SignerError | undefined;
  /** The checked AI-written paragraph, once it arrives; never when any check fails. */
  readonly aiSummary?: string | undefined;
  readonly resolve: (outcome: SignOutcome) => void;
}

export function AppProvider({
  children,
  network,
  networkName,
  chainId,
  explorerUrl,
  contracts,
  aiConfigured,
  indexerConfigured,
  mainnetLive = false,
}: {
  children: ReactNode;
  network: NetworkKey;
  networkName: string;
  chainId: string;
  explorerUrl: string;
  contracts: ContractAddresses;
  aiConfigured: boolean;
  indexerConfigured: boolean;
  mainnetLive?: boolean;
}) {
  // The page's own origin from the first render in a browser, so the first mainnet read already goes through this app's proxy.
  const [origin, setOrigin] = useState(() => (typeof window === "undefined" ? "http://localhost:44000" : window.location.origin));
  const [mounted, setMounted] = useState(false);
  const endpoints = useMemo(() => browserEndpoints(network, origin), [network, origin]);
  const config = useMemo(() => readConfig(endpoints), [endpoints]);
  const [detected, setDetected] = useState<readonly DetectedSigner[]>([]);
  const [wallet, setWallet] = useState<WalletState>({ status: "disconnected" });
  const [walletSettled, setWalletSettled] = useState(false);
  const [identity, setIdentity] = useState<Loadable<MeIdLookup>>({ state: "idle" });
  const [signerIdentity, setSignerIdentity] = useState<Loadable<MeIdLookup>>({ state: "idle" });
  const [owner, setOwner] = useState<Loadable<OwnerRecord>>({ state: "idle" });
  const [identityNonce, setIdentityNonce] = useState(0);
  const [heartbeat, setHeartbeat] = useState<Heartbeat>({ latest: undefined, lastNewBlockAt: undefined, paused: false, error: undefined });
  const [sheet, setSheet] = useState<OpenSheet | undefined>(undefined);
  const heartbeatRef = useRef(heartbeat);
  heartbeatRef.current = heartbeat;
  const indexer = useMemo(
    () => new IndexerClient(`/api/indexer/${network}`, (url) => fetch(url, { cache: "no-store", headers: { accept: "application/json" } })),
    [network],
  );
  const [indexerHealth, setIndexerHealth] = useState<IndexerHealth>(indexerConfigured ? { state: "checking" } : { state: "unset" });
  const indexerHealthRef = useRef(indexerHealth);
  indexerHealthRef.current = indexerHealth;
  /* ---- the contracts' versions: what the app may offer here, never decided by the network's name */
  const [versions, setVersions] = useState<Loadable<TabVersions>>({ state: "loading" });
  const contractsKey = JSON.stringify(contracts);
  useEffect(() => {
    let stopped = false;
    let timer: number | undefined;
    setVersions({ state: "loading" });
    // A version the node did not answer for is read again a few times, so one failed read does not hold the page on "unknown".
    const read = (attempt: number) => {
      void readTabVersions(config, JSON.parse(contractsKey) as ContractAddresses).then((value) => {
        if (stopped) return;
        // What an earlier read learnt stays known when a later one fails.
        setVersions((previous) => {
          if (previous.state !== "ready") return { state: "ready", value };
          const known = previous.value;
          return { state: "ready", value: { book: value.book ?? known.book, bond: value.bond ?? known.bond, registry: value.registry ?? known.registry, rounds: value.rounds ?? known.rounds, ...(value.unread === undefined ? {} : { unread: value.unread }) } };
        });
        if (value.unread !== undefined && attempt < VERSION_ATTEMPTS) timer = window.setTimeout(() => read(attempt + 1), HEARTBEAT_EVERY_MS);
      });
    };
    read(1);
    return () => {
      stopped = true;
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [config, contractsKey]);
  const features = useMemo(() => tabFeatures(versions.state === "ready" ? versions.value : NO_VERSIONS), [versions]);
  // Where the last "first payment" answer came from, for the sign sheet to say.
  const historySourceRef = useRef<ReadSource | undefined>(undefined);

  useEffect(() => {
    setOrigin(window.location.origin);
    setMounted(true);
    const run = () => setDetected(detectSigners(window));
    run();
    const late = window.setTimeout(run, 1500);
    window.addEventListener("flutterInAppWebViewPlatformReady", run);
    window.addEventListener("keplr_keystorechange", run);
    return () => {
      window.clearTimeout(late);
      window.removeEventListener("flutterInAppWebViewPlatformReady", run);
      window.removeEventListener("keplr_keystorechange", run);
    };
  }, []);

  /* ---- whether a wallet is still expected: the one used last time, or ME Pass inside its app */
  useEffect(() => {
    const expected = !turnedOff() && (readStored() !== undefined || document.documentElement.getAttribute(HOST_ATTRIBUTE) === "mepass");
    if (!expected) {
      setWalletSettled(true);
      return;
    }
    const timer = window.setTimeout(() => setWalletSettled(true), RECONNECT_GRACE_MS);
    return () => window.clearTimeout(timer);
  }, []);

  /* ---- heartbeat: "ME Network paused" when no new block arrives for two minutes */
  // Whether the last read of the node answered, so a toast says so once per outage and once when it is back.
  const nodeAnswered = useRef<boolean | undefined>(undefined);
  const indexerWasHealthy = useRef<boolean | undefined>(undefined);
  useEffect(() => {
    let stopped = false;
    // `retried`: the person pressed Retry, so the answer is said whatever was said before.
    const beat = async (retried = false) => {
      const block = await latestBlock(config);
      if (stopped) return;
      if (!block.ok && (nodeAnswered.current !== false || retried)) {
        (retried ? notify : notifySparingly)({
          key: "node",
          tone: "error",
          title: "ME Network's node is not answering",
          body: `${networkName} did not answer Tab just now, so figures may be out of date. Please try again.`,
          action: { label: "Retry", onClick: () => void beat(true) },
        });
      } else if (block.ok && nodeAnswered.current === false) {
        forgetShown("node");
        notify({ key: "node", tone: "success", title: "ME Network is answering again", body: `${networkName} is back; figures are current.` });
      }
      nodeAnswered.current = block.ok;
      setHeartbeat((previous) => {
        const now = Date.now();
        if (!block.ok) {
          const since = previous.lastNewBlockAt;
          return { ...previous, error: block.error.message, paused: since !== undefined && now - since > PAUSE_AFTER_MS };
        }
        const isNew = previous.latest === undefined || block.value.height > previous.latest.height;
        const lastNewBlockAt = isNew ? now : previous.lastNewBlockAt ?? now;
        // An old block time alone could be this device's clock; it counts only once a
        // second read shows no new block. No new block for two minutes by this
        // browser's own clock counts on its own.
        const stale = (!isNew && now - block.value.timeMs > PAUSE_AFTER_MS) || now - lastNewBlockAt > PAUSE_AFTER_MS;
        return { latest: block.value, lastNewBlockAt, paused: stale, error: undefined };
      });
    };
    const checkIndexer = async () => {
      if (!indexerConfigured) return;
      const health = await indexer.health();
      if (stopped) return;
      setIndexerHealth(health);
      const healthy = health.state === "healthy";
      if (health.state === "unhealthy" && indexerWasHealthy.current !== false) {
        notifySparingly({
          key: "indexer",
          tone: "info",
          title: "Reading from the node instead",
          body: "Tab's indexer is not answering, so lists come straight from ME Network's node. They may load more slowly.",
        });
      }
      if (healthy) forgetShown("indexer");
      if (health.state === "healthy" || health.state === "unhealthy") indexerWasHealthy.current = healthy;
    };
    void beat();
    void checkIndexer();
    const timer = window.setInterval(() => {
      void beat();
      void checkIndexer();
    }, HEARTBEAT_EVERY_MS);
    return () => {
      stopped = true;
      window.clearInterval(timer);
    };
  }, [config, indexer, indexerConfigured, networkName]);

  /* ---- wallet */
  const connect = useCallback(
    async (kind: DetectedSigner["kind"], options: { style?: AddressStyle; address?: string } = {}) => {
      setWallet({ status: "connecting", connecting: kind });
      try {
        let signer: TabSigner;
        let styles: WalletState["styles"];
        if (kind === "mepass") {
          const { MEPASS_NETWORK, mepassSigner } = await import("../../src/signer/mepass");
          // ME Pass signs and does not send: Tab checks the signed call and sends it once, on the network ME Pass signs for.
          const { broadcastOnce } = await import("../../src/signer/mepass-broadcast");
          const target = { network: MEPASS_NETWORK, rpcUrl: browserEndpoints(MEPASS_NETWORK, window.location.origin).rpcUrl };
          signer = mepassSigner(window, { broadcast: (hash, bytes) => broadcastOnce(hash, bytes, target, (url, init) => fetch(url, init)).result });
        } else if (kind === "mewallet") {
          const { connectMeWallet, meWalletSigner } = await import("../../src/signer/mewallet");
          const api = (window as unknown as { meWallet?: Parameters<typeof connectMeWallet>[0] }).meWallet;
          if (api === undefined) throw new SignerError("unavailable", "The Meta Earth Wallet extension is not installed in this browser.", "Install it from the Chrome Web Store, reload, and connect again.");
          signer = options.address !== undefined && isMeAddress(options.address) ? meWalletSigner(api, options.address) : await connectMeWallet(api);
        } else {
          const { connectKeplr } = await import("../../src/signer/keplr");
          const api = (window as unknown as { keplr?: Parameters<typeof connectKeplr>[0] }).keplr;
          if (api === undefined) throw new SignerError("unavailable", "Keplr is not installed in this browser.", "Install it from the Chrome Web Store, reload, and connect again.");
          const connection = await connectKeplr(api, endpoints, options.style ?? "evm");
          signer = connection.signer;
          styles = { requested: connection.requestedStyle, actual: connection.actualStyle };
        }
        const address = await signer.address();
        setWallet({ status: "connected", signer, address, ...(styles === undefined ? {} : { styles }) });
        try {
          localStorage.setItem(WALLET_KEY, JSON.stringify({ kind, ...(options.style === undefined ? {} : { style: options.style }), ...(kind === "mewallet" ? { address } : {}) }));
        } catch {
          // Storage may be off inside a container; the person connects again next time.
        }
      } catch (error) {
        const signerError = isSignerError(error)
          ? error
          : new SignerError("unavailable", error instanceof Error ? error.message : String(error), "Reload the page and try again.");
        setWallet({ status: "error", error: signerError });
        notify(signerErrorToast(signerError, "Connecting the wallet"));
      }
    },
    [endpoints],
  );

  const disconnect = useCallback(() => {
    setWallet({ status: "disconnected" });
    setIdentity({ state: "idle" });
    setSignerIdentity({ state: "idle" });
    setOwner({ state: "idle" });
    try {
      // "off" keeps ME Pass from connecting again on the next page load.
      localStorage.setItem(WALLET_KEY, JSON.stringify({ kind: "off" }));
    } catch {
      // Nothing stored.
    }
  }, []);

  // Reconnect on every page load: silently where the wallet allows it, and for the
  // extension from the address it already shared (its connect opens a window).
  // Inside ME Pass, ME Pass is the wallet: it connects on its own unless the person
  // disconnected it. Detection runs again when a late bridge appears, so the latch
  // closes only once something was decided.
  const reconnected = useRef(false);
  useEffect(() => {
    if (reconnected.current || !mounted || detected.length === 0) return;
    if (detected.find((signer) => signer.kind === "mepass")?.available === true) {
      reconnected.current = true;
      if (!turnedOff()) void connect("mepass");
      return;
    }
    const stored = readStored();
    if (stored === undefined) return;
    if (detected.find((signer) => signer.kind === stored.kind)?.available !== true) return;
    reconnected.current = true;
    if (stored.kind === "mewallet" && stored.address === undefined) return;
    void connect(stored.kind, { ...(stored.style === undefined ? {} : { style: stored.style }), ...(stored.address === undefined ? {} : { address: stored.address }) });
  }, [detected, connect, mounted]);

  /* ---- identity and owner record for the connected address */
  useEffect(() => {
    const address = wallet.address;
    if (wallet.status !== "connected" || address === undefined) return;
    let stopped = false;
    // A refresh keeps the last answer on screen, so screens that depend on it do not unmount mid-flow.
    setIdentity((previous) => (previous.state === "ready" ? previous : { state: "loading" }));
    void readMeId(config, address).then((lookup) => {
      if (stopped) return;
      setIdentity(lookup.ok ? { state: "ready", value: lookup.value } : { state: "error", message: lookup.error.message });
    });
    const book = contracts["tab-book"];
    if (book === undefined) {
      setOwner({ state: "idle" });
    } else {
      setOwner((previous) => (previous.state === "ready" ? previous : { state: "loading" }));
      void smartQuery<TabBookContractTypes.OwnerResponse>(config, book, { owner_by_address: { address } }).then((answer) => {
        if (stopped) return;
        if (answer.ok) setOwner({ state: "ready", value: answer.value.owner });
        else if (isNotFoundError(answer.error)) setOwner({ state: "ready", value: null });
        else setOwner({ state: "error", message: answer.error.message });
      });
    }
    return () => {
      stopped = true;
    };
  }, [wallet.status, wallet.address, config, contracts, identityNonce]);

  /* ---- ME Pass on Testnet: its ME ID is read where it signs, on Mainnet */
  const signerKind = wallet.signer?.kind;
  useEffect(() => {
    const address = wallet.address;
    if (wallet.status !== "connected" || address === undefined || signerKind !== "mepass" || network === "mainnet") {
      setSignerIdentity({ state: "idle" });
      return;
    }
    let stopped = false;
    setSignerIdentity((previous) => (previous.state === "ready" ? previous : { state: "loading" }));
    void readMeId(readConfig(browserEndpoints("mainnet", origin)), address).then((lookup) => {
      if (stopped) return;
      setSignerIdentity(lookup.ok ? { state: "ready", value: lookup.value } : { state: "error", message: lookup.error.message });
    });
    return () => {
      stopped = true;
    };
  }, [wallet.status, wallet.address, signerKind, network, origin, identityNonce]);

  const refreshIdentity = useCallback(() => setIdentityNonce((n) => n + 1), []);

  /* ---- the sign sheet */
  const explainHost = useCallback(
    (): SheetHost => ({
      meId: meIdReaderFor(config),
      delegation: delegationReaderFor(config),
      chain: chainReaderFor(config),
      payments: {
        // The indexer when it is healthy, else the node; the sheet says which.
        paidBefore: async (from, to) => {
          const node = paymentHistoryReaderFor(config);
          const read = await readWithFallback(
            indexerHealthRef.current,
            () => indexer.paidBefore(from, to),
            () => node.paidBefore(from, to),
          );
          if (!read.ok) return read;
          historySourceRef.current = read.value.source;
          return { ok: true, value: read.value.value };
        },
      },
      deployment: {
        ...(contracts["tab-book"] === undefined ? {} : { "tab-book": contracts["tab-book"] }),
        ...(contracts["tab-registry"] === undefined ? {} : { "tab-registry": contracts["tab-registry"] }),
        ...(contracts["tab-bond"] === undefined ? {} : { "tab-bond": contracts["tab-bond"] }),
        ...(contracts["tab-rounds"] === undefined ? {} : { "tab-rounds": contracts["tab-rounds"] }),
        // Phase two, testnet only.
        ...(contracts["tab-vault"] === undefined ? {} : { "tab-vault": contracts["tab-vault"] }),
      },
      now: chainNowSeconds(heartbeatRef.current),
      // A Merkle round's published tree, from the indexer or (without one) the trees published with the app; the explainer rebuilds and checks it.
      trees: { tree: (roundId) => fetchTree(treeSource(network, indexerConfigured).base, roundId, (url, init) => fetch(url, { ...init, cache: "no-store" })) },
    }),
    [config, contracts, indexer, indexerConfigured, network],
  );

  /** A probe call may name its own network (ME Pass signs on its wallet's network, not the masthead's); everything else uses the app's. */
  const sheetNetwork = useCallback((request: SignRequest): NetworkKey => (request.type === "probe" && request.network !== undefined ? request.network : network), [network]);

  const sign = useCallback(
    (request: SignRequest) =>
      new Promise<SignOutcome>((resolve) => {
        const preview = wallet.address === undefined;
        const sender = wallet.address ?? exampleOwner(network)?.address;
        historySourceRef.current = undefined;
        setSheet({ request, preview, model: undefined, buildError: undefined, phase: "explaining", status: undefined, error: undefined, resolve });
        if (sender === undefined) {
          setSheet((open) => (open === undefined ? open : { ...open, phase: "ready", buildError: "Connect a wallet first: the sheet explains what your address would sign." }));
          return;
        }
        const onNetwork = sheetNetwork(request);
        const elsewhere = onNetwork === network ? undefined : readConfig(browserEndpoints(onNetwork, origin));
        const base = elsewhere === undefined ? explainHost() : { ...explainHost(), meId: meIdReaderFor(elsewhere), chain: chainReaderFor(elsewhere) };
        // The tree the screen checked is the one the sheet checks: no second fetch that could answer differently.
        const given = request.type === "execute" ? request.tree : undefined;
        const trees = given === undefined ? base.trees : { tree: async (roundId: number) => ok(roundId === given.roundId ? given.document : null) };
        // A preview may show a bill the example account has paid already, as it stood then.
        const past = preview && request.type === "execute" ? request.asOf : undefined;
        const host = past === undefined ? { ...base, trees } : { ...base, trees, now: pastNow(past), chain: readerAsOf(base.chain, contracts["tab-book"] ?? "", past) };
        void buildSheet(request, sender, elsewhere === undefined ? chainId : networkOf(onNetwork).chainId, host).then(
          (explainedModel) => {
            // ME Pass signs on Mainnet only (its wallet's network), so a call for Testnet contracts could only fail there and spend the fee.
            const model =
              wallet.signer?.kind === "mepass" && onNetwork === "testnet" && explainedModel.blocked === undefined
                ? { ...explainedModel, blocked: "ME Pass signs on ME Network Mainnet, and this call is for Tab's contracts on Testnet, so it cannot land through ME Pass. Sign it with a browser wallet on Testnet." }
                : explainedModel;
            setSheet((open) => (open?.request === request ? { ...open, model, phase: "ready" } : open));
            if (model !== explainedModel) {
              // ME Pass on Testnet: say it at once, with the way to Mainnet.
              notify({
                key: "wrong-network",
                tone: "warning",
                title: "ME Pass signs only on Mainnet",
                body: `"${request.title}" is a Testnet call, so ME Pass cannot sign it. Switch to Mainnet, or use a browser wallet on Testnet.`,
                action: {
                  label: "Switch to Mainnet",
                  onClick: () => {
                    document.cookie = networkCookieAssignment("mainnet");
                    window.location.reload();
                  },
                },
              });
            }
            const explained = model.explained;
            if (aiConfigured && explained !== undefined) {
              void requestSummary(explained.input, explained.explanation, (url, init) => fetch(url, init)).then((text) => {
                if (text !== undefined) setSheet((open) => (open?.request === request ? { ...open, aiSummary: text } : open));
              });
            }
          },
          (error: unknown) => setSheet((open) => (open?.request === request ? { ...open, phase: "ready", buildError: error instanceof Error ? error.message : String(error) } : open)),
        );
      }),
    [wallet.address, wallet.signer, chainId, contracts, explainHost, aiConfigured, sheetNetwork, network, origin],
  );

  const confirm = useCallback(async () => {
    const open = sheet;
    const signer = wallet.signer;
    if (open?.model?.send === undefined || signer === undefined || open.preview) return;
    setSheet({ ...open, phase: "signing", error: undefined });
    const onNetwork = sheetNetwork(open.request);
    const trackConfig = onNetwork === network ? config : readConfig(browserEndpoints(onNetwork, origin));
    const get = (path: string) => restGet(trackConfig, path, { timeoutMs: 10_000, retry: { attempts: 1 } });
    let tracking: Promise<TxStatus> | undefined;
    const title = open.request.title;
    const explorer = onNetwork === network ? explorerUrl : networkOf(onNetwork).explorerUrl;
    const startTracking = (hash: string) => {
      if (tracking !== undefined) return tracking;
      notify(txToast(title, { hash, phase: "pending", checks: 0 }, explorer));
      setSheet((current) => (current === undefined ? current : { ...current, phase: "tracking" }));
      tracking = trackTx(hash, { get, onUpdate: (status) => setSheet((current) => (current === undefined ? current : { ...current, status })) });
      return tracking;
    };
    try {
      const send = open.model.send;
      const onHash = (hash: string) => void startTracking(hash);
      const unsupported = (what: string): never => {
        throw new SignerError("unavailable", `This wallet cannot sign ${what}.`, `Connect Keplr with the same address for this step.`);
      };
      let result: { txHash: string };
      switch (send.type) {
        case "execute":
          result = await signer.execute(send.contract, send.msg, [...send.funds], { ...(send.feeGranter === undefined ? {} : { feeGranter: send.feeGranter }), onHash });
          break;
        case "fee_grant":
          result = signer.grantFeeAllowance === undefined ? unsupported("gas sponsorship") : await signer.grantFeeAllowance(send.grantee, send.terms, { onHash });
          break;
        case "delegate_grant":
          result = signer.grantSettlement === undefined ? unsupported("a settlement grant") : await signer.grantSettlement(send.grantee, send.terms, { onHash });
          break;
        case "delegate_revoke":
          result = signer.revokeSettlement === undefined ? unsupported("a revoke of a settlement grant") : await signer.revokeSettlement(send.grantee, { onHash });
          break;
      }
      const final = await startTracking(result.txHash);
      notify(txToast(title, final, explorer));
      setSheet((current) => (current === undefined ? current : { ...current, phase: "done", status: final }));
    } catch (error) {
      const signerError = isSignerError(error) ? error : new SignerError("unavailable", error instanceof Error ? error.message : String(error), "Try again.");
      notify(signerErrorToast(signerError, title));
      setSheet((current) =>
        current === undefined
          ? current
          : {
              ...current,
              phase: "done",
              error: signerError,
              status:
                current.status !== undefined && signerError.code === "refused_by_chain" && current.status.phase === "pending"
                  ? { ...current.status, phase: "failed", reason: signerError.message }
                  : current.status,
            },
      );
    }
  }, [sheet, wallet.signer, config, sheetNetwork, network, origin, explorerUrl]);

  const close = useCallback(() => {
    setSheet((open) => {
      if (open !== undefined) {
        open.resolve({ status: open.status, error: open.error });
        if (open.status?.phase === "final" || open.status?.phase === "included") setIdentityNonce((n) => n + 1);
      }
      return undefined;
    });
  }, []);

  const value: AppState = {
    network,
    networkName,
    chainId,
    explorerUrl,
    contracts,
    aiConfigured,
    indexerConfigured,
    endpoints,
    config,
    detected,
    wallet,
    walletSettled,
    identity,
    signerIdentity,
    mainnetLive,
    mepassOnTestnet: network === "testnet" && detected.some((signer) => signer.kind === "mepass" && signer.available),
    owner,
    heartbeat,
    indexerHealth,
    indexer,
    versions,
    features,
    connect,
    disconnect,
    refreshIdentity,
    sign,
    explainHost,
  };

  return (
    <Context.Provider value={value}>
      {children}
      {sheet === undefined ? null : (
        <SignSheet
          open
          model={sheet.model}
          title={sheet.request.title}
          buildError={sheet.buildError}
          phase={sheet.phase}
          status={sheet.status}
          error={sheet.error}
          walletName={wallet.signer?.kind}
          walletConnected={wallet.status === "connected"}
          preview={sheet.preview}
          pastBill={sheet.preview && sheet.request.type === "execute" && sheet.request.asOf !== undefined}
          explorerUrl={sheetNetwork(sheet.request) === network ? explorerUrl : networkOf(sheetNetwork(sheet.request)).explorerUrl}
          networkName={sheetNetwork(sheet.request) === network ? networkName : networkOf(sheetNetwork(sheet.request)).name}
          historySource={historySourceRef.current === undefined ? undefined : sourceWords(historySourceRef.current)}
          aiSummary={sheet.aiSummary}
          onConfirm={() => void confirm()}
          onClose={close}
        />
      )}
    </Context.Provider>
  );
}
