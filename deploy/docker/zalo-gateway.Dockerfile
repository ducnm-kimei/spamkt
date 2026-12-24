# syntax=docker/dockerfile:1.7-labs
# apps/zalo-gateway image (build context: repository root).
#   dev     : all workspace dependencies + source, runs as the non-root `node` user without --watch
#             (Compose's `zalo-gateway`, profile `zalo`), its sessions on the zalodata volume at /data
#   build   : compiles packages/* (internal libraries such as @spamkt/shared), then the gateway
#   runtime : the gateway's production dependencies + the compiled dist/ of packages/* and the
#             gateway, runs as the non-root `node` user
# Dependencies come from the root package-lock.json. Workspace manifests are copied by glob, so the
# image never names other apps and keeps building as workspaces are added.
# Production has no account source until S2 (DB): the runtime image exits 78 (invalid configuration).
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
# zca-js 2.4.0 lacks one wasm import of Zalo's new libzproto (phone sync); see the patch header.
COPY apps/zalo-gateway/patches /tmp/patches
# ...and its phone sync asks for every batch at once and returns nothing until the last one.
RUN node /tmp/patches/zca-zproto.mjs /app/node_modules \
  && node /tmp/patches/zca-sync-batches.mjs /app/node_modules

FROM deps AS dev
# The sessions' directory for the non-root user: a new named volume mounted here takes this owner
# and mode (0700), so the gateway's ownership checks pass without running anything as root.
RUN install -d -o node -g node -m 0700 /data
COPY tsconfig.base.json ./
COPY packages packages
COPY apps apps
WORKDIR /app/apps/zalo-gateway
# The `dev` script without --watch (a file save must not restart every Zalo session), node as PID 1
# (not npm + sh), so SIGTERM from `docker stop` reaches it.
# swc-node maps the gateway's own `.js` specifiers to `.ts`, as in the api (Node's own type
# stripping does not); workspace sources (@spamkt/shared) already import `./x.ts` directly.
USER node
CMD ["node", "--conditions=@spamkt/source", "--import", "@swc-node/register/esm-register", "src/main.ts"]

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
COPY apps/zalo-gateway/patches /tmp/patches
RUN node /tmp/patches/zca-zproto.mjs /app/node_modules \
  && node /tmp/patches/zca-sync-batches.mjs /app/node_modules && rm -rf /tmp/patches
COPY --from=build --parents /app/./packages/*/dist /app/./apps/zalo-gateway/dist ./
# Files stay owned by root: the service user can read them but not change them.
USER node
WORKDIR /app/apps/zalo-gateway
CMD ["node", "dist/main.js"]
