/**
 * Who a request to this app's own routes comes from, for the per-client limits.
 *
 * The app is hosted on Vercel, which writes `X-Forwarded-For` itself: "The
 * public IP address of the client that made the request", overwritten whatever
 * the caller sent, and external addresses not forwarded, to prevent IP spoofing
 * (vercel.com/docs/headers/request-headers, read 2026-12-24). So the header
 * holds one address the client cannot choose. The kit reads its last entry,
 * the one the nearest proxy wrote, so a host that appends to the header is
 * read rightly too; behind more than one proxy of your own, name the `hop`.
 *
 * Started with `next start` and nothing in front, the header is the caller's to
 * write: put a proxy that sets it in front before opening such a server to
 * others.
 */

import { type ClientSource, clientKey } from "@trytabai/me/proxy";

export const CLIENT_SOURCE: ClientSource = { header: "x-forwarded-for" };

/** The key a request to the app's own routes is limited under. */
export const clientOf = (request: Request): string => clientKey(request, CLIENT_SOURCE);
