# syntax=docker/dockerfile:1.7-labs
# apps/api image (build context: repository root). Same layout as zalo-gateway.Dockerfile.
#   dev     : all workspace dependencies + source, `node --watch` with SWC (Compose mounts the
#             source, S0-01h)
#   build   : compiles packages/* (internal libraries such as @spamkt/shared), then the API
#   runtime : the API's production dependencies + the compiled dist/ of packages/* and the API,
#             runs as the non-root `node` user and listens on 0.0.0.0:3000
# Dependencies come from the root package-lock.json. Workspace manifests are copied by glob, so the
# image never names other apps and keeps building as workspaces are added.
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
WORKDIR /app/apps/api
EXPOSE 3000
# Same as the `dev` script, but node is PID 1 (not npm + sh), so SIGTERM from `docker stop` reaches
# it. @swc-node/register compiles the Nest decorators with their metadata (Node's own type
# stripping does neither).
CMD ["node", "--conditions=@spamkt/source", "--import", "@swc-node/register/esm-register", "--watch", "src/main.ts"]

FROM deps AS build
COPY tsconfig.base.json ./
COPY packages packages
COPY apps/api apps/api
# The build tsconfig resolves @spamkt/* to their dist/, so every package is built first.
RUN for dir in packages/*/; do npm run build --workspace "$dir" || exit 1; done \
  && npm run build --workspace @spamkt/api

FROM manifests AS runtime
ENV NODE_ENV=production
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev --workspace @spamkt/api --loglevel=error
COPY --from=build --parents /app/./packages/*/dist /app/./apps/api/dist ./
# Files stay owned by root: the service user can read them but not change them.
USER node
WORKDIR /app/apps/api
EXPOSE 3000
CMD ["node", "dist/main.js"]
