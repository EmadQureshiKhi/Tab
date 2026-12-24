/**
 * Shared test fixtures: the task records, the recorded Messages API answer,
 * an Anthropic client over a recorded fetch (no network, no key), and a fake
 * ME ID reader for the people in the records.
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import Anthropic from "@anthropic-ai/sdk";
import { err, ok, type Result } from "@tabai/shared";
import type { MeIdLookup, MeIdReader } from "@trytabai/explain";

import type { DraftRequest } from "../src/drafter.js";

const here = dirname(fileURLToPath(import.meta.url));

export const TASKS_CSV = readFileSync(join(here, "fixtures", "tasks.csv"), "utf8");
export const RECORDED = JSON.parse(readFileSync(join(here, "fixtures", "anthropic-draft-response.json"), "utf8")) as Record<string, unknown>;

/** A key-shaped string that is not a key; tests assert it never reaches a log. */
export const FAKE_KEY = "sk-ant-test-0000-this-is-not-a-real-key";

export const PEOPLE = {
  amina: "me1l0humnt28qy3v6dsqcmeksvxe2faduudsr43ju",
  brian: "me17sfe08pvy0put5wfckg5k7luw0rjt777jeurtn",
  chao: "me15a2l5rvth5pcegm62qxyd7mxphvc5qnx6txs2h",
  dalia: "me1hwervl7yek2dqq8lj3tknxeayecj94klpf7yuw",
  esi: "me1c4e56acux8zgvlna0myuxjddcm9fslqqh86gld",
  farid: "me1s09ckun8lnqyemxy9vcrm38svdrh5ukysfzxfq",
  gwen: "me1yn5k70366vvm6fv3lsdv0e9p3c28496y9rffs5",
  hugo: "me1dh9rll6pahugsdar6gk28fxwpl36n2np3j2q8f",
  ines: "me1tl4cu2hpddnmjks8gln5wf26x0cp6fz0adrtqr",
  intruder: "me168tramf5k48ceuupc8ru7sz98ckgl5dm87g8pa",
} as const;

export const DRAFT_REQUEST: DraftRequest = {
  csv: TASKS_CSV,
  rule: "equal shares, organisers 10 percent",
  pool: "200000000",
  denom: "umec",
  region: "me_earth",
  min_kyc: 1,
  round_id: 1,
  split_version: 1,
};

/** The recorded answer's lines. */
export function recordedLines(): { address: string; amount: string; reason: string }[] {
  const content = RECORDED["content"] as { type: string; text?: string }[];
  const text = content.find((block) => block.type === "text")?.text ?? "{}";
  return (JSON.parse(text) as { lines: { address: string; amount: string; reason: string }[] }).lines;
}

/** The recorded message with its structured text replaced (any JSON value, or raw text) and fields overridden. */
export function messageWith(output: unknown, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const content = (RECORDED["content"] as { type: string }[]).map((block) =>
    block.type === "text" ? { ...block, text: typeof output === "string" ? output : JSON.stringify(output) } : block,
  );
  return { ...RECORDED, content, ...overrides };
}

export interface Captured {
  readonly url: string;
  readonly headers: Record<string, string>;
  readonly body: Record<string, unknown>;
}

/** An SDK client whose every request is answered by `respond`; requests are captured. */
export function mockAnthropic(respond: (request: Captured) => { status: number; body: unknown; headers?: Record<string, string> }): {
  client: Anthropic;
  requests: Captured[];
} {
  const requests: Captured[] = [];
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    const request: Captured = { url: String(input), headers, body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown> };
    requests.push(request);
    const answer = respond(request);
    return new Response(JSON.stringify(answer.body), {
      status: answer.status,
      headers: { "content-type": "application/json", "request-id": `req_${requests.length}`, ...(answer.headers ?? {}) },
    });
  };
  return { client: new Anthropic({ apiKey: FAKE_KEY, fetch, maxRetries: 0 }), requests };
}

const active = (did: string, address: string, extra: Partial<{ kyc_level: 0 | 1 | 2 | 3 | 4 | 5; region: string; status: "active" | "inactive" }> = {}): MeIdLookup => ({
  found: true,
  record: { did, address, status: "active", kyc_level: 2, region: "me_earth", ...extra },
});

/** ME IDs of the people in the records: Hugo is in another region, Ines has none. */
export function peopleMeIds(): Record<string, MeIdLookup | "fail"> {
  return {
    [PEOPLE.amina]: active("3100000000001", PEOPLE.amina),
    [PEOPLE.brian]: active("3100000000002", PEOPLE.brian),
    [PEOPLE.chao]: active("3100000000003", PEOPLE.chao),
    [PEOPLE.dalia]: active("3100000000004", PEOPLE.dalia, { kyc_level: 3 }),
    [PEOPLE.esi]: active("3100000000005", PEOPLE.esi),
    [PEOPLE.farid]: active("3100000000006", PEOPLE.farid),
    [PEOPLE.gwen]: active("3100000000007", PEOPLE.gwen, { kyc_level: 1 }),
    [PEOPLE.hugo]: active("3100000000008", PEOPLE.hugo, { region: "ken" }),
  };
}

export class FakeMeIds implements MeIdReader {
  readonly reads: string[] = [];
  private readonly table: Record<string, MeIdLookup | "fail">;

  constructor(table: Record<string, MeIdLookup | "fail"> = peopleMeIds()) {
    this.table = table;
  }

  async read(address: string): Promise<Result<MeIdLookup>> {
    this.reads.push(address);
    const entry = this.table[address];
    if (entry === "fail") return err({ category: "UPSTREAM", code: "ME_ID_UNREADABLE", message: "ME ID read answered HTTP 503", retryable: true });
    return ok(entry ?? { found: false });
  }
}
