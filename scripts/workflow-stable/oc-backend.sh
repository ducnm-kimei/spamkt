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

# Main model route of an OpenCode leader/session: the coordinator pin first (owner 09/12/2026), then an owner override
# (COOK2_OC_MODEL / .cook2/<target>/oc-model), else models.json "orchestrator". One implementation for oc_start and the leader
# session registry, so a route change is what renews the retained native leader session. Prints "provider model".
oc_orch_route() {
  if orch_quota_final_active; then orch_quota_fallback_route; return $?; fi
  # primary OpenCode provider out of quota: the policy's quota_alt OpenCode route (owner 23/12/2026: GPT Luna) leads before Claude does
  orch_quota_alt_route && return 0
  oc_orch_primary_route
}

oc_orch_primary_route() {
  local om op orch_model=${COOK2_OC_ORCH_MODEL:-} orch_provider=${COOK2_OC_ORCH_PROVIDER:-}
  if [ -z "$orch_model$orch_provider" ] && [ -f ".cook2/$TARGET/oc-orchestrator-model" ]; then
    orch_model=$(sed -n 1p ".cook2/$TARGET/oc-orchestrator-model")
    orch_provider=$(sed -n 2p ".cook2/$TARGET/oc-orchestrator-model")
  fi
  if [ -n "$orch_model$orch_provider" ]; then
    [[ "$orch_model" =~ ^[A-Za-z0-9][A-Za-z0-9._:-]*$ && "$orch_provider" =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] \
      || { log "opencode: coordinator pin requires both model and provider identifiers"; return 2; }
    printf '%s %s\n' "$orch_provider" "$orch_model"
    return 0
  fi
  om=${COOK2_OC_MODEL:-$(sed -n 1p ".cook2/$TARGET/oc-model" 2>/dev/null)}
  op=${COOK2_OC_PROVIDER:-$(sed -n 2p ".cook2/$TARGET/oc-model" 2>/dev/null)}
  if [ -n "$om" ]; then
    printf '%s %s\n' "${op:-xingchi}" "$om"   # a pin without a provider (one-line oc-model of before 09/12/2026): xingchi, as before
    return 0
  fi
  python3 "$SRC/scripts/workflow-stable/model.py" oc orchestrator
}

oc_start() {
  local native_lock_fd rc
  mkdir -p "$DIR" || return 1
  exec {native_lock_fd}>>"$DIR/native-question.lock" || return 1
  flock -x "$native_lock_fd" || { exec {native_lock_fd}>&-; return 1; }
  if [ -f "$DIR/native-question.json" ]; then
    log "OpenCode: leader đang có câu hỏi native chờ trả lời"
    rc=75
  else
    oc_start_unlocked "$@"; rc=$?
    if [ "$rc" = 0 ]; then
      python3 -I -c 'import sys,json; sys.path.insert(0,sys.argv[1]); from jev.jobs import _proc,_boot; pid=int(open(sys.argv[2]).read()); p=_proc(pid); json.dump({"pid":pid,"start":p["start"],"boot":_boot()} if p else None,open(sys.argv[3],"w"))' \
        "$SRC/scripts/wfcoc" "$DIR/oc/$SHORT.pid" "$DIR/native-question-cli.json" || rc=1
    fi
  fi
  flock -u "$native_lock_fd"
  exec {native_lock_fd}>&-
  return "$rc"
}

oc_start_unlocked() { # $1 prompt, $2 explicit native session id to resume (optional)
  local native_sid=${2:-} native_args=()
  if [ -n "$native_sid" ]; then
    [[ "$native_sid" =~ ^ses_[A-Za-z0-9]{6,64}$ ]] || { log "opencode: invalid explicit native SID"; return 2; }
    native_args=(--session "$native_sid")
  fi
  local prompt=$1 envf prov model rprov rmodel fprov fmodel pprov pmodel cfg d route oc_bin oc_major run_flags=() where_flags=() mp="$SRC/scripts/workflow-stable/model.py"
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
  # wfcoc, owner 23/12/2026: while the fast reviewer's provider is out of quota it runs on the policy's quota_alt (GPT Luna)
  local alt; if alt=$(fast_quota_alt_route "$fprov"); then read -r fprov fmodel <<<"$alt"; fi
  if [ -n "${COOK2_OC_REVIEW_MODEL:-}" ]; then rmodel=$COOK2_OC_REVIEW_MODEL; fmodel=$COOK2_OC_REVIEW_MODEL; fprov=$rprov; fi
  # Coordinator-only owner pin. Never export it as COOK2_OC_MODEL/PROVIDER: those override writers/reviewers too.
  route=$(oc_orch_route) || return $?
  read -r prov model <<<"$route"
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
  # OpenCode 1.x and 2.x run differently: 1.x uses --pure and --dir <worktree>; 2.x has neither and uses --standalone so the
  # turn gets a private server inheriting this environment instead of the owner's shared service. Read the version once.
  oc_bin=${COOK2_OC_BIN:-opencode}
  oc_major=$("$oc_bin" --version 2>/dev/null | grep -oE '^[0-9]+' | head -1)
  if [ "${oc_major:-2}" = 1 ]; then
    run_flags=(--pure)
    where_flags=(--dir "$PWD")
  else
    where_flags=(--standalone)
  fi
  # OpenCode Go's weekly quota prints no JSON error event and keeps the CLI alive; its only trace is its own log line on stderr, which
  # needs --print-logs (1.x, verified on 1.19.6). oc_quota_check reads it, anchored on this run's provider.
  local log_args=()
  [ "${oc_major:-2}" != 1 ] || log_args=(--print-logs --log-level ERROR)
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
    exec perl -e 'setpgrp(0, 0); exec @ARGV' "$oc_bin" run ${run_flags[@]+"${run_flags[@]}"} --format json "${log_args[@]}" --auto -m "$prov/$model" \
      --agent build ${where_flags[@]+"${where_flags[@]}"} --title "cook2-$TARGET" "${native_args[@]}" "$prompt" </dev/null >"$d/$SHORT.jsonl" 2>"$d/$SHORT.err"
  ) &
  echo $! > "$d/$SHORT.pid"
  SESSION=""
  return 0
}

oc_alive() { local p; p=$(cat "$DIR/oc/$1.pid" 2>/dev/null); [ -n "$p" ] && kill -0 "$p" 2>/dev/null; }

oc_hold_dir() { printf '%s\n' "${COOK2_OC_HOLD_DIR:-$HOME/.cache/workflow-stable/oc-hold}"; }   # the hold files opencode.sh writes and skips by (read per call)

# A live session that hit its provider's quota. Evidence: OpenCode's own log line on stderr (message="stream error", main agent, THIS run's
# providerID, anchored on the whole line); model text and tool output travel on stdout as JSON, so they cannot form it. On a hit:
# the marker $d/<short>.quota ("<provider> <kind>", no message/URL), the provider hold (until the reported reset, else 300 min, at most 24 h;
# opencode.sh skips a held provider, so phases and reviews go to their next route too) and the run's own process group ends (TERM, KILL).
oc_quota_check() { # $1 short id
  local d="$DIR/oc" pid hold hdir
  [ -e "$d/$1.quota" ] && return 0
  oc_alive "$1" || return 1
  [ -s "$d/$1.err" ] && [ -s "$d/$1.identity.json" ] || return 1
  hold=$(python3 -I - "$d/$1.err" "$d/$1.identity.json" <<'PY'
import json, re, sys
try: provider = json.load(open(sys.argv[2]))["provider"]
except (OSError, ValueError, KeyError): sys.exit(1)
LOG = re.compile(r'^timestamp=\S+ level=ERROR (?:run=\S+ )?message="stream error" providerID=(\S+) modelID=(\S+) '
                 r'(?:session\.id=\S+ )?small=(true|false) agent=\S+ mode=\S+ error\.error="(.*)"$')
QUOTA = re.compile(r"usage[ _-]?limit|quota|insufficient[ _-]?(balance|credit|funds)|exceeded your|billing", re.I)
RATE = re.compile(r"rate[ _-]?limit|too many requests", re.I)
try: lines = open(sys.argv[1], errors="replace").read().split("\n")
except OSError: sys.exit(1)
for line in lines[:-1] if lines and lines[-1] else lines:   # complete lines only
    m = LOG.match(line.strip()) if len(line) <= 65536 else None
    if not m or m.group(3) != "false" or m.group(1) != provider: continue   # quota is per provider (sub-agents use other models)
    msg = m.group(4)
    if RATE.search(msg) or not QUOTA.search(msg): continue
    r = re.search(r"resets? in\s+(?:(\d+)\s*d)?\s*(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?", msg)
    secs = 0
    if r: secs = int(r.group(1) or 0) * 86400 + int(r.group(2) or 0) * 3600 + int(r.group(3) or 0) * 60
    print(m.group(1), min(secs, 86400) if secs > 0 else 300 * 60)
    sys.exit(0)
sys.exit(1)
PY
  ) || return 1
  printf '%s quota\n' "${hold% *}" > "$d/$1.quota"
  hdir=$(oc_hold_dir)
  local until=$(( $(date +%s) + ${hold#* } ))
  mkdir -p "$hdir" && printf '%s\n' "$until" > "$hdir/${hold% *}" && printf '%s\n' "$until" > "$hdir/${hold% *}.quota"
  pid=$(cat "$d/$1.pid" 2>/dev/null)
  if [ -n "$pid" ]; then   # oc_start made the run its own process group leader (setpgrp)
    kill -TERM -- "-$pid" 2>/dev/null; sleep 1; kill -KILL -- "-$pid" 2>/dev/null; kill -KILL "$pid" 2>/dev/null
  fi
  log "OpenCode ${hold% *} hết quota: phiên $1 đã dừng, provider bị giữ đến mốc reset"
  return 0
}
oc_quota_hit() { [ -s "$DIR/oc/$1.quota" ]; } # $1 short id
# Only wfcoc ends a quota-hit session (the runner then switches its route, cook2-runner.sh); every other OpenCode flow
# (ocfull, wfoc leader fallback) keeps the old behavior: the session is left alone and no extra failure is counted.
oc_quota_watch() { [ "${WFC_FLOW:-}" = 1 ] || return 0; oc_quota_check "$1" >/dev/null 2>&1; return 0; }

oc_field() { # $1 short id, $2 field
  case "$2" in
    status) oc_quota_watch "$1"; if oc_alive "$1"; then echo busy; else echo idle; fi ;;
    state)  oc_quota_watch "$1"; if oc_alive "$1"; then echo working; else echo done; fi ;;   # a finished turn is read from its output, like a Claude turn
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
  # scripts/wfcoc tests source this file alone, without the lib
  declare -F cook2_timeout >/dev/null || . "$SRC/scripts/cook2-lib.sh"
  # Retention is scoped to this task's registry; a corrupt registry fails closed.
  if [ -d "$PWD/.cook2/$TARGET/jev/sessions" ]; then
    python3 "$SRC/scripts/wfcoc/jev-session.py" retained --directory "$PWD/.cook2/$TARGET/jev/sessions" --sid "$1"
    local retained_rc=$?
    [ "$retained_rc" = 1 ] || return 0
  fi
  # The sprint leader keeps ONE explicit native session in its own registry: never sweep it while it is retained.
  local leader_reg="$PWD/.cook2/$TARGET/runner/leader-native.json"
  if [ -f "$leader_reg" ]; then
    python3 "$SRC/scripts/wfcoc/jev-session.py" leader-retained --file "$leader_reg" --target "$TARGET" --sid "$1"
    [ "$?" = 1 ] || return 0
  fi
  cook2_timeout 30 "${COOK2_OC_BIN:-opencode}" session delete "$1" </dev/null >/dev/null 2>&1 || true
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

# wfcoc flow only (WFC_FLOW=1): the leader / task coordinator is an OpenCode session, and OpenCode Go's quota is shared by every model of
# the provider (Flash and GLM), so waiting or trying the other model is pointless. When the provider is out of quota the leader runs on
# Claude until the hold ends (.cook2/<T>/leader-claude-until, epoch). If Claude also runs out, the policy's final OpenCode
# route takes over until either earlier route resets. Jev and dispatch.sh route writers/reviewers independently.
LEADER_CLAUDE_FILE=".cook2/$TARGET/leader-claude-until"
LEADER_CLAUDE_QUOTA_FILE=".cook2/$TARGET/leader-claude-quota-until"
oc_orch_provider() { # primary provider, ignoring temporary quota routing
  local route
  route=$(oc_orch_primary_route) || return $?
  printf '%s\n' "${route%% *}"
}
oc_provider_held() { local until; until=$(cat "$(oc_hold_dir)/$1" 2>/dev/null); [[ "$until" =~ ^[0-9]+$ ]] && [ "$until" -gt "$(date +%s)" ]; }
claude_quota_seen() { # $1 native transcript, $2 turn start epoch
  python3 -I -c '
import datetime, json, re, sys
last = {}
try:
    with open(sys.argv[1], errors="replace") as f:
        for line in f:
            try: event = json.loads(line)
            except ValueError: continue
            if isinstance(event, dict) and event.get("type") == "assistant": last = event
    msg = last.get("message") or {}
    at = datetime.datetime.fromisoformat(last["timestamp"].replace("Z", "+00:00")).timestamp()
    text = " ".join(b.get("text", "") for b in msg.get("content", []) if isinstance(b, dict) and b.get("type") == "text")
    quota = re.search(r"usage[ _-]?limit|weekly limit|credit balance|out of [a-z ]{0,20}usage|hit your [^.|]{0,40}limit", text, re.I)
    sys.exit(not (at >= int(sys.argv[2]) and last.get("isApiErrorMessage") is True and last.get("error") == "rate_limit"
                  and msg.get("model") == "<synthetic>" and quota and not re.search(r"rate[ _-]?limit|too many requests", text, re.I)))
except (OSError, ValueError, TypeError, KeyError, AttributeError):
    sys.exit(1)
' "$1" "$2"
}
# wfcoc only: while the primary OpenCode provider is held and roles.orchestrate.quota_alt (policy.json) names an OpenCode route whose
# provider is not held, the leader stays on OpenCode with that route instead of moving to Claude. Prints "provider model", else status 1.
fast_quota_alt_route() { # $1 provider of the fast reviewer (ws-reviewer-fast)
  [ "${WFC_FLOW:-}" = 1 ] && oc_provider_held "$1" || return 1
  local route
  route=$(python3 -I -c 'import json,sys
policy = json.load(open(sys.argv[1]))
alt = policy["roles"]["orchestrate"].get("quota_alt")
if alt and policy["providers"].get(alt[0]) == "opencode" and alt[0] != sys.argv[2]: print(alt[0], alt[1])
' "$SRC/scripts/wfcoc/policy.json" "$1" 2>/dev/null) && [ -n "$route" ] || return 1
  oc_provider_held "${route%% *}" && return 1
  printf '%s\n' "$route"
}

orch_quota_alt_route() {
  [ "${WFC_FLOW:-}" = 1 ] || return 1
  local primary route
  primary=$(oc_orch_provider) || return 1
  oc_provider_held "$primary" || return 1
  route=$(python3 -I -c 'import json,sys
policy = json.load(open(sys.argv[1]))
alt = policy["roles"]["orchestrate"].get("quota_alt")
if alt and policy["providers"].get(alt[0]) == "opencode" and alt[0] != sys.argv[2]: print(alt[0], alt[1])
' "$SRC/scripts/wfcoc/policy.json" "$primary" 2>/dev/null) && [ -n "$route" ] || return 1
  oc_provider_held "${route%% *}" && return 1
  printf '%s\n' "$route"
}
orch_quota_fallback_route() {
  local primary provider model last_only confirmed=0
  primary=$(oc_orch_provider) || return 1
  if oc_provider_held "$primary.quota"; then confirmed=1; fi
  while read -r provider model last_only; do
    [ "$provider" != "$primary" ] || continue
    [ "$last_only" = 0 ] || [ "$confirmed" = 1 ] || continue
    if ! oc_provider_held "$provider"; then printf '%s %s\n' "$provider" "$model"; return 0; fi
    if ! oc_provider_held "$provider.quota"; then confirmed=0; fi
  done < <(python3 -I -c 'import json,sys
policy = json.load(open(sys.argv[1]))
last = {(p["provider"], p["model"]) for p in policy["jev_profiles"].values() if p.get("fallback_only")}
for p, m in policy["roles"]["orchestrate"]["fallback"]:
    if policy["providers"][p] == "opencode": print(p, m, int((p, m) in last))
' "$SRC/scripts/wfcoc/policy.json")
  return 1
}
orch_quota_final_active() {
  [ "${WFC_FLOW:-}" = 1 ] || return 1
  local oc claude now
  oc=$(cat "$LEADER_CLAUDE_FILE" 2>/dev/null)
  claude=$(cat "$LEADER_CLAUDE_QUOTA_FILE" 2>/dev/null)
  now=$(date +%s)
  [[ "$oc" =~ ^[0-9]+$ && "$claude" =~ ^[0-9]+$ ]] && [ "$oc" -gt "$now" ] && [ "$claude" -gt "$now" ]
}
orch_quota_final() { # $1 Claude reset epoch
  [ "${WFC_FLOW:-}" = 1 ] && [ -s "$LEADER_CLAUDE_FILE" ] || return 1
  printf '%s\n' "$1" > "$LEADER_CLAUDE_QUOTA_FILE" || return 1
  orch_quota_final_active || return 1
  ORCH=opencode
  declare -F leader_native_forget >/dev/null 2>&1 && leader_native_forget
  return 0
}
orch_quota_wait() { # Avoid calling a held provider, including after a runner restart.
  local notified=""
  while orch_quota_final_active && ! orch_quota_fallback_route >/dev/null; do
    if [ -z "$notified" ]; then
      notify "Leader $TARGET đang chờ một route model khả dụng trở lại."
      notified=1
    fi
    sleep 30
  done
  orch_refresh
}
orch_quota_switch() { # $1 provider, $2 epoch the hold ends
  mkdir -p ".cook2/$TARGET" && printf '%s\n' "$2" > "$LEADER_CLAUDE_FILE"
  ORCH=claude
  declare -F leader_native_forget >/dev/null 2>&1 && leader_native_forget   # a different leader identity now
  log "leader chạy Claude tới $(date -d "@$2" '+%H:%M %d/%m' 2>/dev/null || echo "$2") vì $1 hết quota"
  notify "OpenCode ($1) hết quota: leader $TARGET chuyển sang Claude ngay, không chờ; tự quay lại OpenCode khi quota reset."
}
orch_quota_refresh() {
  [ "${WFC_FLOW:-}" = 1 ] || return 0
  if orch_quota_final_active; then ORCH=opencode; return 0; fi
  local until prov
  until=$(cat "$LEADER_CLAUDE_FILE" 2>/dev/null)
  if [[ "$until" =~ ^[0-9]+$ ]]; then
    if [ "$(date +%s)" -lt "$until" ]; then ORCH=claude; return 0; fi
    rm -f "$LEADER_CLAUDE_FILE"; ORCH=opencode; log "hold OpenCode đã hết: leader quay lại OpenCode"
    # fall through: a hold extended by a later run still applies
  fi
  [ "$ORCH" = opencode ] || return 0
  prov=$(oc_orch_provider)
  if [ -n "$prov" ] && oc_provider_held "$prov"; then
    if orch_quota_alt_route >/dev/null; then return 0; fi   # the OpenCode alternative (GPT Luna) is available: no move to Claude
    orch_quota_switch "$prov" "$(cat "$(oc_hold_dir)/$prov")"
    if orch_quota_final_active; then ORCH=opencode; fi
  fi
}

# Back to Claude once the Claude limit of a fallback has reset (checked whenever a session starts).
orch_refresh() {
  local until prev
  orch_quota_refresh
  [ -f "$FALLBACK_FILE" ] || return 0
  read -r until prev < "$FALLBACK_FILE"
  [ "$(date +%s)" -ge "${until:-0}" ] || return 0
  rm -f "$ORCH_FILE" "$FALLBACK_FILE"; ORCH=claude; unset COOK2_ORCH
  declare -F leader_native_forget >/dev/null 2>&1 && leader_native_forget   # Claude leads again: retarget the next wake
  if [ "${prev:-claude}" != opencode ]; then rm -f "$IMPL_FILE" "$OC_MODEL_FILE"; IMPL=claude; unset COOK2_IMPLEMENTER; fi
  log "limit Claude đã reset: quay lại Claude (orchestrator=claude, implementer=$IMPL)"
  notify "Limit Claude đã reset: $TARGET quay lại Claude."
}
