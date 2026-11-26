# Session backend for "full OpenCode" (sourced by scripts/cook2-runner.sh; never run on its own).
# Used when the orchestrator is OpenCode instead of Claude: make workflow-stable-ocfull, or the automatic fallback when the Claude
# usage limit is hit (COOK2_LIMIT_FALLBACK, default on when `opencode.sh --check` passes). OpenCode then plays EVERY role
# (orchestrate, brainstorm, plan, write code, review) on the third-party API key: model COOK2_OC_MODEL (default gpt-6.1-sol),
# reviewers on COOK2_OC_REVIEW_MODEL (default gpt-6-astra, agent `ws-reviewer` in opencode-orchestrator.json).
#
# A "session" is one background `opencode run --format json` process per runner turn: SHORT is `oc-<epoch>`, its files are
# $DIR/oc/<SHORT>.{jsonl,err,pid,prompt}. busy = process alive, idle = it ended; the session id (ses_…) is read from the events.
# Differences from the Claude backend, all deliberate:
#   - no Remote Control (wake/watch are Claude-only): a parked leader is woken by leader-tick only;
#   - no guard.py hook: the rules that matter are re-stated as OpenCode permissions in opencode-orchestrator.json (merge, force push,
#     push to dev/main, down -v, zalo-reset, --owner merges, gate/hook files, docs/brief); merges still go through finish.sh;
#   - not sandboxed (the orchestrator needs git, gh and docker); the phase code writer (opencode.sh) still is.
# Functions: orch_refresh, oc_start <prompt>, oc_field <short> <status|state|sessionId>, oc_dump <short>, oc_close <short>, oc_check.

OC_PROVIDER=${COOK2_OC_PROVIDER:-xingchi}

oc_check() { bash "$SRC/scripts/workflow-stable/opencode.sh" --check >/dev/null 2>&1; }

oc_start() { # $1 prompt -> SHORT=oc-<epoch>, SESSION=""; returns 1 when it could not start
  local prompt=$1 envf model rmodel cfg d
  envf=${COOK2_OC_ENV:-$HOME/.codex-acc2/env}
  [ -r "$envf" ] || { log "opencode: $envf missing"; return 1; }
  model=${COOK2_OC_MODEL:-$(head -n 1 ".cook2/$TARGET/oc-model" 2>/dev/null)}; model=${model:-gpt-6.1-sol}
  rmodel=${COOK2_OC_REVIEW_MODEL:-gpt-6-astra}
  d="$DIR/oc"; mkdir -p "$d"
  SHORT="oc-$(date +%s)"
  cfg=$(python3 -I - "$SRC/scripts/workflow-stable/opencode-orchestrator.json" "$OC_PROVIDER/$rmodel" <<'PY'
import json, sys
c = json.load(open(sys.argv[1]))
c["agent"]["ws-reviewer"]["model"] = sys.argv[2]
print(json.dumps(c))
PY
  ) || { log "opencode: cannot build the orchestrator config"; return 1; }
  printf '%s' "$prompt" > "$d/$SHORT.prompt"
  (
    set -a; . "$envf"; set +a
    # COOK2_FULL_OC marks the merge gate (cook-merge-check.sh); the implementer/orchestrator choice is read from .cook2/<T>/ files, not the environment
    export OPENCODE_CONFIG_CONTENT="$cfg" COOK2_FULL_OC=1 COOK2_OC_MODEL="$model" COOK2_SPRINT="${COOK2_SPRINT:-}"
    exec perl -e 'setpgrp(0, 0); exec @ARGV' "${COOK2_OC_BIN:-opencode}" run --pure --format json --auto -m "$OC_PROVIDER/$model" \
      --dir "$PWD" --title "cook2-$TARGET" "$prompt" </dev/null >"$d/$SHORT.jsonl" 2>"$d/$SHORT.err"
  ) &
  echo $! > "$d/$SHORT.pid"
  SESSION=""
  return 0
}

oc_alive() { local p; p=$(cat "$DIR/oc/$1.pid" 2>/dev/null); [ -n "$p" ] && kill -0 "$p" 2>/dev/null; }

oc_field() { # $1 short id, $2 field
  case "$2" in
    status) if oc_alive "$1"; then echo busy; else echo idle; fi ;;
    state)  if oc_alive "$1"; then echo working; else echo done; fi ;;   # a finished turn is read from its output, like a Claude turn
    sessionId) python3 -I - "$DIR/oc/$1.jsonl" <<'PY'
import json, sys
sid = ""
try:
    for line in open(sys.argv[1], errors="replace"):
        try: o = json.loads(line)
        except ValueError: continue
        if isinstance(o, dict) and o.get("sessionID"): sid = o["sessionID"]
except OSError: pass
print(sid)
PY
    ;;
  esac
}

oc_dump() { # last assistant text of the turn, plus error events and stderr (so limit/network detection sees them); the API key is masked
  local envf=${COOK2_OC_ENV:-$HOME/.codex-acc2/env} key=""
  [ -r "$envf" ] && key=$(sed -n -E 's/^(export )?THIRDPARTY_API_KEY=//p' "$envf" | head -1 | tr -d "\"'")
  OC_KEY="$key" python3 -I - "$DIR/oc/$1.jsonl" "$DIR/oc/$1.err" <<'PY'
import json, os, sys
last, errs = "", []
try:
    for line in open(sys.argv[1], errors="replace"):
        try: o = json.loads(line)
        except ValueError: continue
        if not isinstance(o, dict): continue
        p = o.get("part") if isinstance(o.get("part"), dict) else {}
        if o.get("type") == "text" and (p.get("text") or "").strip(): last = p["text"]
        elif o.get("type") == "error":
            e = o.get("error") if isinstance(o.get("error"), dict) else {}
            d = e.get("data") if isinstance(e.get("data"), dict) else {}
            errs.append(str(d.get("message") or e.get("message") or e.get("name") or o))
except OSError: pass
try: err = open(sys.argv[2], errors="replace").read().strip()
except OSError: err = ""
key = os.environ.get("OC_KEY", "")
red = (lambda t: t.replace(key, "***")) if key else (lambda t: t)
print(red(last))
for e in errs[-3:]: print("opencode error:", red(e))
if err: print("opencode stderr:", red(err[-600:]))
PY
}

oc_close() { # $1 short id
  local p; p=$(cat "$DIR/oc/$1.pid" 2>/dev/null)
  [ -n "$p" ] && { kill -TERM -- "-$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null; }   # group first; the pid itself if setpgrp has not run yet
  return 0
}

# Back to Claude once the Claude limit of a fallback has reset (checked whenever a session starts).
orch_refresh() {
  local until prev
  [ -f "$FALLBACK_FILE" ] || return 0
  read -r until prev < "$FALLBACK_FILE"
  [ "$(date +%s)" -ge "${until:-0}" ] || return 0
  rm -f "$ORCH_FILE" "$FALLBACK_FILE"; ORCH=claude; unset COOK2_ORCH
  if [ "${prev:-claude}" != opencode ]; then rm -f "$IMPL_FILE" "$OC_MODEL_FILE"; IMPL=claude; unset COOK2_IMPLEMENTER; fi
  log "limit Claude đã reset: quay lại Claude (orchestrator=claude, implementer=$IMPL)"
  notify "Limit Claude đã reset: $TARGET quay lại Claude."
}
