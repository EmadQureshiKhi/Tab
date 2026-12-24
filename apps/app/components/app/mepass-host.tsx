"use client";

/**
 * What changes when Tab runs inside the ME Pass app. Renders nothing.
 *
 * - Marks `<html>` with `data-host="mepass"`, which the stylesheet and the
 *   tests read, and shows the light theme unless someone chose one (ME Pass's
 *   own capsule cannot be seen on a dark page). The boot script does both
 *   before the first paint when it can find the host (see `src/host.ts`); a
 *   channel that arrives later is caught here, and the session cookie it
 *   writes lets every later page decide before its first paint.
 * - Starts the ME Pass log, so every bridge call on every page is kept for the
 *   diagnostics page at `/mepass`.
 * - Sends new-window links through ME Pass's `openLink`, because a WebView has
 *   no tabs.
 * - ME Pass opens the site's root, which is the overview with its animated
 *   hero; inside the app it goes straight to `/connect` instead, where ME Pass
 *   connects on its own.
 * - Once Tab is live on Mainnet, ME Pass (which signs only there) opens on
 *   Mainnet unless the person chose a network: the server reads the session
 *   cookie, and the first page, rendered before the cookie existed, is
 *   rendered again.
 *
 * The bridge can appear after the page starts, so detection runs on mount, on
 * Flutter's ready event and twice more shortly after.
 */

import { useEffect, useRef } from "react";
import { usePathname, useRouter } from "next/navigation";

import { useTheme } from "../providers/theme-context";
import { cookieFromHeader, hostDefaultNetwork, NETWORK_COOKIE } from "../../src/dashboard/network";
import { HOST_FOUND_ATTRIBUTE, hostCookieAssignment } from "../../src/host";
import { inMePass } from "@trytabai/me";

import { appLog, HOST_ATTRIBUTE, HOST_VALUE, maskedQuery, note, routeNewWindowLinks } from "../../src/signer/mepass-host";
import { useApp } from "./app-state";

export function MePassHost() {
  const pathname = usePathname() ?? "/";
  const router = useRouter();
  const { lightUnlessChosen } = useTheme();
  const { network, mainnetLive } = useApp();
  const refreshed = useRef(false);

  useEffect(() => {
    // ME Pass's default network, when the person has not chosen one: rendered again once if the page shows another.
    const defaultNetwork = () => {
      if (refreshed.current || document.documentElement.getAttribute(HOST_ATTRIBUTE) !== HOST_VALUE) return;
      if (cookieFromHeader(document.cookie, NETWORK_COOKIE) !== undefined) return;
      const wanted = hostDefaultNetwork(true, mainnetLive);
      if (wanted === undefined || wanted === network) return;
      refreshed.current = true;
      note("page", `ME Pass signs on Mainnet and Tab is live there: showing Mainnet`);
      router.refresh();
    };
    let removeLinks: (() => void) | undefined;
    let found = false;
    const check = (why: string) => {
      if (found || !inMePass(window)) return;
      found = true;
      if (document.documentElement.getAttribute(HOST_ATTRIBUTE) !== HOST_VALUE) {
        document.documentElement.setAttribute(HOST_ATTRIBUTE, HOST_VALUE);
        document.documentElement.setAttribute(HOST_FOUND_ATTRIBUTE, "channel (late)");
        if (/Android/i.test(navigator.userAgent)) document.documentElement.setAttribute("data-host-os", "android");
        // Found after the first paint: the boot script could not pick the host's default theme.
        lightUnlessChosen();
      }
      // Every later page of this session knows the host before its first paint.
      try {
        document.cookie = hostCookieAssignment();
      } catch {
        // Cookies off: the next page finds the host by its channel or the query again.
      }
      appLog();
      note(
        "page",
        `ME Pass container found (${why}) on ${window.location.pathname}; before the first paint by ${document.documentElement.getAttribute(HOST_FOUND_ATTRIBUTE) ?? "nothing"}; query ${maskedQuery(window.location.search)}`,
      );
      removeLinks = routeNewWindowLinks(window);
      if (window.location.pathname === "/") router.replace(`/connect${window.location.search}`);
      defaultNetwork();
    };
    check("on load");
    defaultNetwork();
    const onReady = () => check("Flutter ready event");
    window.addEventListener("flutterInAppWebViewPlatformReady", onReady);
    const soon = window.setTimeout(() => check("after 1.5 s"), 1_500);
    const later = window.setTimeout(() => check("after 4 s"), 4_000);
    return () => {
      window.removeEventListener("flutterInAppWebViewPlatformReady", onReady);
      window.clearTimeout(soon);
      window.clearTimeout(later);
      removeLinks?.();
    };
    // Detection runs once per page load; client navigations keep the marks it set.
  }, [router, lightUnlessChosen, network, mainnetLive]);

  useEffect(() => {
    if (pathname === "/" && document.documentElement.getAttribute(HOST_ATTRIBUTE) === HOST_VALUE) router.replace(`/connect${window.location.search}`);
  }, [pathname, router]);

  return null;
}
