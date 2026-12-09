# The metering gateway with Tab's paid services it meters, built from the
# repository root:
#
#   docker build -f apps/gateway/Dockerfile .
#
# One container runs both, through deploy/hosting/run/launch.mjs: the
# services on 127.0.0.1:44011-44013 and 44015 (reachable only through the gateway) and
# the gateway on 0.0.0.0:44010. Until TAB_BOOK_ADDRESS, TAB_REGISTRY_ADDRESS
# and an operator key (GATEWAY_OPERATOR_MNEMONIC, _MNEMONIC_FILE or
# _PRIVATE_KEY) are set, the container answers 503 "not_configured" instead of
# exiting. No key is part of the image.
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
RUN pnpm install --frozen-lockfile --filter "@tabai/gateway..." --filter "@tabai/services..." \
 && pnpm --filter "@tabai/gateway..." --filter "@tabai/services..." run build \
 && mkdir -p /data \
 && chown node:node /data
ENV NODE_ENV=production \
    GATEWAY_HOST=0.0.0.0 \
    GATEWAY_PORT=44010 \
    GATEWAY_DATA_DIR=/data
# The prepay ledger must outlive the container: mount durable storage at /data.
VOLUME ["/data"]
USER node
EXPOSE 44010
CMD ["node", "deploy/hosting/run/launch.mjs", "gateway"]
