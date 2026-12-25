/**
 * The relay of connect requests: `/v1/connect` of Tab's data API. A request is
 * left there and gets a code, and the page on which a person approves and
 * whoever asked reach each other through it. It is trusted with nothing: the
 * request is signed, and the consent is checked by the page and by tab-book.
 */

import { ok, type Result } from "@tabai/shared";

import { request, type TabApiTarget } from "../api/fetch.js";

export interface RelayPerson {
  readonly did: string;
  /** The key's consent for this ME ID, hex, once it was given. */
  readonly signature: string | null;
}

export interface RelayRequest {
  readonly code: string;
  /** The signed text. */
  readonly payload: string;
  readonly publicKey: string;
  readonly signature: string;
  readonly status: "open" | "declined" | "expired";
  /** Whether anybody has looked at it. */
  readonly opened: boolean;
  /** Unix seconds. */
  readonly expiresAt: number;
  /** Who wants to approve it: only for whoever holds the read key. */
  readonly people: readonly RelayPerson[] | null;
}

export interface ConnectRelay {
  create(body: { readonly payload: string; readonly publicKey: string; readonly signature: string; readonly readKeyHash: string }): Promise<Result<{ readonly code: string; readonly expiresAt: number }>>;
  read(code: string, readKey?: string): Promise<Result<RelayRequest>>;
  consent(code: string, did: string, signature: string, readKey: string): Promise<Result<RelayPerson>>;
}

export function createConnectRelay(target: TabApiTarget): ConnectRelay {
  const call = async <T>(method: "GET" | "POST", path: string, body?: unknown, readKey?: string): Promise<Result<T>> => {
    const answer = await request(target, method, `/v1/connect/requests${path}`, body, readKey === undefined ? {} : { authorization: `Bearer ${readKey}` });
    return answer.ok ? ok(answer.value["data"] as T) : answer;
  };
  return {
    create: (body) => call("POST", "", body),
    read: (code, readKey) => call("GET", `/${encodeURIComponent(code)}`, undefined, readKey),
    consent: (code, did, signature, readKey) => call("POST", `/${encodeURIComponent(code)}/consents`, { did, signature }, readKey),
  };
}
