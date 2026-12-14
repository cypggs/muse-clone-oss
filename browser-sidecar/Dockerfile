# Muse Browser sidecar image: Node 22 + Playwright Chromium.
#
# Security posture (shared/BROWSER_CONTRACTS.md §1.1/§2.1):
#   * ZERO listening TCP/UDP ports — control is exclusively over the UDS
#     NDJSON RPC socket (mounted from the control plane side).
#   * chromiumSandbox: true (NEVER --no-sandbox) with the custom seccomp
#     profile deployed via docker-compose.yml (deploy/seccomp/chrome-seccomp.json).
#   * Runs as UID 1000, read-only rootfs, cap_drop ALL, no-new-privileges.

FROM node:22-bookworm-slim AS deps
WORKDIR /app/browser-sidecar
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund

FROM deps AS build
COPY tsconfig.json ./
COPY src ./src
RUN npm run build && npm prune --omit=dev

# Chromium runtime dependencies + browser download (~160 MB, cached layer).
FROM node:22-bookworm-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends \
      libnss3 libnspr4 libatk1.0-0 libatk-bridge2.0-0 libcups2 libdrm2 \
      libxkbcommon0 libxcomposite1 libxdamage1 libxrandr2 libgbm1 \
      libpango-1.0-0 libcairo2 libasound2 libatspi2.0-0 libxfixes3 \
      fonts-liberation fonts-noto-cjk ca-certificates \
    && rm -rf /var/lib/apt/lists/*

WORKDIR /app/browser-sidecar
COPY --from=build /app/browser-sidecar/node_modules ./node_modules

# Install Playwright Chromium BEFORE copying dist so code rebuilds reuse this layer.
ENV PLAYWRIGHT_BROWSERS_PATH=/ms-playwright
RUN npx playwright-core install chromium \
    && chmod -R a+rX /ms-playwright \
    && chown -R node:node /home/node

COPY --from=build /app/browser-sidecar/dist ./dist
COPY package.json ./package.json
COPY healthcheck.mjs ./healthcheck.mjs

ENV NODE_ENV=production \
    PLAYWRIGHT_BROWSERS_PATH=/ms-playwright \
    HATCH_BROWSER_SOCK=/run/hatch/browser/browser.sock \
    BROWSER_PROFILE_DIR=/data/browser-profile \
    BROWSER_DOWNLOADS_DIR=/data/browser-downloads \
    BROWSER_NAMED_PROFILE_ROOT=/data/browser-profiles \
    HOME=/tmp/hatch-home

USER node

# UDS socket directory (mounted volume from the control plane side).
VOLUME ["/run/hatch/browser", "/data/browser-profile", "/data/browser-downloads", "/data/browser-profiles"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=15s --retries=3 \
  CMD ["node", "healthcheck.mjs"]

CMD ["node", "dist/index.js"]
