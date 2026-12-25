/**
 * The app shell.
 *
 * Three self-hosted fonts, a masthead, a hairline footer and two surfaces in light and dark,
 * declared once here and in `styles/presentation.css` so every route shares
 * them.
 *
 * ## The theme is decided before the first paint
 *
 * A script in the head reads the stored choice, or the system's setting, and
 * sets the class on `<html>` synchronously. Doing it in React instead would
 * paint the light theme first and correct it a frame later, which a reader on
 * dark sees as a white flash on every navigation. The server names light, the
 * theme both stylesheets fall back to, so a page whose script never runs is
 * wholly light instead of half of each on a dark system.
 *
 * ## The network is the visitor's choice
 *
 * Testnet or Mainnet, picked on the masthead switch and kept in a cookie. It
 * is resolved once here per render and handed to the masthead and the footer,
 * so every one of them names the same chain the page beneath them describes.
 */

import type { ReactNode } from "react";
import localFont from "next/font/local";

import { SkipLink } from "../components/ui/skip-link";
import { ThemeProvider, THEME_BOOT_SCRIPT } from "../components/providers/theme-context";
import { SmoothScroll } from "../components/motion/smooth-scroll";
import { Chrome } from "./_lib/chrome";
import { docsUrl, mainnetLive, routeContext } from "./_lib/context";
import "./globals.css";

/*
 * The three faces are committed under `app/fonts` (SIL Open Font License, the
 * licence texts beside them), so a build never reaches a font host and works
 * offline. Latin subsets of the variable fonts, one file each.
 */
const inter = localFont({
  src: "./fonts/inter-latin-wght-normal.woff2",
  variable: "--font-inter",
  weight: "100 900",
  display: "swap",
});

const hostGrotesk = localFont({
  src: "./fonts/host-grotesk-latin-wght-normal.woff2",
  variable: "--font-host-grotesk",
  weight: "300 800",
  display: "swap",
});

const geistMono = localFont({
  src: "./fonts/geist-mono-latin-wght-normal.woff2",
  variable: "--font-geist-mono",
  weight: "100 900",
  display: "swap",
});

// Short enough for a browser tab to show whole; link previews get the longer one.
const TITLE = "Tab - Credit for AI agents";
const SHARE_TITLE = "Tab - Credit for AI agents, backed by verified people";

/**
 * Where this app is served from, so the social card resolves to an
 * absolute URL. A relative image path in Open Graph metadata is ignored by
 * every crawler, and Next warns on every build until the base is named.
 */
function metadataBase(): URL {
  const configured = process.env["NEXT_PUBLIC_APP_URL"]?.trim();
  try {
    return new URL(configured !== undefined && configured.length > 0 ? configured : "http://localhost:44000");
  } catch {
    return new URL("http://localhost:44000");
  }
}
const DESCRIPTION =
  "Post-paid billing and a credit line for AI agents, keyed to a verified ME ID on ME Network. Agents are served first and their person settles later, in MEC or USDT.";

export const metadata = {
  metadataBase: metadataBase(),
  title: TITLE,
  description: DESCRIPTION,
  openGraph: {
    title: SHARE_TITLE,
    description: DESCRIPTION,
    type: "website",
    siteName: "Tab",
    // The link card shown wherever the address is shared (X, Discord, chats).
    images: [{ url: "/og.jpg", width: 1679, height: 937, alt: "Post paid billing and credit facility for agents, with the Tab mark" }],
  },
  twitter: {
    card: "summary_large_image",
    title: SHARE_TITLE,
    description: DESCRIPTION,
    images: [{ url: "/og.jpg", alt: "Post paid billing and credit facility for agents, with the Tab mark" }],
  },
  icons: {
    icon: [
      { url: "/favicon-16x16.png", sizes: "16x16", type: "image/png" },
      { url: "/favicon-32x32.png", sizes: "32x32", type: "image/png" },
      { url: "/favicon.ico", sizes: "any" },
    ],
    apple: [{ url: "/apple-touch-icon.png", sizes: "180x180", type: "image/png" }],
  },
};

/**
 * `viewport-fit=cover` lets the page read the phone's safe areas
 * (`env(safe-area-inset-*)`): inside the ME Pass app and on notched phones the
 * masthead, the tab bar and the menu pad themselves clear of them. Without it
 * every inset reads 0.
 */
export const viewport = {
  width: "device-width",
  initialScale: 1,
  viewportFit: "cover",
} as const;

export default async function RootLayout({ children }: { readonly children: ReactNode }) {
  const context = await routeContext();
  return (
    <html lang="en" data-tab-theme="light" suppressHydrationWarning>
      <head>
        {/*
          Inline and synchronous, on purpose: it sets the theme class before the first paint.
          next/script with beforeInteractive queues it behind the framework's own loader instead,
          measured at about 0.9 s after first paint, which flashes the light theme at dark-mode
          visitors. React's development-only "Encountered a script tag" message can appear when
          a dev server re-creates this element on the client; by then the class is already set.
        */}
        <script dangerouslySetInnerHTML={{ __html: THEME_BOOT_SCRIPT }} />
      </head>
      <body
        className={`${inter.variable} ${hostGrotesk.variable} ${geistMono.variable} min-h-screen bg-background text-foreground antialiased`}
      >
        <ThemeProvider>
          <SmoothScroll />
          <SkipLink />
          <Chrome
            docsUrl={docsUrl()}
            explorerUrl={context.explorerUrl}
            chainId={context.chainId}
            networkKind={context.network.network}
            networkName={context.network.name}
            contracts={context.contracts}
            aiConfigured={context.aiConfigured}
            indexerConfigured={context.indexerConfigured}
            relayUrl={context.relayUrl}
            mainnetLive={mainnetLive()}
          >
            {children}
          </Chrome>
        </ThemeProvider>
      </body>
    </html>
  );
}
