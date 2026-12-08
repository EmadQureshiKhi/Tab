# Tab's paid services on their own, built from the repository root:
#
#   docker build -f apps/services/Dockerfile .
#
# Serves every service in apps/services/services.json (44011 to 44013 and 44015; DEMO_SERVICE runs one).
# Set DEMO_SERVICES_TOKEN so only the gateway can reach them. No key is needed.
# The hosted deployment runs them inside the gateway's image instead
# (apps/gateway/Dockerfile), on loopback beside the gateway.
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
RUN pnpm install --frozen-lockfile --filter "@tabai/services..." \
 && pnpm --filter "@tabai/services..." run build
ENV NODE_ENV=production \
    DEMO_SERVICES_HOST=0.0.0.0
USER node
EXPOSE 44011 44012 44013 44015
CMD ["node", "deploy/hosting/run/launch.mjs", "services"]
