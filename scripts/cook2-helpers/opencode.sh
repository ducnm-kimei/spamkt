#!/usr/bin/env bash
# cook4 with OpenCode as the implementer: speaks the small subset of the `codex` command line that phase.sh and
# .claude/skills/cook2/SKILL.md §6.3 use, and runs `opencode run` instead. Started by codex.sh (never by hand,
# never without the cook4 profile) when the profile selects OpenCode (file <profile>/agent holding "opencode", or
# COOK4_AGENT=opencode).
#
#   opencode.sh exec --sandbox workspace-write "<prompt>"      first run of a phase
#   opencode.sh exec resume <session-id> "<text>"              follow-up in the same OpenCode session
#   opencode.sh exec resume --last "<text>"                    follow-up in the most recent session of this directory
#
# Inputs from codex.sh (already validated there): COOK4_OC_PROVIDER (provider id in the OpenCode config, default
# xingchi), COOK4_OC_MODEL (model) and COOK4_OC_KEY_ENV (name of the API key variable; the key itself stays in that
# variable, OpenCode reads it through {env:...} in ~/.config/opencode/opencode.json).
#
# SANDBOX (OpenCode has none of its own, and runs with --auto): the run goes through bubblewrap, like Codex's
# `workspace-write`:
#   - the whole filesystem is read-only; only the working directory (the worktree) is writable, with .cook2 and
#     .claude read-only inside it; the worktree's git dir lies outside it, so git writes fail (phase.sh relies on that);
#   - $HOME is an empty tmpfs; only the node install (~/.nvm, read-only), OpenCode's config (read-only) and its data
#     directory (sessions, read-write) are mounted: no ~/.ssh, ~/.config/gh, ~/.claude*, other worktrees;
#   - Docker's socket and the user D-Bus are masked, /tmp is private;
#   - the environment is rebuilt from an allow-list (PATH, HOME, LANG, TERM, USER, TMPDIR and the API key variable
#     only), so GH_TOKEN and the like never reach a command the model runs.
# Without bubblewrap, or when it cannot start, the script refuses (78); COOK4_OC_NOSANDBOX=1 is the owner's explicit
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

command -v opencode >/dev/null 2>&1 || refuse "opencode is not on PATH (npm install -g opencode-ai)"
command -v python3 >/dev/null 2>&1 || refuse "python3 is required"
provider=${COOK4_OC_PROVIDER:-xingchi}
model=${COOK4_OC_MODEL:-}
key_env=${COOK4_OC_KEY_ENV:-THIRDPARTY_API_KEY}
[ -n "$model" ] || refuse "COOK4_OC_MODEL is empty (codex.sh sets it from the profile)"
[[ "$key_env" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || refuse "COOK4_OC_KEY_ENV '$key_env' is not a variable name"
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

# Environment allow-list, whatever sandbox is used.
envcmd=(env -i "PATH=$PATH" "HOME=$HOME" "LANG=${LANG:-C.UTF-8}" "TERM=${TERM:-dumb}" "USER=${USER:-user}"
        "TMPDIR=${TMPDIR:-/tmp}" "$key_env=${!key_env}")
# Extra variable NAMES the caller (runner, tests; never the model) wants passed through, e.g. a proxy setting.
for n in ${COOK4_OC_ENV_PASS:-}; do
  [[ "$n" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || refuse "COOK4_OC_ENV_PASS: '$n' is not a variable name"
  [ -n "${!n:-}" ] && envcmd+=("$n=${!n}")
done
cmd=("${envcmd[@]}" opencode "${args[@]}" "$prompt")

if [ "${COOK4_OC_NOSANDBOX:-}" != 1 ]; then
  command -v bwrap >/dev/null 2>&1 || refuse "bubblewrap (bwrap) is not installed: OpenCode has no sandbox of its own (COOK4_OC_NOSANDBOX=1 to run without, owner only)"
  bw=(bwrap --die-with-parent --unshare-ipc --unshare-pid --unshare-uts
      --ro-bind / / --dev /dev --proc /proc --tmpfs /tmp --tmpfs "$HOME"
      --bind "$workdir" "$workdir")
  [ -d "$HOME/.nvm" ] && bw+=(--ro-bind "$HOME/.nvm" "$HOME/.nvm")
  [ -d "$HOME/.config/opencode" ] && bw+=(--ro-bind "$HOME/.config/opencode" "$HOME/.config/opencode")
  mkdir -p "$HOME/.local/share/opencode" && bw+=(--bind "$HOME/.local/share/opencode" "$HOME/.local/share/opencode")
  for d in .cook2 .claude .git; do [ -d "$workdir/$d" ] && bw+=(--ro-bind "$workdir/$d" "$workdir/$d"); done
  [ -S /var/run/docker.sock ] && bw+=(--ro-bind /dev/null "$(readlink -f /var/run/docker.sock)")
  [ -d "/run/user/$(id -u)" ] && bw+=(--tmpfs "/run/user/$(id -u)")
  bw+=(--chdir "$workdir")
  # The sandbox must start and must really be read-only outside the worktree; otherwise nothing runs.
  "${bw[@]}" "${envcmd[@]}" sh -c 'echo x > /etc/.cook4-sandbox-probe' >/dev/null 2>&1 \
    && refuse "sandbox check failed: / is writable inside bubblewrap"
  "${bw[@]}" true >/dev/null 2>&1 || refuse "bubblewrap cannot start here (user namespaces?); COOK4_OC_NOSANDBOX=1 to run without, owner only"
  cmd=("${bw[@]}" "${cmd[@]}")
fi

out=$(mktemp) err=$(mktemp)
trap 'rm -f "$out" "$err"' EXIT
child=""

summarize() { # $1: exit status of the OpenCode run (or of the signal)
  OC_KEY="${!key_env}" python3 -I - "$out" "$err" "$provider" "$model" "$1" <<'PY'
import json, os, sys
out, err, provider, model, oc_rc = sys.argv[1:6]
key = os.environ.get("OC_KEY", "")
def red(s):
    s = str(s)
    return s.replace(key, "***") if key else s
def say(s):
    print(red(s))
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
        txt = p.get("text") or ""
        if txt.strip():
            say(txt.strip())
    elif t == "tool_use":
        st = p.get("state") if isinstance(p.get("state"), dict) else {}
        say("tool %s: %s" % (p.get("tool"), st.get("status")))
        if st.get("status") == "error":
            say("  " + str(st.get("error", ""))[:300])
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
        errors.append(str(d.get("message") or e.get("message") or e.get("name") or line)[:400])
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
        say("opencode error: " + e)
    if etxt:
        say("opencode stderr: " + etxt[-600:])
    if not errors and not etxt:
        say("opencode error: run ended without a finished step (exit %s)" % oc_rc)
    sys.exit(1)
PY
}

stop_child() { # TERM, a few seconds of grace, then KILL: the time limit must hold
  [ -n "$child" ] || return 0
  kill -TERM "$child" 2>/dev/null
  for _ in 1 2 3 4 5 6 7 8 9 10; do kill -0 "$child" 2>/dev/null || break; sleep 1; done
  kill -KILL "$child" 2>/dev/null
  wait "$child" 2>/dev/null
  child=""
}
# ALRM is phase.sh's time limit (perl alarm): keep what the run printed so far, then exit 124. INT and TERM are a
# hand stop: same, but not reported as a time limit.
on_signal() { stop_child; summarize "$2"; exit "$1"; }
trap 'on_signal 124 142' ALRM
trap 'on_signal 143 143' TERM
trap 'on_signal 130 130' INT

"${cmd[@]}" < /dev/null > "$out" 2> "$err" &
child=$!
wait "$child"
oc_rc=$?
child=""
summarize "$oc_rc"
