/**
 * What `tab help` prints, and the options each command takes: one text for
 * both, so an option is taken exactly when the help names it.
 *
 * A command that ignored an option would let somebody believe it did
 * something: `tab settle --key-file` once paid from the agent's key. So every
 * option a command does not read is refused, by name, before anything runs.
 */

import { detectMcpClients } from "./client-config.js";
import type { DelegateFlags } from "./delegate.js";

/** One way to call a command. `form` starts with the command's name. */
interface Form {
  readonly form: string;
  /** Its options, as the help shows them; the first line follows the form's name. */
  readonly usage: readonly string[];
}

interface Command {
  readonly name: string;
  readonly summary: readonly string[];
  readonly forms: readonly Form[];
  /** The variables it reads, by the names below. */
  readonly env?: readonly string[];
}

const KEYED = "[--key-file <path>] [--key-style standard|evm]";

const COMMANDS: readonly Command[] = [
  {
    name: "round",
    summary: [
      "Payout rounds: check a payout list against live ME IDs, create and fund a round, approve its",
      "split, pay everyone, close it. A dry run unless --broadcast is given; safe to run again.",
    ],
    forms: [
      {
        form: "round",
        usage: [
          "check --csv <file> --region <id> [--min-kyc <1-5>] [--denom <d>] [--json]",
          "check --round <id> [--tree <file>] [--json]",
          "create --csv <file> --title <t> --purpose <p> --region <id> --approvers <me1..,me1..> [--quorum 2]",
          "[--min-kyc 1] [--approve-by 3d|<date>] [--pay-by 3d|<date>] [--pool <baseUnits>] [--refund-to <me1..>]",
          "[--denom <d>] [--skips refuse|leave-out|keep] [--state <file>] [--another] [--indexer-url <url>]",
          "approve <id> --tree <file> [--csv <file>]    rebuilds the tree and refuses one the chain does not hold;",
          "with the creator's payout list it checks every line against the tree and shows the notes, which the",
          "tree does not hold",
          "status <id> [--tree <file>]",
          "claim <id> --tree <file> [--payee <me1..>] [--batch 25]",
          "close <id> | cancel <id>",
          `all that send: ${KEYED} [--broadcast] [--json]`,
          "create writes <list>.<network>.round.json beside the list and the tree file; the same command",
          "run again carries on from it, and stops if that record pays anything but this list. --state",
          "<file> alone carries on with a record as it stands. While you have an open round of the same title,",
          "purpose, region and coin, create stops in case this is that one again; --another says it is not.",
          "--region is an id such as me_earth (test ME IDs) or, on mainnet, ken; check says when there is none like it.",
          "An indexer named with --indexer-url can stand in for --tree",
        ],
      },
    ],
    env: ["TAB_OWNER_MNEMONIC_FILE", "TAB_ROUNDS_ADDRESS"],
  },
  {
    name: "mcp",
    summary: ["Serve the four Tab tools over MCP. This is what an MCP client launches."],
    forms: [{ form: "mcp", usage: ["--http [--port <n>] [--host <h>] [--endpoint <p>]   serve streamable HTTP instead of stdio"] }],
    env: ["TAB_AGENT_MNEMONIC_FILE", "TAB_AGENT_FEE_GRANTER", "TAB_SERVICE_DIRECTORY", "TAB_PREPAY_MAX_BASE_UNITS", "NEXT_PUBLIC_APP_URL", "TAB_AUTO_SETTLE_AT", "TAB_BOOK_ADDRESS"],
  },
  {
    name: "connect",
    summary: ["Write the tab server into an MCP client's config. Never writes a key."],
    forms: [
      {
        form: "connect",
        usage: [
          "[--client <id> | --config <path>] [--dry-run] [--agent <me1..>] [--indexer-url <url>]",
          `clients: ${detectMcpClients()
            .filter((target) => target.configPath !== undefined)
            .map((target) => target.id)
            .join(", ")}`,
        ],
      },
    ],
    env: ["TAB_AGENT_MNEMONIC_FILE", "TAB_AGENT_FEE_GRANTER", "TAB_SERVICE_DIRECTORY", "TAB_PREPAY_MAX_BASE_UNITS", "NEXT_PUBLIC_APP_URL", "TAB_AUTO_SETTLE_AT", "TAB_BOOK_ADDRESS"],
  },
  {
    name: "doctor",
    summary: ["Check the installation. Every check is a keyless read."],
    forms: [{ form: "doctor", usage: ["[--client <id> | --config <path>] [--agent <me1..>] [--indexer-url <url>] [--json]"] }],
    env: ["TAB_AGENT_MNEMONIC_FILE", "TAB_AGENT_FEE_GRANTER", "TAB_SERVICE_DIRECTORY", "TAB_BOOK_ADDRESS"],
  },
  {
    name: "agent connect",
    summary: [
      "Ask a person to let this agent use their tab: prints a code and a page in Tab, where they see every",
      "term and approve it with their wallet, and waits. Makes the agent's key when there is none yet.",
    ],
    forms: [
      {
        form: "agent connect",
        usage: [
          "--name <name> [--max <baseUnits>[<denom>],..] [--denom <d>] [--expiry 30d|<date>]",
          "[--services <id,id,..|*>] [--out <path>] [--indexer-url <url>] [--json]",
        ],
      },
    ],
    env: ["TAB_AGENT_MNEMONIC_FILE", "TAB_BOOK_ADDRESS", "NEXT_PUBLIC_APP_URL"],
  },
  {
    name: "agent new",
    summary: [
      "The same by hand, for an owner whose ME ID you know: create the agent's own key (a mode 600 file in",
      "~/.tab/keys, never printed) and print what they paste into the Tab app: the address, the public key",
      "and the agent's signed consent.",
    ],
    forms: [{ form: "agent new", usage: ["--owner-did <did> [--book <me1..>] [--out <path>]", "[--services <id,id,..|*>] [--json]"] }],
    env: ["TAB_BOOK_ADDRESS"],
  },
  {
    name: "agent update",
    summary: [
      "Set the services an agent may use (tab-book 0.6.0 on), signed with the owner's own key,",
      "never the agent key; a service left out bills nothing, whatever the agent authorised.",
    ],
    forms: [{ form: "agent update", usage: [`<agent me1..> --services <id,id,..|*> ${KEYED}`, "[--dry-run] [--json]"] }],
    env: ["TAB_OWNER_MNEMONIC_FILE", "TAB_BOOK_ADDRESS"],
  },
  {
    name: "key",
    summary: ["The agent key's address and public key (--new <path> creates a key without a consent)."],
    forms: [{ form: "key", usage: ["[--new <path>] [--json]", "without --new, it reads the key file TAB_AGENT_MNEMONIC_FILE names"] }],
    env: ["TAB_AGENT_MNEMONIC_FILE"],
  },
  {
    name: "authorise",
    summary: [
      "Let one service bill this agent, up to a maximum, until an expiry (signed with the agent key);",
      "--revoke <service_id> ends it. Shows the owner's cap and the person's limit first.",
    ],
    forms: [
      { form: "authorise", usage: ["<service_id> [--denom <d>] --max <baseUnits> [--expiry 30d|<date>] [--dry-run] [--json]"] },
      { form: "authorise --revoke", usage: ["<service_id> [--denom <d>] [--json]"] },
    ],
    env: ["TAB_AGENT_MNEMONIC_FILE", "TAB_AGENT_FEE_GRANTER", "TAB_BOOK_ADDRESS"],
  },
  {
    name: "status",
    summary: ["What the person owes, may still spend, and has settled."],
    forms: [
      {
        form: "status",
        usage: [
          "[--agent <me1..>] [--did <id>] [--asset <chainId:denom>] [--history-limit <n>] [--json]",
          "[--service <id> [--tool <name>]]   also say whether a call to that service would be served, and why not",
        ],
      },
    ],
    env: ["TAB_AGENT_MNEMONIC_FILE", "TAB_BOOK_ADDRESS"],
  },
  {
    name: "settle",
    summary: [
      "Pay down a tab, from the agent's own balance. A dry run unless --broadcast is given; it says who pays.",
      "--key-file <path> pays the owner's own tabs from the owner's balance, signed with the owner's key.",
      "--as <owner me1..> settles the owner's due tabs from their balance under their grant to you.",
    ],
    forms: [
      {
        form: "settle",
        usage: ["--service <id> [--asset <chainId:denom>] [--amount <baseUnits>] [--agent <me1..>]", "[--mode auto|agent|link] [--strategy <id>] [--broadcast] [--json]"],
      },
      { form: "settle --key-file", usage: ["<owner's key file> [--key-style standard|evm] [--service <id>] [--denom <d>]", "[--broadcast] [--json]"] },
      { form: "settle --as", usage: [`<owner me1..> [--service <id>] [--denom <d>] ${KEYED}`, "[--broadcast] [--json]"] },
    ],
    env: ["TAB_AGENT_MNEMONIC_FILE", "TAB_AGENT_FEE_GRANTER", "TAB_DELEGATE_MNEMONIC_FILE", "NEXT_PUBLIC_APP_URL", "TAB_BOOK_ADDRESS"],
  },
  {
    name: "cover",
    summary: [
      "The cover pool (tab-book 0.6.0 on): read it; fund adds to it from your key; claim pays a",
      "curated service, signed by its operator or owner, for a delinquent tab's overdue deliveries.",
      "fund and claim are dry runs unless --broadcast is given.",
    ],
    forms: [
      { form: "cover", usage: ["[--denom <d>] [--json]"] },
      { form: "cover fund", usage: [`--amount <baseUnits> [--denom <d>] ${KEYED}`, "[--broadcast] [--json]"] },
      { form: "cover claim", usage: [`--did <id> --service <id> [--denom <d>] ${KEYED}`, "[--broadcast] [--json]"] },
    ],
    env: ["TAB_OWNER_MNEMONIC_FILE", "GATEWAY_OPERATOR_MNEMONIC_FILE", "TAB_BOOK_ADDRESS"],
  },
  {
    name: "delegate",
    summary: [
      "Delegated settlement through authz: grant <me1..> lets an address settle your tabs on tab-book",
      "with your funds (settle_own and settle_batch_own only, which pay only your tabs; a budget, an expiry;",
      "signed with your own key, never the agent key); revoke <me1..> ends it; list shows grants.",
    ],
    forms: [
      {
        form: "delegate grant",
        usage: ["<me1..> --budget <baseUnits> [--denom <d>] [--expiry 7d|<date>] [--calls <n>]", `[--keys settle_own,settle_batch_own] ${KEYED} [--dry-run] [--json]`],
      },
      { form: "delegate revoke", usage: [`<me1..> ${KEYED} [--dry-run] [--json]`] },
      { form: "delegate list", usage: ["--owner <me1..> | --delegate <me1..> [--denom <d>] [--json]"] },
    ],
    env: ["TAB_OWNER_MNEMONIC_FILE", "TAB_BOOK_ADDRESS"],
  },
  {
    name: "webhook",
    summary: [
      "Tab's events sent to an endpoint of yours: add <url>, list, test <id>, rotate <id>, remove <id>.",
      "Signed with the key of a service, an owner, an agent or a round's creator or approver; no transaction.",
    ],
    forms: [
      {
        form: "webhook add",
        usage: ["<https url> [--types round.*,settlement.recorded] [--service <id>] [--did <id>] [--round <n>]", `${KEYED} [--indexer-url <url>] [--json]`],
      },
      { form: "webhook list", usage: [`${KEYED} [--indexer-url <url>] [--json]`] },
      { form: "webhook test", usage: [`<id> ${KEYED} [--indexer-url <url>] [--json]`] },
      { form: "webhook rotate", usage: [`<id> ${KEYED} [--indexer-url <url>] [--json]`] },
      { form: "webhook remove", usage: [`<id> ${KEYED} [--indexer-url <url>] [--json]`] },
    ],
    env: ["TAB_OWNER_MNEMONIC_FILE"],
  },
];

/** The variables, in the order the help lists them. */
const ENVIRONMENT: Readonly<Record<string, readonly string[]>> = {
  ME_CHAIN_ID: ["mechain_400-1 for testnet (the default), me-chain for mainnet"],
  "ME_RPC_URL, ME_REST_URL": ["the chain's endpoints; default to the network's public ones"],
  TAB_BOOK_ADDRESS: [
    "tab-book, and TAB_REGISTRY_ADDRESS, TAB_BOND_ADDRESS, TAB_ROUNDS_ADDRESS; with none set,",
    "the contracts Tab deployed on the network. Set them all for another deployment",
  ],
  TAB_ROUNDS_ADDRESS: ["tab-rounds; unset, the one Tab deployed on the network"],
  TAB_AGENT_MNEMONIC_FILE: ["a mode 600 file holding the Agent's own mnemonic (never the owner's)"],
  TAB_AGENT_FEE_GRANTER: ["the owner address that sponsors the Agent's gas, if any"],
  TAB_OWNER_MNEMONIC_FILE: ["the person's own key, for round, delegate grant and revoke, agent update, cover fund", "and webhook (or --key-file)"],
  GATEWAY_OPERATOR_MNEMONIC_FILE: ["a service's operator key, for cover claim (or --key-file)"],
  TAB_DELEGATE_MNEMONIC_FILE: ["the delegate's key, for settle --as (or --key-file)"],
  TAB_SERVICE_DIRECTORY: ["where services are called: a JSON file or a gateway's /services URL"],
  TAB_PREPAY_MAX_BASE_UNITS: ["prepay one call on a 402 up to this much; unset never prepays"],
  NEXT_PUBLIC_APP_URL: ["the Tab web app, for the owner's settle link"],
  TAB_AUTO_SETTLE_AT: ["settle automatically once the open amount reaches this many base units"],
};
/** Named by TAB_BOOK_ADDRESS's own text, so the whole help does not list it twice. */
const LISTED_WITH_BOOK = "TAB_ROUNDS_ADDRESS";

const environment = (names: readonly string[]): string[] =>
  names.flatMap((name) => {
    const [first = "", ...rest] = ENVIRONMENT[name] ?? [];
    return [`  ${name.length < 28 ? name.padEnd(28) : `${name}  `}${first}`, ...rest.map((line) => " ".repeat(30) + line)];
  });

/** Options every command takes. */
const EVERYWHERE = ["network", "help", "version"];
/** Commands that never read the chain's settings, and so take no endpoint. */
const NO_CHAIN = new Set(["mcp", "key", "agent new"]);

/** The whole help. */
export const HELP: string = [
  "tab - payout rounds and post-paid billing on ME Network, both on verified ME IDs",
  "",
  "Usage",
  "  tab <command> [options]",
  "  tab <command> --help        one command's part of this",
  "",
  "Commands",
  ...COMMANDS.flatMap(({ name, summary }) => summary.map((line, at) => `  ${(at === 0 ? name : "").padEnd(19)}${line}`)),
  "",
  "Options",
  ...COMMANDS.flatMap(({ name, forms }) =>
    forms.flatMap(({ form, usage }, at) => {
      const own = form.slice(name.length).trim();
      return usage.map((line, row) => {
        const label = at === 0 && row === 0 ? name : "";
        const text = row === 0 && own !== "" ? `${own} ${line}` : line;
        return label.length > 9 ? `  ${label} ${text}` : `  ${label.padEnd(11)}${text}`;
      });
    }),
  ),
  "  every command  --network testnet|mainnet, over ME_CHAIN_ID",
  `  every command but ${[...NO_CHAIN].join(", ")}  --rest-url <url>, over ME_REST_URL`,
  "",
  "Environment",
  ...environment(Object.keys(ENVIRONMENT).filter((name) => name !== LISTED_WITH_BOOK)),
  "",
  "Run it with one line, installed from npm or from a checkout of the repository:",
  "  npx -y @trytabai/sdk mcp",
  "  node packages/sdk/bin/tab.mjs mcp",
  "",
  "Configuration",
  "  tab.config.mjs beside your project may also declare the Agent address, service",
  "  endpoints, a claim signer, a prepay payer and payment strategies. The chain records",
  "  no service endpoint, so tab_call needs one from the directory or the config.",
  "  connect writes only a key file's path, never a key.",
  "",
].join("\n");

/** The part of the help that is about `words` (`settle`, or `agent new`); `undefined` when there is no such command. */
export function helpFor(words: readonly string[]): string | undefined {
  const [command = "", sub = ""] = words;
  const named = COMMANDS.filter(({ name }) => name === command || name.startsWith(`${command} `));
  const exact = named.filter(({ name }) => name === `${command} ${sub}`);
  const parts = exact.length > 0 ? exact : named;
  if (parts.length === 0) return undefined;
  const variables = new Set(parts.flatMap(({ env }) => env ?? []));
  return [
    ...parts.flatMap(({ name, summary, forms }) => [
      `tab ${name}`,
      ...summary.map((line) => `  ${line}`),
      "",
      "Usage",
      ...forms.flatMap(({ form, usage }) => (form === "round" ? usage.map((line) => `  ${line}`) : usage.map((line, at) => (at === 0 ? `  tab ${form} ${line}` : `      ${line}`)))),
      "",
    ]),
    `Also takes --network testnet|mainnet${parts.every(({ name }) => NO_CHAIN.has(name)) ? "" : " and --rest-url <url>"}.`,
    "",
    "Environment",
    ...environment(["ME_CHAIN_ID", ...Object.keys(ENVIRONMENT).filter((name) => variables.has(name))]),
    "",
  ].join("\n");
}

/** Which of its command's forms this call is; `undefined` for a subcommand nobody knows, which the command itself refuses. */
function formOf(flags: DelegateFlags): Form | undefined {
  const [command = "", sub] = flags.positional;
  const forms = COMMANDS.filter(({ name }) => name === command || name.startsWith(`${command} `)).flatMap((entry) => entry.forms);
  // `settle --as` before `settle --key-file`, which it also takes.
  const byOption = forms.filter(({ form }) => form.includes(" --")).reverse();
  const chosen = byOption.find(({ form }) => flags.values[form.split(" --")[1] as string] !== undefined);
  if (chosen !== undefined) return chosen;
  const plain = forms.filter(({ form }) => !form.includes(" --"));
  return plain.find(({ form }) => form === (sub === undefined ? command : `${command} ${sub}`)) ?? (plain.every(({ form }) => form === command) ? plain[0] : undefined);
}

/**
 * Why this call is refused: the first option its command does not read.
 * `undefined` when every option is one it takes. `round` checks its own.
 */
export function strayOption(flags: DelegateFlags): string | undefined {
  const form = flags.positional[0] === "round" ? undefined : formOf(flags);
  if (form === undefined) return undefined;
  const text = [form.form, ...form.usage].join(" ");
  const taken = [...new Set([...text.matchAll(/--([a-z][a-z-]*)/g)].map((match) => match[1] as string))];
  const name = form.form;
  const known = new Set([...taken, ...EVERYWHERE, ...(NO_CHAIN.has(name) ? [] : ["rest-url"])]);
  const stray = [...Object.keys(flags.values), ...flags.booleans].find((option) => !known.has(option));
  if (stray === undefined) return undefined;
  return `tab ${name}: --${stray} is not one of its options, so nothing was done; they are ${taken.map((option) => `--${option}`).join(", ")} (tab ${name.split(" --")[0]} --help says what each does)`;
}
