# syntax=docker/dockerfile:1.7-labs
# apps/zalo-gateway image (build context: repository root).
#   dev     : all workspace dependencies + source, `node --watch` (Compose mounts the source, S0-10)
#   build   : compiles packages/* (internal libraries such as @spamkt/shared), then the gateway
#   runtime : the gateway's production dependencies + the compiled dist/ of packages/* and the
#             gateway, runs as the non-root `node` user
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
# Same as the `dev` script, but node is PID 1 (not npm + sh), so SIGTERM from `docker stop` reaches it.
# swc-node maps the `.js` specifiers of workspace sources (@spamkt/shared) to `.ts`, as in the api;
# Node's own type stripping does not.
CMD ["node", "--conditions=@spamkt/source", "--import", "@swc-node/register/esm-register", "--watch", "src/main.ts"]

FROM deps AS build
COPY tsconfig.base.json ./
COPY packages packages
COPY apps/zalo-gateway apps/zalo-gateway
# The build tsconfig resolves @spamkt/* to their dist/, so every package is built first.
RUN for dir in packages/*/; do npm run build --workspace "$dir" || exit 1; done \
  && npm run build --workspace @spamkt/zalo-gateway

FROM manifests AS runtime
ENV NODE_ENV=production
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --workspace @spamkt/zalo-gateway --loglevel=error
COPY --from=build --parents /app/./packages/*/dist /app/./apps/zalo-gateway/dist ./
# Files stay owned by root: the service user can read them but not change them.
USER node
WORKDIR /app/apps/zalo-gateway
CMD ["node", "dist/main.js"]
