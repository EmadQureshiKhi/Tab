/**
 * Next.js configuration for the app.
 *
 * Deliberately almost empty. The theme is configured in CSS by Tailwind v4 and
 * the routes are App Router defaults, so there is no bundler special-casing to
 * do here.
 *
 * `TAB_SOURCEMAPS=1` emits source maps for the browser and the server bundles,
 * so a reader can trace built output back to its source; an ordinary build
 * leaves them off.
 *
 * There is no `eslint` key: Next 16 has no `next lint` and rejects the key.
 * Linting here is `pnpm lint`, which is the contrast check.
 */

const sourceMaps = process.env.TAB_SOURCEMAPS === "1";

/** @type {import("next").NextConfig} */
const config = {
  reactStrictMode: true,
  // The run records page reads the deploy records from the repository root at request time.
  outputFileTracingRoot: new URL("../..", import.meta.url).pathname,
  outputFileTracingIncludes: { "/records": ["../../deploy/records/*.json", "../../RUN_RECORDS.md"] },
  typescript: { ignoreBuildErrors: false },
  productionBrowserSourceMaps: sourceMaps,
  experimental: { serverSourceMaps: sourceMaps },
};

export default config;
