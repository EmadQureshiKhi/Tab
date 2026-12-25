/**
 * What a session's first request already says, so the very render it asks for
 * is right and not only the next one. Each is set on the request, for this
 * render, and on the response, for every later page.
 *
 * - That the page is inside ME Pass, when the server can tell (see
 *   `hostOnRequest`): ME Pass's network is picked at once. The browser sets the
 *   same cookie when it finds ME Pass's channel; nothing else is read or kept.
 * - Which network a link to approve a request is for (`/approve/CODE?chain=`),
 *   for somebody who has not chosen one here. Whoever did is asked by the page.
 */

import { NextResponse, type NextRequest } from "next/server";

import { chainNamed, NETWORK_COOKIE, NETWORK_COOKIE_MAX_AGE_SECONDS } from "./src/dashboard/network";
import { HOST_COOKIE, HOST_COOKIE_VALUE, hostOnRequest, parseHostCookie } from "./src/host";

export function proxy(request: NextRequest): NextResponse {
  const { cookies, nextUrl } = request;
  const inMePass = !parseHostCookie(cookies.get(HOST_COOKIE)?.value) && hostOnRequest(nextUrl.search, request.headers.get("user-agent"));
  const network = nextUrl.pathname.startsWith("/approve/") && !cookies.has(NETWORK_COOKIE) ? chainNamed(nextUrl.searchParams.get("chain")) : undefined;
  if (!inMePass && network === undefined) return NextResponse.next();
  if (inMePass) cookies.set(HOST_COOKIE, HOST_COOKIE_VALUE);
  if (network !== undefined) cookies.set(NETWORK_COOKIE, network);
  const response = NextResponse.next({ request: { headers: request.headers } });
  // The first is a session cookie, and the second lasts, like the ones the browser writes.
  if (inMePass) response.cookies.set(HOST_COOKIE, HOST_COOKIE_VALUE, { path: "/", sameSite: "lax" });
  if (network !== undefined) response.cookies.set(NETWORK_COOKIE, network, { path: "/", sameSite: "lax", maxAge: NETWORK_COOKIE_MAX_AGE_SECONDS });
  return response;
}

export const config = {
  // Pages only: never the API routes, Next's own files or static files.
  matcher: ["/((?!api/|_next/|.*\\.[A-Za-z0-9]+$).*)"],
};
