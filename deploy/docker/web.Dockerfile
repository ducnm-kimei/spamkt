# syntax=docker/dockerfile:1.7-labs
# apps/web image (build context: repository root). Same layout as api.Dockerfile.
#   dev     : all workspace dependencies + source, `next dev` (Compose mounts the source, S0-01h)
#   build   : compiles packages/* (internal libraries such as @spamkt/shared), then `next build`
#             with `output: 'standalone'` (apps/web/next.config.mjs)
#   runtime : only the standalone server, its traced node_modules and the static assets; runs as
#             the non-root `node` user and listens on 0.0.0.0:3000
# Dependencies come from the root package-lock.json. Workspace manifests are copied by glob, so the
# image never names other apps and keeps building as workspaces are added.
FROM node:24-trixie-slim AS base
ENV NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false \
    NEXT_TELEMETRY_DISABLED=1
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
WORKDIR /app/apps/web
EXPOSE 3000
# Same as the `dev` script, but node is PID 1 (not npm + sh), so SIGTERM from `docker stop` reaches
# it. npm workspaces hoist the next package to the root node_modules.
CMD ["node", "/app/node_modules/next/dist/bin/next", "dev", "--hostname", "0.0.0.0", "--port", "3000"]

FROM deps AS build
COPY tsconfig.base.json ./
COPY packages packages
COPY apps/web apps/web
RUN for dir in packages/*/; do npm run build --workspace "$dir" || exit 1; done \
  && npm run build --workspace @spamkt/web

# No npm ci: the standalone output already holds the traced production node_modules.
FROM base AS runtime
ENV NODE_ENV=production \
    HOSTNAME=0.0.0.0 \
    PORT=3000
# The standalone tree mirrors the repository (tracing root = repo root), so server.js sits under
# apps/web/. Static assets are not part of it and go next to that server's .next directory.
# apps/web/public/ does not exist yet; copy it to ./apps/web/public here once it does.
# Files stay owned by root: the service user can read them but not change them.
COPY --from=build /app/apps/web/.next/standalone ./
COPY --from=build /app/apps/web/.next/static ./apps/web/.next/static
USER node
WORKDIR /app/apps/web
EXPOSE 3000
CMD ["node", "server.js"]
