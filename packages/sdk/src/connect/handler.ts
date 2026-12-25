/**
 * The addresses a website serves for Tab Connect, all under one path:
 *
 * - `GET  status`  what the signed-in customer has approved, and how a request is doing;
 * - `POST connect` makes a request to approve;
 * - `POST end`     ends an approval;
 * - `POST answer`  what Tab's approval page asks this server;
 * - `GET  button.js` the button itself, for a page without a bundler.
 *
 * The first three are for the website's own pages: they need the website's own
 * session, and the two that change something are refused to any other page. The
 * fourth is called from Tab's page in the customer's browser. It carries no session
 * and needs none: the sealed note in the request says which customer it is about.
 */

import { httpStatusOf, ok, type Result, type TabError } from "@tabai/shared";

import { tabError, validationError } from "../errors.js";
import { defaultLogger, type Logger } from "../logger.js";
import { BUTTON_SOURCE } from "./button-source.js";
import type { Connection, TabConnect } from "./connect.js";
import type { ConnectReasonCode } from "./reasons.js";

/**
 * Who is signed in: the id your app knows them by, and the account they use, for
 * whoever approves to recognise. Give what is theirs alone, such as a confirmed
 * email address: under a name they choose, one customer could pass for another.
 */
export type SignedIn = string | { readonly id: string; readonly account?: string | undefined };

export interface ConnectHandlerOptions<R> {
  /** Reads your own session. Nobody signed in: `null`. */
  readonly customerOf: (request: R) => SignedIn | null | undefined | Promise<SignedIn | null | undefined>;
  readonly logger?: Logger;
}

interface Asked<R> {
  readonly request: R;
  readonly method: string;
  readonly url: URL;
  readonly header: (name: string) => string | null;
  /** The body as text, or `null` when it is larger than anything this takes. */
  readonly body: () => Promise<string | null>;
}

interface Answer {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body: string;
}

const MAX_BODY_BYTES = 8_192;
const JSON_HEADERS = { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", "x-content-type-options": "nosniff" };

const BUTTON_HEADERS = { "content-type": "text/javascript; charset=utf-8", "cache-control": "public, max-age=3600", "x-content-type-options": "nosniff" };

/** What a customer puts right on Tab's home page: paying what is open, unfreezing. Everything else is on the page of the approvals. */
const AT_HOME: ReadonlySet<string | undefined> = new Set<ConnectReasonCode>(["OVERDUE", "CREDIT_USED", "CREDIT_TOO_SMALL", "FROZEN"]);

/** The refusals, besides those with a reason, that whoever is on the page can act on: in their own words, or in these. */
const FOR_THE_PAGE: Readonly<Record<string, string | null>> = {
  ASKED_TOO_OFTEN: null,
  TAB_BUSY: null,
  NOTE_INVALID: null,
  CONNECT_REQUEST_EXPIRED: null,
  ALREADY_APPROVED: null,
  // Only a page that is set up wrong, or somebody else's, meets these: whoever is building it reads them there.
  ORIGIN_REFUSED: null,
  BODY_INVALID: null,
  PLAN_UNKNOWN: null,
  PLAN_MISSING: null,
  ALREADY_CONNECTED: "You approved this already. Load this page again to see it.",
  CANNOT_END_YET: "This cannot be ended from here just now. Stop it in Tab, where you always can.",
};

const json = (status: number, value: unknown, headers: Readonly<Record<string, string>> = {}): Answer => ({ status, headers: { ...JSON_HEADERS, ...headers }, body: JSON.stringify(value) });

/** Amounts are base units, as text: JSON's numbers cannot hold them all. */
const plain = (value: unknown): unknown => JSON.parse(JSON.stringify(value, (_, item: unknown) => (typeof item === "bigint" ? item.toString(10) : item)));

/** Answers a call, or nothing when it is not for one of these addresses. */
function createAnswers<R>(connect: TabConnect, { customerOf, logger = defaultLogger }: ConnectHandlerOptions<R>) {
  const { site } = connect;

  /** The page shows the message as it is, so what is for whoever runs the site, or came from a node or a server, goes to the log and not to a customer. */
  const refuse = (error: TabError, headers?: Readonly<Record<string, string>>): Answer => {
    const words = Object.hasOwn(FOR_THE_PAGE, error.code) ? FOR_THE_PAGE[error.code] : undefined;
    const theirs = words !== undefined || error.details?.["reason"] !== undefined;
    if (!theirs || words) logger.warn("Tab Connect refused a page", { code: error.code, message: error.message });
    const message = theirs ? (words ?? error.message) : error.retryable ? "Tab does not answer just now. Try again in a moment." : "This does not work here just now. Whoever runs this site can see why.";
    return json(httpStatusOf(error), { error: { code: error.code, message } }, headers);
  };

  const readBody = async (asked: Asked<R>): Promise<Result<Record<string, unknown>>> => {
    if (!/^application\/json\b/i.test(asked.header("content-type") ?? "")) return validationError("BODY_INVALID", "send JSON");
    const text = await asked.body();
    if (text === null) return validationError("BODY_INVALID", "the body is too large");
    try {
      const value: unknown = JSON.parse(text === "" ? "{}" : text);
      if (typeof value === "object" && value !== null && !Array.isArray(value)) return ok(value as Record<string, unknown>);
    } catch {
      // Said below.
    }
    return validationError("BODY_INVALID", "the body is not a JSON object");
  };

  const text = (value: unknown): string | undefined => (typeof value === "string" && value !== "" ? value : undefined);

  const viewOf = ({ denom, ...view }: Connection) => {
    const { symbol, decimals } = connect.asset(denom);
    return { ...view, asset: { denom, symbol, decimals } };
  };

  const inTab = (page: "home" | "agents"): string => `${site.appUrl}/${page}?chain=${encodeURIComponent(connect.chainId)}`;

  /** For the website's own pages. */
  const own = async (asked: Asked<R>, route: "status" | "connect" | "end"): Promise<Answer> => {
    if (route !== "status") {
      const from = asked.header("origin");
      if (from !== site.origin) {
        return refuse(tabError("AUTHORISATION", "ORIGIN_REFUSED", `this is called from ${site.origin} only${from === null ? "" : `, and this page is at ${from}: set siteUrl to where your pages are`}`));
      }
    }
    const signedIn = await customerOf(asked.request);
    if (signedIn === null || signedIn === undefined || signedIn === "") return json(401, { error: { code: "NOT_SIGNED_IN", message: "Sign in here first." } });
    const { id, account } = typeof signedIn === "string" ? { id: signedIn, account: undefined } : signedIn;

    if (route === "status") {
      const plan = text(asked.url.searchParams.get("plan"));
      const ticket = text(asked.url.searchParams.get("ticket"));
      // Asked to wait, it answers once the approval can be used: a host that stops a function after its answer needs that.
      const wait = asked.url.searchParams.get("wait") === "1";
      const [connection, offer, progress, owed] = await Promise.all([
        connect.connection(id, { plan, wait }),
        connect.offer({ plan }),
        ticket === undefined ? undefined : connect.progress(id, ticket),
        // Somebody at an approval asks every few seconds, and what they owe is not what they look at.
        ticket === undefined ? connect.owed(id, { plan }) : undefined,
      ]);
      if (!connection.ok) return refuse(connection.error);
      if (!offer.ok) return refuse(offer.error);
      if (progress !== undefined && !progress.ok) logger.warn("a request to connect could not be looked at", { code: progress.error.code, message: progress.error.message });
      if (owed !== undefined && !owed.ok) logger.warn("what a customer owes could not be read", { code: owed.error.code, message: owed.error.message });
      const due = owed?.ok === true ? owed.value : null;
      const { denom, ...terms } = offer.value;
      const { symbol, decimals } = connect.asset(denom);
      return json(
        200,
        plain({
          chain: connect.chainId,
          service: connect.serviceId,
          offer: { ...terms, asset: { denom, symbol, decimals } },
          connection: { ...viewOf(connection.value), owed: due === null || due.amount === 0n ? null : { amount: due.amount, settleBy: due.settleBy, overdue: due.overdue } },
          request: progress?.ok === true ? progress.value : null,
          manageUrl: inTab(AT_HOME.has(connection.value.reason?.code) ? "home" : "agents"),
          settleUrl: inTab("home"),
        }),
      );
    }

    const body = await readBody(asked);
    if (!body.ok) return refuse(body.error);
    const plan = text(body.value["plan"]);
    if (route === "connect") {
      const made = await connect.invite(id, { plan, account, again: body.value["again"] === true });
      return made.ok ? json(200, made.value) : refuse(made.error);
    }
    const ended = await connect.end(id, { plan });
    return ended.ok ? json(200, plain({ connection: viewOf(ended.value) })) : refuse(ended.error);
  };

  /** For Tab's approval page, on its own origin. */
  const tabs = async (asked: Asked<R>): Promise<Answer> => {
    const cors = { "access-control-allow-origin": site.appUrl, vary: "Origin" };
    if (asked.method === "OPTIONS") {
      return { status: 204, headers: { ...cors, "access-control-allow-methods": "POST", "access-control-allow-headers": "content-type", "access-control-max-age": "600" }, body: "" };
    }
    if (asked.header("origin") !== site.appUrl) return refuse(tabError("AUTHORISATION", "ORIGIN_REFUSED", `this is called from ${site.appUrl} only`), cors);
    const body = await readBody(asked);
    if (!body.ok) return refuse(body.error, cors);
    const { type } = body.value;
    const [ref, did, challenge] = [text(body.value["ref"]), text(body.value["did"]), text(body.value["challenge"])];
    let answer: Result<unknown>;
    if (type === "consent" && ref !== undefined && did !== undefined) answer = await connect.consent(ref, did);
    else if (type === "prove" && ref !== undefined && challenge !== undefined) answer = connect.prove(ref, challenge);
    else if (type === "landed" && ref !== undefined) {
      const landed = await connect.landed(ref);
      answer = landed.ok ? ok({ state: landed.value.state, reason: landed.value.reason }) : landed;
    } else answer = validationError("BODY_INVALID", "ask for `consent` with ref and did, `prove` with ref and challenge, or say `landed` with ref");
    return answer.ok ? json(200, answer.value, cors) : refuse(answer.error, cors);
  };

  const ROUTES: Readonly<Record<string, { readonly methods: readonly string[]; readonly answer: (asked: Asked<R>) => Promise<Answer> }>> = {
    status: { methods: ["GET"], answer: (asked) => own(asked, "status") },
    connect: { methods: ["POST"], answer: (asked) => own(asked, "connect") },
    end: { methods: ["POST"], answer: (asked) => own(asked, "end") },
    answer: { methods: ["POST", "OPTIONS"], answer: tabs },
    "button.js": { methods: ["GET"], answer: async () => ({ status: 200, headers: BUTTON_HEADERS, body: BUTTON_SOURCE }) },
  };

  const routeOf = ({ pathname }: URL) => {
    const name = pathname.startsWith(`${site.path}/`) ? pathname.slice(site.path.length + 1) : "";
    return Object.hasOwn(ROUTES, name) ? ROUTES[name] : undefined;
  };

  return {
    /** Whether one of these addresses is meant. */
    isFor: (url: URL): boolean => routeOf(url) !== undefined,
    async answer(asked: Asked<R>): Promise<Answer> {
      const route = routeOf(asked.url);
      if (route === undefined) return refuse(tabError("NOT_FOUND", "NOT_FOUND", "there is nothing at this address"));
      if (!route.methods.includes(asked.method)) return json(405, { error: { code: "METHOD_NOT_ALLOWED", message: `use ${route.methods[0]}` } }, { allow: route.methods.join(", ") });
      try {
        return await route.answer(asked);
      } catch (thrown) {
        logger.error("Tab Connect could not answer a call", { address: asked.url.pathname, message: String(thrown) });
        return json(500, { error: { code: "INTERNAL", message: "Something went wrong here. Try again in a moment." } });
      }
    },
  };
}

/** The addresses of Tab Connect for anything that speaks `Request` and `Response`: Hono, Next.js, Bun, Deno, a worker. */
export function connectHandler(connect: TabConnect, options: ConnectHandlerOptions<Request>): (request: Request) => Promise<Response> {
  const answers = createAnswers(connect, options);
  return async (request) => {
    const { status, headers, body } = await answers.answer({
      request,
      method: request.method,
      url: new URL(request.url),
      header: (name) => request.headers.get(name),
      body: () => textOf(request.body ?? []),
    });
    return new Response(status === 204 ? null : body, { status, headers });
  };
}

/** The request fields the middleware reads. An Express `req`, or a plain `node:http` one, satisfies it. */
export interface ConnectNodeRequest extends AsyncIterable<unknown> {
  readonly method?: string | undefined;
  readonly url?: string | undefined;
  /** Express's address before its router rewrote it. */
  readonly originalUrl?: string | undefined;
  readonly headers: Readonly<Record<string, string | string[] | undefined>>;
  /** What a body parser before this left. */
  readonly body?: unknown;
}

/** The response fields the middleware touches. */
export interface ConnectNodeResponse {
  statusCode: number;
  setHeader(name: string, value: string): unknown;
  end(body?: string): unknown;
}

/**
 * The same addresses for Express and plain `node:http`: `app.use(expressConnect(connect, { customerOf }))`,
 * mounted at the root, after your sessions. Every other address goes to `next`.
 */
export function expressConnect<R extends ConnectNodeRequest>(connect: TabConnect, options: ConnectHandlerOptions<R>): (request: R, response: ConnectNodeResponse, next: (error?: unknown) => void) => void {
  const answers = createAnswers(connect, options);
  return (request, response, next) => {
    // The host is not the caller's to say: only the path and the query are read from here.
    const url = URL.parse(request.originalUrl ?? request.url ?? "/", "http://localhost");
    if (url === null || !answers.isFor(url)) {
      next();
      return;
    }
    answers
      .answer({
        request,
        method: request.method ?? "GET",
        url,
        header: (name) => {
          const value = request.headers[name];
          return (Array.isArray(value) ? value[0] : value) ?? null;
        },
        body: () => bodyOf(request),
      })
      .then(({ status, headers, body }) => {
        response.statusCode = status;
        for (const [name, value] of Object.entries(headers)) response.setHeader(name, value);
        if (status === 204) response.end();
        else response.end(body);
      })
      .catch(next);
  };
}

async function bodyOf(request: ConnectNodeRequest): Promise<string | null> {
  if (typeof request.body === "string") return request.body;
  if (request.body instanceof Uint8Array) return Buffer.from(request.body).toString("utf8");
  if (request.body !== undefined && request.body !== null) return JSON.stringify(request.body);
  return textOf(request);
}

/** A body as text, read no further than the most this takes. */
async function textOf(body: AsyncIterable<unknown> | Iterable<unknown>): Promise<string | null> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of body) {
    const bytes = typeof chunk === "string" ? Buffer.from(chunk) : (chunk as Uint8Array);
    size += bytes.byteLength;
    if (size > MAX_BODY_BYTES) return null;
    chunks.push(bytes);
  }
  return Buffer.concat(chunks).toString("utf8");
}
