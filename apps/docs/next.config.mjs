/**
 * Next.js configuration for the documentation site.
 *
 * `TAB_SOURCEMAPS=1` emits source maps for the browser and the server bundles,
 * so a reader can trace built output back to its source; an ordinary build
 * leaves them off.
 */

import { createMDX } from "fumadocs-mdx/next";

const withMDX = createMDX();

const sourceMaps = process.env.TAB_SOURCEMAPS === "1";

/** @type {import('next').NextConfig} */
const config = {
  reactStrictMode: true,
  productionBrowserSourceMaps: sourceMaps,
  experimental: { serverSourceMaps: sourceMaps },
  // The status page was published as /limits first; keep old links working.
  async redirects() {
    return [{ source: "/limits", destination: "/status", permanent: true }];
  },
};

export default withMDX(config);
