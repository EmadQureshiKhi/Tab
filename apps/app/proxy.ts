/**
 * Marks a session as inside ME Pass on its first request, when the server can
 * tell (see `hostOnRequest`): the host cookie is set on the request, so this
 * very render already picks ME Pass's network, and on the response, so every
 * later page knows it too. The browser sets the same cookie when it finds
 * ME Pass's channel; nothing else is read or kept.
 */

import { NextResponse, type NextRequest } from "next/server";

import { HOST_COOKIE, HOST_COOKIE_VALUE, hostOnRequest, parseHostCookie } from "./src/host";

export function proxy(request: NextRequest): NextResponse {
  if (parseHostCookie(request.cookies.get(HOST_COOKIE)?.value)) return NextResponse.next();
  if (!hostOnRequest(request.nextUrl.search, request.headers.get("user-agent"))) return NextResponse.next();
  request.cookies.set(HOST_COOKIE, HOST_COOKIE_VALUE);
  const response = NextResponse.next({ request: { headers: request.headers } });
  // A session cookie, like the one the browser writes (`hostCookieAssignment`).
  response.cookies.set(HOST_COOKIE, HOST_COOKIE_VALUE, { path: "/", sameSite: "lax" });
  return response;
}

export const config = {
  // Pages only: never the API routes, Next's own files or static files.
  matcher: ["/((?!api/|_next/|.*\\.[A-Za-z0-9]+$).*)"],
};
