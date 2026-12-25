#!/usr/bin/env bash
# Pause every cook2 run of this repo and continue it on another Claude account (usage limit, login problem, ...).
# Ported from workshopman-crm, 24/11/2026.
#
#   scripts/cook2-account.sh status                  # pinned account, each live runner with its account, paused runs
#   scripts/cook2-account.sh pause                   # stop every runner + Claude session of this repo, keep the work
#   scripts/cook2-account.sh switch [<account>]      # pin <account> (acc2 | 2 | claude2 | /abs/config/dir; none = this
#                                                    # shell's CLAUDE_CONFIG_DIR), then resume the paused runs
#   scripts/cook2-account.sh resume                  # resume the paused runs on the account already pinned
#   scripts/cook2-account.sh pin <account>           # only pin, start nothing
#
# `pause` writes .cook2/paused.json (git-ignored), marks each runner `no-close` (so `cook2-lanes.sh reap` leaves a lane's
# stack and worktree alone) and stops the runner and its Claude sessions. Worktrees, branches, claims, PRs and
# .cook2/<target>/state.json stay. `switch`/`resume` start the lanes first, then the leaders, on the pinned account; each
# runner opens a NEW session that restores itself from state.json, exactly like a runner restarted by hand.
# Only runners of THIS repo's cook2 worktrees are touched.
set -uo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=scripts/cook2-lib.sh
. "$HERE/cook2-lib.sh"
# shellcheck source=scripts/cook2-launch.sh
. "$HERE/cook2-launch.sh"
MAIN=$(cook_main); [ -n "$MAIN" ] || exit 1
PAUSED="$MAIN/.cook2/paused.json"
mkdir -p "$MAIN/.cook2/lanes"

# One tab-separated row per live runner of this repo: pid  target  merge-mode  lane-of  account
runners() {
  local pid t args lane acct
  while IFS=$'\t' read -r pid t; do
    [ -n "$t" ] || continue
    args=$(ps -o command= -p "$pid" 2>/dev/null)
    # "-" for an empty field: `read` with IFS=tab merges consecutive tabs (tab is IFS whitespace) and would shift the columns
    lane=$(cook_proc_env "$pid" COOK2_LANE_OF); acct=$(cook_proc_env "$pid" CLAUDE_CONFIG_DIR)
    printf '%s\t%s\t%s\t%s\t%s\n' "$pid" "$t" "$(case "$args" in *" owner"*) echo owner ;; *) echo auto ;; esac)" \
      "${lane:--}" "${acct:--}"
  done < <(cook2_runners)
}
claude_sessions() { # $1 config dir, $2 worktree: ids of sessions still working there
  CLAUDE_CONFIG_DIR=$1 claude agents --json --all 2>/dev/null | python3 -c '
import json, sys
try: data = json.load(sys.stdin)
except Exception: data = []
for s in data:
    cwd = s.get("cwd") or ""
    if (cwd == sys.argv[1] or cwd.startswith(sys.argv[1] + "/")) and s.get("state") not in ("done", "stopped") and s.get("id"):
        print(s["id"])' "$2"
}

cmd=${1:-}; shift || true
case "$cmd" in
  status)
    pin=$(cat "$(cook_account_file)" 2>/dev/null)
    echo "pinned account: ${pin:-none (Claude default config dir)}"
    cook2_account_login_note "$pin"
    rows=$(runners); bad=0
    if [ -z "$rows" ]; then echo "live runners: none"; else
      echo "live runners:"
      while IFS=$'\t' read -r pid t m lane acct; do
        [ "$lane" = - ] && lane=""; [ "$acct" = - ] && acct=""
        flag=""; if [ -n "$pin" ] && [ "$acct" != "$pin" ]; then flag="   <-- NOT the pinned account"; bad=1; fi
        printf '  %-8s %-6s %s  account=%s%s\n' "$t" "$([ -n "$lane" ] && echo lane || echo leader)" "pid $pid" "${acct:-default}" "$flag"
      done <<<"$rows"
    fi
    if [ -s "$PAUSED" ]; then echo "paused runs (resume with: scripts/cook2-account.sh switch <account>):"
      python3 -c 'import json,sys
for r in json.load(open(sys.argv[1])): print("  %-8s %-6s paused %s (was on %s)" % (r["target"], "lane" if r["lane_of"] else "leader", r["paused_at"], r["account"] or "default"))' "$PAUSED"
    fi
    [ "$bad" = 0 ] || echo "A runner on another account opens its sessions there: pause and switch to fix it."
    ;;

  pause)
    # leaders first: a live leader session could open a new lane while we stop the others
    rows=$(runners | awk -F'\t' '{ print ($4 == "-" ? "0" : "1") "\t" $0 }' | sort -s -k1,1 | cut -f2-)
    [ -n "$rows" ] || { echo "no live cook2 runner in this repo"; exit 0; }
    prev='[]'; [ -s "$PAUSED" ] && prev=$(cat "$PAUSED")   # keep an earlier pause that has not been resumed
    python3 -c '
import json, sys
path, now, prev = sys.argv[1], sys.argv[2], json.loads(sys.argv[3])
seen = {r["target"] for r in prev}
for line in sys.stdin.read().splitlines():
    pid, t, m, lane, acct = [("" if v == "-" else v) for v in (line.split("\t") + [""] * 5)[:5]]
    if t not in seen:
        prev.append({"target": t, "merge": m, "lane_of": lane, "account": acct, "paused_at": now})
json.dump(prev, open(path, "w"), indent=1)' "$PAUSED" "$(date '+%F %T')" "$prev" <<<"$rows"
    while IFS=$'\t' read -r pid t m lane acct; do
      [ "$acct" = - ] && acct=""
      w=$(cook2_wt "$t")
      mkdir -p "$w/.cook2/$t/runner" && touch "$w/.cook2/$t/runner/no-close"
      echo "pausing $t (pid $pid, account ${acct:-default})"
      kill -TERM "$pid" 2>/dev/null
      for _ in $(seq 1 20); do kill -0 "$pid" 2>/dev/null || break; sleep 1; done
      kill -0 "$pid" 2>/dev/null && { echo "  runner $t ignored TERM, killing it"; kill -KILL "$pid" 2>/dev/null; }
      for d in $(cook_account_dirs); do
        for id in $(claude_sessions "$d" "$w"); do CLAUDE_CONFIG_DIR=$d claude stop "$id" 2>&1 | tail -1; done
      done
      cook2_oc_stop "$w" "$t"
    done <<<"$rows"
    echo "paused. Continue on another account: scripts/cook2-account.sh switch <account>"
    ;;

  pin)
    [ -n "${1:-}" ] || { echo "usage: cook2-account.sh pin <acc2|2|claude2|/abs/dir>" >&2; exit 2; }
    dir=$(cook_account_resolve "$1") || { echo "unknown account '$1'" >&2; exit 2; }
    [ -d "$dir" ] || { echo "no such config dir: $dir" >&2; exit 1; }
    cook_account_logged_in "$dir" || { echo "$dir is not logged in: run  CLAUDE_CONFIG_DIR=$dir claude  and /login first" >&2; exit 1; }
    mkdir -p "$MAIN/.cook2" && printf '%s\n' "$dir" > "$(cook_account_file)" && echo "pinned $dir" ;;

  switch|resume)
    if [ "$cmd" = switch ]; then
      acct=${1:-${CLAUDE_CONFIG_DIR:-}}
      [ -n "$acct" ] || { echo "usage: cook2-account.sh switch [acc2|2|claude2|/abs/dir]  (no argument: this shell's CLAUDE_CONFIG_DIR, which is not set)" >&2; exit 2; }
      "$0" pin "$acct" || exit 1
    fi
    CLAUDE_CONFIG_DIR=$(cat "$(cook_account_file)" 2>/dev/null); export CLAUDE_CONFIG_DIR
    [ -n "$CLAUDE_CONFIG_DIR" ] || unset CLAUDE_CONFIG_DIR
    cook_account_logged_in || { echo "the pinned account is not logged in" >&2; exit 1; }
    [ -s "$PAUSED" ] || { echo "nothing paused"; exit 0; }
    live=$(runners)
    if [ -n "$live" ]; then echo "runners are still live: scripts/cook2-account.sh pause first" >&2; echo "$live" | cut -f2 | sed 's/^/  /' >&2; exit 1; fi
    n=$(python3 -c 'import json,sys; print(sum(1 for r in json.load(open(sys.argv[1])) if r["lane_of"]))' "$PAUSED")
    max=${COOK2_MAX_PARALLEL:-3}; [ "$n" -gt "$max" ] && max=$n
    python3 -c 'import json,sys
rs = json.load(open(sys.argv[1]))
for r in sorted(rs, key=lambda r: 0 if r["lane_of"] else 1): print("\t".join([r["target"], r["merge"], r["lane_of"] or "-"]))' "$PAUSED" |
    while IFS=$'\t' read -r t m lane; do
      [ "$lane" = - ] && lane=""
      w=$(cook2_wt "$t"); rm -f "$w/.cook2/$t/runner/no-close"
      if [ -n "$lane" ]; then
        COOK2_MAX_PARALLEL=$max "$HERE/cook2-lanes.sh" release "$t"
        COOK2_MAX_PARALLEL=$max "$HERE/cook2-lanes.sh" spawn "$t" "$lane" "$m" 2>&1 | tail -2
      else
        cook2_launch "$t" "$t" "$m" >>"$MAIN/.cook2/lanes/$t-leader.log" 2>&1
        echo "started $t (log .cook2/make-cook2-$t.out)"
      fi
    done
    mv "$PAUSED" "$MAIN/.cook2/paused.last.json"
    echo "resumed on ${CLAUDE_CONFIG_DIR:-default}"; "$0" status
    ;;

  *) sed -n '2,17p' "$0"; exit 2 ;;
esac
