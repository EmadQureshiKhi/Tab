/**
 * The mark that Tab runs inside the ME Pass app, kept for the session.
 *
 * Every link in Tab is a full page load, and ME Pass adds its markers (the
 * query parameters it opens a mini program with) only to the first address.
 * Its bridge channel can also arrive after the page starts. So once any page
 * has found ME Pass, the boot script writes a session cookie, and every later
 * page knows the host before its first paint: light theme, the capsule's
 * corner kept clear. The server reads the same cookie to pick ME Pass's
 * default network.
 *
 * Pure and server-safe: nothing here touches a window.
 */

/** The session cookie: `tab-host=mepass`. No `Max-Age`, so it ends with the WebView's session. */
export const HOST_COOKIE = "tab-host";
export const HOST_COOKIE_VALUE = "mepass";

/** The `document.cookie` assignment that marks the session as inside ME Pass. */
export function hostCookieAssignment(): string {
  return `${HOST_COOKIE}=${HOST_COOKIE_VALUE}; Path=/; SameSite=Lax`;
}

/** Whether a cookie value says the session runs inside ME Pass. */
export function parseHostCookie(raw: string | null | undefined): boolean {
  return raw !== null && raw !== undefined && raw.trim() === HOST_COOKIE_VALUE;
}

/**
 * Where the boot script found ME Pass, kept on `<html data-host-found>` for
 * the `/mepass` log: a bridge channel, the query ME Pass opens Tab with, an
 * earlier page of this session (the cookie), or the user agent.
 */
export type HostFoundBy = "channel" | "query" | "session" | "user agent" | "channel (late)";

/** The attribute the boot script and the late detection write the finding to. */
export const HOST_FOUND_ATTRIBUTE = "data-host-found";

/**
 * The query markers ME Pass opens a mini program with: `isPreApp` (any
 * value) or `env=REVIEWING`. A `version` parameter alone is not a marker:
 * any site may carry one.
 */
export const HOST_QUERY_PATTERN = /[?&](?:isPreApp(?:=|&|$)|env=REVIEWING(?:&|$))/i;

/**
 * A user agent that names ME Pass. Kept narrow on purpose: a word `MEPass`
 * or `ME Pass` (any case, optional separator), nothing broader, so an
 * ordinary in-app browser is never mistaken for ME Pass.
 */
export const HOST_USER_AGENT_PATTERN = /(?:^|[^a-z0-9])me[ _-]?pass(?:[^a-z0-9]|$)/i;

/**
 * Whether a request is ME Pass opening Tab, from what the server can see on
 * the very first request (the query ME Pass opens Tab with, or a user agent
 * naming it), so that page already renders on ME Pass's network. A bridge
 * channel found only in the page still marks the session from the browser.
 */
export function hostOnRequest(search: string, userAgent: string | null | undefined): boolean {
  return HOST_QUERY_PATTERN.test(search) || (userAgent !== null && userAgent !== undefined && HOST_USER_AGENT_PATTERN.test(userAgent));
}
