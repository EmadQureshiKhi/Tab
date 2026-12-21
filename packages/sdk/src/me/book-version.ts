/**
 * What a tab-book does at its version, read from its cw2 record and reused
 * for a while.
 *
 * Mainnet and testnet can run different tab-book versions for weeks (a
 * mainnet migration waits 35 days), so every choice that differs between
 * versions (a claim bound to its request, an agent's services list, the cover
 * pool) is made from the version the book itself reports, never from the
 * network's name.
 *
 * A read is reused for {@link BOOK_VERSION_TTL_MS}. A migration only moves a
 * book forward (tab-book refuses to migrate to a lower version) and waits a
 * timelock, so a cached answer can lag a migration but never claims more than
 * the book did. When something suggests the book changed (a caller sent what
 * the cached version does not take, or a service refused what it does take),
 * {@link BookVersionReader.reread} reads it again, at most once every
 * {@link BOOK_VERSION_REREAD_MS}. A read that fails is never cached.
 */

import { readBookCapabilities, type BookCapabilities, type MeChainClient } from "@tabai/chain";
import { ok, type Result } from "@tabai/shared";

import { fail } from "../errors.js";

/** How long a read of the book's version is reused. */
export const BOOK_VERSION_TTL_MS = 300_000;
/** The least time between two reads forced by {@link BookVersionReader.reread}. */
export const BOOK_VERSION_REREAD_MS = 10_000;

/** The book's capabilities, cached. */
export interface BookVersionReader {
  /** The cached capabilities while younger than the TTL, else a fresh read. */
  capabilities(): Promise<Result<BookCapabilities>>;
  /** A fresh read, unless the last one is younger than the re-read interval. */
  reread(): Promise<Result<BookCapabilities>>;
}

export interface BookVersionReaderOptions {
  /** A reader that can read raw contract state; one without `rawQuery` cannot tell the version. */
  readonly chain?: Partial<Pick<MeChainClient, "rawQuery">>;
  readonly book?: string;
  /** Reads the capabilities some other way (`TabBook.capabilities`); used instead of `chain` and `book`. */
  readonly read?: () => Promise<Result<BookCapabilities>>;
  readonly ttlMs?: number;
  readonly rereadMs?: number;
  /** Milliseconds since the epoch; injected in tests. */
  readonly now?: () => number;
}

/** A {@link BookVersionReader} over one book. */
export function createBookVersionReader(options: BookVersionReaderOptions): BookVersionReader {
  const now = options.now ?? Date.now;
  const ttl = options.ttlMs ?? BOOK_VERSION_TTL_MS;
  const rereadMs = options.rereadMs ?? BOOK_VERSION_REREAD_MS;
  let cached: { readonly value: BookCapabilities; readonly at: number } | undefined;
  let reading: Promise<Result<BookCapabilities>> | undefined;

  const read = (): Promise<Result<BookCapabilities>> => {
    reading ??= (async (): Promise<Result<BookCapabilities>> => {
      const { chain, book } = options;
      let found: Result<BookCapabilities>;
      if (options.read !== undefined) found = await options.read();
      else if (typeof chain?.rawQuery !== "function" || book === undefined) {
        return fail("UNAVAILABLE", "BOOK_VERSION_UNREADABLE", "this chain reader cannot read raw contract state, so the tab-book's version is unknown");
      } else found = await readBookCapabilities(chain as Pick<MeChainClient, "rawQuery">, book);
      if (found.ok) cached = { value: found.value, at: now() };
      return found;
    })().finally(() => {
      reading = undefined;
    });
    return reading;
  };

  return {
    async capabilities() {
      if (cached !== undefined && now() - cached.at < ttl) return ok(cached.value);
      return read();
    },
    async reread() {
      if (cached !== undefined && now() - cached.at < rereadMs) return ok(cached.value);
      return read();
    },
  };
}
