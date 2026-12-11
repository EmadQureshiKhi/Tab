# The keeper, built from the repository root:
#
#   docker build -f apps/keeper/Dockerfile .
#
# Only the keeper and the workspace packages it imports are installed and
# built. The key (KEEPER_MNEMONIC_FILE, KEEPER_MNEMONIC or KEEPER_PRIVATE_KEY)
# and KEEPER_SHARED_SECRET arrive at run time and are never part of the image;
# without a key the keeper reports what is due but sends nothing, and without
# the secret it refuses POST /tick.
#
# The entry point is deploy/hosting/run/launch.mjs: until TAB_BOOK_ADDRESS and
# INDEXER_API_URL are set, the container answers 503 "not_configured" instead
# of exiting.
FROM node:22-bookworm-slim
# The slim image ships no CA bundle. Node carries its own, but native TLS
# clients verify against the system store and fail with UnknownIssuer without
# it, so the bundle is installed for any dependency that brings one.
RUN apt-get update \
 && apt-get install -y --no-install-recommends ca-certificates \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /repo
RUN corepack enable
COPY . .
RUN pnpm install --frozen-lockfile --filter "@tabai/keeper..." \
 && pnpm --filter "@tabai/keeper..." run build
ENV NODE_ENV=production \
    KEEPER_HOST=0.0.0.0 \
    KEEPER_PORT=44030
USER node
EXPOSE 44030
CMD ["node", "deploy/hosting/run/launch.mjs", "keeper"]
