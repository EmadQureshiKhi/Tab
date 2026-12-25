/**
 * The relay of connect requests (`connect.ts` in `@tabai/chain` is the signed
 * text).
 *
 * A website's server and the page on which its customer approves can seldom
 * reach each other: the page may be on another device, and the server on
 * somebody's own machine. Both reach this. The website leaves its signed
 * request and gets a code; the person's page reads it by the code and leaves
 * the ME ID that wants to approve; the website answers with the consent of the
 * request's key for that ME ID.
 *
 * Nothing here is trusted by either side. The request is signed, the consent is
 * checked again by the page and by tab-book, and an approval happens on chain
 * or not at all. What it does hold back is who opened a request: that is read
 * only with the key whose hash came with it.
 */

import { createHash, randomInt, timingSafeEqual } from "node:crypto";

import {
  CONNECT_CODE_LENGTH,
  CONNECT_CODE_LETTERS,
  CONNECT_REQUEST_MAX_AGE_SECS,
  connectKeyBytes,
  readConnectRequest,
  verifyAddAgentConsent,
  verifyConnectRequest,
  type ConnectRequest,
} from "@tabai/chain";
import type { MeNetwork } from "@tabai/shared";

import type { Sql } from "../db.js";
import { missing, refuse, Refusal, unwrapResult } from "../v1/http.js";

export interface NewConnectRequest {
  readonly payload: string;
  readonly publicKey: string;
  readonly signature: string;
  readonly readKeyHash: string;
}

export interface ConnectPerson {
  readonly did: string;
  /** The consent of the request's key for this ME ID, lower-case hex, or `null` until it is given. */
  readonly signature: string | null;
}

export interface ConnectView {
  readonly code: string;
  readonly payload: string;
  readonly publicKey: string;
  readonly signature: string;
  readonly status: "open" | "declined" | "expired";
  readonly opened: boolean;
  readonly expiresAt: number;
  readonly people: readonly ConnectPerson[] | null;
}

/** Holds a request that is left here to an allowance: one its signer left before (`"again"`), a website's, or an agent's. */
export type CountRequest = (what: "again" | "website" | "agent", signer: string) => void;

export interface ConnectApi {
  /** `count` is called with what it is once nothing else is wrong, and may refuse. */
  create(body: NewConnectRequest, count: CountRequest): Promise<{ readonly code: string; readonly expiresAt: number }>;
  /** Whether `readKey` is the one of the request. */
  holdsReadKey(code: string, readKey: string): Promise<boolean>;
  /** The request as anybody sees it, or, `asker`, as whoever made it does. */
  read(code: string, asker: boolean): Promise<ConnectView>;
  ask(code: string, did: string): Promise<ConnectPerson>;
  person(code: string, did: string): Promise<ConnectPerson>;
  consent(code: string, did: string, signature: string): Promise<ConnectPerson>;
  decline(code: string): Promise<ConnectView>;
}

export interface ConnectApiDeps {
  readonly sql: Sql;
  readonly network: MeNetwork;
  /** The tab-book this index reads; requests for any other are refused. */
  readonly book: string | undefined;
  /** Unix seconds. */
  readonly now?: () => number;
}

interface Row {
  readonly code: string;
  readonly payload: string;
  readonly public_key: string;
  readonly signature: string;
  readonly read_key_hash: string;
  readonly opened: boolean;
  readonly declined: boolean;
  readonly expires_at: number | string;
}

/** Different ME IDs one request takes: more than a household, and no use to whoever wants to fill it. */
export const MAX_PEOPLE = 5;
/** How long a row stays after its request ran out, so a page still open learns that it did. */
const KEPT_SECS = 3_600;
/** A clock a little ahead of this one still signs a good request. */
const CLOCK_SLACK_SECS = 60;

const sha256 = (text: string): string => createHash("sha256").update(text, "utf8").digest("hex");
const denied = (code: string, message: string): Refusal => new Refusal({ category: "AUTHORISATION", code, message, retryable: false });
const conflict = (code: string, message: string): Refusal => new Refusal({ category: "CONFLICT", code, message, retryable: false });

const newCode = (): string => Array.from({ length: CONNECT_CODE_LENGTH }, () => CONNECT_CODE_LETTERS.charAt(randomInt(CONNECT_CODE_LETTERS.length))).join("");

/** Deletes the requests that ran out an hour ago or more, and who opened them. */
export async function forgetRequests(sql: Sql, now = Math.floor(Date.now() / 1000)): Promise<void> {
  await sql`DELETE FROM indexer.connect_request WHERE expires_at < ${now - KEPT_SECS}`;
}

export function createConnectApi({ sql, network, book, now = () => Math.floor(Date.now() / 1000) }: ConnectApiDeps): ConnectApi {
  const verified = ({ payload, publicKey, signature }: NewConnectRequest): ConnectRequest => {
    unwrapResult(readConnectRequest(payload), "payload");
    const request = verifyConnectRequest(payload, Buffer.from(publicKey, "hex"), Buffer.from(signature, "hex"));
    if (!request.ok) throw denied("SIGNATURE_INVALID", "the request is not signed by its signer");
    return request.value;
  };

  const find = async (code: string): Promise<Row> => {
    const [row] = await sql<Row[]>`SELECT * FROM indexer.connect_request WHERE code = ${code}`;
    if (row === undefined) throw missing("CONNECT_REQUEST_NOT_FOUND", "no request has this code: it was mistyped, or ran out some time ago");
    return row;
  };
  const statusOf = (row: Row): ConnectView["status"] => (row.declined ? "declined" : Number(row.expires_at) <= now() ? "expired" : "open");
  const open = async (code: string): Promise<Row> => {
    const row = await find(code);
    const status = statusOf(row);
    if (status !== "open") throw conflict(`CONNECT_REQUEST_${status.toUpperCase()}`, status === "declined" ? "this request was declined" : "this request ran out; ask for a new one");
    return row;
  };
  const view = (row: Row, people: readonly ConnectPerson[] | null): ConnectView => ({
    code: row.code,
    payload: row.payload,
    publicKey: row.public_key,
    signature: row.signature,
    status: statusOf(row),
    opened: row.opened,
    expiresAt: Number(row.expires_at),
    people,
  });

  /** On Mainnet an agent asks only for services that were reviewed, by name: a key that may use any could be used for one that was not. */
  const checkAgentServices = async (services: readonly string[] | null): Promise<void> => {
    if (network.key !== "mainnet") return;
    if (services === null) throw denied("SERVICES_UNNAMED", "on Mainnet an agent names the services it asks for, and each is one that Tab's curation has reviewed");
    const reviewed = await sql<{ service_id: string }[]>`SELECT service_id FROM indexer.service WHERE tier = 'curated' AND service_id = ANY(${[...services]})`;
    const not = services.find((id) => !reviewed.some((row) => row.service_id === id));
    if (not !== undefined) throw denied("SERVICE_NOT_CURATED", `on Mainnet an agent may ask only for services Tab's curation has reviewed, and ${not} has not been`);
  };

  /** A website asks only as the operator of its service, and on Mainnet only once the service was reviewed. */
  const checkService = async ({ service, services, signer }: ConnectRequest): Promise<void> => {
    if (service === null) return checkAgentServices(services);
    const [row] = await sql<{ operator: string; tier: string; paused: boolean }[]>`SELECT operator, tier, paused FROM indexer.service WHERE service_id = ${service}`;
    if (row === undefined) throw missing("SERVICE_NOT_FOUND", `${service} is not registered on ${network.chainId} as far as this index has read; a new service shows here within a minute`);
    if (row.operator !== signer) throw denied("OPERATOR_MISMATCH", `${service} is operated by ${row.operator}, and this request is signed by ${signer}`);
    if (row.paused) throw conflict("SERVICE_PAUSED", `${service} is paused, so nobody could be charged by it`);
    if (network.key === "mainnet" && row.tier !== "curated") throw denied("SERVICE_NOT_CURATED", `on Mainnet only services Tab's curation has reviewed may ask people to connect, and ${service} has not been`);
  };

  return {
    async create(body, count) {
      const request = verified(body);
      const at = now();
      if (request.chainId !== network.chainId) throw refuse("payload", `this service relays requests for ${network.chainId}, and this one is for ${request.chainId}`);
      if (request.book !== book) throw refuse("payload", `the request is for the tab-book at ${request.book}, not for ${book ?? "one this service knows"}`);
      if (request.expiresAt <= at) throw refuse("payload", "the request has run out already; sign a new one");
      if (request.issuedAt > at + CLOCK_SLACK_SECS || request.expiresAt > at + CONNECT_REQUEST_MAX_AGE_SECS + CLOCK_SLACK_SECS) throw refuse("payload", "the request is dated in the future; check this machine's clock");
      const digest = sha256(body.payload);
      // Anyone who has opened a request holds its signature. Sent again it is looked up before it is counted, or a
      // stranger could use up its signer's allowance.
      const known = async (): Promise<{ readonly code: string; readonly expiresAt: number } | undefined> => {
        const [same] = await sql<{ code: string; read_key_hash: string }[]>`SELECT code, read_key_hash FROM indexer.connect_request WHERE digest = ${digest}`;
        if (same === undefined) return undefined;
        if (same.read_key_hash !== body.readKeyHash) throw denied("CONNECT_REQUEST_REPLAYED", "this request was left here before, by somebody with another read key; sign a new one");
        return { code: same.code, expiresAt: request.expiresAt };
      };
      const before = await known();
      if (before !== undefined) {
        count("again", request.signer);
        return before;
      }
      await checkService(request);
      count(request.service === null ? "agent" : "website", request.signer);

      await forgetRequests(sql, at);
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const code = newCode();
        const [stored] = await sql<{ code: string }[]>`
          INSERT INTO indexer.connect_request (code, digest, payload, public_key, signature, read_key_hash, created_at, expires_at)
          VALUES (${code}, ${digest}, ${body.payload}, ${body.publicKey}, ${body.signature}, ${body.readKeyHash}, ${at}, ${request.expiresAt})
          ON CONFLICT DO NOTHING RETURNING code`;
        if (stored !== undefined) return { code, expiresAt: request.expiresAt };
        const meanwhile = await known();
        if (meanwhile !== undefined) return meanwhile;
      }
      throw new Refusal({ category: "UNAVAILABLE", code: "CODE_NOT_FOUND", message: "no free code was found; try again", retryable: true });
    },

    async holdsReadKey(code, readKey) {
      const row = await find(code);
      return timingSafeEqual(Buffer.from(sha256(readKey)), Buffer.from(row.read_key_hash));
    },

    async read(code, asker) {
      const row = await find(code);
      if (asker) return view(row, await sql<ConnectPerson[]>`SELECT did, signature FROM indexer.connect_person WHERE code = ${code} ORDER BY asked_at, did`);
      if (!row.opened) await sql`UPDATE indexer.connect_request SET opened = true WHERE code = ${code}`;
      return view(row, null);
    },

    async ask(code, did) {
      await open(code);
      const person = await sql.begin(async (tx) => {
        // Taken in turn, so no more than the limit fit however many ask at once.
        await tx`SELECT 1 FROM indexer.connect_request WHERE code = ${code} FOR UPDATE`;
        await tx`
          INSERT INTO indexer.connect_person (code, did, asked_at) SELECT ${code}, ${did}, ${now()}
          WHERE (SELECT count(*) FROM indexer.connect_person WHERE code = ${code}) < ${MAX_PEOPLE} ON CONFLICT DO NOTHING`;
        return (await tx<ConnectPerson[]>`SELECT did, signature FROM indexer.connect_person WHERE code = ${code} AND did = ${did}`)[0];
      });
      if (person === undefined) throw conflict("TOO_MANY_PEOPLE", `${MAX_PEOPLE} different ME IDs asked to approve this request already; ask for a new one`);
      return person;
    },

    async person(code, did) {
      await open(code);
      const [person] = await sql<ConnectPerson[]>`SELECT did, signature FROM indexer.connect_person WHERE code = ${code} AND did = ${did}`;
      if (person === undefined) throw missing("PERSON_NOT_FOUND", `ME ID ${did} has not asked to approve this request`);
      return person;
    },

    async consent(code, did, signature) {
      const row = await open(code);
      const request = readConnectRequest(row.payload);
      const key = request.ok ? connectKeyBytes(request.value.key) : undefined;
      if (!request.ok || key === undefined) throw new Error("a stored connect request does not read");
      const signed = verifyAddAgentConsent({ chainId: request.value.chainId, book: request.value.book, ownerDid: did }, key, Buffer.from(signature, "hex"));
      if (!signed.ok || !signed.value) throw denied("SIGNATURE_INVALID", `the signature is not the consent of the request's key for ME ID ${did}`);
      const [person] = await sql<ConnectPerson[]>`UPDATE indexer.connect_person SET signature = ${signature} WHERE code = ${code} AND did = ${did} RETURNING did, signature`;
      if (person === undefined) throw missing("PERSON_NOT_FOUND", `ME ID ${did} has not asked to approve this request`);
      return person;
    },

    async decline(code) {
      await open(code);
      const [row] = await sql<Row[]>`UPDATE indexer.connect_request SET declined = true WHERE code = ${code} RETURNING *`;
      if (row === undefined) throw missing("CONNECT_REQUEST_NOT_FOUND", "no request has this code");
      return view(row, null);
    },
  };
}
