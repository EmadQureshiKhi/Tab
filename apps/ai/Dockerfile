# The Tab AI service (round drafter and explain endpoint), built from the
# repository root:
#
#   docker build -f apps/ai/Dockerfile .
#
# Serves on AI_PORT (44040). No key is part of the image: ANTHROPIC_API_KEY and
# AI_API_TOKEN come from the environment at run time, and without AI_API_TOKEN
# the guarded routes refuse every request. Behind the platform's one proxy, set
# AI_TRUST_PROXY=1 so the rate limit sees the client's address.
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
RUN pnpm install --frozen-lockfile --filter "@tabai/ai..." \
 && pnpm --filter "@tabai/ai..." run build
ENV NODE_ENV=production \
    AI_HOST=0.0.0.0 \
    AI_PORT=44040
USER node
EXPOSE 44040
CMD ["node", "deploy/hosting/run/launch.mjs", "ai"]
