/**
 * The keeper's loop and its health surface (Hono, port 44030).
 *
 * - `GET /healthz`: the chain's state ("ok", or "ME Network paused" while no
 *   block arrives), the head and its age, halts in the lookback and when marks
 *   resume, the signer's address and whether it broadcasts, a pending
 *   broadcast, and the last tick's summary. Never a key.
 * - `GET /report`: the last tick's full report.
 * - `POST /tick`: one tick now. Guarded by `KEEPER_SHARED_SECRET` (as
 *   `Authorization: Bearer <secret>` or `X-Keeper-Secret`), refused outright
 *   when no secret is configured, because a tick spends this key's fees.
 *
 * Ticks never overlap: a tick asked for while one runs waits for it and
 * returns its report.
 */

import { Hono } from "hono";

import { runTick, type TickDeps, type TickOptions, type TickReport } from "./tick.js";

export interface KeeperOptions extends TickOptions {
  readonly tickMs: number;
  readonly sharedSecret: string | undefined;
  readonly chainId: string;
}

export class Keeper {
  readonly #deps: TickDeps;
  readonly #options: KeeperOptions;
  #running: Promise<TickReport> | null = null;
  #last: TickReport | null = null;
  #ticks = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #stopped = true;

  constructor(deps: TickDeps, options: KeeperOptions) {
    this.#deps = deps;
    this.#options = options;
  }

  get last(): TickReport | null {
    return this.#last;
  }

  get ticks(): number {
    return this.#ticks;
  }

  /** One tick; joins a tick already running rather than starting a second. */
  tick(): Promise<TickReport> {
    if (this.#running !== null) return this.#running;
    this.#running = runTick(this.#deps, this.#options).then(
      (report) => {
        this.#last = report;
        this.#ticks += 1;
        this.#running = null;
        return report;
      },
      (error: unknown) => {
        this.#running = null;
        throw error;
      },
    );
    return this.#running;
  }

  start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    const loop = async (): Promise<void> => {
      if (this.#stopped) return;
      try {
        await this.tick();
      } catch {
        // A tick reports its own failures; an exception here is a bug and the loop goes on.
      }
      if (!this.#stopped) {
        this.#timer = setTimeout(() => void loop(), this.#options.tickMs);
      }
    };
    void loop();
  }

  async stop(): Promise<void> {
    this.#stopped = true;
    if (this.#timer !== null) clearTimeout(this.#timer);
    this.#timer = null;
    await this.#running?.catch(() => undefined);
  }

  health(): Record<string, unknown> {
    const last = this.#last;
    const sender = this.#deps.sender;
    const nowSeconds = Math.floor((this.#deps.now ?? (() => Date.now()))() / 1000);
    const resume = last?.halts
      .map((halt) => halt.after.time)
      .sort((a, b) => b - a)[0];
    const failing = last !== null && (last.errors.length > 0 || last.chain !== "ok");
    return {
      status: last === null ? "starting" : failing ? "degraded" : "ok",
      chainId: this.#options.chainId,
      chain: last?.chain ?? "unknown",
      head: last?.at === null || last?.at === undefined ? null : { ...last.at, ageSeconds: Math.max(0, nowSeconds - last.at.time) },
      upgradePlan: last?.upgradePlan ?? null,
      halts: last?.halts ?? [],
      lastHaltEndedAt: resume ?? null,
      signer: { address: sender?.address ?? null, broadcast: this.#options.broadcast && sender !== null, sends: sender?.sends ?? 0, lastSequence: sender?.lastSequence ?? null },
      pending: sender?.pending ?? null,
      feeBudget: this.#deps.feeBudget?.status() ?? null,
      ticks: this.#ticks,
      lastTick:
        last === null
          ? null
          : {
              wallTime: last.wallTime,
              actions: countBy(last.actions.map((action) => `${action.kind}:${action.outcome}`)),
              errors: last.errors,
            },
    };
  }
}

const countBy = (keys: readonly string[]): Record<string, number> => {
  const out: Record<string, number> = {};
  for (const key of keys) out[key] = (out[key] ?? 0) + 1;
  return out;
};

/** Constant-time comparison, so the secret cannot be found from timings. */
export function sameSecret(supplied: string, expected: string): boolean {
  if (supplied.length !== expected.length) return false;
  let diff = 0;
  for (let index = 0; index < supplied.length; index += 1) diff |= supplied.charCodeAt(index) ^ expected.charCodeAt(index);
  return diff === 0;
}

export function createKeeperApp(keeper: Keeper, options: Pick<KeeperOptions, "sharedSecret">): Hono {
  const app = new Hono();
  app.get("/", (c) => c.json({ service: "tab-keeper", routes: ["/health", "/healthz", "/report", "POST /tick"] }));
  // `/health` is the same answer: some hosts (Cloud Run's front end) answer `/healthz` themselves.
  app.get("/health", (c) => c.json(keeper.health()));
  app.get("/healthz", (c) => c.json(keeper.health()));
  app.get("/report", (c) => {
    const last = keeper.last;
    if (last === null) return c.json({ error: { category: "UNAVAILABLE", code: "NO_TICK_YET", message: "the keeper has not finished a tick yet" } }, 503);
    return c.json(last);
  });
  app.post("/tick", async (c) => {
    if (options.sharedSecret === undefined) {
      return c.json({ error: { category: "UNAVAILABLE", code: "TICK_UNGUARDED", message: "set KEEPER_SHARED_SECRET to allow ticks over HTTP" } }, 503);
    }
    const bearer = c.req.header("authorization");
    const supplied = bearer !== undefined && /^bearer\s+/i.test(bearer) ? bearer.replace(/^bearer\s+/i, "").trim() : c.req.header("x-keeper-secret");
    if (supplied === undefined || !sameSecret(supplied, options.sharedSecret)) {
      return c.json({ error: { category: "AUTHORISATION", code: "SECRET_MISMATCH", message: "the keeper secret is missing or wrong" } }, 403);
    }
    return c.json(await keeper.tick());
  });
  return app;
}
