/**
 * The two code samples on the landing page's developer section, as plain
 * strings so the page shows exactly what was checked.
 *
 * `SERVICE_SNIPPET` is a complete TypeScript module over the published
 * `@trytabai/sdk` and Hono. Before a change to it ships, type-check this exact
 * string against the built package (strict, ES2022 modules): every name in it is
 * a real export, and the options are the ones `tabPostPaid` takes. Its price and
 * tool match the docs' "Bill your own API" example.
 *
 * `AGENT_SNIPPET` follows the package README: `npx` runs the MCP server with
 * nothing installed, and `tab connect` is run from a global install, because it
 * writes the path of the `tab` it ran from into the client's config and `npx`
 * keeps its copy in a cache that can be cleared.
 */

export const AGENT_SNIPPET = `# Run the MCP server, with nothing to install
npx -y @trytabai/sdk mcp

# Or install it, make the agent's own key and wire your client
npm install -g @trytabai/sdk
tab agent new --owner-did <your ME ID> --network testnet
# --client also takes claude-desktop, cursor, windsurf or vscode
tab connect --client claude-code
tab authorise tab.explain --max 1000000 --expiry 30d

# The agent now has four tools:
#   tab_discover   paid services and their prices
#   tab_status     what is owed and the headroom left
#   tab_call       a priced call, signed by the agent
#   tab_settle     pays the tab, or returns a settle link`;

export const SERVICE_SNIPPET = `import { Hono } from "hono";
import {
  MEC, ME_TESTNET, MeChainClient, MeSigningClient, TabBook,
  chainConfig, createMeTabBookClient, honoTabPostPaid, keySigner,
  loadKey, tabPostPaid, type Result,
} from "@trytabai/sdk";

const must = <T>(result: Result<T>): T => {
  if (!result.ok) throw new Error(result.error.message);
  return result.value;
};

const config = must(chainConfig("testnet"));
const chain = must(await MeChainClient.connect(config));
// The operator key records calls; it never receives your money.
const operator = must(await loadKey({ mnemonicFile: "./operator" }));
const tabBook = createMeTabBookClient({
  signing: new MeSigningClient(chain, keySigner(operator)),
  book: must(TabBook.at(chain, process.env.TAB_BOOK_ADDRESS ?? "")),
});

const app = new Hono();
app.use("/lookup", honoTabPostPaid(tabPostPaid({
  serviceId: "my.api",
  asset: { ...MEC, chainId: ME_TESTNET.chainId },
  priceOf: () => ({ tool: "lookup", units: 1, unitPrice: 500_000n }),
  tabBook,
})));
app.post("/lookup", async (c) => c.json({ records: [] }));

export default app;`;
