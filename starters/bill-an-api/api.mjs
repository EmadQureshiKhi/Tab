import { createServer } from "node:http";

import { BadRequest } from "./tools.mjs";

const MAX_BODY = 64 * 1024;

/** The tool a path asks for: `/meter/forecast` asks for `forecast`. A caller can send something that is no address at all, which asks for none. */
export const toolOf = (url) => /^\/meter\/([^/]+)$/.exec(URL.parse(url, "http://localhost")?.pathname ?? "")?.[1];

const answer = (response, status, body) => {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
};

async function bodyOf(request) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > MAX_BODY) throw new BadRequest("the body is too large");
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    if (typeof body === "object" && body !== null && !Array.isArray(body)) return body;
  } catch {
    // Falls through to the one message a caller can act on.
  }
  throw new BadRequest("send a JSON object");
}

/** The server. `billed` runs first for every tool: it lets a call through only when its caller can be charged. */
export function createApi({ billed, tools }) {
  return createServer(async (request, response) => {
    if (request.url === "/health") return answer(response, 200, { ok: true });
    const name = toolOf(request.url);
    if (request.method !== "POST" || name === undefined || !Object.hasOwn(tools, name)) return answer(response, 404, { error: "POST /meter/<tool>", tools: Object.keys(tools) });
    let body;
    try {
      // Before billing: a caller's signature is good for a few minutes, and a slow upload must not use them up.
      body = await bodyOf(request);
    } catch (error) {
      return answer(response, 400, { error: error instanceof BadRequest ? error.message : "the request was cut off" });
    }
    return billed(request, response, async () => {
      try {
        answer(response, 200, await tools[name](body));
      } catch (error) {
        if (error instanceof BadRequest) return answer(response, 400, { error: error.message });
        console.error(error);
        answer(response, 500, { error: "this did not work, and you were not charged" });
      }
    });
  });
}
