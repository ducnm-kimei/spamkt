# syntax=docker/dockerfile:1.7
# Node toolchain for lint/test/fmt/shell (`make lint`, `make test`, ...). The repository is bind-mounted
# at /repo; node_modules lives in a Compose-project-scoped volume and is synced from package-lock.json
# by the entrypoint before every command, so a missing or stale volume cannot hide dependencies.
FROM node:24-trixie-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends bash ca-certificates git postgresql-client \
  && rm -rf /var/lib/apt/lists/*

ENV NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false

COPY --chmod=755 <<'EOF' /usr/local/bin/tools-entrypoint
#!/bin/bash
# Reinstall dependencies with `npm ci` whenever package-lock.json differs from the last install.
set -euo pipefail
cd /repo
if [ ! -f package-lock.json ]; then
  echo "tools: package-lock.json is missing; run npm install once to create it" >&2
  exit 1
fi
stamp=node_modules/.spamkt-lock.sha256
want=$(sha256sum package-lock.json | cut -d' ' -f1)
if [ "$(cat "$stamp" 2>/dev/null || true)" != "$want" ]; then
  echo "tools: installing dependencies (npm ci)" >&2
  npm ci --loglevel=error
  echo "$want" > "$stamp"
fi
exec "$@"
EOF

WORKDIR /repo
ENTRYPOINT ["tools-entrypoint"]
CMD ["bash"]
