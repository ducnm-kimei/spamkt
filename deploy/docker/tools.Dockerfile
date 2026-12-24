# syntax=docker/dockerfile:1.7
# Node toolchain for lint/test/fmt/shell (`make lint`, `make test`, ...). The repository is bind-mounted
# at /repo; node_modules lives in a Compose-project-scoped volume and is synced from package-lock.json
# by the entrypoint before every command, so a missing or stale volume cannot hide dependencies.
FROM node:24-trixie-slim

RUN apt-get update \
  && apt-get install -y --no-install-recommends bash ca-certificates fontconfig fonts-dejavu-core git postgresql-client util-linux \
  && rm -rf /var/lib/apt/lists/* \
  && git config --system --add safe.directory /repo

ENV NPM_CONFIG_UPDATE_NOTIFIER=false \
    NPM_CONFIG_FUND=false \
    NPM_CONFIG_AUDIT=false

COPY --chmod=755 <<'EOF' /usr/local/bin/tools-entrypoint
#!/bin/bash
# Reinstall dependencies with `npm ci` whenever package-lock.json differs from the last install, or a workspace's
# nested node_modules from that install is gone (the stamp is in the volume, those live in the checkout: a recreated
# worktree on the same volume would otherwise keep a matching stamp and miss them).
# flock on the node_modules mount point (npm ci empties it but cannot remove it) serialises installs
# when several tools containers share the volume. If the install fails, a shell or `npm install`
# still starts so the lockfile can be repaired; every other command (lint, test, ...) fails.
set -uo pipefail
cd /repo
list_nested() {
  local d
  for d in apps/*/node_modules/* packages/*/node_modules/*; do
    if [ -d "$d" ]; then echo "$d"; fi
  done
}
nested_present() {
  local d
  [ -f "$1" ] || return 1
  while read -r d; do [ -d "$d" ] || return 1; done < "$1"
}
sync_deps() {
  [ -f package-lock.json ] || { echo "tools: package-lock.json is missing" >&2; return 1; }
  local stamp=node_modules/.spamkt-lock.sha256 nested=node_modules/.spamkt-nested want
  want=$(sha256sum package-lock.json | cut -d' ' -f1)
  [ "$(cat "$stamp" 2>/dev/null)" = "$want" ] && nested_present "$nested" && return 0
  echo "tools: installing dependencies (npm ci)" >&2
  npm ci --loglevel=error && list_nested > "$nested" && echo "$want" > "$stamp"
}
mkdir -p node_modules
exec 9< node_modules
flock 9
sync_deps
status=$?
flock -u 9
exec 9>&-
if [ "$status" -ne 0 ]; then
  case "$*" in
    bash | sh | "npm install"* | "npm i" | "npm i "*)
      echo "tools: WARNING dependencies are not installed; continuing for repair" >&2 ;;
    *) echo "tools: dependency install failed" >&2; exit "$status" ;;
  esac
fi
exec "$@"
EOF

WORKDIR /repo
ENTRYPOINT ["tools-entrypoint"]
CMD ["bash"]
