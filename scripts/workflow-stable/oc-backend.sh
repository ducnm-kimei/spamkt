# Session backend for "full OpenCode" (sourced by scripts/cook2-runner.sh; never run on its own).
# Used when the orchestrator is OpenCode instead of Claude: make workflow-stable-ocfull, or the automatic fallback when the Claude
# usage limit is hit (COOK2_LIMIT_FALLBACK, default on when `opencode.sh --check` passes). OpenCode then plays EVERY role
# (orchestrate, brainstorm, plan, write code, review). Models from models.json "opencode" (owner 09/12/2026, the owner's
# OpenCode Go login): the orchestrator on the "orchestrator" tier (sonnet -> DeepSeek Flash: it dispatches tasks already written),
# brainstorm and planning in the agent `ws-planner` ("planner" tier, opus -> GLM 5.3), reviewer agents `ws-reviewer` (opus tier:
# review R3, pinned reviewers) and `ws-reviewer-fast` (sonnet tier -> DeepSeek Flash: review R0-R2, risk, spec) in
# opencode-orchestrator.json. COOK2_OC_MODEL (+ COOK2_OC_PROVIDER) overrides every role, COOK2_OC_REVIEW_MODEL the reviewers (owner only).
#
# A "session" is one background `opencode run --format json` process per runner turn: SHORT is `oc-<epoch>`, its files are
# $DIR/oc/<SHORT>.{jsonl,err,pid,prompt}. busy = process alive, idle = it ended; the session id (ses_…) is read from the events.
# Differences from the Claude backend, all deliberate:
#   - no Remote Control (as in the Claude flow): a parked leader is woken by leader-tick only;
#   - no guard.py hook: the rules that matter are re-stated as OpenCode permissions in opencode-orchestrator.json (merge, force push,
#     push to dev/main, down -v, zalo-reset, --owner merges, gate/hook files, docs/brief); merges still go through finish.sh;
#   - not sandboxed (the orchestrator needs git, gh and docker); the phase code writer (opencode.sh) still is.
#   - a call budget: OpenCode allows COOK2_OC_MAX_CALLS (100) model calls ("steps") per session; one step may run several tools
#     (S8-17b on 04/12/2026 ended at step 101 after 192 tool calls). The runner writes the count to $DIR/oc-calls
#     every poll; the session hands off by itself near COOK2_OC_HANDOFF_CALLS (80) with a summary in .cook2/<target>/handoff-notes.md
#     (opencode-orchestrator.md, handoff.sh --budget), and a session that ran out without doing so is rotated in place (oc_spent), never closed.
# Functions: orch_refresh, oc_start <prompt>, oc_field <short> <status|state|sessionId>, oc_dump <short>, oc_close <short>, oc_check,
#            oc_calls <short>, oc_spent <short>, oc_budget_note, oc_sweep.
#   - finished sessions are deleted from OpenCode's store (oc_sweep, owner 05/12/2026): an orchestrator session once its
#     process has ended, an implementer (phase.sh) session once the target has moved to another phase. Their state lives in
#     .cook2/<target>/, never in the OpenCode session. COOK2_OC_KEEP_SESSIONS=1 keeps them.

export PYTHONSAFEPATH=1  # host-side parser imports must not resolve writer-controlled cwd modules
OC_MAX_CALLS=${COOK2_OC_MAX_CALLS:-100}        # OpenCode's model-call (step) limit per session (owner 04/12/2026)
OC_HANDOFF_CALLS=${COOK2_OC_HANDOFF_CALLS:-80} # the session summarises and hands off from here
OC_SPENT_CALLS=${COOK2_OC_SPENT_CALLS:-$((OC_MAX_CALLS - 5))}   # ended at or past this: it ran out of calls

oc_calls() { # $1 short id -> model calls made so far in that session (step_start events)
  python3 -I -c '
import json, sys
n = 0
try:
    for line in open(sys.argv[1], errors="replace"):
        try: o = json.loads(line)
        except ValueError: continue
        if isinstance(o, dict) and o.get("type") == "step_start": n += 1
except OSError: pass
print(n)' "$DIR/oc/$1.jsonl"
}

oc_spent() { [ "$(oc_calls "$1")" -ge "$OC_SPENT_CALLS" ]; }   # $1 short id: the session used (almost) all its calls

oc_budget_note() { # appended to every OpenCode prompt: the numbers the session works with
  printf ' NGÂN SÁCH PHIÊN: tối đa %s lượt gọi model (mỗi lượt gọi được nhiều công cụ cùng lúc); số lượt đã dùng ở %s/oc-calls (dạng n/%s). Từ khoảng %s lượt: bàn giao theo mục "Ngân sách lượt gọi" ở trên.' \
    "$OC_MAX_CALLS" "$DIR" "$OC_MAX_CALLS" "$OC_HANDOFF_CALLS"
}

oc_check() { bash "$SRC/scripts/workflow-stable/opencode.sh" --check >/dev/null 2>&1; }

oc_start() { # $1 prompt -> SHORT=oc-<epoch>, SESSION=""; returns 1 when it could not start
  local native_sid=${2:-} native_args=()
  if [ -n "$native_sid" ]; then
    [[ "$native_sid" =~ ^ses_[A-Za-z0-9]{6,64}$ ]] || { log "opencode: invalid explicit native SID"; return 2; }
    native_args=(--session "$native_sid")
  fi
  local prompt=$1 envf prov model rprov rmodel fprov fmodel pprov pmodel cfg d mp="$SRC/scripts/workflow-stable/model.py"
  envf=${COOK2_OC_ENV:-$HOME/.codex-acc2/env}
  # an owner override: the environment, else the one the runner recorded (.cook2/<T>/oc-model: model, provider)
  local om=${COOK2_OC_MODEL:-$(sed -n 1p ".cook2/$TARGET/oc-model" 2>/dev/null)} op=${COOK2_OC_PROVIDER:-$(sed -n 2p ".cook2/$TARGET/oc-model" 2>/dev/null)}
  if [ -n "$om" ]; then
    prov=${op:-xingchi}; model=$om;   # a pin without a provider (one-line oc-model of before 09/12/2026): xingchi, as before
    rprov=$prov; rmodel=$model; fprov=$prov; fmodel=$model; pprov=$prov; pmodel=$model
  else
    read -r prov model < <(python3 "$mp" oc orchestrator) && read -r rprov rmodel < <(python3 "$mp" oc opus) \
      && read -r fprov fmodel < <(python3 "$mp" oc sonnet) && read -r pprov pmodel < <(python3 "$mp" oc planner) \
      && [ -n "$model" ] && [ -n "$rmodel" ] && [ -n "$fmodel" ] && [ -n "$pmodel" ] \
      || { log "opencode: models.json has no OpenCode models"; return 1; }
  fi
  if [ -n "${COOK2_OC_REVIEW_MODEL:-}" ]; then rmodel=$COOK2_OC_REVIEW_MODEL; fmodel=$COOK2_OC_REVIEW_MODEL; fprov=$rprov; fi
  # Coordinator-only owner pin. Never export it as COOK2_OC_MODEL/PROVIDER: those override writers/reviewers too.
  local orch_model=${COOK2_OC_ORCH_MODEL:-} orch_provider=${COOK2_OC_ORCH_PROVIDER:-}
  if [ -z "$orch_model$orch_provider" ] && [ -f ".cook2/$TARGET/oc-orchestrator-model" ]; then
    orch_model=$(sed -n 1p ".cook2/$TARGET/oc-orchestrator-model")
    orch_provider=$(sed -n 2p ".cook2/$TARGET/oc-orchestrator-model")
  fi
  if [ -n "$orch_model$orch_provider" ]; then
    [[ "$orch_model" =~ ^[A-Za-z0-9][A-Za-z0-9._:-]*$ && "$orch_provider" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] \
      || { log "opencode: coordinator pin requires both model and provider identifiers"; return 2; }
    prov=$orch_provider; model=$orch_model
  fi
  d="$DIR/oc"; mkdir -p "$d"
  oc_sweep                                            # the sessions that ended before this one are deleted from OpenCode
  SHORT="oc-$(date +%s)"
  cfg=$(python3 -I - "$SRC/scripts/workflow-stable/opencode-orchestrator.json" "$rprov/$rmodel" "$fprov/$fmodel" "$pprov/$pmodel" <<'PY'
import json, os, sys
c = json.load(open(sys.argv[1]))
c["agent"]["ws-reviewer"]["model"] = sys.argv[2]
c["agent"]["ws-reviewer-fast"]["model"] = sys.argv[3]
c["agent"]["ws-planner"]["model"] = sys.argv[4]
if os.environ.get("COOK2_OC_READONLY") == "1":
    c["permission"] = {"*": "deny", "read": "allow", "glob": "allow", "grep": "allow"}
    for agent in c.get("agent", {}).values():
        agent["permission"] = c["permission"]
print(json.dumps(c))
PY
  ) || { log "opencode: cannot build the orchestrator config"; return 1; }
  printf '%s' "$prompt" > "$d/$SHORT.prompt"
  # Trusted route identity for scoped Jev bootstrap adoption; contains no key/prompt.
  python3 -c 'import json,sys; json.dump({"provider":sys.argv[2],"model":sys.argv[3]},open(sys.argv[1],"w"))' \
    "$d/$SHORT.identity.json" "$prov" "$model" || return 1
  (
    if [ -r "$envf" ]; then set -a; . "$envf"; set +a; fi
    # COOK2_FULL_OC marks the merge gate (cook-merge-check.sh); the implementer/orchestrator choice is read from .cook2/<T>/ files, not the environment
    # COOK2_OC_MODEL is passed on only as the owner's override: phase.sh picks the implementer model by role otherwise
    export OPENCODE_CONFIG_CONTENT="$cfg" COOK2_FULL_OC=1 COOK2_SPRINT="${COOK2_SPRINT:-}"
    unset TYPESAFE_API_KEY TYPESAFE_API_KEY_FILE
    exec perl -e 'setpgrp(0, 0); exec @ARGV' "${COOK2_OC_BIN:-opencode}" run --pure --format json --auto -m "$prov/$model" \
      --dir "$PWD" --title "cook2-$TARGET" "${native_args[@]}" "$prompt" </dev/null >"$d/$SHORT.jsonl" 2>"$d/$SHORT.err"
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
  OC_KEY="$key" OC_AUTH="${COOK2_OC_AUTH:-$HOME/.local/share/opencode/auth.json}" python3 -I - "$DIR/oc/$1.jsonl" "$DIR/oc/$1.err" <<'PY'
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
keys = [k for k in [os.environ.get("OC_KEY", "")] if k]
try:   # the API keys of the owner's OpenCode logins (opencode-go, 09/12/2026) are masked too
    keys += [e["key"] for e in json.load(open(os.environ.get("OC_AUTH", ""))).values() if isinstance(e, dict) and e.get("type") == "api" and e.get("key")]
except (OSError, ValueError, TypeError):
    pass
def red(t):
    for k in keys:
        t = t.replace(k, "***")
    return t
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

oc_session_delete() { # $1 OpenCode session id; best effort, never blocks the runner for long
  case "$1" in ses_*) ;; *) return 0 ;; esac
  # Retention is scoped to this task's registry; a corrupt registry fails closed.
  if [ -d "$PWD/.cook2/$TARGET/jev/sessions" ]; then
    python3 "$SRC/scripts/wfcoc/jev-session.py" retained --directory "$PWD/.cook2/$TARGET/jev/sessions" --sid "$1"
    local retained_rc=$?
    [ "$retained_rc" = 1 ] || return 0
  fi
  timeout 30 "${COOK2_OC_BIN:-opencode}" session delete "$1" </dev/null >/dev/null 2>&1 || true
}

oc_sweep() { # delete the finished OpenCode sessions of this target (see the header); a .deleted marker makes it run once each
  [ "${COOK2_OC_KEEP_SESSIONS:-0}" = 1 ] && return 0
  local f short sid code cur
  for f in "$DIR"/oc/oc-*.jsonl; do
    [ -e "$f" ] || continue
    short=$(basename "$f" .jsonl)
    [ -e "$DIR/oc/$short.deleted" ] && continue
    oc_alive "$short" && continue                      # still running: the next sweep
    sid=$(oc_field "$short" sessionId)
    oc_session_delete "$sid"; : > "$DIR/oc/$short.deleted"
  done
  # implementer sessions: phase.sh keeps one per phase or sub-step (.cook2/<target>/opencode-<code>.session) to resume it in
  # a correction round; once the target is on another phase nothing resumes it. A .stale-* copy is never resumed.
  cur=$(python3 -I -c 'import json,sys; print(json.load(open(sys.argv[1])).get("phase") or "")' ".cook2/$TARGET/state.json" 2>/dev/null)
  for f in ".cook2/$TARGET"/opencode-*.session ".cook2/$TARGET"/opencode-*.session.stale-*; do
    [ -e "$f" ] && [ ! -e "$f.deleted" ] || continue
    case "$f" in
      *.stale-*) ;;
      *) code=${f##*/opencode-}; code=${code%.session}
         [ -n "$cur" ] || continue                       # no phase known: keep everything
         case "$code" in "$cur"|"$cur"-*) continue ;; esac ;;   # this phase or one of its sub-steps may still resume
    esac
    sid=$(grep -o -m1 'ses_[A-Za-z0-9]*' "$f" 2>/dev/null)
    oc_session_delete "$sid"; : > "$f.deleted"
  done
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
