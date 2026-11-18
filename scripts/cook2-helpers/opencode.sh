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
# xingchi, the same id as in the profile's config.toml), COOK4_OC_MODEL (model, default the profile's) and the API
# key variable named by the profile's env_key. The key itself is read by OpenCode from its own config
# ({env:...} in ~/.config/opencode/opencode.json); this script never reads or prints it.
#
# OpenCode has no sandbox: it runs with --auto (permissions not explicitly denied are approved). Git is kept out of
# its hands by the GIT RULES paragraph phase.sh prepends to the prompt; the working tree is the only thing it edits.
#
# Output, in the shape phase.sh greps for in the log: the model's text and tool lines, then
#   provider: <id>            session id: <ses_...>            tokens used / <n>
# A failed run (API error, no finished step) exits 1 and prints the error text, so the skill's grep for 429/quota/
# 5xx on the log tail works the same as for Codex. Time limits: phase.sh's perl alarm kills this script, which
# stops OpenCode with it.
# Exit: 0 finished, 1 failed (the error is in the log), 78 refused (cannot start), 142 killed by the alarm.
set -uo pipefail

refuse() { echo "opencode.sh: $*" >&2; exit 78; }

command -v opencode >/dev/null 2>&1 || refuse "opencode is not on PATH (npm install -g opencode-ai)"
command -v python3 >/dev/null 2>&1 || refuse "python3 is required"
provider=${COOK4_OC_PROVIDER:-xingchi}
model=${COOK4_OC_MODEL:-}
[ -n "$model" ] || refuse "COOK4_OC_MODEL is empty (codex.sh sets it from the profile)"

[ "${1:-}" = exec ] || refuse "only 'exec' is supported, got '${1:-}'"
shift
session=""; last=0; prompt=""
if [ "${1:-}" = resume ]; then
  shift
  if [ "${1:-}" = --last ]; then last=1; shift; else session=${1:-}; shift; fi
  [ -n "$session" ] || [ "$last" = 1 ] || refuse "resume needs a session id or --last"
  prompt=${1:-}
else
  while [ $# -gt 1 ]; do
    case "$1" in
      --sandbox|-s) shift 2 ;;
      *) shift ;;
    esac
  done
  prompt=${1:-}
fi
[ -n "$prompt" ] || refuse "empty prompt"

args=(run --format json --auto -m "$provider/$model" --dir "$PWD")
if [ -n "$session" ]; then args+=(--session "$session"); elif [ "$last" = 1 ]; then args+=(--continue); fi

out=$(mktemp) err=$(mktemp)
trap 'rm -f "$out" "$err"' EXIT
child=""
on_signal() { [ -n "$child" ] && kill -TERM "$child" 2>/dev/null; wait "$child" 2>/dev/null; exit 142; }
trap on_signal ALRM TERM INT

opencode "${args[@]}" "$prompt" < /dev/null > "$out" 2> "$err" &
child=$!
wait "$child"
oc_rc=$?
child=""

# Turn the event stream into log lines; decide success from the events, not only from the exit code.
python3 -I - "$out" "$err" "$provider" "$model" "$oc_rc" <<'PY'
import json, sys
out, err, provider, model, oc_rc = sys.argv[1:6]
sid = ""; tokens = 0; finished = False; errors = []
for line in open(out, errors="replace"):
    line = line.strip()
    if not line:
        continue
    try:
        o = json.loads(line)
    except ValueError:
        print(line)
        continue
    sid = o.get("sessionID") or sid
    t = o.get("type")
    p = o.get("part") or {}
    if t == "text":
        print(p.get("text", "").strip())
    elif t == "tool_use":
        st = p.get("state") or {}
        print("tool %s: %s" % (p.get("tool"), st.get("status")))
        if st.get("status") == "error":
            print("  " + str(st.get("error", ""))[:300])
    elif t == "step_finish":
        tk = p.get("tokens") or {}
        tokens += int(tk.get("total") or 0)
        if p.get("reason") == "stop":
            finished = True
    elif t == "error":
        e = o.get("error") or {}
        d = e.get("data") or {}
        errors.append(str(d.get("message") or e.get("message") or e.get("name") or line)[:400])
etxt = open(err, errors="replace").read().strip()
if etxt:
    errors.append(etxt[-600:])
print("provider: %s" % provider)
print("model: %s" % model)
if sid:
    print("session id: %s" % sid)
print("tokens used")
print(tokens)
ok = finished and oc_rc == "0"
if not ok:
    for e in errors:
        print("opencode error: " + e)
    if not finished and not errors:
        print("opencode error: run ended without a finished step (exit %s)" % oc_rc)
    sys.exit(1)
PY
