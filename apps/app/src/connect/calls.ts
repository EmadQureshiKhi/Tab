/**
 * The two places the approval page calls from the person's browser: Tab's relay,
 * where a website or an agent left its request, and the website's own server.
 *
 * Neither is trusted with anything. The request is signed, the website's answers
 * are checked against the key of the request, and what a call says when it is
 * refused is shown as text and never followed.
 */

import { readCapped } from "@trytabai/me/proxy";
import { err, ok, type Result, type TabError } from "@tabai/shared";

/** A request as the relay serves it. */
export interface RelayedRequest {
  readonly code: string;
  /** The signed text. */
  readonly payload: string;
  readonly publicKey: string;
  readonly signature: string;
  readonly status: "open" | "declined" | "expired";
  readonly expiresAt: number;
}

export interface Relay {
  read(code: string): Promise<Result<RelayedRequest>>;
  /** Says which ME ID wants to approve, for whoever left the request to consent to. */
  ask(code: string, did: string): Promise<Result<{ readonly signature: string | null }>>;
  /** The consent for that ME ID, `null` until it was given. */
  person(code: string, did: string): Promise<Result<{ readonly signature: string | null }>>;
  decline(code: string): Promise<Result<unknown>>;
}

export type Fetch = (url: string, init: RequestInit) => Promise<Response>;

const MAX_ANSWER_BYTES = 32 * 1024;
const unreachable = (message: string): TabError => ({ category: "UNAVAILABLE", code: "UNREACHABLE", message, retryable: true });

interface Call {
  readonly method: "GET" | "POST";
  readonly body?: unknown;
  readonly timeoutMs: number;
  /** Who is called, for the words when nobody answers. */
  readonly who: string;
}

/** One call that carries nothing of the person's: no cookie, no page address, and no redirect followed. */
async function call(fetchImpl: Fetch, url: string, { method, body, timeoutMs, who }: Call): Promise<Result<Record<string, unknown>>> {
  let status: number;
  let text: string | undefined;
  try {
    const response = await fetchImpl(url, {
      method,
      credentials: "omit",
      referrerPolicy: "no-referrer",
      redirect: "error",
      cache: "no-store",
      headers: { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }) },
      signal: AbortSignal.timeout(timeoutMs),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    status = response.status;
    text = await readCapped(response.body, MAX_ANSWER_BYTES, response.headers.get("content-length"));
  } catch {
    return err(unreachable(`${who} did not answer.`));
  }
  let answer: unknown;
  try {
    answer = JSON.parse(text ?? "");
  } catch {
    return err(unreachable(`${who} answered with something Tab cannot read (HTTP ${status}).`));
  }
  if (typeof answer !== "object" || answer === null) return err(unreachable(`${who} answered with something Tab cannot read (HTTP ${status}).`));
  const { error } = answer as { error?: { category?: unknown; code?: unknown; message?: unknown } };
  if (status >= 200 && status < 300 && error === undefined) return ok(answer as Record<string, unknown>);
  return err({
    category: "UPSTREAM",
    code: typeof error?.code === "string" ? error.code : `HTTP_${status}`,
    message: typeof error?.message === "string" ? error.message.slice(0, 300) : `${who} answered HTTP ${status}.`,
    retryable: status >= 500 || status === 429,
  });
}

/** The relay at `base`, the data API of the network on screen. */
export function createRelay(base: string, fetchImpl: Fetch = (url, init) => fetch(url, init)): Relay {
  const at = async <T>(method: "GET" | "POST", path: string, body?: unknown): Promise<Result<T>> => {
    const answer = await call(fetchImpl, `${base}/v1/connect/requests/${path}`, { method, timeoutMs: 15_000, who: "Tab's relay", ...(body === undefined ? {} : { body }) });
    return answer.ok ? ok(answer.value["data"] as T) : answer;
  };
  return {
    read: (code) => at("GET", encodeURIComponent(code)),
    ask: (code, did) => at("POST", `${encodeURIComponent(code)}/people`, { did }),
    person: (code, did) => at("GET", `${encodeURIComponent(code)}/people/${encodeURIComponent(did)}`),
    decline: (code) => at("POST", `${encodeURIComponent(code)}/decline`),
  };
}

/** What a website's own server is asked, at the address its request names. */
export interface Site {
  /** The key's consent for one ME ID, hex. */
  consent(did: string): Promise<Result<string>>;
  /** Its proof, hex, that the request came from it: it signs `challenge` with the key of the request. */
  prove(challenge: string): Promise<Result<string>>;
  /** Tells it that the approval is on chain, so it can finish its side. */
  landed(): Promise<Result<{ readonly state: string }>>;
}

export function createSite(answerUrl: string, ref: string, fetchImpl: Fetch = (url, init) => fetch(url, init)): Site {
  const who = new URL(answerUrl).host;
  const say = (body: Record<string, string>, timeoutMs: number): Promise<Result<Record<string, unknown>>> => call(fetchImpl, answerUrl, { method: "POST", body: { ref, ...body }, timeoutMs, who });
  const signed = async (answer: Promise<Result<Record<string, unknown>>>): Promise<Result<string>> => {
    const read = await answer;
    if (!read.ok) return read;
    const { signature } = read.value;
    return typeof signature === "string" ? ok(signature) : err(unreachable(`${who} answered without a signature.`));
  };
  return {
    consent: (did) => signed(say({ type: "consent", did }, 10_000)),
    prove: (challenge) => signed(say({ type: "prove", challenge }, 8_000)),
    landed: async () => {
      // Finishing takes the website a transaction or two.
      const answer = await say({ type: "landed" }, 45_000);
      return answer.ok ? ok({ state: String(answer.value["state"]) }) : answer;
    },
  };
}
