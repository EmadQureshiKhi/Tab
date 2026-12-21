import type { BaseLayoutProps } from "fumadocs-ui/layouts/shared";

/**
 * What the masthead carries on every page.
 *
 * The mark and the wordmark are the same ones the app uses, because a reader
 * following the DOCS link out of the product should land somewhere that is
 * visibly the same product. The link back is the first item for the same reason.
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
    links: [{ text: "App", url: appUrl, external: true }],
    githubUrl: "https://github.com/EmadQureshiKhi/Tab",
  };
}
