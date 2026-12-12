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
#   - the whole filesystem is read-only; only the working directory (the worktree) is writable, with .cook2 and
#     .claude read-only inside it; the worktree's git dir and the shared object store lie outside it, so git READS work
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
# Output, in the shape phase.sh greps for in the log: the model's text and tool lines, then
#   provider: <id>            session id: <ses_...>            tokens used / <n>
# The API key's value is replaced by *** in everything printed. A failed run (API error, no finished step) exits 1
# and prints the error text, so the skill's grep for 429/quota/5xx on the log tail works as for Codex.
# Exit: 0 finished, 1 failed (the error is in the log), 78 refused (cannot start, unsupported option),
#       124 time limit (phase.sh's perl alarm, reported as 142 -> 124 there), 130/143 stopped by hand (INT/TERM).
set -uo pipefail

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
    openai|xingchi)
      if [ -r "$envf" ] && grep -qE '^(export )?THIRDPARTY_API_KEY=.+' "$envf"; then echo "ok      API key in $envf"; else echo "MISSING THIRDPARTY_API_KEY in $envf"; ok=0; fi ;;
    *)
      if python3 -I -c 'import json,sys; e=json.load(open(sys.argv[1])).get(sys.argv[2]) or {}; sys.exit(0 if e.get("type")=="api" and e.get("key") else 1)' "$auth" "$cp" 2>/dev/null; then echo "ok      $cp login in $auth"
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
[ -n "${!key_env:-}" ] || refuse "$key_env is empty"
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
keep=" PATH HOME LANG TERM USER TMPDIR HTTP_PROXY HTTPS_PROXY NO_PROXY http_proxy https_proxy no_proxy NODE_EXTRA_CA_CERTS SSL_CERT_FILE $key_env "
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
  local __oc_p=$provider; [ "$__oc_p" = openai ] && __oc_p=xingchi
  export OPENCODE_CONFIG_CONTENT="{\"provider\":{\"$__oc_p\":{\"options\":{\"apiKey\":\"{env:$key_env}\"}}}}"
  return 0
}
pre=()   # the sandbox command in front of opencode, empty without it
sandboxed=""

if [ "${COOK2_OC_NOSANDBOX:-}" != 1 ]; then
  command -v bwrap >/dev/null 2>&1 || refuse "bubblewrap (bwrap) is not installed: OpenCode has no sandbox of its own (COOK2_OC_NOSANDBOX=1 to run without, owner only)"
  rhome=$(realpath -m "$HOME"); rwork=$(realpath -m "$workdir")
  case "$rhome/" in "$rwork"/*) refuse "working directory $workdir is the home directory or one of its parents: refusing to expose it" ;; esac
  datadir="$HOME/.local/share/opencode-workflow-stable"
  mkdir -p "$datadir" || refuse "cannot create $datadir"
  bw=(bwrap --die-with-parent --unshare-ipc --unshare-pid --unshare-uts
      --ro-bind / / --dev /dev --proc /proc --tmpfs /tmp --tmpfs "$HOME"
      --bind "$workdir" "$workdir")
  [ -d "$HOME/.nvm" ] && bw+=(--ro-bind "$HOME/.nvm" "$HOME/.nvm")
  [ -d "$HOME/.opencode" ] && bw+=(--ro-bind "$HOME/.opencode" "$HOME/.opencode")
  # HOME is hidden above. A .local/bin symlink may resolve to .local/lib;
  # expose only that executable, not the owner's whole bin/lib or home tree.
  bw+=(--ro-bind "$oc_binary" "$oc_binary")
  [ -d "$HOME/.config/opencode" ] && bw+=(--ro-bind "$HOME/.config/opencode" "$HOME/.config/opencode")
  bw+=(--bind "$datadir" "$HOME/.local/share/opencode")
  # .git is a FILE in a worktree (gitdir: …): bind whatever exists, so it cannot be repointed to a planted git dir.
  for d in .cook2 .claude .git; do [ -e "$workdir/$d" ] && bw+=(--ro-bind "$workdir/$d" "$workdir/$d"); done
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

out=$(mktemp "${TMPDIR:-/tmp}/oc-out.XXXXXX") && err=$(mktemp "${TMPDIR:-/tmp}/oc-err.XXXXXX") || refuse "cannot create temporary files in ${TMPDIR:-/tmp}"
trap 'rm -f "$out" "$err"' EXIT
child=""

summarize() { # $1: exit status of the OpenCode run (or of the signal)
  OC_FALLBACK="${OC_FALLBACK:-}" OC_KEY="${!key_env}" OC_PREV_TOKENS="${prev_tokens:-0}" python3 -I - "$out" "$err" "$provider" "$model" "$1" <<'PY'
import hashlib, json, math, os, sys
out, err, provider, model, oc_rc = sys.argv[1:6]
key = os.environ.get("OC_KEY", "")
def red(s):
    s = "" if s is None else str(s)
    return s.replace(key, "***") if key else s
def say(s, cut=None):
    s = red(s)                      # mask the key on the whole text first, cut afterwards
    print(s[:cut] if cut else s)
sid = ""; steps = 0; errors = []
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
    elif t == "tool_use":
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
PY
}

stop_child() { # TERM, a few seconds of grace, then KILL: the time limit must hold
  [ -n "$child" ] || return 0
  kill -TERM "$child" 2>/dev/null
  local i; for ((i = 0; i < ${COOK2_OC_KILL_GRACE:-10}; i++)); do kill -0 "$child" 2>/dev/null || break; sleep 1; done
  kill -KILL "$child" 2>/dev/null
  wait "$child" 2>/dev/null
  child=""
}
# ALRM is phase.sh's time limit (perl alarm): keep what the run printed so far, then exit 124. INT and TERM are a
# hand stop: same, but not reported as a time limit.
on_signal() { trap '' ALRM TERM INT; stop_child; summarize "$2"; exit "$1"; }

# Why the provider failed, read from the error events and the end of stderr only (never from the model's text or ids):
# "quota" = out of usage or quota (held COOK2_OC_HOLD_MIN), "rate" = rate limited / HTTP 429 (held COOK2_OC_RATE_HOLD_MIN,
# 10), "no-route" = the provider does not offer the model here, e.g. no login (held like "rate"), anything else = no fallback.
failure_kind() {
  local e; e=$({ grep -E '"type" *: *"error"' "$out"; tail -n 40 "$err"; } 2>/dev/null)
  # rate limits first: "Rate limit reached for ... per min" is a short wait, not an empty quota
  if grep -qiE 'rate[ _-]?limit|too many requests' <<<"$e"; then echo rate
  elif grep -qiE 'usage[ _-]?limit|quota|insufficient[ _-]?(balance|credit|funds)|exceeded your|billing' <<<"$e"; then echo quota
  elif grep -qiE '(^|[^0-9])429([^0-9]|$)' <<<"$e"; then echo rate
  elif grep -qiE 'provider\.no-route|model unavailable' <<<"$e"; then echo no-route   # not logged in / not offered here
  fi
}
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
  : > "$out"; : > "$err"
  # where the run happens: --dir <worktree> on 1.x, --standalone on 2.x (see run_where above)
  run=(run "${run_where[@]}" --format json --auto -m "$provider/$model")
  if [ -n "$session" ]; then run+=(--session "$session"); elif [ "$last" = 1 ]; then run+=(--continue); fi
  cmd=("${pre[@]}" "$oc_binary" "${run[@]}" "$prompt")
  trap 'on_signal 124 142' ALRM
  trap 'on_signal 143 143' TERM
  trap 'on_signal 130 130' INT
  # a signal remembered between the check above and these traps
  if [ -n "$pend" ]; then trap '' ALRM TERM INT; : > "$out"; : > "$err"; summarize "${pend#* }"; exit "${pend% *}"; fi
  ( clean_env; exec "${cmd[@]}" ) < /dev/null > "$out" 2> "$err" &
  child=$!
  wait "$child"
  oc_rc=$?
  child=""
  trap 'pend="124 142"' ALRM; trap 'pend="143 143"' TERM; trap 'pend="130 130"' INT
  kind=""
  [ "$oc_rc" != 0 ] && [ $((i + 1)) -lt "${#order[@]}" ] && kind=$(failure_kind)
  if [ -z "$kind" ]; then
    trap '' ALRM TERM INT   # the run is over: a late signal must not print the summary twice
    summarize "$oc_rc"; rc=$?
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
  mkdir -p "$hold_dir" && echo $(($(date +%s) + mins * 60)) > "$hold_dir/$provider"
  # keep the work of the failed attempt: the next provider continues the session it opened
  sid=$(grep -oE '"sessionID":"ses_[A-Za-z0-9]{8,}"' "$out" | tail -1 | cut -d'"' -f4)
  [ -n "$sid" ] && { session=$sid; last=0; }
  echo "opencode fallback: provider $provider unavailable ($kind), held ${mins} min; retrying on ${order[$((i + 1))]}${sid:+ in session $sid}"
done
exit "$rc"
