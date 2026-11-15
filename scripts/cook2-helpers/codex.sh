#!/usr/bin/env bash
# The one way the cook helpers start Codex (phase.sh and the detached pattern of .claude/skills/cook2/SKILL.md §6.3).
#
#   scripts/cook2-helpers/codex.sh exec --sandbox workspace-write "<prompt>"   # same arguments as `codex`
#   scripts/cook2-helpers/codex.sh --check                                    # cook4 profile check only
#
# cook2 (no profile): runs `codex "$@"` unchanged, on whatever login ~/.codex (or CODEX_HOME) has.
#
# cook4 (.claude/skills/cook4/SKILL.md): Codex runs on a third-party API key, never on the ChatGPT login. The
# profile is a CODEX_HOME directory, taken from COOK4_CODEX_HOME, else from the one line of
# .cook2/<target>/codex-home in the control worktree (written by scripts/cook2-runner.sh for COOK_FLOW=4, so a
# Claude background session that does not inherit the runner's environment still gets it). The directory holds:
#   config.toml  model_provider = "<id>" (not "openai") and [model_providers.<id>] with env_key = "<VAR>"
#   env          optional KEY=VALUE lines (chmod 600), sourced here: where <VAR> usually lives
# With a profile this script fails closed (exit 78, Codex not started) when the directory, the provider or
# the key is missing: a cook4 run never falls back to the subscription. The key is never printed.
# For cook4 the runner also puts a copy of this script first on PATH as `codex` (.cook2/<target>/bin), so even a
# direct `codex` call (an older phase.sh on a phase branch) goes through the profile; COOK4_REAL_CODEX then
# names the real binary.
# Exit: 78 profile refused, otherwise Codex's own exit code.
set -uo pipefail
real=${COOK4_REAL_CODEX:-codex}

refuse() {
  echo "codex.sh: $* (cook4 never falls back to the ChatGPT login; fix the profile or run make cook2)" >&2
  exit 78
}

home=${COOK4_CODEX_HOME:-}
if [ -z "$home" ]; then
  top=$(git rev-parse --show-toplevel 2>/dev/null || pwd)
  sprint=${COOK2_SPRINT:-}
  if [ -z "$sprint" ] && [[ "$(basename "$top")" =~ -cook2-(s[0-9]+(-[0-9]+)?)$ ]]; then
    sprint=$(printf '%s' "${BASH_REMATCH[1]}" | tr '[:lower:]' '[:upper:]')
  fi
  f="$top/.cook2/$sprint/codex-home"
  if [ -n "$sprint" ] && [ -e "$f" ]; then
    home=$(head -n 1 "$f")
    [ -n "$home" ] || refuse "$f is empty"
  fi
fi

if [ -z "$home" ]; then
  [ "${1:-}" = "--check" ] && refuse "no cook4 profile (COOK4_CODEX_HOME or .cook2/<target>/codex-home)"
  exec "$real" "$@"
fi

[ -d "$home" ] || refuse "profile $home is not a directory"
[ -f "$home/config.toml" ] || refuse "profile $home has no config.toml"
if [ -f "$home/env" ]; then
  set -a
  # shellcheck disable=SC1091
  . "$home/env" || refuse "cannot read $home/env"
  set +a
fi
# provider, model and env_key of the profile, one per line (python3 >= 3.11: tomllib)
info=$(python3 - "$home/config.toml" <<'PY'
import sys, tomllib
try:
    cfg = tomllib.load(open(sys.argv[1], "rb"))
except Exception as e:  # noqa: BLE001
    print("ERR config.toml: %s" % e); sys.exit(0)
p = cfg.get("model_provider") or ""
prov = (cfg.get("model_providers") or {}).get(p) or {}
print(p); print(cfg.get("model") or "?"); print(prov.get("env_key") or "")
PY
)
provider=$(sed -n 1p <<<"$info"); model=$(sed -n 2p <<<"$info"); env_key=$(sed -n 3p <<<"$info")
case "$provider" in ERR*) refuse "$provider" ;; esac
[ -n "$provider" ] && [ "$provider" != openai ] || refuse "profile $home: model_provider must be an API provider, got '${provider:-none}'"
[ -n "$env_key" ] || refuse "profile $home: [model_providers.$provider] has no env_key"
[[ "$env_key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || refuse "profile $home: env_key '$env_key' is not a variable name"
[ -n "${!env_key:-}" ] || refuse "profile $home: $env_key is empty (put it in $home/env)"
export CODEX_HOME="$home" "$env_key"

if [ "${1:-}" = "--check" ]; then
  echo "ok      codex api: provider $provider, model $model, key $env_key set, CODEX_HOME $home"
  exit 0
fi
echo "codex.sh: cook4 profile $home, provider $provider, model $model" >&2
exec "$real" "$@"
