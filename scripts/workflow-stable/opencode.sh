#!/usr/bin/env bash
# workflow-stable with OpenCode as the implementer (make workflow-stable-oc): Claude still orchestrates, brainstorms, plans,
# verifies and reviews; only the code of each phase is written by `opencode run` (model and provider from phase.sh: models.json
# "opencode", owner 09/12/2026; without COOK2_OC_PROVIDER, provider openai then xingchi, see PROVIDERS below). Called by phase.sh (never by hand) with the small command line it needs:
#
#   opencode.sh exec --sandbox workspace-write "<prompt>"      first run of a phase
#   opencode.sh exec resume <session-id> "<text>"              follow-up in the same OpenCode session
#   opencode.sh exec resume --last "<text>"                    follow-up in the most recent session of this directory
#
# Inputs from phase.sh (the key variable is loaded there from the owner's env file, outside the repo): COOK2_OC_MODEL
# (model), COOK2_OC_KEY_ENV (name of the API key variable of the xingchi provider; the key itself stays in that variable,
# OpenCode reads it through {env:...} in ~/.config/opencode/opencode.json) and the providers below.
#
# PROVIDERS (owner 06/12/2026): COOK2_OC_PROVIDERS, default "openai xingchi": the run goes to openai first (the owner's
# OpenAI login, auth.json in the sandbox's data dir); when it fails because that provider is out of usage or quota (429,
# usage/rate limit, insufficient quota) or does not offer the model here (not logged in), the provider is held in $COOK2_OC_HOLD_DIR (~/.cache/workflow-stable/oc-hold,
# outside the sandbox) for COOK2_OC_HOLD_MIN minutes (300) when out of usage/quota, COOK2_OC_RATE_HOLD_MIN (10) when only
# rate limited, and the same run is retried at once on the next provider, resuming the session the failed attempt
# opened; the log then has an "opencode fallback:" line instead of the attempt's error lines, and the tokens add up. While held, a provider is skipped; once every provider is
# held, all are tried in order anyway. Any other failure is reported as before, with no retry. COOK2_OC_PROVIDER pins
# one provider (no fallback).
#
# SANDBOX (OpenCode has none of its own, and runs with --auto): the run goes through bubblewrap, like Codex's
# `workspace-write`:
#   - the whole filesystem is read-only; only the working directory (the worktree) is writable, with .cook2, .claude, .github and
#     scripts/ (all workflow control: see below; only non-control scripts/ entries stay writable) read-only inside it; the worktree's git dir and the shared object store lie outside it, so git READS work
#     (status, diff, log, show) and git WRITES fail (phase.sh and ship.sh commit and push outside the sandbox). Never make the git
#     dir or objects writable here: a run could forge a blob of origin/dev:scripts/cook-merge-check.sh that merge-pr.sh then runs
#     outside the sandbox, or repoint commondir so git executes a config command (security review of PR #1263);
#   - $HOME is an empty tmpfs; only the node install (~/.nvm, read-only), the resolved CLI executable (read-only),
#     OpenCode's config (read-only) and a data
#     directory of its own for workflow-stable (~/.local/share/opencode-workflow-stable, read-write, shown to OpenCode as its data dir, so
#     a run cannot plant anything in the owner's own OpenCode snapshots) are mounted: no ~/.ssh, ~/.config/gh,
#     ~/.claude*. Other worktrees and .env files stay readable (read-only) and the network stays open: accepted;
#   - Docker's socket and the user D-Bus are masked, /tmp is private;
#   - the environment is cut down to an allow-list (PATH, HOME, LANG, TERM, USER, TMPDIR, proxy and CA variables, the
#     API key variable): every other variable is unset in a subshell before exec, so GH_TOKEN and the like never reach
#     a command the model runs, and the key is NOT in any command line (ps would show it).
# The openai provider's login (the owner's OpenAI OAuth, auth.json in that data directory) is readable by the run, like the
# xingchi key in its environment: a known risk reported to the owner (06/12/2026); log out of OpenCode there to revoke it.
# The same holds for the OpenCode Go key (09/12/2026): it reaches the run in OC_PROVIDER_KEY in place of the xingchi key.
# Without bubblewrap, or when it cannot start, the script refuses (78); COOK2_OC_NOSANDBOX=1 is the owner's explicit
# opt-out. The network stays open (the provider is reached over it).
#
# FAILURE DETECTION (model-recovery, 13/12/2026): the run is watched WHILE it lives. A CLI that prints a terminal provider error and
# stays alive (the Go weekly quota) is classified from structured evidence only: a top-level {"type":"error"} JSON object on stdout
# or stderr, read as complete lines (a chunked line waits for its newline). Model text, tool output, an error object quoted inside
# text, informational log lines and plain stderr prose are never evidence. A short grace lets a CLI that exits by itself win, then
# the run's OWN session/process group (created with setsid for it) gets TERM, KILL after COOK2_OC_KILL_GRACE, so no tool child is
# orphaned; the partial session id, token usage and worktree are kept and summarized as before. Kinds: quota, rate, no-route,
# transient (5xx/overloaded/network). quota/rate/no-route fall back to the next provider; transient never does (it is not exhaustion).
# COOK2_OC_RESULT_FILE (a file the caller created) receives the final answer of a good run: the text after the last tool call.
# When COOK2_OC_FAILURE_FILE names a regular file (created by the caller, never visible to the model) the wrapper truncates it at
# the start and appends one {"provider","kind","http_status"} line per classified failed attempt (emptied again when the run finishes
# well): the only channel the dispatcher trusts. COOK2_OC_ERROR_GRACE (3 s) is the wait for a CLI to exit by itself after its error. The real Go error bytes are not known; an unstructured error is simply not classified (no switch, error text kept).
#
# Output, in the shape phase.sh greps for in the log: the model's text and tool lines, then
#   provider: <id>            session id: <ses_...>            tokens used / <n>
# The API key's value is replaced by *** in everything printed. A failed run (API error, no finished step) exits 1
# and prints the error text, so the skill's grep for 429/quota/5xx on the log tail works as for Codex.
# Exit: 0 finished, 1 failed (the error is in the log), 78 refused (cannot start, unsupported option),
#       124 time limit (phase.sh's perl alarm, reported as 142 -> 124 there), 130/143 stopped by hand (INT/TERM).
set -uo pipefail
export PYTHONSAFEPATH=1  # host-side parser imports must not resolve writer-controlled cwd modules

refuse() { echo "opencode.sh: $*" >&2; exit 78; }

# --check: can a run start here? (used by the runner before it records the opencode implementer)
if [ "${1:-}" = --check ]; then
  ok=1; envf=${COOK2_OC_ENV:-$HOME/.codex-acc2/env}
  command -v opencode >/dev/null 2>&1 && echo "ok      opencode" || { echo "MISSING opencode (npm install -g opencode-ai)"; ok=0; }
  command -v bwrap >/dev/null 2>&1 && echo "ok      bubblewrap" || { [ "${COOK2_OC_NOSANDBOX:-}" = 1 ] && echo "skip    bubblewrap (COOK2_OC_NOSANDBOX=1)" || { echo "MISSING bubblewrap (bwrap)"; ok=0; }; }
  # the key of the provider the flows use: COOK2_OC_PROVIDER when pinned, else models.json "opencode" (owner 09/12/2026).
  # openai/xingchi use the xingchi key of the env file; any other provider the owner's OpenCode login of that provider.
  auth=${COOK2_OC_AUTH:-$HOME/.local/share/opencode/auth.json}
  cp=${COOK2_OC_PROVIDER:-$(python3 "$(dirname "${BASH_SOURCE[0]}")/model.py" oc sonnet 2>/dev/null | awk '{print $1}')}
  case "${cp:-xingchi}" in
    openai)
      if python3 -I -c 'import json,sys; e=json.load(open(sys.argv[1])).get("openai") or {}; sys.exit(0 if e.get("type")=="oauth" else 1)' "$HOME/.local/share/opencode-workflow-stable/auth.json" 2>/dev/null; then
        echo "ok      openai OAuth in isolated OpenCode data"
      elif [ -r "$envf" ] && grep -qE '^(export )?THIRDPARTY_API_KEY=.+' "$envf"; then echo "ok      API key in $envf"; else echo "MISSING openai OAuth in isolated OpenCode data or API key in $envf"; ok=0; fi ;;
    xingchi)
      if [ -r "$envf" ] && grep -qE '^(export )?THIRDPARTY_API_KEY=.+' "$envf"; then echo "ok      API key in $envf"; else echo "MISSING THIRDPARTY_API_KEY in $envf"; ok=0; fi ;;
    *)
      if [ -n "$(python3 -I "$(dirname "${BASH_SOURCE[0]}")/oc-credential.py" key "$cp" "$auth" 2>/dev/null)" ]; then echo "ok      $cp login in $auth or the OpenCode 2 credential store"
      else echo "MISSING $cp login in $auth (opencode auth login)"; ok=0; fi ;;
  esac
  for f in "${COOK2_OC_HOLD_DIR:-$HOME/.cache/workflow-stable/oc-hold}"/*; do
    [ -f "$f" ] && [ "$(tr -dc '0-9' < "$f")" -gt "$(date +%s)" ] 2>/dev/null && echo "held    provider ${f##*/} (usage or rate limit) until $(date -d "@$(tr -dc '0-9' < "$f")" '+%F %T')"
  done
  [ "$ok" = 1 ]; exit $?
fi

command -v opencode >/dev/null 2>&1 || refuse "opencode is not on PATH (npm install -g opencode-ai)"
oc_binary=$(realpath "$(command -v opencode)") || refuse "cannot resolve the opencode executable"
command -v python3 >/dev/null 2>&1 || refuse "python3 is required"
providers=${COOK2_OC_PROVIDER:-${COOK2_OC_PROVIDERS:-openai xingchi}}
hold_dir=${COOK2_OC_HOLD_DIR:-$HOME/.cache/workflow-stable/oc-hold}
hold_min=${COOK2_OC_HOLD_MIN:-300}
[[ "$hold_min" =~ ^[0-9]+$ ]] || refuse "COOK2_OC_HOLD_MIN '$hold_min' is not a number of minutes"
order=(); held=(); now=$(date +%s)
for p in $providers; do
  [[ "$p" =~ ^[A-Za-z0-9_-]+$ ]] || refuse "provider '$p' is not a provider id"
  until_s=$(cat "$hold_dir/$p" 2>/dev/null | tr -dc '0-9')
  if [ -n "$until_s" ] && [ "$until_s" -gt "$now" ]; then held+=("$p"); else order+=("$p"); fi
done
[ "${#order[@]}" -gt 0 ] || order=("${held[@]}")   # every provider held: try them all anyway
[ "${#order[@]}" -gt 0 ] || refuse "no provider (COOK2_OC_PROVIDERS is empty)"
provider=${order[0]}
model=${COOK2_OC_MODEL:-}
key_env=${COOK2_OC_KEY_ENV:-THIRDPARTY_API_KEY}
[ -n "$model" ] || refuse "COOK2_OC_MODEL is empty (phase.sh sets it)"
[[ "$key_env" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || refuse "COOK2_OC_KEY_ENV '$key_env' is not a variable name"
oauth_openai=0
if [ "$provider" = openai ] && [ -z "${!key_env:-}" ]; then
  oauth_file="$HOME/.local/share/opencode/auth.json"
  [ "${COOK2_OC_NOSANDBOX:-}" = 1 ] || oauth_file="$HOME/.local/share/opencode-workflow-stable/auth.json"
  if python3 -I -c 'import json,sys; e=json.load(open(sys.argv[1])).get("openai") or {}; sys.exit(0 if e.get("type")=="oauth" else 1)' "$oauth_file" 2>/dev/null; then
    oauth_openai=1
  else
    refuse "openai has no API key or OAuth login in the OpenCode data used by this run"
  fi
fi
[ "$oauth_openai" = 1 ] || [ -n "${!key_env:-}" ] || refuse "$key_env is empty"
# The xingchi key (THIRDPARTY_API_KEY) is never handed to another provider: a provider other than openai/xingchi needs its own key
# variable (phase.sh fills OC_PROVIDER_KEY from the owner's OpenCode login of that provider).
for p in "${order[@]}"; do
  case "$p" in openai|xingchi) ;; *) [ "$key_env" != THIRDPARTY_API_KEY ] || refuse "provider $p has no key of its own (opencode auth login for $p); the xingchi key is never sent to it" ;; esac
done

[ "${1:-}" = exec ] || refuse "only 'exec' is supported, got '${1:-}'"
shift
session=""; last=0; prompt=""
if [ "${1:-}" = resume ]; then
  shift
  if [ "${1:-}" = --last ]; then last=1; shift; else session=${1:-}; shift; fi
  [ -n "$session" ] || [ "$last" = 1 ] || refuse "resume needs a session id or --last"
  prompt=${1:-}
else
  # Only the options phase.sh passes: --sandbox workspace-write. Anything else would be silently dropped, and a
  # weaker request (--sandbox read-only, -o <file>, prompt "-") must not turn into a writing run: refuse it.
  while [ $# -gt 1 ]; do
    case "$1" in
      --sandbox|-s) [ "${2:-}" = workspace-write ] || refuse "unsupported sandbox '${2:-}' (only workspace-write)"; shift 2 ;;
      *) refuse "unsupported option '$1'" ;;
    esac
  done
  prompt=${1:-}
  [ "$prompt" != "-" ] || refuse "prompt from stdin ('-') is not supported"
fi
[ -n "$prompt" ] || refuse "empty prompt"

workdir=$PWD

# Variables kept for the run; the caller's COOK2_OC_ENV_PASS adds names (runner, tests; never the model).
keep=" PATH HOME LANG TERM USER TMPDIR HTTP_PROXY HTTPS_PROXY NO_PROXY http_proxy https_proxy no_proxy NODE_EXTRA_CA_CERTS SSL_CERT_FILE "
[ "$oauth_openai" = 1 ] || keep+="$key_env "
for n in ${COOK2_OC_ENV_PASS:-}; do
  [[ "$n" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || refuse "COOK2_OC_ENV_PASS: '$n' is not a variable name"
  keep+="$n "
done
# Cut the environment down to the kept variables. Called inside ONE subshell that then execs the real command
# (`( clean_env; exec … ) &`), so $! is the exec'd process itself and a signal reaches it (no inner subshell).
# Names that are not valid identifiers (a.b=…) are not visible to bash and pass through; the runner sets none.
clean_env() {
  local __oc_v
  for __oc_v in $(compgen -e); do
    case "$keep" in *" $__oc_v "*) ;; *) unset "$__oc_v" 2>/dev/null ;; esac
  done
  for __oc_v in $(declare -Fx 2>/dev/null | awk '{print $3}'); do unset -f "$__oc_v" 2>/dev/null; done   # exported functions
  export LANG="${LANG:-C.UTF-8}" TERM="${TERM:-dumb}"
  [ -n "$sandboxed" ] && export TMPDIR=/tmp
  # The sandbox has its own data dir, so a key the owner stored in OpenCode itself is not there: point the provider of this
  # attempt at the key variable (phase.sh fills it from the owner's login). openai is an OAuth login, never a key: xingchi then.
  if [ "$oauth_openai" = 1 ]; then
    unset OPENCODE_CONFIG_CONTENT
  else
    local __oc_p=$provider; [ "$__oc_p" = openai ] && __oc_p=xingchi
    local __oc_base="" __oc_key="{env:$key_env}"
    if [ "$provider" = opencode-go ]; then
      unset "$key_env"   # only the trusted host proxy holds the real Go key
      __oc_key="go-reserve-local"
    fi
    [ "$provider" != opencode-go ] || __oc_base=",\"baseURL\":\"$go_reserve_url\""
    if [ "${oc_major:-2}" = 1 ]; then
      export OPENCODE_CONFIG_CONTENT="{\"provider\":{\"$__oc_p\":{\"options\":{\"apiKey\":\"$__oc_key\"$__oc_base}}}}"
    else
      # OpenCode 2.x: keep the title/summary agent on the same provider/model so it never calls the default small model
      # (which bypasses the go-reserve proxy); the main model still uses /chat/completions through the same baseURL.
      local __oc_cfg
      __oc_cfg=$(python3 -I - "$__oc_p" "$__oc_key" "$go_reserve_url" "$model" <<'PY'
import json, sys
provider, key, base, model = sys.argv[1:5]
opts = {"apiKey": key}
if base:
    opts["baseURL"] = base
cfg = {
    "provider": {provider: {"settings": {"transport": "http"}, "options": opts}},
    "agents": {"title": {"model": {"providerID": provider, "model": model}}},
}
print(json.dumps(cfg, separators=(",", ":")))
PY
) || __oc_cfg=""
      export OPENCODE_CONFIG_CONTENT="$__oc_cfg"
    fi
  fi
  return 0
}
pre=()   # the sandbox command in front of opencode, empty without it
sandboxed=""
go_reserve_auth=""
go_reserve_url=""

if [ "${COOK2_OC_NOSANDBOX:-}" != 1 ]; then
  command -v bwrap >/dev/null 2>&1 || refuse "bubblewrap (bwrap) is not installed: OpenCode has no sandbox of its own (COOK2_OC_NOSANDBOX=1 to run without, owner only)"
  rhome=$(realpath -m "$HOME"); rwork=$(realpath -m "$workdir")
  case "$rhome/" in "$rwork"/*) refuse "working directory $workdir is the home directory or one of its parents: refusing to expose it" ;; esac
  datadir="$HOME/.local/share/opencode-workflow-stable"
  mkdir -p "$datadir" || refuse "cannot create $datadir"
  bw=(bwrap --die-with-parent --unshare-ipc --unshare-pid --unshare-uts
      --ro-bind / / --dev /dev --proc /proc --tmpfs /tmp --tmpfs "$HOME"
      --ro-bind "$workdir" "$workdir")
  # Host verification invokes this checkout's Makefile and Compose config after the writer returns.
  # Keep the top-level directory read-only too: otherwise a new implicit Compose override
  # or GNUmakefile could replace a protected existing recipe without editing that file.
  while IFS= read -r -d '' __oc_root; do
    case "${__oc_root##*/}" in
      .git|.cook2|.claude|.github|.env|.env.*|scripts|Makefile|makefile|GNUmakefile|compose*.yaml|compose*.yml|docker-compose*.yaml|docker-compose*.yml) continue ;;
    esac
    [ -L "$__oc_root" ] || bw+=(--bind "$__oc_root" "$__oc_root")
  done < <(find "$workdir" -mindepth 1 -maxdepth 1 -print0)
  [ -d "$HOME/.nvm" ] && bw+=(--ro-bind "$HOME/.nvm" "$HOME/.nvm")
  [ -d "$HOME/.opencode" ] && bw+=(--ro-bind "$HOME/.opencode" "$HOME/.opencode")
  # HOME is hidden above. A .local/bin symlink may resolve to .local/lib;
  # expose only that executable, not the owner's whole bin/lib or home tree.
  bw+=(--ro-bind "$oc_binary" "$oc_binary")
  if [ "$provider" != opencode-go ] && [ -d "$HOME/.config/opencode" ]; then
    bw+=(--ro-bind "$HOME/.config/opencode" "$HOME/.config/opencode")
  fi
  bw+=(--bind "$datadir" "$HOME/.local/share/opencode")
  if [ "$provider" = opencode-go ]; then
    go_reserve_auth=$(mktemp "${TMPDIR:-/tmp}/go-reserve-auth.XXXXXX") || refuse "cannot create isolated Go auth"
    printf '{}\n' > "$go_reserve_auth"
    bw+=(--ro-bind "$go_reserve_auth" "$HOME/.local/share/opencode/auth.json")
  fi
  # .git is a FILE in a worktree (gitdir: …): bind whatever exists, so it cannot be repointed to a planted git dir. .github is the CI/
  # policy config (PROTECTED in jev/production.py). A bind mount cannot be renamed, unlinked or replaced from inside the sandbox.
  for d in .cook2 .claude .git .github; do [ -e "$workdir/$d" ] && bw+=(--ro-bind "$workdir/$d" "$workdir/$d"); done
  # Trusted, UNSANDBOXED code runs what lives under scripts/: common.sh sources cook2-lib.sh, the runner/merge launchers are
  # scripts/cook*.sh and merge-pr.sh, the Jev/wfcoc router and helpers are scripts/wfcoc and scripts/workflow-stable (and their
  # ignored __pycache__, Jev review B2). All of it is declared workflow control (PROTECTED), so a path check at publication would
  # come too late: the writer could not be allowed to change any of it. The directory scripts/ itself is therefore read-only: no
  # edit, no new file, no rename or replacement of a parent or of a symlink such as cook2-helpers. Writer tradeoff: only entries
  # of scripts/ that are NOT workflow control (smoke-zalo.sh, e2e-*/, ui-shots/ …) are bound writable again one by one, so existing
  # application/dev scripts stay editable; a NEW file directly in scripts/ needs the owner (new files inside those subdirectories are fine).
  [ -L "$workdir/scripts" ] && refuse "$workdir/scripts is a symlink: refusing a sandbox whose trusted helpers could be repointed"
  [ -L "$workdir/.github" ] && refuse "$workdir/.github is a symlink: refusing a sandbox whose CI policy could be repointed"
  if [ -d "$workdir/scripts" ]; then
    bw+=(--ro-bind "$workdir/scripts" "$workdir/scripts")
    while IFS= read -r -d '' __oc_e; do
      case "${__oc_e##*/}" in cook*|merge-pr.sh|wfcoc|workflow-stable) continue ;; esac   # keep in step with PROTECTED (production.py)
      [ -L "$__oc_e" ] || bw+=(--bind "$__oc_e" "$__oc_e")
    done < <(find "$workdir/scripts" -mindepth 1 -maxdepth 1 -print0)
  fi
  [ -S /var/run/docker.sock ] && bw+=(--ro-bind /dev/null "$(readlink -f /var/run/docker.sock)")
  [ -d "/run/user/$(id -u)" ] && bw+=(--tmpfs "/run/user/$(id -u)")
  bw+=(--chdir "$workdir")
  sandboxed=1
  # The sandbox must start and must really be read-only outside the worktree; otherwise nothing runs.
  ( clean_env; exec "${bw[@]}" sh -c 'echo x > /etc/.ws-sandbox-probe' ) >/dev/null 2>&1 \
    && refuse "sandbox check failed: / is writable inside bubblewrap"
  ( clean_env; exec "${bw[@]}" true ) >/dev/null 2>&1 || refuse "bubblewrap cannot start here (user namespaces?); COOK2_OC_NOSANDBOX=1 to run without, owner only"
  pre=("${bw[@]}")
fi

out=$(mktemp "${TMPDIR:-/tmp}/oc-out.XXXXXX") && err=$(mktemp "${TMPDIR:-/tmp}/oc-err.XXXXXX") && verdict=$(mktemp "${TMPDIR:-/tmp}/oc-verdict.XXXXXX") || refuse "cannot create temporary files in ${TMPDIR:-/tmp}"
go_reserve_pid=""; go_reserve_url=""; go_reserve_ready=""
trap '[ -z "$go_reserve_auth" ] || rm -f "$go_reserve_auth"; [ -z "$go_reserve_pid" ] || kill "$go_reserve_pid" 2>/dev/null; [ -z "$go_reserve_ready" ] || rm -f "$go_reserve_ready"; rm -f "$out" "$err" "$verdict"; [ -z "${watcher:-}" ] || kill "$watcher" 2>/dev/null' EXIT
child=""; watcher=""; vsig=""

# Structured terminal-error detection. Modes: watch OUT ERR VERDICT PPID (signals PPID with USR1 once a conclusive error is seen),
# final OUT ERR (post-mortem: "<kind> <status|->" of the last conclusive error), record PROVIDER KIND STATUS / reset (failure file).
read -r -d '' OC_ERR_PY <<'PY' || true
import json, os, re, signal, stat, sys, time
RATE = re.compile(r"rate[ _-]?limit|too many requests", re.I)
QUOTA = re.compile(r"usage[ _-]?limit|quota|insufficient[ _-]?(balance|credit|funds)|exceeded your|billing", re.I)
R429 = re.compile(r"(^|[^0-9])429([^0-9]|$)")
NOROUTE = re.compile(r"provider\.no-route|model unavailable", re.I)
TRANSIENT = re.compile(r"overloaded|service unavailable|bad gateway|gateway time-?out|temporarily unavailable|ECONNRESET|ETIMEDOUT|"
                       r"ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|fetch failed|network error", re.I)

def kind_of(msg, status):
    if "WFC_LEADER_RESERVE:" in msg: return "reserve"
    if RATE.search(msg): return "rate"
    if QUOTA.search(msg): return "quota"
    if status == 429 or R429.search(msg): return "rate"
    if NOROUTE.search(msg): return "no-route"
    if (status is not None and (status in (408, 425) or 500 <= status <= 599)) or TRANSIENT.search(msg): return "transient"
    return None

def error_event(line):
    """(kind|None, status|None) for a top-level {"type":"error"} object; None for anything else (text, tools, logs, prose)."""
    line = line.strip()
    if not line.startswith("{") or len(line) > 262144: return None
    try: o = json.loads(line)
    except ValueError: return None
    if not isinstance(o, dict) or o.get("type") != "error": return None
    e = o.get("error") if isinstance(o.get("error"), dict) else {}
    d = e.get("data") if isinstance(e.get("data"), dict) else {}
    parts = [x for x in (d.get("message"), e.get("message"), e.get("name")) if isinstance(x, str)]
    if isinstance(d.get("responseBody"), str): parts.append(d["responseBody"][:2000])
    status = None
    for src in (d, e):
        for key in ("statusCode", "status"):
            v = src.get(key)
            if type(v) is int and status is None: status = v
    return kind_of(" ".join(parts), status), status

# OpenCode Go weekly quota (13/12/2026, 1.19.6): the CLI prints NO error event on stdout or stderr and stays alive; its only trace is its
# own log line on stderr, present with --print-logs --log-level ERROR. Accepted only from the stderr file, anchored on the whole line, for
# THIS run's provider (quota is per provider) and a non-small agent (small=false); a title/summary agent's error or another provider's line is noise. Model
# text and tool output travel on stdout as JSON events, so they can never form such a line.
ROUTE = os.environ.get("OC_ERR_ROUTE", "")
LOGLINE = re.compile(r'^timestamp=\S+ level=ERROR (?:run=\S+ )?message="stream error" providerID=(\S+) modelID=(\S+) '
                     r'(?:session\.id=\S+ )?small=(true|false) agent=\S+ mode=\S+ error\.error="(.*)"$')

def log_event(line):
    m = LOGLINE.match(line.strip()) if len(line) <= 65536 else None
    if not m or not ROUTE or m.group(3) != "false" or m.group(1) != ROUTE.split("/", 1)[0]: return None   # quota is per provider
    kind = kind_of(m.group(4), None)
    return (kind, None) if kind in ("quota", "reserve") else None   # only the verified terminal case: a retried 429/5xx also logs a stream error

class Tail:
    def __init__(self, path): self.path, self.off, self.buf = path, 0, b""
    def lines(self, final=False):
        try:
            with open(self.path, "rb") as f:
                f.seek(self.off); data = f.read(4 << 20)
        except OSError: return []
        self.off += len(data); self.buf += data
        parts = self.buf.split(b"\n"); self.buf = parts.pop()
        if len(self.buf) > (1 << 20): self.buf = b""   # runaway line without a newline
        if final and self.buf: parts.append(self.buf); self.buf = b""
        return [x.decode("utf-8", "replace") for x in parts]

def watch(out, err, verdict, ppid):
    tails = [(Tail(out), False), (Tail(err), True)]; found = None
    while found is None:
        for t, is_err in tails:
            for line in t.lines():
                ev = error_event(line) or (log_event(line) if is_err else None)
                if ev and ev[0]: found = ev; break
            if found: break
        if found or os.getppid() != ppid: break
        time.sleep(0.25)
    if found is None: return
    with open(verdict, "w") as f: json.dump({"kind": found[0], "http_status": found[1]}, f)
    while os.getppid() == ppid:   # repeated until the wrapper reaps this process: a signal that lands before its wait is not lost
        try: os.kill(ppid, signal.SIGUSR1)
        except OSError: return
        time.sleep(0.5)

def final(out, err):
    last = None
    for path, is_err in ((out, False), (err, True)):
        t = Tail(path)
        while True:
            before = t.off
            for line in t.lines(final=True):
                ev = error_event(line) or (log_event(line) if is_err else None)
                if ev and ev[0]: last = ev
            if t.off == before: break
    if last: print(last[0], "-" if last[1] is None else last[1])

def failure_file(mode, *a):
    path = os.environ.get("COOK2_OC_FAILURE_FILE")
    if not path: return
    try:
        fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_NOFOLLOW)
        try:
            if not stat.S_ISREG(os.fstat(fd).st_mode): return
            if mode == "reset": os.ftruncate(fd, 0)
            else: os.write(fd, (json.dumps({"provider": a[0], "kind": a[1], "http_status": None if a[2] == "-" else int(a[2])}) + "\n").encode())
        finally: os.close(fd)
    except (OSError, ValueError): pass   # accounting must not turn a run into a failure

m = sys.argv[1]
if m == "watch": watch(sys.argv[2], sys.argv[3], sys.argv[4], int(sys.argv[5]))
elif m == "final": final(sys.argv[2], sys.argv[3])
else: failure_file(m, *sys.argv[2:])
PY

summarize() { # $1: exit status of the OpenCode run (or of the signal)
  OC_FALLBACK="${OC_FALLBACK:-}" OC_KEY="${!key_env:-}" OC_PREV_TOKENS="${prev_tokens:-0}" python3 -I - "$out" "$err" "$provider" "$model" "$1" <<'PY'
import hashlib, json, math, os, sys
out, err, provider, model, oc_rc = sys.argv[1:6]
key = os.environ.get("OC_KEY", "")
def red(s):
    s = "" if s is None else str(s)
    return s.replace(key, "***") if key else s
def say(s, cut=None):
    s = red(s)                      # mask the key on the whole text first, cut afterwards
    print(s[:cut] if cut else s)
sid = ""; steps = 0; errors = []; answer = []   # text since the last tool call
tokens = int(os.environ.get("OC_PREV_TOKENS") or 0)   # earlier attempts of this run (provider fallback)
for line in open(out, errors="replace"):
    line = line.strip()
    if not line:
        continue
    try:
        o = json.loads(line)
    except ValueError:
        say(line)
        continue
    if not isinstance(o, dict):
        continue
    sid = o.get("sessionID") or sid
    t = o.get("type")
    p = o.get("part") if isinstance(o.get("part"), dict) else {}
    if t == "text":
        txt = red(p.get("text")).strip()
        if txt:
            say(txt)
            answer.append(txt)
    elif t == "tool_use":
        answer = []
        st = p.get("state") if isinstance(p.get("state"), dict) else {}
        say("tool %s: %s" % (p.get("tool"), st.get("status")))
        if st.get("status") == "error":
            say("  " + red(st.get("error", "")), 302)
    elif t == "step_finish":
        steps += 1
        tk = p.get("tokens") if isinstance(p.get("tokens"), dict) else {}
        if os.environ.get("COOK2_OC_USAGE_FILE"):
            # Export only native accounting fields, never arbitrary event payloads.
            # Hash IDs so telemetry carries no raw session identifiers or prose.
            identity = json.dumps([provider, sid, p.get("id")]).encode()
            def number(v):
                return v if type(v) in (int, float) and math.isfinite(v) and v >= 0 else None
            cache = tk.get("cache") if isinstance(tk.get("cache"), dict) else {}
            safe = {"id": hashlib.sha256(identity).hexdigest() if isinstance(p.get("id"), str) and p["id"] else None,
                    "cost": number(p.get("cost")),
                    "tokens": {k: number(tk.get(k)) for k in ("input", "output", "reasoning", "total")}}
            safe["tokens"]["cache"] = {k: number(cache.get(k)) for k in ("read", "write")}
            try:
                fd = os.open(os.environ["COOK2_OC_USAGE_FILE"], os.O_WRONLY | os.O_APPEND | os.O_NOFOLLOW)
                with os.fdopen(fd, "w") as stream:
                    stream.write(json.dumps({"type": "step_finish", "part": safe}, allow_nan=False) + "\n")
            except OSError:
                pass  # Accounting must not turn a successful writer into a retry.
        try:
            total = tk.get("total")
            if total is None:   # OpenCode 2.x reports the parts only
                c = tk.get("cache") if isinstance(tk.get("cache"), dict) else {}
                total = sum(int(v or 0) for v in (tk.get("input"), tk.get("output"), tk.get("reasoning"), c.get("read"), c.get("write")))
            tokens += int(total)
        except (TypeError, ValueError):
            pass
    elif t == "error":
        e = o.get("error") if isinstance(o.get("error"), dict) else {}
        d = e.get("data") if isinstance(e.get("data"), dict) else {}
        errors.append(red(d.get("message") or e.get("message") or e.get("name") or line))
etxt = open(err, errors="replace").read().strip()
if os.environ.get("OC_FALLBACK") == "1":
    # an attempt that falls back to the next provider: its text and tool lines only, then its token count for the
    # caller; no trailer and no error lines (the orchestrator would read them as an API failure of the whole run)
    print("OC_TOKENS %d" % tokens)
    sys.exit(0)
say("provider: %s" % provider)
say("model: %s" % model)
if sid:
    say("session id: %s" % sid)
say("tokens used")
say(tokens)
# A run is good when OpenCode exited 0, reported no error event and finished at least one step: third-party
# providers may end the last step with a finish reason other than "stop".
ok = oc_rc == "0" and not errors and steps > 0
if not ok:
    for e in errors:
        say("opencode error: " + e, 420)
    if etxt:
        t = red(etxt)
        say("opencode stderr: " + t[-600:])
    if not errors and not etxt:
        say("opencode error: run ended without a finished step (exit %s)" % oc_rc)
    sys.exit(1)
if os.environ.get("COOK2_OC_RESULT_FILE") and answer:
    try:
        fd = os.open(os.environ["COOK2_OC_RESULT_FILE"], os.O_WRONLY | os.O_TRUNC | os.O_NOFOLLOW)
        with os.fdopen(fd, "w") as stream:
            stream.write("\n".join(answer))
    except OSError:
        pass   # the caller then reports a missing result; the run itself stays good
PY
}

# TERM the run's own session/process group (created for it with setsid below, so the CLI and every tool it started are in it and
# nothing else is), wait COOK2_OC_KILL_GRACE seconds, then KILL: the time limit must hold and no tool child is left behind.
kill_group() { # $1 group id (= pid of the process this script started)
  local i; kill -0 -- "-$1" 2>/dev/null || return 0
  kill -TERM -- "-$1" 2>/dev/null
  for ((i = 0; i < ${COOK2_OC_KILL_GRACE:-10} * 5; i++)); do kill -0 -- "-$1" 2>/dev/null || return 0; sleep 0.2; done
  kill -KILL -- "-$1" 2>/dev/null
}
stop_child() {
  if [ -n "$watcher" ]; then kill "$watcher" 2>/dev/null; wait "$watcher" 2>/dev/null; watcher=""; fi
  [ -n "$child" ] || return 0
  kill_group "$child"
  wait "$child" 2>/dev/null
  child=""
}
# ALRM is phase.sh's time limit (perl alarm): keep what the run printed so far, then exit 124. INT and TERM are a
# hand stop: same, but not reported as a time limit.
on_signal() { trap '' ALRM TERM INT; stop_child; summarize "$2"; exit "$1"; }

# Why the provider failed: see the FAILURE DETECTION note at the top. The kind comes from structured error objects only (OC_ERR_PY
# `final`): "quota" = out of usage or quota (held COOK2_OC_HOLD_MIN), "rate" = rate limited / HTTP 429 (held COOK2_OC_RATE_HOLD_MIN,
# 10), "no-route" = the provider does not offer the model here, e.g. no login (held like "rate"), "transient" = 5xx / overloaded /
# network (never held, never a fallback), anything else = unclassified: no fallback.
oc_launch=(); command -v setsid >/dev/null 2>&1 && oc_launch=(setsid) \
  || oc_launch=(python3 -I -c 'import os,sys; os.setsid(); os.execvp(sys.argv[1], sys.argv[1:])')
# OpenCode 1.x and 2.x run differently (#1601 assumed 2.x; this machine has 1.19.6, 09/12/2026). 1.x: `run --dir <worktree>`
# runs in this process (inside the sandbox) and has no --standalone. 2.x: no --dir (the cwd is the project), and --standalone keeps
# the work in this process tree instead of the owner's shared background service. Never --attach: that runs the tools in the
# owner's server, outside the sandbox. The version is read once, outside the sandbox; anything not 1.x is treated as 2.x.
oc_major=$("$oc_binary" --version 2>/dev/null | grep -oE '^[0-9]+' | head -1)
if [ "${oc_major:-2}" = 1 ]; then run_where=(--dir "$workdir"); else run_where=(--standalone); fi
# Between two attempts a signal is remembered, not dropped: phase.sh's time limit (perl alarm) fires only once.
pend=""
rc=1; prev_tokens=0; before_tokens=0
for ((i = 0; i < ${#order[@]}; i++)); do
  # a signal during the switch: report the failed attempt as it was and stop, like a signal during a run
  if [ -n "$pend" ]; then trap '' ALRM TERM INT; prev_tokens=$before_tokens; summarize "${pend#* }"; exit "${pend% *}"; fi
  provider=${order[$i]}
  if [ "${COOK2_OC_HOLD_PINNED:-}" = 1 ] && [ "$provider" = xingchi ]; then
    if [[ "${WFC_LAST_ROUTE_UNTIL:-}" =~ ^[0-9]+$ ]] && [ "$(date +%s)" -ge "$WFC_LAST_ROUTE_UNTIL" ]; then
      echo "opencode: earlier route's quota hold expired; no model call" >&2
      exit 75
    fi
    until_s=$(cat "$hold_dir/$provider.quota" 2>/dev/null)
    if [[ "$until_s" =~ ^[0-9]+$ ]] && [ "$until_s" -gt "$(date +%s)" ]; then
      if [ -n "${COOK2_OC_FAILURE_FILE:-}" ]; then
        python3 -I -c "$OC_ERR_PY" reset
        python3 -I -c "$OC_ERR_PY" record "$provider" quota -
      fi
      echo "opencode: $provider quota hold is still active; no model call" >&2
      exit 1
    fi
  fi
  if [ "$provider" = opencode-go ] && [ -z "$go_reserve_pid" ]; then
    go_reserve_ready=$(mktemp "${TMPDIR:-/tmp}/go-reserve.XXXXXX") || refuse "cannot create Go reserve ready file"
    python3 -I "$(dirname "$0")/go-reserve-proxy.py" --key-env "$key_env" --parent "$$" --ready-file "$go_reserve_ready" &
    go_reserve_pid=$!
    for __go_try in $(seq 1 50); do
      [ ! -s "$go_reserve_ready" ] || break
      kill -0 "$go_reserve_pid" 2>/dev/null || refuse "Go reserve proxy did not start"
      sleep .1
    done
    go_reserve_url=$(cat "$go_reserve_ready")
    [[ "$go_reserve_url" =~ ^http://127\.0\.0\.1:[0-9]+/[0-9a-f]{32}$ ]] || refuse "invalid Go reserve proxy endpoint"
  fi
  : > "$out"; : > "$err"
  # where the run happens: --dir <worktree> on 1.x, --standalone on 2.x (see run_where above)
  run=(run "${run_where[@]}" --format json --auto -m "$provider/$model")
  # 1.x only (verified on 1.19.6): the error log the quota classification reads, see log_event above
  [ "${oc_major:-2}" != 1 ] || run+=(--print-logs --log-level ERROR)
  if [ -n "$session" ]; then run+=(--session "$session"); elif [ "$last" = 1 ]; then run+=(--continue); fi
  cmd=("${pre[@]}" "$oc_binary" "${run[@]}" "$prompt")
  trap 'on_signal 124 142' ALRM
  trap 'on_signal 143 143' TERM
  trap 'on_signal 130 130' INT
  # a signal remembered between the check above and these traps
  if [ -n "$pend" ]; then trap '' ALRM TERM INT; : > "$out"; : > "$err"; summarize "${pend#* }"; exit "${pend% *}"; fi
  : > "$verdict"; vsig=""; live=""
  [ "$i" != 0 ] || [ -z "${COOK2_OC_FAILURE_FILE:-}" ] || python3 -I -c "$OC_ERR_PY" reset   # the file reflects this invocation only
  trap 'vsig=1' USR1   # the watcher below signals once it has seen a conclusive terminal error
  ( clean_env; exec "${oc_launch[@]}" "${cmd[@]}" ) < /dev/null > "$out" 2> "$err" &
  child=$!
  OC_ERR_ROUTE="$provider/$model" python3 -I -c "$OC_ERR_PY" watch "$out" "$err" "$verdict" "$$" &
  watcher=$!
  while :; do
    wait "$child"; oc_rc=$?
    if [ -s "$verdict" ] && kill -0 "$child" 2>/dev/null; then
      # a terminal error with the CLI still alive: a short grace so a CLI that exits by itself wins, then end its own group
      live=1
      for ((k = 0; k < ${COOK2_OC_ERROR_GRACE:-3} * 5; k++)); do kill -0 "$child" 2>/dev/null || break; sleep 0.2; done
      kill_group "$child"
      wait "$child" 2>/dev/null; oc_rc=$?
      break
    fi
    kill -0 "$child" 2>/dev/null || break
  done
  trap 'pend="124 142"' ALRM; trap 'pend="143 143"' TERM; trap 'pend="130 130"' INT; trap '' USR1
  pg=$child; child=""
  kill "$watcher" 2>/dev/null; wait "$watcher" 2>/dev/null; watcher=""
  kill_group "$pg"   # tool children the run left behind belong to its group and end with it
  kind=""; kstatus="-"
  if [ "$oc_rc" != 0 ] || [ -n "$live" ]; then
    read -r kind kstatus < <(OC_ERR_ROUTE="$provider/$model" python3 -I -c "$OC_ERR_PY" final "$out" "$err")
    [ -z "$kind" ] || [ -z "${COOK2_OC_FAILURE_FILE:-}" ] || python3 -I -c "$OC_ERR_PY" record "$provider" "$kind" "${kstatus:--}"
  fi
  # wfcoc (COOK2_OC_HOLD_PINNED=1) holds an empty quota even with no next provider: its leader and later runs read the hold
  if [ -n "${COOK2_OC_HOLD_PINNED:-}" ] && [ "$kind" = quota ] && [ $((i + 1)) -ge "${#order[@]}" ] && [[ "$hold_min" =~ ^[0-9]+$ ]]; then
    until_s=$(($(date +%s) + hold_min * 60))
    mkdir -p "$hold_dir" && printf '%s\n' "$until_s" > "$hold_dir/$provider" && printf '%s\n' "$until_s" > "$hold_dir/$provider.quota"
  fi
  case "$kind" in quota|rate|no-route|reserve) [ $((i + 1)) -lt "${#order[@]}" ] || kind="" ;; *) kind="" ;; esac   # only these fall back
  if [ -z "$kind" ]; then
    trap '' ALRM TERM INT   # the run is over: a late signal must not print the summary twice
    summarize "$oc_rc"; rc=$?
    # a finished run leaves no failure record (an earlier provider's failure inside it is not this invocation's outcome)
    [ "$rc" != 0 ] || [ -z "${COOK2_OC_FAILURE_FILE:-}" ] || python3 -I -c "$OC_ERR_PY" reset
    break
  fi
  # Falling back: keep the attempt's text and tool lines, but not its error lines (the orchestrator greps the log for
  # "opencode error"/429 to classify an API failure; the run as a whole has not failed). Its tokens carry over.
  summary=$(OC_FALLBACK=1 summarize "$oc_rc")
  printf '%s\n' "$summary" | sed '$d'
  before_tokens=$prev_tokens
  prev_tokens=$(tail -n 1 <<<"$summary" | tr -dc '0-9'); prev_tokens=${prev_tokens:-0}
  [ "$kind" = quota ] && mins=$hold_min || mins=${COOK2_OC_RATE_HOLD_MIN:-10}
  [[ "$mins" =~ ^[0-9]+$ ]] || mins=10
  if [ "$kind" != reserve ] && mkdir -p "$hold_dir"; then
    until_s=$(($(date +%s) + mins * 60))
    printf '%s\n' "$until_s" > "$hold_dir/$provider"
    if [ "$kind" = quota ]; then printf '%s\n' "$until_s" > "$hold_dir/$provider.quota"; fi
  fi
  # keep the work of the failed attempt: the next provider continues the session it opened
  sid=$(grep -oE '"sessionID":"ses_[A-Za-z0-9]{8,}"' "$out" | tail -1 | cut -d'"' -f4)
  [ -n "$sid" ] && { session=$sid; last=0; }
  echo "opencode fallback: provider $provider unavailable ($kind), held ${mins} min; retrying on ${order[$((i + 1))]}${sid:+ in session $sid}"
done
exit "$rc"
