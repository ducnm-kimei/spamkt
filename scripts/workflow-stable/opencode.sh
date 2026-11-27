#!/usr/bin/env bash
# workflow-stable with OpenCode as the implementer (make workflow-stable-oc): Claude still orchestrates, brainstorms, plans,
# verifies and reviews; only the code of each phase is written by `opencode run` on a third-party API key (default model
# gpt-6.1-sol on provider xingchi). Called by phase.sh (never by hand) with the small command line it needs:
#
#   opencode.sh exec --sandbox workspace-write "<prompt>"      first run of a phase
#   opencode.sh exec resume <session-id> "<text>"              follow-up in the same OpenCode session
#   opencode.sh exec resume --last "<text>"                    follow-up in the most recent session of this directory
#
# Inputs from phase.sh (the key variable is loaded there from the owner's env file, outside the repo): COOK2_OC_PROVIDER (provider id in the OpenCode config, default
# xingchi), COOK2_OC_MODEL (model) and COOK2_OC_KEY_ENV (name of the API key variable; the key itself stays in that
# variable, OpenCode reads it through {env:...} in ~/.config/opencode/opencode.json).
#
# SANDBOX (OpenCode has none of its own, and runs with --auto): the run goes through bubblewrap, like Codex's
# `workspace-write`:
#   - the whole filesystem is read-only; only the working directory (the worktree) is writable, with .cook2 and
#     .claude read-only inside it; git works on the worktree's own branch (add, commit, restore, stash): its git dir, the
#     object store and the cook2/* refs are writable, config/hooks/other refs are not, and nothing can push (no credentials);
#   - $HOME is an empty tmpfs; only the node install (~/.nvm, read-only), OpenCode's config (read-only) and a data
#     directory of its own for workflow-stable (~/.local/share/opencode-workflow-stable, read-write, shown to OpenCode as its data dir, so
#     a run cannot plant anything in the owner's own OpenCode snapshots) are mounted: no ~/.ssh, ~/.config/gh,
#     ~/.claude*. Other worktrees and .env files stay readable (read-only) and the network stays open: accepted;
#   - Docker's socket and the user D-Bus are masked, /tmp is private;
#   - the environment is cut down to an allow-list (PATH, HOME, LANG, TERM, USER, TMPDIR, proxy and CA variables, the
#     API key variable): every other variable is unset in a subshell before exec, so GH_TOKEN and the like never reach
#     a command the model runs, and the key is NOT in any command line (ps would show it).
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
  if [ -r "$envf" ] && grep -qE '^(export )?THIRDPARTY_API_KEY=.+' "$envf"; then echo "ok      API key in $envf"; else echo "MISSING THIRDPARTY_API_KEY in $envf"; ok=0; fi
  [ "$ok" = 1 ]; exit $?
fi

command -v opencode >/dev/null 2>&1 || refuse "opencode is not on PATH (npm install -g opencode-ai)"
command -v python3 >/dev/null 2>&1 || refuse "python3 is required"
provider=${COOK2_OC_PROVIDER:-xingchi}
model=${COOK2_OC_MODEL:-}
key_env=${COOK2_OC_KEY_ENV:-THIRDPARTY_API_KEY}
[ -n "$model" ] || refuse "COOK2_OC_MODEL is empty (phase.sh sets it)"
[[ "$key_env" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || refuse "COOK2_OC_KEY_ENV '$key_env' is not a variable name"
[ -n "${!key_env:-}" ] || refuse "$key_env is empty"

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
args=(run --format json --auto -m "$provider/$model" --dir "$workdir")
if [ -n "$session" ]; then args+=(--session "$session"); elif [ "$last" = 1 ]; then args+=(--continue); fi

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
  export GIT_AUTHOR_NAME="cook2 OpenCode" GIT_AUTHOR_EMAIL="noreply@example.invalid" GIT_COMMITTER_NAME="cook2 OpenCode" GIT_COMMITTER_EMAIL="noreply@example.invalid"
  [ -n "$sandboxed" ] && export TMPDIR=/tmp
  return 0
}
cmd=(opencode "${args[@]}" "$prompt")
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
  [ -d "$HOME/.config/opencode" ] && bw+=(--ro-bind "$HOME/.config/opencode" "$HOME/.config/opencode")
  bw+=(--bind "$datadir" "$HOME/.local/share/opencode")
  # .git is a FILE in a worktree (gitdir: …): bind whatever exists, so it cannot be repointed to a planted git dir.
  for d in .cook2 .claude .git; do [ -e "$workdir/$d" ] && bw+=(--ro-bind "$workdir/$d" "$workdir/$d"); done
  # git inside the sandbox (add, commit, restore, stash on THIS worktree's branch): the worktree's own git dir, the shared object
  # store and the cook2/* branch refs (+ their reflogs) are writable. Config, hooks, every other ref and packed-refs stay read-only,
  # and there is no network credential in the sandbox ($HOME is a tmpfs), so it cannot push: ship.sh pushes outside. Known and accepted: the
  # cook2/* ref directory is shared, so a run could move the branch of a parallel lane (that lane's PR still goes through verify and review).
  gdir=$(git -C "$workdir" rev-parse --absolute-git-dir 2>/dev/null); cdir=$(git -C "$workdir" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)
  if [ -n "$gdir" ] && [ -n "$cdir" ]; then
    mkdir -p "$cdir/refs/heads/cook2" "$cdir/logs/refs/heads/cook2" 2>/dev/null
    for d in "$gdir" "$cdir/objects" "$cdir/refs/heads/cook2" "$cdir/logs/refs/heads/cook2"; do [ -d "$d" ] && bw+=(--bind "$d" "$d"); done
    # commondir and gitdir decide which config/hooks git reads when it runs OUTSIDE the sandbox (phase.sh, ship.sh): a run that could repoint
    # them (to a directory it wrote in the worktree) would get a core.fsmonitor/hooksPath command executed with the owner's rights. Read-only.
    for d in commondir gitdir; do [ -e "$gdir/$d" ] && bw+=(--ro-bind "$gdir/$d" "$gdir/$d"); done
  fi
  [ -S /var/run/docker.sock ] && bw+=(--ro-bind /dev/null "$(readlink -f /var/run/docker.sock)")
  [ -d "/run/user/$(id -u)" ] && bw+=(--tmpfs "/run/user/$(id -u)")
  bw+=(--chdir "$workdir")
  sandboxed=1
  # The sandbox must start and must really be read-only outside the worktree; otherwise nothing runs.
  ( clean_env; exec "${bw[@]}" sh -c 'echo x > /etc/.ws-sandbox-probe' ) >/dev/null 2>&1 \
    && refuse "sandbox check failed: / is writable inside bubblewrap"
  ( clean_env; exec "${bw[@]}" true ) >/dev/null 2>&1 || refuse "bubblewrap cannot start here (user namespaces?); COOK2_OC_NOSANDBOX=1 to run without, owner only"
  cmd=("${bw[@]}" "${cmd[@]}")
fi

out=$(mktemp "${TMPDIR:-/tmp}/oc-out.XXXXXX") && err=$(mktemp "${TMPDIR:-/tmp}/oc-err.XXXXXX") || refuse "cannot create temporary files in ${TMPDIR:-/tmp}"
trap 'rm -f "$out" "$err"' EXIT
child=""

summarize() { # $1: exit status of the OpenCode run (or of the signal)
  OC_KEY="${!key_env}" python3 -I - "$out" "$err" "$provider" "$model" "$1" <<'PY'
import json, os, sys
out, err, provider, model, oc_rc = sys.argv[1:6]
key = os.environ.get("OC_KEY", "")
def red(s):
    s = "" if s is None else str(s)
    return s.replace(key, "***") if key else s
def say(s, cut=None):
    s = red(s)                      # mask the key on the whole text first, cut afterwards
    print(s[:cut] if cut else s)
sid = ""; tokens = 0; steps = 0; errors = []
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
        try:
            tokens += int(tk.get("total") or 0)
        except (TypeError, ValueError):
            pass
    elif t == "error":
        e = o.get("error") if isinstance(o.get("error"), dict) else {}
        d = e.get("data") if isinstance(e.get("data"), dict) else {}
        errors.append(red(d.get("message") or e.get("message") or e.get("name") or line))
etxt = open(err, errors="replace").read().strip()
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
trap 'on_signal 124 142' ALRM
trap 'on_signal 143 143' TERM
trap 'on_signal 130 130' INT

( clean_env; exec "${cmd[@]}" ) < /dev/null > "$out" 2> "$err" &
child=$!
wait "$child"
oc_rc=$?
child=""
trap '' ALRM TERM INT   # the run is over: a late signal must not print the summary twice
summarize "$oc_rc"
