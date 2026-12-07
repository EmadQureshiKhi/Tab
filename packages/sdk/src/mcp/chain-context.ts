/**
 * The chain behind the four tools: a lazily connected `MeChainClient`, Tab's
 * contract addresses, the Agent's own key, and a signing client over it.
 *
 * Nothing connects or loads a key until a tool needs it, and a failure is
 * returned by name and tried again on the next call rather than remembered.
 * Reads (`tab_discover`, `tab_status`) need only the chain and the addresses;
 * `tab_call` signs claims and, when allowed, prepays; `tab_settle` pays.
 *
 * The Agent signs with its own capped, revocable key and nothing else. Before
 * that key signs anything, the book is asked whether it is a registered
 * owner's main address; if it is, it is refused, so the MCP server can never
 * act with an owner's authority (dispute, approve a round, add an agent).
 */

import { chainConfig, isNotFound, keySigner, MeChainClient, MeSigningClient, TabBook, type MeKey } from "@tabai/chain";
import { ok, type MeAddress, type Result } from "@tabai/shared";

import { fail } from "../errors.js";
import type { TabMcpSettings } from "./settings.js";

/** The reads the tools make, a subset of `MeChainClient`. */
export type McpChain = Pick<MeChainClient, "config" | "smartQuery" | "getBalance" | "getHeight" | "getTx" | "searchTxs" | "getAccount">;

/** What signs for the Agent: `MeSigningClient`, or a stand-in in tests. */
export type McpSigning = Pick<MeSigningClient, "executeContract" | "address"> & { readonly chain: Pick<MeChainClient, "config"> };

export interface ChainContextOptions {
  readonly settings: TabMcpSettings;
  /** A ready chain client; skips connecting. */
  readonly chain?: McpChain;
  /** Builds the Agent's signing client; defaults to `MeSigningClient` over the key. */
  readonly signingFor?: (key: MeKey, chain: McpChain, feeGranter: MeAddress | undefined) => McpSigning;
}

export interface ChainContext {
  chain(): Promise<Result<McpChain>>;
  /** The address of one of Tab's contracts, or a refusal naming the variable to set. */
  contract(kind: "book" | "registry" | "bond"): Result<MeAddress>;
  book(): Promise<Result<TabBook>>;
  /** The Agent's key; `ok(undefined)` when none is configured. */
  key(): Promise<Result<MeKey | undefined>>;
  /** A signing client over the Agent's key, after checking it is not an owner's key. */
  signing(): Promise<Result<McpSigning>>;
  /** The Agent's address: configured, or derived from its key. */
  agent(): Promise<Result<MeAddress | undefined>>;
}

const VARIABLE = { book: "TAB_BOOK_ADDRESS", registry: "TAB_REGISTRY_ADDRESS", bond: "TAB_BOND_ADDRESS" } as const;

export function createChainContext(options: ChainContextOptions): ChainContext {
  const { settings } = options;
  let connected: Promise<Result<McpChain>> | undefined;
  let signing: McpSigning | undefined;

  const chain = (): Promise<Result<McpChain>> => {
    if (options.chain !== undefined) return Promise.resolve(ok(options.chain));
    connected ??= (async (): Promise<Result<McpChain>> => {
      const config = chainConfig(settings.network, { rpcUrl: settings.rpcUrl, restUrl: settings.restUrl });
      if (!config.ok) return config;
      return MeChainClient.connect(config.value);
    })().then((result) => {
      if (!result.ok) connected = undefined;
      return result;
    });
    return connected;
  };

  const contract = (kind: "book" | "registry" | "bond"): Result<MeAddress> => {
    const address = settings.contracts[kind];
    if (address === undefined) {
      return fail("VALIDATION", "CONTRACTS_UNCONFIGURED", `no tab-${kind} address is configured; set ${VARIABLE[kind]} to the deployed contract on ${settings.network.chainId}`);
    }
    return ok(address);
  };

  const key = async (): Promise<Result<MeKey | undefined>> => {
    if (settings.agentKey === undefined) return ok(undefined);
    try {
      const loaded = await settings.agentKey();
      if (!loaded.ok) return fail("VALIDATION", "AGENT_KEY_UNAVAILABLE", `the agent key could not be loaded: ${loaded.error.message}`);
      if (loaded.value.kind !== "secp256k1") {
        return fail("VALIDATION", "AGENT_KEY_STYLE", "an agent key must be a standard secp256k1 key: tab-book derives agent addresses and checks claims that way");
      }
      if (settings.agent !== undefined && settings.agent !== loaded.value.address) {
        return fail("VALIDATION", "AGENT_KEY_MISMATCH", `the agent key is for ${loaded.value.address}, but TAB_AGENT_ADDRESS names ${settings.agent}`);
      }
      return ok(loaded.value);
    } catch (error) {
      return fail("VALIDATION", "AGENT_KEY_UNAVAILABLE", `the agent key could not be loaded: ${error instanceof Error ? error.message : String(error)}`);
    }
  };

  const book = async (): Promise<Result<TabBook>> => {
    const address = contract("book");
    if (!address.ok) return address;
    const client = await chain();
    if (!client.ok) return client;
    return ok(new TabBook(client.value as MeChainClient, address.value));
  };

  return {
    chain,
    contract,
    book,
    key,
    async agent() {
      if (settings.agent !== undefined) return ok(settings.agent);
      const loaded = await key();
      if (!loaded.ok) return loaded;
      return ok(loaded.value?.address);
    },
    async signing() {
      if (signing !== undefined) return ok(signing);
      const loaded = await key();
      if (!loaded.ok) return loaded;
      if (loaded.value === undefined) {
        return fail("VALIDATION", "AGENT_KEY_UNCONFIGURED", "no agent key is configured; set TAB_AGENT_MNEMONIC_FILE to a mode 600 file holding the agent's own mnemonic");
      }
      const client = await chain();
      if (!client.ok) return client;
      const bookAddress = contract("book");
      if (!bookAddress.ok) return bookAddress;
      const owner = await client.value.smartQuery<unknown>(bookAddress.value, { owner_by_address: { address: loaded.value.address } });
      if (!owner.ok && !isNotFound(owner.error)) return owner;
      if (owner.ok) {
        return fail("AUTHORISATION", "AGENT_KEY_IS_OWNER", "this key is a registered owner's main address; an agent signs only with its own capped key, never the owner's");
      }
      const built = options.signingFor?.(loaded.value, client.value, settings.feeGranter);
      signing =
        built ??
        new MeSigningClient(client.value as MeChainClient, keySigner(loaded.value), settings.feeGranter === undefined ? {} : { feeGranter: settings.feeGranter });
      return ok(signing);
    },
  };
}
