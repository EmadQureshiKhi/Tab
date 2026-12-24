"use client";

/**
 * Light and dark, held in one place.
 *
 * The class goes on `<html>` rather than on a wrapper, because the page
 * background is painted by `html` and a wrapper would leave the area outside the
 * document flow in the other theme. The choice is written to `localStorage` under
 * one key and read back by a script in the document head before first paint, so
 * a reader who chose dark never sees a white flash on the way to it.
 *
 * `mounted` exists for one reason: the server cannot know the reader's choice, so
 * anything whose class depends on the theme must render neutral until the client
 * has read storage. Skipping that produces a hydration mismatch, and React's
 * recovery from one is a full client re-render of the tree.
 */

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";

import { HOST_COOKIE, HOST_COOKIE_VALUE, HOST_FOUND_ATTRIBUTE, HOST_QUERY_PATTERN, HOST_USER_AGENT_PATTERN, hostCookieAssignment } from "../../src/host";

export const THEME_STORAGE_KEY = "tab-theme";

/** Where the boot script keeps the theme a host asked for with `?theme=`, for the session. */
export const HOST_THEME_KEY = `${THEME_STORAGE_KEY}-host`;

/** The theme an embedding app asks for in the address it opens. */
const THEME_QUERY = /[?&]theme=(light|dark)(?:&|$)/;

/** Matches while the reader's system asks for a dark page. */
const SYSTEM_DARK = "(prefers-color-scheme: dark)";

interface ThemeState {
  readonly isDark: boolean;
  readonly mounted: boolean;
  toggleTheme: () => void;
  /**
   * Shows the light theme without storing a choice, when nobody has chosen one:
   * for ME Pass found after the first paint (a channel injected late).
   */
  lightUnlessChosen: () => void;
}

const ThemeContext = createContext<ThemeState>({
  isDark: false,
  mounted: false,
  toggleTheme: () => undefined,
  lightUnlessChosen: () => undefined,
});

/**
 * Read once, before paint, by the inline script this pairs with.
 *
 * It also marks the document as scripted. Entrance animations are rendered by the
 * server with their hidden state already inline, so a reader whose script never
 * arrives would be left looking at an empty page. The `js` class is what the
 * stylesheet keys the fallback off, and it is added outside the `try` so a
 * storage failure cannot cost a reader the content.
 */
/*
 * Order: the reader's own choice, then the theme the host page asks for with
 * `?theme=light` or `?theme=dark` (an app that embeds Tab, such as ME Pass, can
 * put it in the address it opens; kept for the session so later pages follow),
 * then light inside ME Pass (its own capsule at the top right is drawn for a
 * light page and cannot be seen on a dark one), then what the reader's system
 * asks for, and light where it cannot be asked, as the stylesheets do. Neither
 * default is stored, so the page keeps following the system until the reader
 * presses the toggle, and that choice wins from then on.
 *
 * ME Pass is found before the first paint by, in order: one of its bridge
 * channels already present, the query it opens Tab with (`isPreApp`,
 * `env=REVIEWING`), the session cookie an earlier page of this session wrote
 * (every link is a full page load, and the query is gone after the first),
 * or a user agent that names ME Pass. Found, it sets `data-host="mepass"`, so
 * the room `styles/host.css` keeps for ME Pass's own capsule applies from the
 * first frame, records how in `data-host-found` for the `/mepass` log, marks
 * an Android phone with `data-host-os` (its capsule is not measured, so it gets
 * a wider corner), and writes the session cookie for the next page.
 *
 * Each storage read has its own guard: a WebView with storage off must still
 * get `data-tab-theme`, or the generated tokens follow the phone's own mode
 * (they key off `prefers-color-scheme` where no theme is pinned on the root).
 */
export const THEME_BOOT_SCRIPT = `(function(){var d = document.documentElement, how = "";
try { var w = window; if (w.flutter_inappwebview || (w.webkit && w.webkit.messageHandlers && w.webkit.messageHandlers.jsToApp) || w.jsToApp || w.JSBright || w.MyKotlinObject) how = "channel"; } catch (e) {}
try { if (!how && new RegExp(${JSON.stringify(HOST_QUERY_PATTERN.source)}, "i").test(location.search)) how = "query"; } catch (e) {}
try { if (!how && /(?:^|;\\s*)${HOST_COOKIE}=${HOST_COOKIE_VALUE}(?:;|$)/.test(document.cookie)) how = "session"; } catch (e) {}
try { if (!how && new RegExp(${JSON.stringify(HOST_USER_AGENT_PATTERN.source)}, "i").test(navigator.userAgent)) how = "user agent"; } catch (e) {}
var host = how !== "";
if (host) { d.setAttribute("data-host", "mepass"); d.setAttribute(${JSON.stringify(HOST_FOUND_ATTRIBUTE)}, how); try { if (/Android/i.test(navigator.userAgent)) d.setAttribute("data-host-os", "android"); } catch (e) {} try { document.cookie = ${JSON.stringify(hostCookieAssignment())}; } catch (e) {} }
var saved = null, asked, system = false;
try { saved = localStorage.getItem(${JSON.stringify(THEME_STORAGE_KEY)}); } catch (e) {}
try { asked = (${THEME_QUERY}.exec(location.search) || [])[1]; } catch (e) {}
try { if (asked) sessionStorage.setItem(${JSON.stringify(HOST_THEME_KEY)}, asked); else asked = sessionStorage.getItem(${JSON.stringify(HOST_THEME_KEY)}); } catch (e) {}
try { system = matchMedia(${JSON.stringify(SYSTEM_DARK)}).matches; } catch (e) {}
var dark = saved === "dark" || (saved !== "light" && (asked === "dark" || (asked !== "light" && !host && system)));
d.classList.toggle("dark", dark);
d.setAttribute("data-tab-theme", dark ? "dark" : "light");
d.classList.add("js");})();`;


/**
 * Whether the reader (`localStorage`) or the host page (`?theme=`, kept in
 * `sessionStorage`) has chosen a theme. Without either, a default applies: ME
 * Pass's light one inside it, the system's anywhere else.
 */
export function themeChosen(): boolean {
  try {
    if (localStorage.getItem(THEME_STORAGE_KEY) !== null) return true;
  } catch {
    // Storage may be off inside a container.
  }
  try {
    if (sessionStorage.getItem(HOST_THEME_KEY) !== null) return true;
  } catch {
    // As above: the page's own address still says what was asked for.
  }
  return THEME_QUERY.test(window.location.search);
}

/**
 * Writes the choice to both selectors the stylesheets key off.
 *
 * There are two theme layers here and they follow different conventions: the
 * generated token set switches on `[data-tab-theme]` and on the system
 * preference, and the presentation layer in `styles/presentation.css` switches
 * on a `.dark` class. Setting only one would leave the page background dark and
 * every card on it light. One writer, both attributes, so the two can never
 * disagree.
 */
function applyTheme(dark: boolean): void {
  document.documentElement.classList.toggle("dark", dark);
  document.documentElement.setAttribute("data-tab-theme", dark ? "dark" : "light");
}

export function ThemeProvider({ children }: { readonly children: ReactNode }) {
  const [isDark, setIsDark] = useState(false);
  const [mounted, setMounted] = useState(false);
  // Pressed on this page: it holds here even where storage is off and cannot say so.
  const pressed = useRef(false);

  useEffect(() => {
    const dark = document.documentElement.classList.contains("dark");
    // The boot script sets both, but a page served from a cache that predates it
    // may carry only the class, so the pair is reconciled once on mount.
    applyTheme(dark);
    setIsDark(dark);
    setMounted(true);
  }, []);

  // A system that changes while the page is open (many turn dark in the evening) takes the page with it.
  useEffect(() => {
    const system = window.matchMedia(SYSTEM_DARK);
    const follow = () => {
      if (pressed.current || themeChosen() || document.documentElement.hasAttribute("data-host")) return;
      applyTheme(system.matches);
      setIsDark(system.matches);
    };
    system.addEventListener("change", follow);
    // It may also have changed since the boot script read it, before anything here was listening.
    follow();
    return () => system.removeEventListener("change", follow);
  }, []);

  const toggleTheme = useCallback(() => {
    pressed.current = true;
    setIsDark((current) => {
      const next = !current;
      applyTheme(next);
      try {
        localStorage.setItem(THEME_STORAGE_KEY, next ? "dark" : "light");
      } catch {
        // A reader with storage blocked still gets the toggle for this page. The
        // choice simply does not survive a reload, which is better than refusing
        // to switch at all.
      }
      return next;
    });
  }, []);

  const lightUnlessChosen = useCallback(() => {
    if (pressed.current || themeChosen()) return;
    applyTheme(false);
    setIsDark(false);
  }, []);

  const value = useMemo(() => ({ isDark, mounted, toggleTheme, lightUnlessChosen }), [isDark, mounted, toggleTheme, lightUnlessChosen]);
  return <ThemeContext.Provider value={value}>{children}</ThemeContext.Provider>;
}

export function useTheme(): ThemeState {
  return useContext(ThemeContext);
}
