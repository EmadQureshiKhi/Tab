/**
 * The landing page's call picture and developer section say only what is true.
 *
 * - The services the picture names, their tools and prices, are the ones Tab's
 *   gateway serves on both networks (`apps/services/services*.json`).
 * - The client marks are five copied paths, each with a name.
 * - The highlighter never changes the code: every line's tokens join back to it.
 * - The service sample imports only names the SDK exports; the agent sample
 *   lists exactly the clients `tab connect` takes and the four MCP tools.
 * - Both render with the links they promise and no em dash.
 */

import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import { ClientFlow, FLOW_SERVICES, latestTurn, mecOf } from "../components/motion/client-flow";
import { CLIENT_MARKS } from "../components/motion/client-marks";
import { highlight } from "../components/shell/code-tokens";
import { DeveloperSection, NPM_URL } from "../components/shell/developer-section";
import { AGENT_SNIPPET, SERVICE_SNIPPET, WEBSITE_SNIPPET } from "../components/shell/developer-snippets";

const DOCS = "https://docs.tabai.tech";

interface ServicesFile {
  readonly services: readonly { readonly serviceId: string; readonly tools: readonly { readonly tool: string; readonly unitPrice: string }[] }[];
}

function servicesFile(name: string): ServicesFile {
  return JSON.parse(readFileSync(join("..", "services", name), "utf8")) as ServicesFile;
}

test("the picture's services, tools and prices are the ones the gateway serves on both networks", () => {
  for (const name of ["services.json", "services.mainnet.json"]) {
    const file = servicesFile(name);
    for (const entry of FLOW_SERVICES) {
      const service = file.services.find((candidate) => candidate.serviceId === entry.id);
      assert.ok(service !== undefined, `${entry.id} is in ${name}`);
      const tool = service.tools.find((candidate) => candidate.tool === entry.tool);
      assert.ok(tool !== undefined, `${entry.id} has ${entry.tool} in ${name}`);
      assert.equal(tool.unitPrice, entry.unitPrice, `${entry.id} ${entry.tool} in ${name}`);
    }
  }
});

test("umec reads as MEC with no trailing zeros", () => {
  assert.equal(mecOf("500000"), "0.005");
  assert.equal(mecOf("1000000"), "0.01");
  assert.equal(mecOf("100000000"), "1");
  assert.equal(mecOf("123456789"), "1.23456789");
  assert.equal(mecOf("0"), "0");
});

test("each wire's pass is the latest stage of its turn, and none before its first", () => {
  assert.equal(latestTurn(-1, 25, 0), -1);
  assert.equal(latestTurn(0, 25, 0), 0);
  assert.equal(latestTurn(24, 25, 0), 0);
  assert.equal(latestTurn(25, 25, 0), 25);
  assert.equal(latestTurn(2, 15, 3), -1);
  assert.equal(latestTurn(3, 15, 3), 3);
  assert.equal(latestTurn(20, 15, 3), 18);
});

test("the client marks are five named single paths", () => {
  assert.equal(CLIENT_MARKS.length, 5);
  assert.equal(new Set(CLIENT_MARKS.map((mark) => mark.name)).size, 5);
  for (const mark of CLIENT_MARKS) {
    assert.match(mark.path, /^[MmLlHhVvCcSsQqTtAaZz0-9.,\s-]+$/, mark.name);
    assert.match(mark.slug, /^[a-z0-9]+$/, mark.name);
  }
});

test("the call picture renders every mark by name, the services, and a real charge", () => {
  const html = renderToStaticMarkup(<ClientFlow />);
  for (const mark of CLIENT_MARKS) assert.match(html, new RegExp(`aria-label="${mark.name}"`));
  for (const entry of FLOW_SERVICES) assert.ok(html.includes(entry.id), entry.id);
  assert.match(html, /Works with any MCP client/);
  assert.match(html, /Your API/);
  assert.match(html, /\+0\.01 MEC/);
});

test("highlighting never changes the code", () => {
  for (const [code, language] of [[SERVICE_SNIPPET, "ts"], [WEBSITE_SNIPPET, "ts"], [AGENT_SNIPPET, "shell"]] as const) {
    const lines = highlight(code, language);
    assert.deepEqual(
      lines.map((tokens) => tokens.map((token) => token.text).join("")),
      code.split("\n"),
      language,
    );
  }
  const ts = highlight(SERVICE_SNIPPET, "ts").flat();
  for (const kind of ["keyword", "string", "number", "call", "comment", "type"] as const) {
    assert.ok(ts.some((token) => token.kind === kind), `the service sample has a ${kind}`);
  }
  const shell = highlight(AGENT_SNIPPET, "shell").flat();
  for (const kind of ["command", "flag", "comment", "string"] as const) {
    assert.ok(shell.some((token) => token.kind === kind), `the agent sample has a ${kind}`);
  }
});

/** Every `.ts` file under a directory. */
function sources(directory: string): string[] {
  const found: string[] = [];
  for (const entry of readdirSync(directory)) {
    const path = join(directory, entry);
    if (statSync(path).isDirectory()) found.push(...sources(path));
    else if (path.endsWith(".ts") && !path.includes("/generated/")) found.push(path);
  }
  return found;
}

test("the service sample imports only names the SDK exports, under its npm name", () => {
  const imports = [...SERVICE_SNIPPET.matchAll(/from "([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(imports, ["hono", "@trytabai/sdk"]);
  assert.doesNotMatch(SERVICE_SNIPPET + AGENT_SNIPPET + WEBSITE_SNIPPET, /@tabai\//, "the workspace name never shows");
  const block = /import \{([^}]+)\} from "@trytabai\/sdk"/.exec(SERVICE_SNIPPET)?.[1] ?? "";
  const names = block
    .split(",")
    .map((name) => name.replace(/^\s*type\s+/, "").trim())
    .filter((name) => name !== "");
  assert.ok(names.length >= 10, "the import list was read");
  const surface = ["sdk", "chain", "shared"]
    .flatMap((pkg) => sources(join("..", "..", "packages", pkg, "src")))
    .map((path) => readFileSync(path, "utf8"))
    .join("\n");
  for (const name of names) {
    const exported = new RegExp(`export (?:async )?(?:function|class|const|interface|type) ${name}\\b|export \\{[^}]*\\b${name}\\b[^}]*\\}`);
    assert.match(surface, exported, `${name} is exported`);
  }
  // The price and tool are the docs' own example for billing an API.
  const docs = readFileSync(join("..", "docs", "content", "docs", "services", "bill-your-api.mdx"), "utf8");
  assert.match(docs, /"tool": "lookup", "unitPrice": "500000"/);
});

test("the agent sample names exactly the clients tab connect takes, and the four MCP tools", () => {
  const config = readFileSync(join("..", "..", "packages", "sdk", "src", "cli", "client-config.ts"), "utf8");
  const ids = /MCP_CLIENT_IDS = \[([^\]]+)\]/.exec(config)?.[1]?.match(/"[^"]+"/g)?.map((id) => id.slice(1, -1)) ?? [];
  assert.equal(ids.length, 5);
  const shown = [
    /tab connect --client ([a-z-]+)/.exec(AGENT_SNIPPET)?.[1],
    ...(/takes ([a-z-, ]+) or ([a-z-]+)/.exec(AGENT_SNIPPET)?.slice(1).join(", ").split(", ") ?? []),
  ];
  assert.deepEqual([...shown].sort(), [...ids].sort());
  for (const tool of ["tab_discover", "tab_status", "tab_call", "tab_settle"]) {
    assert.ok(AGENT_SNIPPET.includes(tool), tool);
  }
  const agents = renderToStaticMarkup(<DeveloperSection docsUrl={DOCS} />);
  for (const name of ["Claude Code", "Claude Desktop", "Cursor", "Windsurf", "VS Code"]) assert.ok(agents.includes(`>${name}</li>`), name);
  assert.match(AGENT_SNIPPET, /npx -y @trytabai\/sdk mcp/);
  assert.match(AGENT_SNIPPET, /npm install -g @trytabai\/sdk/);
});

test("the website sample imports what the SDK's connect module exports, and names the element it registers", () => {
  assert.deepEqual([...WEBSITE_SNIPPET.matchAll(/from "([^"]+)"/g)].map((match) => match[1]), ["express", "@trytabai/sdk/connect", "./your-sessions.js"]);
  const module = readFileSync(join("..", "..", "packages", "sdk", "src", "connect", "index.ts"), "utf8");
  for (const name of ["createTabConnect", "expressConnect"]) assert.match(module, new RegExp(`export \\{[^}]*\\b${name}\\b[^}]*\\}`), name);
  const element = readFileSync(join("..", "..", "packages", "sdk", "src", "button", "element.ts"), "utf8");
  assert.match(element, /PAY_WITH_TAB = "pay-with-tab"/);
  assert.match(WEBSITE_SNIPPET, /<pay-with-tab plan="pro">/);
});

test("the developer section links npm, the right docs pages and the app, for every audience", () => {
  const agents = renderToStaticMarkup(<DeveloperSection docsUrl={`${DOCS}/`} />);
  assert.ok(agents.includes(`href="${NPM_URL}"`));
  assert.ok(agents.includes(`href="${DOCS}/agents/cli"`));
  assert.ok(agents.includes('href="/agents"'));
  assert.match(agents, /One line gives your agent four tools\./);
  const services = renderToStaticMarkup(<DeveloperSection docsUrl={DOCS} initial="services" />);
  assert.ok(services.includes(`href="${DOCS}/services/bill-your-api"`));
  assert.ok(services.includes('href="/services/new"'));
  assert.match(services, /Register a service/);
  assert.match(services, /tabPostPaid/);
  const websites = renderToStaticMarkup(<DeveloperSection docsUrl={DOCS} initial="websites" />);
  assert.ok(websites.includes(`href="${DOCS}/kit/pay-with-tab"`));
  assert.match(websites, /createTabConnect/);
  // The three adapters the package ships, by the names it exports them under.
  const adapters = readFileSync(join("..", "..", "packages", "sdk", "src", "server", "index.ts"), "utf8");
  for (const [name, file] of [["Hono", "hono"], ["Express", "express"], ["Next.js", "next"]] as const) {
    assert.ok(services.includes(`>${name}</li>`), name);
    assert.match(adapters, new RegExp(`adapters/${file}\\.js`), file);
  }
});

test("no em dash in the landing page or its parts", () => {
  const files = [
    "app/page.tsx",
    "components/motion/client-flow.tsx",
    "components/motion/client-marks.ts",
    "components/motion/animated-beam.tsx",
    "components/shell/developer-section.tsx",
    "components/shell/developer-snippets.ts",
    "components/shell/code-tokens.ts",
    "components/shell/section-heading.tsx",
    "components/shell/hero.tsx",
  ];
  for (const file of files) assert.doesNotMatch(readFileSync(file, "utf8"), /\u2014/, file);
});
