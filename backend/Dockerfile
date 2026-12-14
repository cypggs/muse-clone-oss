# Muse Clone control plane image (multi-stage).
#
# Build context is the REPO ROOT (see docker-compose.yml:
#   build: { context: ., dockerfile: backend/Dockerfile }).
#
# Works both standalone (backend only) and full-stack (after the frontend PR
# merges): the frontend stage builds frontend/dist when a package.json is
# present and is skipped gracefully otherwise.

# ---------------------------------------------------------------------------
# Stage 1: backend dependencies (incl. dev deps for compiling)
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS backend-deps
WORKDIR /app/backend
COPY backend/package.json backend/package-lock.json ./
RUN npm ci --no-audit --no-fund

# ---------------------------------------------------------------------------
# Stage 2: backend compile
# ---------------------------------------------------------------------------
FROM backend-deps AS backend-build
COPY backend/tsconfig.json ./
COPY backend/src ./src
RUN npm run build \
 && npm prune --omit=dev

# ---------------------------------------------------------------------------
# Stage 3: frontend build — SMOOTH SKIP when frontend/ has no package.json
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim AS frontend-build
WORKDIR /build
COPY frontend ./frontend
RUN set -e; \
    if [ -f frontend/package.json ]; then \
      echo "[frontend-build] building frontend"; \
      cd frontend && npm ci --no-audit --no-fund && npm run build; \
    else \
      echo "[frontend-build] no frontend/package.json — skipping gracefully"; \
      mkdir -p frontend/dist; \
    fi

# ---------------------------------------------------------------------------
# Final image
# ---------------------------------------------------------------------------
FROM node:22-bookworm-slim
ENV NODE_ENV=production \
    PORT=8787 \
    HOST=0.0.0.0

WORKDIR /app
# The node:22-bookworm-slim base image already provides the non-root `node`
# user with UID/GID 1000 (matches docker-compose `user: "1000:1000"`).

COPY --from=backend-build /app/backend/node_modules ./backend/node_modules
COPY --from=backend-build /app/backend/dist ./backend/dist
COPY backend/package.json ./backend/package.json
# frontend/dist (contains index.html only when the frontend was present)
COPY --from=frontend-build /build/frontend/dist ./frontend/dist

USER node
EXPOSE 8787

CMD ["node", "backend/dist/index.js"]
