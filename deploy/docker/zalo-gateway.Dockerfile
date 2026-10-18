# syntax=docker/dockerfile:1.7-labs
# apps/zalo-gateway image (build context: repository root).
#   dev     : all workspace dependencies + source, `node --watch` (Compose mounts the source, S0-10)
#   build   : compiles the gateway to dist/
#   runtime : production dependencies of the gateway only + dist/, runs as the non-root `node` user
# Dependencies come from the root package-lock.json. Workspace manifests are copied by glob, so the
# image never names other apps and keeps building as workspaces are added.
# Inert until S0-10: the process prints one JSON line and exits 0 (no Zalo SDK, session or network).
FROM node:24-trixie-slim AS base
ENV NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false
WORKDIR /app

# Manifests only, so the npm ci layers are reused until a manifest or the lockfile changes.
FROM base AS manifests
COPY --parents package.json package-lock.json packages/*/package.json apps/*/package.json ./

FROM manifests AS deps
RUN --mount=type=cache,target=/root/.npm npm ci --loglevel=error

FROM deps AS dev
COPY tsconfig.base.json ./
COPY packages packages
COPY apps apps
WORKDIR /app/apps/zalo-gateway
CMD ["npm", "run", "dev"]

FROM deps AS build
COPY tsconfig.base.json ./
COPY apps/zalo-gateway apps/zalo-gateway
RUN npm run build -w @spamkt/zalo-gateway

FROM manifests AS runtime
ENV NODE_ENV=production
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --workspace @spamkt/zalo-gateway --loglevel=error
COPY --from=build /app/apps/zalo-gateway/dist apps/zalo-gateway/dist
# Files stay owned by root: the service user can read them but not change them.
USER node
WORKDIR /app/apps/zalo-gateway
CMD ["node", "dist/main.js"]
