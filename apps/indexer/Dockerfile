# The indexer and read API, built from the repository root:
#
#   docker build -f apps/indexer/Dockerfile .
#
# Only the indexer and the workspace packages it imports are installed and
# built. The process applies its migrations on start; each runs once, under a
# lock, so a restart against an existing database changes nothing.
# `node apps/indexer/dist/migrate.js` applies them alone, and the entry point
# with `--once` runs one ingestion tick and exits.
#
# The entry point is deploy/hosting/run/launch.mjs: until DATABASE_URL,
# INDEXER_START_HEIGHT and at least one TAB_*_ADDRESS are set, the container
# answers 503 "not_configured" instead of exiting.
FROM node:22-bookworm-slim
# The slim image ships no CA bundle. Node carries its own, but native TLS
# clients verify against the system store and fail with UnknownIssuer without it.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /repo
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile --filter "@tabai/indexer..." \
 && pnpm --filter "@tabai/indexer..." run build
ENV NODE_ENV=production \
    INDEXER_HOST=0.0.0.0 \
    INDEXER_PORT=44020
USER node
EXPOSE 44020
CMD ["node", "deploy/hosting/run/launch.mjs", "indexer"]
