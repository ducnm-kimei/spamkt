# Sourced by cook2-runner.sh, cook2-lanes.sh, cook2-lane-close.sh, cook2-account.sh and the lane helpers of
# scripts/workflow-stable/ (ported from workshopman-crm, 24/11/2026). Never run on its own.
# shellcheck shell=bash
#
# Naming: the control worktree of a target is <parent of main>/<main name>-cook2-<target in lower case>
# (../spamkt-cook2-s6 for the sprint leader, ../spamkt-cook2-s6-03 for a lane). Paths may hold spaces ("World War"):
# quote every expansion.
#
# Claude account (ONE per repo, the same for the runner, every lane and every session): the pin is the file
# <main checkout>/.cook2/account (git-ignored), the path of a Claude config dir. Rules:
#   - a lane (COOK2_LANE_OF set) always uses the pin: lanes opened by a leader session never drift to another account;
#   - a leader or single-task runner started with CLAUDE_CONFIG_DIR set pins that account (the owner's habit:
#     CLAUDE_CONFIG_DIR=$HOME/.claude-acc2 make workflow-stable-bg T=S6); without it, the pin applies;
#   - no pin and no variable: Claude's default config dir, nothing is pinned;
#   - scripts/cook2-account.sh switch <account> pins and resumes paused runs on it.

cook_main() { # main checkout (first entry of git worktree list), from any worktree of the repo
  git worktree list --porcelain 2>/dev/null | awk 'NR==1{sub(/^worktree /,"");print}'
}
cook_lower() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]'; }
cook_upper() { printf '%s' "$1" | tr '[:lower:]' '[:upper:]'; }
cook2_wt() { # $1 target (S6, S6-03) -> its control worktree path
  local m; m=$(cook_main) || return 1
  printf '%s/%s-cook2-%s\n' "$(dirname "$m")" "$(basename "$m")" "$(cook_lower "$1")"
}
wfcoc_jev_wt() { # $1 target -> dedicated candidate-trial worktree
  local m; m=$(cook_main) || return 1
  printf '%s/%s-wfcoc-jev-%s\n' "$(dirname "$m")" "$(basename "$m")" "$(cook_lower "$1")"
}
cook2_login_fp() { # $1 Claude config dir, or empty for this shell's default -> the login's expiry stamp ("-": not logged in)
  # `claude auth status` is local (no model call). The stamp tells two logins apart without printing who they are.
  ( cd /tmp && if [ -n "$1" ]; then CLAUDE_CONFIG_DIR=$1 claude auth status; else claude auth status; fi ) 2>/dev/null \
    | python3 -c 'import json,sys
try:
    d = json.load(sys.stdin); print((d.get("loggedIn") and d.get("loginExpiresAt")) or "-")
except Exception:
    print("-")'
}
cook2_account_login_note() { # $1 pinned config dir -> a warning when this shell is signed in as another login than the pin
  # S22-01, 17/12/2026: /login in an interactive session reached the default login, the runners kept the pinned dir (the old,
  # exhausted account) and every lane got "5-hour limit" for an hour. A lane always uses the pin.
  local pin=$1 mine theirs
  [ -n "$pin" ] || return 0
  theirs=$(cook2_login_fp "$pin"); mine=$(cook2_login_fp "")
  [ "$theirs" != - ] && [ "$mine" != - ] && [ "$theirs" != "$mine" ] || return 0
  echo "WARNING: the pinned account ($pin) is a different login than this shell's. A /login done here does not reach the runners."
  echo "         Sign in on the pin:  CLAUDE_CONFIG_DIR=$pin claude   (then /login)    or re-pin: scripts/cook2-account.sh switch <account>"
}
wfcoc_carry_jev_config() { # $1 main checkout, $2 control worktree, $3 target -> 0 when a config was copied
  # `make wfcoc-jev T=<t>` writes the target's Jev config in the checkout where make runs, but the runner works in its own
  # control worktree (../<checkout>-cook2-<t>) and reads the config there: without this copy Jev stayed off (17/12/2026,
  # S22-01). Only when the worktree has none, so a config made there by hand wins.
  local src="$1/.cook2/$3/jev/config.json" dst="$2/.cook2/$3/jev/config.json"
  [ "$1" != "$2" ] && [ -f "$src" ] && [ ! -e "$dst" ] || return 1
  mkdir -p "$(dirname "$dst")" && cp "$src" "$dst"
}
wfcoc_inherit_parent_jev_config() { # $1 main checkout, $2 control worktree, $3 lane target, $4 parent sprint -> 0 when copied
  # `make wfcoc-jev T=S25` writes the config for the sprint target S25 in the main checkout; a lane spawned later has its
  # own target (S25-01) and no config, so without this copy Jev stayed off and the lane followed the old per-phase-PR flow
  # (19/12/2026). A lane's own config (make wfcoc-jev-config T=S25-01), and a controller-inherited config written by
  # callbacks.inherit, stay untouched. A parent config in the leader's control worktree wins when main has none.
  local dst="$2/.cook2/$3/jev/config.json" pwt
  [ "$1" != "$2" ] && [ -n "$4" ] && [[ "$4" =~ ^S[0-9]+$ ]] && [ "$4" != "$3" ] && [ ! -e "$dst" ] || return 1
  pwt="$(dirname "$1")/$(basename "$1")-cook2-$(printf '%s' "$4" | tr '[:upper:]' '[:lower:]')"
  for src in "$1/.cook2/$4/jev/config.json" "$pwt/.cook2/$4/jev/config.json"; do
    [ -f "$src" ] || continue
    mkdir -p "$(dirname "$dst")" && cp "$src" "$dst" && return 0
  done
  return 1
}
cook2_trial_marker() { # $1 worktree, $2 target -> trial ownership, even without a valid grant
  [ -f "$1/.cook2/$2/trial/config.json" ] || grep -qs '"mode": *"trial"' "$1/.cook2/$2/jev/publication-registration.json"
}
cook2_control_wt() { # shared runner/status lookup; optional $2 explicitly starts a trial
  local old new
  old=$(cook2_wt "$1") || return 1
  new=$(wfcoc_jev_wt "$1") || return 1
  if [ -e "$new" ] || [ -L "$new" ] || { [ -n "${2:-}" ] && ! cook2_trial_marker "$old" "$1"; }; then
    printf '%s\n' "$new"
  else
    printf '%s\n' "$old"
  fi
}
# Full OpenCode sessions of a runner (.cook2/<target>/runner/oc/<short>.pid, each `opencode run` leads its own process group):
# not Claude sessions, so `claude stop` never reaches them, and a runner killed in its poll sleep never runs its own cleanup.
cook_realpath() { # $1 path -> physical path if it is an existing directory, else $1 unchanged
  local d
  if [ -d "$1" ] && d=$(CDPATH= cd -P -- "$1" 2>/dev/null && pwd -P); then printf '%s\n' "$d"; else printf '%s\n' "$1"; fi
}
cook2_oc_live() { # $1 worktree, $2 target -> pids of its OpenCode sessions still running
  local f p cmd wt cwd
  wt=$(cook_realpath "$1")
  for f in "$1/.cook2/$2/runner/oc/"*.pid; do
    [ -f "$f" ] || continue
    p=$(head -1 "$f" 2>/dev/null); [[ "$p" =~ ^[0-9]+$ ]] || continue
    kill -0 "$p" 2>/dev/null || continue
    # Pid files are never removed and pids are reused: only this target's own session that still leads its process group.
    # 1.x: `opencode run ... --dir <worktree> --title cook2-<target>`. 2.x has no --dir: same title and cwd = worktree (both sides compared as physical paths: lsof reports /private/var, callers pass /var).
    [ "$(ps -o pgid= -p "$p" 2>/dev/null | tr -d ' ')" = "$p" ] || continue
    cmd=$(ps -ww -o command= -p "$p" 2>/dev/null) || continue
    case "$cmd" in
      *"--dir $1 --title cook2-$2 "*) echo "$p" ;;
      *" run "*"--title cook2-$2 "*) cwd=$(cook_proc_cwd "$p"); [ -n "$cwd" ] && [ "$(cook_realpath "$cwd")" = "$wt" ] && echo "$p" ;;
    esac
  done
}
cook2_oc_stop() { # $1 worktree, $2 target: stop those sessions (whole group, then KILL after 10 s); prints one line each
  local p _
  for p in $(cook2_oc_live "$1" "$2"); do
    kill -TERM -- "-$p" 2>/dev/null || kill -TERM "$p" 2>/dev/null
    for _ in $(seq 1 10); do kill -0 "$p" 2>/dev/null || break; sleep 1; done
    kill -0 "$p" 2>/dev/null && { kill -KILL -- "-$p" 2>/dev/null || kill -KILL "$p" 2>/dev/null; }
    echo "  stopped OpenCode session (pid $p)"
  done
}
cook2_wt_prefix() { # "<parent>/<main name>-cook2-": every control worktree path starts with it
  local m; m=$(cook_main) || return 1
  printf '%s/%s-cook2-\n' "$(dirname "$m")" "$(basename "$m")"
}
cook2_target_of() { # $1 worktree path -> its target in upper case (S6, S6-03), or nothing
  local p; p=$(cook2_wt_prefix) || return 1
  case "$1" in "$p"*) cook_upper "${1#"$p"}"; return ;; esac
  p=${p%-cook2-}-wfcoc-jev-
  case "$1" in "$p"*) cook_upper "${1#"$p"}" ;; esac
}
cook_proc_cwd() { readlink "/proc/$1/cwd" 2>/dev/null || lsof -a -p "$1" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p'; }
cook_proc_env() { # $1 pid, $2 variable
  if [ -r "/proc/$1/environ" ]; then tr '\0' '\n' < "/proc/$1/environ" 2>/dev/null | sed -n "s/^$2=//p" | head -1
  else ps eww -o command= -p "$1" 2>/dev/null | tr ' ' '\n' | sed -n "s/^$2=//p" | head -1; fi
}
cook2_runner_pid() { # $1 target -> pid of its live runner (from the lock), or nothing
  local pid wt
  for wt in "$(cook2_wt "$1")" "$(wfcoc_jev_wt "$1")"; do
    pid=$(cat "$wt/.cook2/$1/runner/lock/pid" 2>/dev/null)
    if [[ "$pid" =~ ^[1-9][0-9]*$ ]] && kill -0 "$pid" 2>/dev/null; then echo "$pid"; return; fi
  done
}
# Live runners of this repo, one line per target: "<pid>\t<target>". Read from the process table (cwd = a control
# worktree). A runner's own subshells and wrappers match too, so each target is listed once: the pid holding its lock when
# alive, else (queued for a slot, no lock yet) the lowest pid.
cook2_runners() {
  local pid cwd t seen=" " lp
  for pid in $(pgrep -f 'cook2-runner\.sh S[0-9]' 2>/dev/null | sort -n); do
    cwd=$(cook_proc_cwd "$pid"); t=$(cook2_target_of "$cwd")
    [[ "$t" =~ ^S[0-9]+(-[0-9]+[A-Z]?)?$ ]] || continue
    case "$seen" in *" $t "*) continue ;; esac
    seen="$seen$t "
    lp=$(cook2_runner_pid "$t")
    printf '%s\t%s\n' "${lp:-$pid}" "$t"
  done
}
cook2_is_task() { [[ "$1" =~ ^S[0-9]+-[0-9]+[a-zA-Z]?$ ]]; }
cook2_is_sprint() { [[ "$1" =~ ^S[0-9]+$ ]]; }
cook2_is_target() { cook2_is_sprint "$1" || cook2_is_task "$1"; }
cook2_port_base() { # $1 target (S6, S6-03, S6-03a) -> first host port of its stack; a letter shifts 30 tasks per letter so S6-03a never shares ports with S6-03
  local sp tk n=0
  [[ "$1" =~ ^S([0-9]+)(-([0-9]+)([a-zA-Z])?)?$ ]] || return 1
  sp=${BASH_REMATCH[1]}; tk=${BASH_REMATCH[3]:-0}
  [ -n "${BASH_REMATCH[4]:-}" ] && n=$(( $(printf '%d' "'$(cook_lower "${BASH_REMATCH[4]}")") - 96 ))
  echo $(( 40000 + (10#$sp * 100 + 10#$tk + 30 * n) % 2000 * 10 ))
}
cook2_timeout() { # $1 seconds, then a program or script (not a shell function): GNU timeout, gtimeout, perl alarm, else unbounded
  local s=$1; shift
  if command -v timeout >/dev/null 2>&1; then timeout "$s" "$@"
  elif command -v gtimeout >/dev/null 2>&1; then gtimeout "$s" "$@"
  elif command -v perl >/dev/null 2>&1; then perl -e 'alarm shift; exec @ARGV or exit 127' "$s" "$@"
  else "$@"; fi
}

cook_account_file() { printf '%s/.cook2/account\n' "$(cook_main)"; }
cook_account_resolve() { # acc2 | 2 | claude2 | /abs/path -> config dir path
  case "$1" in
    /*) printf '%s\n' "$1" ;;
    claude[0-9]*) printf '%s/.claude-acc%s\n' "$HOME" "${1#claude}" ;;
    acc[0-9]*) printf '%s/.claude-%s\n' "$HOME" "$1" ;;
    [0-9]*) printf '%s/.claude-acc%s\n' "$HOME" "$1" ;;
    *) return 1 ;;
  esac
}
# Export CLAUDE_CONFIG_DIR from the pin, or pin the inherited one (see the rules above). Non-zero if the pinned dir is gone.
cook_account_apply() {
  local f pinned; f=$(cook_account_file); pinned=$(cat "$f" 2>/dev/null)
  if [ -z "${COOK2_LANE_OF:-}" ] && [ -n "${CLAUDE_CONFIG_DIR:-}" ] && [ "$CLAUDE_CONFIG_DIR" != "$pinned" ]; then
    mkdir -p "$(dirname "$f")" && printf '%s\n' "$CLAUDE_CONFIG_DIR" > "$f"
    [ -n "$pinned" ] && echo "account: repo pin changed $pinned -> $CLAUDE_CONFIG_DIR (lanes opened from now on use it)" >&2
    return 0
  fi
  if [ -n "$pinned" ]; then
    [ -d "$pinned" ] || { echo "account: pinned config dir $pinned does not exist (scripts/cook2-account.sh switch <account>)" >&2; return 1; }
    [ -n "${CLAUDE_CONFIG_DIR:-}" ] && [ "$CLAUDE_CONFIG_DIR" != "$pinned" ] \
      && echo "account: lane uses the repo pin $pinned, not CLAUDE_CONFIG_DIR=$CLAUDE_CONFIG_DIR" >&2
    export CLAUDE_CONFIG_DIR=$pinned
  fi
  return 0
}
cook_account_logged_in() { # $1 config dir (default: the current one)
  local dir=${1:-${CLAUDE_CONFIG_DIR:-}}
  CLAUDE_CONFIG_DIR=$dir claude auth status 2>/dev/null | python3 -c 'import json,sys
try: sys.exit(0 if json.load(sys.stdin).get("loggedIn") else 1)
except Exception: sys.exit(1)'
}
cook_account_dirs() { # every Claude config dir of this user: the default one and ~/.claude-acc*
  local d
  for d in "$HOME"/.claude "$HOME"/.claude-acc*; do [ -d "$d" ] && printf '%s\n' "$d"; done
}

# ONE-HOLDER LOCKS (owner rule 11/12/2026: one phase.sh per task, one task gate per task, one sprint gate per sprint).
# The lock is a symlink whose target is the holder's pid: `ln -s` creates it with its content in one atomic step, so a
# lock is never seen empty. A dead holder's lock is moved aside (atomic rename) and checked again before it is dropped:
# a lock taken over by someone else between our read and our move is put back, never removed (review of #1728: the
# check-then-take version let two runs through 8 times in 200). Old directory locks (<d>/pid) are read too.
cook_lock_pid() { if [ -L "$1" ]; then readlink "$1"; else cat "$1/pid" 2>/dev/null; fi; }
cook_lock() { # $1 lock path -> 0 taken by this shell ($$); 1 held by a live process (its pid on stdout); 2 cannot create
  local d=$1 pid moved="$1.dead.$$"
  mkdir -p "$(dirname "$d")" 2>/dev/null || return 2
  # an old directory lock: `ln -s` would create the link INSIDE it and report success, so go straight to the check
  if [ -L "$d" ] || [ ! -d "$d" ]; then ln -s "$$" "$d" 2>/dev/null && return 0; fi
  pid=$(cook_lock_pid "$d")
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then echo "$pid"; return 1; fi
  mv "$d" "$moved" 2>/dev/null || { cook_lock_pid "$d"; return 1; }   # another caller moved it first
  pid=$(cook_lock_pid "$moved")
  if [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null; then
    ln -s "$pid" "$d" 2>/dev/null; rm -rf "$moved"; echo "$pid"; return 1   # a live lock: put it back
  fi
  rm -rf "$moved"
  [ -d "$d" ] && [ ! -L "$d" ] && { cook_lock_pid "$d"; return 1; }   # a directory lock created meanwhile: held
  ln -s "$$" "$d" 2>/dev/null && return 0
  cook_lock_pid "$d"; return 1
}
cook_unlock() { [ "$(cook_lock_pid "$1")" = "$$" ] && rm -rf "$1" "$1.what"; return 0; }
