# syntax=docker/dockerfile:1

FROM node:26-bookworm-slim AS base
ENV PNPM_HOME="/pnpm"
ENV PATH="$PNPM_HOME:$PATH"
RUN npm install -g pnpm@12.29.0

FROM base AS builder
WORKDIR /app
RUN apt-get update && apt-get install -y --no-install-recommends python3 make g++ && rm -rf /var/lib/apt/lists/*

COPY package.json pnpm-workspace.yaml pnpm-lock.yaml tsconfig.base.json ./
COPY packages/shared/package.json packages/shared/tsconfig.json ./packages/shared/
COPY apps/sandbox/package.json apps/sandbox/tsconfig.json ./apps/sandbox/
COPY apps/server/package.json apps/server/tsconfig.json ./apps/server/
COPY apps/web/package.json apps/web/tsconfig.json ./apps/web/

RUN pnpm install --frozen-lockfile

COPY packages/shared ./packages/shared
COPY apps/sandbox ./apps/sandbox
COPY apps/server ./apps/server
COPY apps/web ./apps/web

RUN pnpm --filter @eku-pi/shared build \
 && pnpm --filter @eku-pi/sandbox build \
 && pnpm --filter @eku-pi/server build \
 && pnpm --filter @eku-pi/web build

# The runtime image copies node_modules as a whole, and the web pages are built by now.
RUN rm -rf node_modules apps/*/node_modules packages/*/node_modules \
 && pnpm install --prod --offline --frozen-lockfile --filter @eku-pi/shared --filter @eku-pi/server

FROM node:26-bookworm-slim AS runtime
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3000
ENV HOST=0.0.0.0
ENV DATA_DIR=/data

# Sites change often, so an old yt-dlp stops working after a while. To raise it, set the release's
# tag and the yt-dlp_linux and yt-dlp_linux_aarch64 lines of its SHA2-256SUMS file, from
# https://github.com/yt-dlp/yt-dlp/releases.
ARG YT_DLP_VERSION=2026.12.12
ARG YT_DLP_SHA256_AMD64=57fb976d662123be366065e364f0f4a8924007c2988c7b1ca3b309201333cc7a
ARG YT_DLP_SHA256_ARM64=13bfe554bc33a4c476a57f95484ddc3003a67d57381002ce2193005b84cbb81a
# Set by BuildKit to the platform the image is built for.
ARG TARGETARCH

RUN case "$TARGETARCH" in \
      amd64) asset=yt-dlp_linux; sha256="$YT_DLP_SHA256_AMD64" ;; \
      arm64) asset=yt-dlp_linux_aarch64; sha256="$YT_DLP_SHA256_ARM64" ;; \
      *) echo "No yt-dlp build is set for architecture '$TARGETARCH'" >&2; exit 1 ;; \
    esac \
 && apt-get update \
 && apt-get install -y --no-install-recommends ffmpeg curl ca-certificates \
 && curl -fsSL "https://github.com/yt-dlp/yt-dlp/releases/download/$YT_DLP_VERSION/$asset" -o /usr/local/bin/yt-dlp \
 && echo "$sha256  /usr/local/bin/yt-dlp" | sha256sum -c - \
 && chmod +x /usr/local/bin/yt-dlp \
 && rm -rf /var/lib/apt/lists/* \
 && mkdir -p /data && chown -R node:node /data

COPY LICENSE THIRD_PARTY_NOTICES.md ./
# The mode is also that of the folder this makes.
COPY --chmod=755 docs/agent.md ./docs/
COPY --chmod=755 docker/eku.sh /usr/local/bin/eku
COPY --from=builder --chown=node:node /app/package.json /app/pnpm-workspace.yaml ./
COPY --from=builder --chown=node:node /app/node_modules ./node_modules
COPY --from=builder --chown=node:node /app/packages/shared/package.json ./packages/shared/
COPY --from=builder --chown=node:node /app/packages/shared/node_modules ./packages/shared/node_modules
COPY --from=builder --chown=node:node /app/packages/shared/dist ./packages/shared/dist
COPY --from=builder --chown=node:node /app/apps/server/package.json ./apps/server/
COPY --from=builder --chown=node:node /app/apps/server/node_modules ./apps/server/node_modules
COPY --from=builder --chown=node:node /app/apps/server/dist ./apps/server/dist
COPY --from=builder --chown=node:node /app/apps/server/drizzle ./apps/server/drizzle
COPY --from=builder --chown=node:node /app/apps/server/yt-dlp-plugins ./apps/server/yt-dlp-plugins
COPY --from=builder --chown=node:node /app/apps/web/dist ./apps/web/dist

USER node
# The plugin builds on yt-dlp's internals, so an image whose yt-dlp cannot load it is not built.
RUN yt-dlp -v --ignore-config --plugin-dirs apps/server/yt-dlp-plugins none: 2>&1 \
 | grep 'Extractor Plugins:.*BiliWbiSearch'
RUN eku help > /dev/null
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD curl -fsS --noproxy '*' http://127.0.0.1:3000/api/health || exit 1

CMD ["node", "apps/server/dist/index.js"]
