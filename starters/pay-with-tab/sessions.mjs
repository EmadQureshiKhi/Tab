/**
 * Who is signed in. Put your own accounts here.
 *
 * This shop has no passwords: signing up makes an account for this browser and
 * keeps its id in a signed cookie. Nobody can sign in as somebody else, which is
 * what counts: whoever is signed in is charged. `id` must never change or be
 * given to another customer, so use the id of your users, not their email.
 */

import { createHmac, hkdfSync, randomUUID, timingSafeEqual } from "node:crypto";

const YEAR = 365 * 86_400;

export function createSessions({ secret, secure }) {
  const key = Buffer.from(hkdfSync("sha256", secret, "", "pay-with-tab sessions", 32));
  const sealOf = (text) => createHmac("sha256", key).update(text).digest("base64url");
  const cookie = (value, age) => `customer=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${age}${secure ? "; Secure" : ""}`;
  return {
    /** The cookie of a new account. */
    signUp(name) {
      const text = Buffer.from(JSON.stringify({ id: randomUUID(), name })).toString("base64url");
      return cookie(`${text}.${sealOf(text)}`, YEAR);
    },
    signOut: () => cookie("", 0),
    /** `{ id, name }` of whoever sent the request, or `null`. */
    customerOf(request) {
      const [, text, seal] = /(?:^|;\s*)customer=([\w-]+)\.([\w-]+)(?:;|$)/.exec(request.headers.cookie ?? "") ?? [];
      if (text === undefined) return null;
      const [given, right] = [Buffer.from(seal), Buffer.from(sealOf(text))];
      return given.length === right.length && timingSafeEqual(given, right) ? JSON.parse(Buffer.from(text, "base64url").toString()) : null;
    },
  };
}
