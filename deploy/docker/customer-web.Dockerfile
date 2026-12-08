# syntax=docker/dockerfile:1.7-labs
# apps/customer-web image (build context: repository root), basePath /khach (ADR 0002).
#   dev     : all workspace dependencies + source, `next dev` (Compose mounts the source)
#   build   : compiles packages/* (internal libraries such as @spamkt/shared), then `next build`
#             with `output: 'standalone'` (apps/customer-web/next.config.mjs)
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
WORKDIR /app/apps/customer-web
EXPOSE 3000
# Same as the `dev` script, but node is PID 1 (not npm + sh): the shell only resolves the next CLI
# the way Node does (wherever npm placed it) and then `exec`s node, so SIGTERM from `docker stop`
# reaches it.
CMD ["sh", "-c", "exec node \"$(node -p \"require.resolve('next/dist/bin/next')\")\" dev --hostname 0.0.0.0 --port 3000"]

FROM deps AS build
COPY tsconfig.base.json ./
COPY packages packages
COPY apps/customer-web apps/customer-web
# The generator imports isDirectRun; Next's checkJs typecheck resolves it during the build.
COPY apps/web/tooling/check-tokens.mjs apps/web/tooling/check-tokens.mjs
# Next's build cache survives between image builds (machine-wide BuildKit cache, one writer at a time):
# only what changed is compiled again. It is a mount, so it is never part of an image layer.
RUN --mount=type=cache,id=spamkt-customer-web-next,sharing=locked,target=/app/apps/customer-web/.next/cache \
    for dir in packages/*/; do npm run build --workspace "$dir" || exit 1; done \
  && npm run build --workspace @spamkt/customer-web \
  && mkdir -p apps/customer-web/public

# No npm ci: the standalone output already holds the traced production node_modules.
FROM base AS runtime
ENV NODE_ENV=production \
    HOSTNAME=0.0.0.0 \
    PORT=3000
# The standalone tree mirrors the repository (tracing root = repo root), so server.js sits under
# apps/customer-web/. Static assets and public/ go next to that server's .next directory.
# Files stay owned by root: the service user can read them but not change them. Only .next/cache
# (ISR and image optimisation) is writable by `node`.
COPY --from=build /app/apps/customer-web/.next/standalone ./
COPY --from=build /app/apps/customer-web/.next/static ./apps/customer-web/.next/static
COPY --from=build /app/apps/customer-web/public ./apps/customer-web/public
RUN mkdir -p apps/customer-web/.next/cache && chown node:node apps/customer-web/.next/cache
USER node
WORKDIR /app/apps/customer-web
EXPOSE 3000
CMD ["node", "server.js"]
