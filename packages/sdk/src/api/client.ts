/**
 * `createTabApi`: Tab's data API as typed calls. Reading needs no key.
 *
 *     const api = createTabApi({ network: "testnet" });
 *     const services = await api.listServices({ tier: "curated" });
 *     if (services.ok) for (const service of services.value.data) console.log(service.serviceId);
 *
 * There is one method per operation of the OpenAPI document, named as there,
 * taking its path and query parameters in one object. A list answers
 * `nextCursor`, which is the next page's `after`. `events` keeps up with
 * everything that happens, from a place you save.
 */

import { ok, type Result, type TabError } from "@tabai/shared";

import { validationError } from "../errors.js";
import { request, type TabApiTarget } from "./fetch.js";
import { API_PATHS, type Event, type EventType, type Operations } from "./schema.js";

type Params<K extends keyof Operations> = Operations[K]["params"];
type Read<K extends keyof Operations> = Record<never, never> extends Params<K>
  ? (params?: Params<K>) => Promise<Result<Operations[K]["answer"]>>
  : (params: Params<K>) => Promise<Result<Operations[K]["answer"]>>;

export interface TabApiClient extends Readonly<{ [K in keyof Operations]: Read<K> }> {
  /**
   * Every event from `after` on, oldest first, each once, for as long as you
   * keep reading; it waits for new ones. A read that may work the next time is
   * tried again; any other error is yielded and ends it.
   *
   *     for await (const next of api.events({ after: saved, types: ["round.*"], onCursor: save })) {
   *       if (!next.ok) throw new Error(next.error.message);
   *       await handle(next.value);
   *     }
   */
  events(options?: TabEventsOptions): AsyncGenerator<Result<Event>, void, void>;
}

export interface TabEventsOptions {
  /**
   * The place you saved: `onCursor`'s, or an event's `cursor`. Without one it
   * begins with the first event there is; `latest` begins with the next one.
   */
  readonly after?: string | undefined;
  /** Event types, or families such as `round.*`. Every type without it. */
  readonly types?: readonly (EventType | `${string}.*`)[];
  readonly service?: string;
  readonly did?: string;
  readonly round?: number;
  /**
   * Told the place reached whenever everything before it was yielded and taken.
   * Save it, and hand it to `after` when you start again: nothing is missed or
   * repeated, also when no event has matched yet.
   */
  readonly onCursor?: (cursor: string) => unknown;
  /** Told of each failed read before the next try. */
  readonly onRetry?: (error: TabError, waitMs: number) => void;
  /** `false` ends at the newest event instead of waiting for more. */
  readonly follow?: boolean;
  /** How often to ask once it has caught up. Defaults to 5 seconds. */
  readonly pollMs?: number;
  readonly signal?: AbortSignal;
}

const FIRST_WAIT_MS = 1_000;
const LONGEST_WAIT_MS = 60_000;
/** How many failed reads in a row end a run that does not follow. */
const TRIES = 5;

/** Sleeps, or stops at once when the signal says so. */
const pause = (ms: number, signal: AbortSignal | undefined): Promise<void> =>
  new Promise((resolve) => {
    if (signal?.aborted === true) return resolve();
    const done = (): void => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    signal?.addEventListener("abort", done);
  });

/** An operation's URL: its path with its parameters in place, and the rest as the query. */
function urlOf(name: keyof Operations, given: Readonly<Record<string, unknown>>): Result<string> {
  const query = new URLSearchParams();
  const inPath = new Map<string, string>();
  const path = API_PATHS[name];
  for (const [key, value] of Object.entries(given)) {
    if (value === undefined || value === null) continue;
    if (path.includes(`{${key}}`)) inPath.set(key, encodeURIComponent(String(value)));
    else query.set(key, String(value));
  }
  const missing = [...path.matchAll(/\{(\w+)\}/g)].map((match) => match[1] as string).find((key) => (inPath.get(key) ?? "") === "");
  if (missing !== undefined) return validationError("PARAMETER_MISSING", `${name} needs \`${missing}\``, { details: { field: missing } });
  const url = path.replace(/\{(\w+)\}/g, (_, key: string) => inPath.get(key) as string);
  return ok(query.size === 0 ? url : `${url}?${query.toString()}`);
}

/** A client of Tab's own API on `network`, or of another deployment at `baseUrl`. */
export function createTabApi(target: TabApiTarget): TabApiClient {
  const read = async (name: keyof Operations, params: Readonly<Record<string, unknown>> = {}): Promise<Result<unknown>> => {
    const url = urlOf(name, params);
    return url.ok ? request(target, "GET", url.value) : url;
  };
  const reads = Object.fromEntries(
    Object.keys(API_PATHS).map((name) => [name, (params?: Readonly<Record<string, unknown>>) => read(name as keyof Operations, params)]),
  ) as unknown as { [K in keyof Operations]: Read<K> };

  async function* events(options: TabEventsOptions = {}): AsyncGenerator<Result<Event>, void, void> {
    const { types, service, did, round, signal, follow = true, pollMs = 5_000 } = options;
    let { after } = options;
    let failures = 0;
    // A function, because the signal changes while this waits.
    const stopped = (): boolean => signal?.aborted === true;
    while (!stopped()) {
      const page = await reads.listEvents({ after, type: types?.join(","), service, did, round, limit: 200 });
      if (stopped()) return;
      if (!page.ok) {
        failures += 1;
        if (!page.error.retryable || (!follow && failures >= TRIES)) {
          yield page;
          return;
        }
        const wait = Math.max(page.error.retryAfterMs ?? 0, Math.min(LONGEST_WAIT_MS, FIRST_WAIT_MS * 2 ** Math.min(failures - 1, 10)));
        options.onRetry?.(page.error, wait);
        await pause(wait, signal);
        continue;
      }
      failures = 0;
      for (const event of page.value.data) {
        yield ok(event);
        if (stopped()) return;
      }
      if (page.value.nextCursor !== after) {
        after = page.value.nextCursor;
        await options.onCursor?.(after);
      }
      if (page.value.hasMore) continue;
      if (!follow) return;
      await pause(pollMs, signal);
    }
  }

  return { ...reads, events };
}
