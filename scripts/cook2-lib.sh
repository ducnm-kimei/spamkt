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
# Full OpenCode sessions of a runner (.cook2/<target>/runner/oc/<short>.pid, each `opencode run` leads its own process group):
# not Claude sessions, so `claude stop` never reaches them, and a runner killed in its poll sleep never runs its own cleanup.
cook2_oc_live() { # $1 worktree, $2 target -> pids of its OpenCode sessions still running
  local f p
  for f in "$1/.cook2/$2/runner/oc/"*.pid; do
    [ -f "$f" ] || continue
    p=$(head -1 "$f" 2>/dev/null); [[ "$p" =~ ^[0-9]+$ ]] || continue
    kill -0 "$p" 2>/dev/null || continue
    # Pid files are never removed and pids are reused: only this target's own session (oc_start runs it as
    # `opencode run ... --dir <worktree> --title cook2-<target> <prompt>`) that still leads its process group.
    [ "$(ps -o pgid= -p "$p" 2>/dev/null | tr -d ' ')" = "$p" ] || continue
    ps -ww -o command= -p "$p" 2>/dev/null | grep -qF -- "--dir $1 --title cook2-$2 " && echo "$p"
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
  case "$1" in "$p"*) cook_upper "${1#"$p"}" ;; esac
}
cook_proc_cwd() { readlink "/proc/$1/cwd" 2>/dev/null || lsof -a -p "$1" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p'; }
cook_proc_env() { # $1 pid, $2 variable
  if [ -r "/proc/$1/environ" ]; then tr '\0' '\n' < "/proc/$1/environ" 2>/dev/null | sed -n "s/^$2=//p" | head -1
  else ps eww -o command= -p "$1" 2>/dev/null | tr ' ' '\n' | sed -n "s/^$2=//p" | head -1; fi
}
cook2_runner_pid() { # $1 target -> pid of its live runner (from the lock), or nothing
  local pid; pid=$(cat "$(cook2_wt "$1")/.cook2/$1/runner/lock/pid" 2>/dev/null)
  [ -n "$pid" ] && kill -0 "$pid" 2>/dev/null && echo "$pid"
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
