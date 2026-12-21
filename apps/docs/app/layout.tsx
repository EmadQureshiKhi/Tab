import type { ReactNode } from "react";
import localFont from "next/font/local";
import { RootProvider } from "fumadocs-ui/provider/next";

import "./global.css";

/*
 * Inter is committed under `app/fonts` (SIL Open Font License, the licence text
 * beside it), the same file the app uses, so a build never reaches a font host
 * and works offline.
 */
const inter = localFont({
  src: "./fonts/inter-latin-wght-normal.woff2",
  weight: "100 900",
  display: "swap",
});

const DOCS_DESCRIPTION = "Post-paid billing and a credit line for AI agents, keyed to a verified ME ID on ME Network.";
const OG_IMAGE = { url: "/og.jpg", width: 1679, height: 937, alt: "Post paid billing and credit facility for agents, with the Tab mark" };

export const metadata = {
  // Absolute addresses for the link card; the hosted docs set NEXT_PUBLIC_DOCS_URL.
  metadataBase: new URL(process.env.NEXT_PUBLIC_DOCS_URL ?? "http://localhost:44002"),
  // Each page names itself first, as in a browser tab: "Wallets and ME Pass - Tab Docs".
  title: { default: "Tab Docs", template: "%s - Tab Docs" },
  description: DOCS_DESCRIPTION,
  // The link card shown wherever a docs page is shared.
  openGraph: { title: "Tab Docs", description: DOCS_DESCRIPTION, type: "website", siteName: "Tab", images: [OG_IMAGE] },
  twitter: { card: "summary_large_image", title: "Tab Docs", description: DOCS_DESCRIPTION, images: [OG_IMAGE] },
  // Both, and in this order. Fumadocs' own head requests `/icon.svg`; naming the
  // files here is what stops every page logging a 404 for an icon that was never
  // going to exist.
  icons: {
    icon: [
      { url: "/icon.png", type: "image/png", sizes: "32x32" },
      { url: "/favicon.ico", sizes: "any" },
    ],
  },
};

export default function RootLayout({ children }: { readonly children: ReactNode }) {
  return (
    <html lang="en" className={inter.className} suppressHydrationWarning>
      <body className="flex min-h-screen flex-col">
        <RootProvider>{children}</RootProvider>
      </body>
    </html>
  );
}
