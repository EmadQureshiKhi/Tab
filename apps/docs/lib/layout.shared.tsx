import type { BaseLayoutProps } from "fumadocs-ui/layouts/shared";

/**
 * What the masthead carries on every page.
 *
 * The mark and the wordmark are the same ones the app uses, because a reader
 * following the DOCS link out of the product should land somewhere that is
 * visibly the same product. The link back is the first item for the same reason.
 * GitHub and X sit together as icons at the foot of the sidebar.
 */
export function baseOptions(appUrl: string): BaseLayoutProps {
  return {
    nav: {
      title: (
        <span className="flex items-center gap-2">
          <img src="/logo.png" alt="" width={24} height={24} style={{ borderRadius: 4 }} />
          <span className="font-semibold">Tab Docs</span>
        </span>
      ),
      url: "/",
    },
    links: [
      { text: "App", url: appUrl, external: true },
      {
        type: "icon",
        label: "Tab on X",
        text: "X",
        url: "https://x.com/TryTabAI",
        external: true,
        icon: (
          <svg role="img" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <path d="M18.901 1.153h3.68l-8.04 9.19L24 22.846h-7.406l-5.8-7.584-6.638 7.584H.474l8.6-9.83L0 1.154h7.594l5.243 6.932ZM17.61 20.644h2.039L6.486 3.24H4.298Z" />
          </svg>
        ),
      },
    ],
    githubUrl: "https://github.com/EmadQureshiKhi/Tab",
  };
}
