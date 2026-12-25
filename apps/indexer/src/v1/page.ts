/** `/v1` for people: every route with one example that works on this index, and the few rules that hold for all. */

import type { Row } from "../reads.js";
import type { Sql } from "../db.js";
import type { Route, Sample } from "./routes.js";
import { CONNECT_ROUTES } from "./connect-routes.js";
import { WEBHOOK_ROUTES } from "./webhook-routes.js";

const escape = (text: string): string => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
/** Escaped, with `code` spans. */
const prose = (text: string): string => escape(text).replace(/`([^`]+)`/g, "<code>$1</code>");

/** Stands where the index holds nothing to show yet; an example with it in is not linked. */
const NONE = "~none~";

/** Values that exist, so an example shows a real answer. */
export async function readSample(sql: Sql): Promise<Sample> {
  const first = async (query: Promise<readonly Row[]>): Promise<Row> => (await query)[0] ?? {};
  const tab = await first(sql`SELECT did, service_id, denom, agent FROM indexer.delivery ORDER BY height DESC, tx_index DESC, event_index DESC LIMIT 1`);
  const service = await first(sql`SELECT service_id FROM indexer.service ORDER BY service_id LIMIT 1`);
  // Whoever the last delivery is billed to, or before the first one whoever registered first.
  const did = tab["did"] === undefined ? sql`(SELECT did FROM indexer.owner ORDER BY registered_height, did LIMIT 1)` : sql`${String(tab["did"])}`;
  const owner = await first(sql`SELECT did, main FROM indexer.owner WHERE did = ${did}`);
  const agent = await first(sql`SELECT agent FROM indexer.agent WHERE did = ${did} ORDER BY agent LIMIT 1`);
  const round = await first(sql`SELECT round_id FROM indexer.round ORDER BY round_id DESC LIMIT 1`);
  const leaf = await first(sql`SELECT t.round_id, t.address FROM indexer.round_tree_leaf t JOIN indexer.round r
    ON r.round_id = t.round_id AND r.split_version = t.split_version AND r.root = t.root WHERE t.leaf_index = 0 ORDER BY t.round_id DESC LIMIT 1`);
  const payee = await first(sql`SELECT address FROM indexer.payout ORDER BY height DESC LIMIT 1`);
  const orNone = (value: unknown): string => (value === undefined || value === null ? NONE : String(value));
  return {
    service: orNone(tab["service_id"] ?? service["service_id"]),
    did: orNone(owner["did"]),
    address: orNone(owner["main"]),
    agent: orNone(agent["agent"]),
    denom: String(tab["denom"] ?? "umec"),
    tab: [orNone(tab["did"]), orNone(tab["service_id"]), orNone(tab["denom"])],
    round: orNone(round["round_id"]),
    merkleRound: orNone(leaf["round_id"]),
    leaf: orNone(leaf["address"]),
    payee: orNone(payee["address"]),
  };
}

const STYLE = `
:root{color-scheme:light dark;--ink:#16181d;--dim:#565c68;--line:#dfe2e8;--ground:#fff;--code:#f3f4f7;--link:#0b57c2}
@media(prefers-color-scheme:dark){:root{--ink:#e9ebf0;--dim:#a2a8b5;--line:#2c313b;--ground:#111318;--code:#1b1e25;--link:#8ab4ff}}
*{box-sizing:border-box}body{margin:0 auto;padding:40px 20px 80px;max-width:820px;background:var(--ground);color:var(--ink);font:16px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif}
h1{font-size:28px;line-height:1.25;margin:0 0 8px}h2{font-size:19px;margin:44px 0 0;padding-bottom:8px;border-bottom:1px solid var(--line)}
p{margin:8px 0}ul{padding-left:20px;margin:16px 0}li{margin:4px 0}a{color:var(--link)}
code{font:13.5px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:var(--code);padding:2px 5px;border-radius:4px;overflow-wrap:anywhere}
article{padding:16px 0;border-bottom:1px solid var(--line)}article h3{margin:0;font-size:16px;font-weight:600}article h3 code{background:none;padding:0;font-size:15px}
article p{color:var(--dim)}.example{margin-top:6px}.example code{background:var(--code)}`;

export interface PageOptions {
  readonly routes: readonly Route[];
  readonly sample: Sample;
  readonly network: string;
  readonly chainId: string;
  readonly perMinute: number;
  readonly webhooks: boolean;
}

export function htmlPage({ routes, sample, network, chainId, perMinute, webhooks }: PageOptions): string {
  const tags = [...new Set(routes.map((route) => route.tag))];
  const entry = (route: Route): string => {
    const example = `/v1${route.example(sample)}`;
    const cost = route.cost === 1 ? "" : ` Costs ${route.cost} points.`;
    const link = example.includes(NONE) ? "No example yet: this index holds none." : `<a href="${escape(example)}"><code>${escape(example)}</code></a>`;
    return `<article><h3><code>GET /v1${escape(route.path)}</code></h3><p>${prose(route.summary)}${route.notes === undefined ? "" : ` ${prose(route.notes)}`}${cost}</p><p class="example">${link}</p></article>`;
  };
  const hook = (route: { readonly method?: string; readonly path: string; readonly summary: string; readonly notes?: string }): string =>
    `<article><h3><code>${route.method ?? "POST"} /v1${escape(route.path)}</code></h3><p>${prose(route.summary)}${route.notes === undefined ? "" : ` ${prose(route.notes)}`}</p></article>`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Tab data API, ${escape(network)}</title><style>${STYLE}</style></head>
<body>
<h1>Tab data API</h1>
<p>Everything Tab's contracts on ME Network record, readable by anyone. This one reads ${escape(network)}, <code>${escape(chainId)}</code>.</p>
<ul>
<li>The full reference is an OpenAPI 3.1 document: <a href="/v1/openapi.json"><code>/v1/openapi.json</code></a>.</li>
<li>Every answer is <code>{ index, data }</code>, where <code>index</code> says how far the chain has been read.</li>
<li>Lists take <code>limit</code> (up to 200) and <code>after</code>, and answer <code>nextCursor</code>.</li>
<li>Amounts are decimal strings in base units with their denom: <code>100000000 umec</code> is 1 MEC.</li>
<li>Errors are <code>{ error: { category, code, message, retryable } }</code>.</li>
<li>No key is needed. A client has ${perMinute} points a minute, and any web page may call these routes.</li>
</ul>
${tags.map((tag) => `<h2>${escape(tag)}</h2>\n${routes.filter((route) => route.tag === tag).map(entry).join("\n")}`).join("\n")}
<h2>Webhooks</h2>
<p>${webhooks ? "The same events, sent to an https endpoint of yours and signed as the Standard Webhooks specification describes. Each request below is signed with an ME key; <code>tab webhook add</code> of <code>@trytabai/sdk</code> does it for you." : "This deployment does not send webhooks; poll <code>/v1/events</code> instead."}</p>
${webhooks ? WEBHOOK_ROUTES.map(hook).join("\n") : ""}
<h2>Connect</h2>
<p>Where a website or an agent that asks to charge a person, and the page on which the person approves it, meet for a quarter of an hour. <code>@trytabai/sdk/connect</code> speaks it for you.</p>
${CONNECT_ROUTES.map(hook).join("\n")}
</body></html>
`;
}
