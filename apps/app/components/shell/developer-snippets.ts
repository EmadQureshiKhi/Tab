/**
 * The three code samples on the landing page's developer section, as plain
 * strings so the page shows exactly what was checked.
 *
 * `SERVICE_SNIPPET` is a complete TypeScript module over the published
 * `@trytabai/sdk` and Hono. Before a change to it ships, type-check this exact
 * string against the built package (strict, ES2022 modules): every name in it is
 * a real export, and the options are the ones `tabPostPaid` takes. Its price and
 * tool match the docs' "Bill your own API" example.
 *
 * `WEBSITE_SNIPPET` is a complete TypeScript module over the same package and
 * Express, and is type-checked the same way before a change ships. The page's
 * side of it is in its comment.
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
tab agent connect --name "Research bot"   # you approve it in Tab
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

export const WEBSITE_SNIPPET = `import express from "express";
import { createTabConnect, expressConnect } from "@trytabai/sdk/connect";
import { userOf } from "./your-sessions.js";

const connected = await createTabConnect({
  serviceId: "my.shop",
  network: "testnet",
  key: { mnemonicFile: "./operator" },
  secret: process.env.CONNECT_SECRET ?? "",
  siteUrl: "https://shop.example",
  usage: { cap: "0.5", denom: "umec", lasts: "90d" },
  plans: { pro: { tool: "pro", denom: "umec", every: "month", payments: 12 } },
});
if (!connected.ok) throw new Error(connected.error.message);
const tab = connected.value;

const app = express();
app.use(expressConnect(tab, { customerOf: userOf }));

// On your page:
//   <script type="module" src="/tab/button.js"></script>
//   <pay-with-tab plan="pro"></pay-with-tab>

app.post("/orders/:id", async (request, response) => {
  const charged = await tab.charge(userOf(request)?.id ?? "", {
    tool: "photo",
    id: request.params.id, // charged once, however often it is asked
  });
  response.json(charged.ok ? { paid: true } : { error: charged.error.message });
});

app.listen(8080);`;
