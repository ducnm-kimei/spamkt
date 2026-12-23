"""cook2-lanes.sh reap must not close a lane whose spawn is in progress; cook2-lane-close.sh must stop every live session of the lane's
worktree on every account; a restarted leader runner resumes its saved session only when that is safe (S15, 10/12/2026).
A fake `claude` and a fake `docker` on PATH, a sandbox HOME; no Docker, no network, no real Claude."""
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest

ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
LANES = os.path.join(ROOT, "scripts", "cook2-lanes.sh")
CLOSE = os.path.join(ROOT, "scripts", "cook2-lane-close.sh")
RUNNER = os.path.join(ROOT, "scripts", "cook2-runner.sh")


def write_exec(path, text):
    with open(path, "w") as f:
        f.write(text)
    os.chmod(path, 0o755)


class Sandbox:
    """<tmp>/main (git repo) and its lane worktree <tmp>/main-cook2-s9-01 (the name cook2_wt derives)."""

    def __init__(self, sessions=(), accounts=()):
        self.tmp = tempfile.TemporaryDirectory()
        t = self.tmp.name
        self.main = os.path.join(t, "main")
        self.wt = os.path.join(t, "main-cook2-s9-01")
        os.makedirs(self.main)
        subprocess.run(["git", "init", "-q", self.main], check=True)
        os.makedirs(os.path.join(self.wt, ".cook2", "S9-01"))
        with open(os.path.join(self.wt, ".cook2", "S9-01", "lane-of"), "w") as f:
            f.write("S9\n")
        with open(os.path.join(self.wt, ".git"), "w") as f:
            f.write("gitdir: x\n")
        old = time.time() - 3600
        os.utime(os.path.join(self.wt, ".git"), (old, old))  # reap leaves a worktree touched in the last 15 minutes
        self.bin = os.path.join(t, "bin")
        os.makedirs(self.bin)
        self.home = os.path.join(t, "home")  # sandbox HOME: the real ~/.claude-acc* are never scanned
        os.makedirs(os.path.join(self.home, ".claude"))
        for acc in accounts:
            os.makedirs(os.path.join(self.home, ".claude-" + acc))
        self.stopped = os.path.join(t, "stopped")
        # sessions: list of (account dir basename or None for any, session dict); `agents` prints those of the CLAUDE_CONFIG_DIR in use
        table = [{"acc": a, **dict(s, cwd=s.get("cwd", self.wt))} for a, s in sessions]
        write_exec(
            os.path.join(self.bin, "claude"),
            "#!/usr/bin/env bash\n"
            'acc=$(basename "${CLAUDE_CONFIG_DIR:-none}")\n'
            f"if [ \"$1\" = agents ]; then python3 -c 'import json,sys; print(json.dumps([s for s in json.loads(sys.argv[1]) if s[\"acc\"] in (None, sys.argv[2])]))' '{json.dumps(table)}' \"$acc\"; exit 0; fi\n"
            f'if [ "$1" = stop ]; then echo "$2 $acc" >> {self.stopped}; exit 0; fi\n',
        )
        write_exec(os.path.join(self.bin, "docker"), "#!/usr/bin/env bash\nexit 1\n")  # `docker info` fails: no Docker steps
        self.gh("echo '[]'")  # no open PR on the lane branch (the real gh would query GitHub)

    def gh(self, body):
        write_exec(os.path.join(self.bin, "gh"), "#!/usr/bin/env bash\n" + body + "\n")

    def state(self, text):
        with open(os.path.join(self.wt, ".cook2", "S9-01", "state.json"), "w") as f:
            f.write(text)

    def run(self, script, *args, **env):
        e = {k: v for k, v in os.environ.items() if k != "CLAUDE_CONFIG_DIR" and not k.startswith("COOK2_")}
        e.update(PATH=self.bin + ":" + os.environ["PATH"], HOME=self.home, **env)
        return subprocess.run(["bash", script, *args], cwd=self.main, env=e, capture_output=True, text=True, timeout=60)

    def stops(self):
        if not os.path.exists(self.stopped):
            return []
        with open(self.stopped) as f:
            return [tuple(l.split()) for l in f.read().splitlines()]


class ReapSpawnMark(unittest.TestCase):
    def reap(self, sb):
        r = sb.run(LANES, "reap", COOK2_REAP_DRY="1")
        return r.stdout + r.stderr

    def mark(self, sb, age_s):
        m = os.path.join(sb.main, ".cook2", "lanes", "S9-01.spawning")
        os.makedirs(os.path.dirname(m), exist_ok=True)
        with open(m, "w") as f:
            f.write("1")
        os.utime(m, (time.time() - age_s, time.time() - age_s))

    def test_reaps_a_dead_lane_without_mark(self):
        sb = Sandbox()
        self.addCleanup(sb.tmp.cleanup)
        self.assertIn("reap: lane S9-01", self.reap(sb))

    def test_fresh_spawn_mark_blocks_reap(self):
        sb = Sandbox()
        self.addCleanup(sb.tmp.cleanup)
        self.mark(sb, 30)
        self.assertNotIn("reap: lane S9-01", self.reap(sb))

    def test_old_spawn_mark_does_not_block_reap(self):
        sb = Sandbox()
        self.addCleanup(sb.tmp.cleanup)
        self.mark(sb, 3600)
        self.assertIn("reap: lane S9-01", self.reap(sb))


class ReapKeepsWaitingLanes(unittest.TestCase):
    """A lane waiting for the owner (blocked/needs_owner, or with an open PR) is not a dead lane (23/12/2026, S32-01/S32-02)."""

    def reap(self, sb):
        r = sb.run(LANES, "reap", COOK2_REAP_DRY="1")
        return r.stdout + r.stderr

    def assertKept(self, out, why=None):
        self.assertNotIn("reap: lane S9-01 has no runner", out)
        self.assertIn("reap: lane S9-01 kept (", out)
        if why:
            self.assertIn(why, out)

    def test_state_step_blocked_is_kept(self):
        sb = Sandbox()
        self.addCleanup(sb.tmp.cleanup)
        sb.state('{"step": "blocked"}')
        self.assertKept(self.reap(sb), "blocked")

    def test_state_step_needs_owner_is_kept(self):
        sb = Sandbox()
        self.addCleanup(sb.tmp.cleanup)
        sb.state('{"step": "needs_owner"}')
        self.assertKept(self.reap(sb), "needs_owner")

    def test_open_pr_is_kept(self):
        sb = Sandbox()
        self.addCleanup(sb.tmp.cleanup)
        sb.state('{"step": "verifying"}')
        sb.gh("echo '[{\"number\": 7}]'")
        self.assertKept(self.reap(sb), "PR")

    def test_gh_failure_fails_closed(self):
        sb = Sandbox()
        self.addCleanup(sb.tmp.cleanup)
        sb.gh("exit 1")
        self.assertKept(self.reap(sb), "gh")

    def test_unreadable_state_fails_closed(self):
        sb = Sandbox()
        self.addCleanup(sb.tmp.cleanup)
        sb.state("{not json")
        self.assertKept(self.reap(sb), "state.json")

    def test_other_step_without_pr_is_still_reaped(self):
        sb = Sandbox()
        self.addCleanup(sb.tmp.cleanup)
        sb.state('{"step": "verifying"}')
        out = self.reap(sb)
        self.assertIn("reap: lane S9-01 has no runner", out)
        self.assertNotIn("kept (", out)

    def test_kept_reason_is_printed_once(self):
        sb = Sandbox()
        self.addCleanup(sb.tmp.cleanup)
        sb.state('{"step": "blocked"}')
        self.assertKept(self.reap(sb))
        self.assertNotIn("kept (", self.reap(sb))


class LaneCloseSessions(unittest.TestCase):
    def test_without_id_stops_live_sessions_of_the_worktree_only(self):
        sb = Sandbox([(None, {"id": "aaa111", "state": "idle"}), (None, {"id": "bbb222", "state": "stopped"}), (None, {"id": "ccc333", "state": "working"})])
        self.addCleanup(sb.tmp.cleanup)
        sb.run(CLOSE, "S9-01", "stopped")
        self.assertEqual(sorted({i for i, _ in sb.stops()}), ["aaa111", "ccc333"])

    def test_scans_every_account_dir_and_stops_with_its_own_config_dir(self):
        sb = Sandbox([(".claude-acc2", {"id": "old222", "state": "idle"}), (".claude", {"id": "old000", "state": "idle"})], accounts=("acc1", "acc2"))
        self.addCleanup(sb.tmp.cleanup)
        sb.run(CLOSE, "S9-01", "stopped")
        self.assertEqual(sorted(sb.stops()), [("old000", ".claude"), ("old222", ".claude-acc2")])

    def test_explicit_id_is_stopped_and_other_sessions_are_swept(self):
        sb = Sandbox([(None, {"id": "aaa111", "state": "idle"})])
        self.addCleanup(sb.tmp.cleanup)
        sb.run(CLOSE, "S9-01", "done", "zzz999")
        ids = {i for i, _ in sb.stops()}
        self.assertEqual(ids, {"aaa111", "zzz999"})

    def test_every_entry_of_the_lane_is_removed_from_the_list(self):
        # a stopped entry comes back to life when the owner messages it (one session per worktree, 11/12/2026)
        sb = Sandbox([(None, {"id": "aaa111", "state": "idle"}), (None, {"id": "bbb222", "state": "stopped"})])
        self.addCleanup(sb.tmp.cleanup)
        removed = os.path.join(sb.tmp.name, "removed")
        with open(os.path.join(sb.bin, "claude"), "a") as f:
            f.write(f'if [ "$1" = rm ]; then echo "$2" >> {removed}; exit 0; fi\n')
        sb.run(CLOSE, "S9-01", "stopped")
        with open(removed) as f:
            self.assertEqual(sorted(set(f.read().split())), ["aaa111", "bbb222"])
        self.assertNotIn("bbb222", {i for i, _ in sb.stops()})  # already stopped: only removed

    def test_a_symlinked_session_cwd_is_still_stopped_and_removed(self):
        sb = Sandbox()
        self.addCleanup(sb.tmp.cleanup)
        link = os.path.join(sb.tmp.name, "wt-link")
        os.symlink(sb.wt, link)
        removed = os.path.join(sb.tmp.name, "removed")
        write_exec(
            os.path.join(sb.bin, "claude"),
            "#!/usr/bin/env bash\n"
            'acc=$(basename "${CLAUDE_CONFIG_DIR:-none}")\n'
            f"if [ \"$1\" = agents ]; then echo '[{{\"id\":\"lnk111\",\"state\":\"idle\",\"cwd\":\"{link}\"}}]'; exit 0; fi\n"
            f'if [ "$1" = stop ]; then echo "$2 $acc" >> {sb.stopped}; exit 0; fi\n'
            f'if [ "$1" = rm ]; then echo "$2 $acc" >> {removed}; exit 0; fi\n',
        )
        sb.run(CLOSE, "S9-01", "stopped")
        self.assertEqual(sb.stops(), [("lnk111", ".claude")])
        with open(removed) as f:
            self.assertEqual(f.read().split(), ["lnk111", ".claude"])

    def test_a_session_without_cwd_is_ignored(self):
        sb = Sandbox([(None, {"id": "nocwd", "state": "idle", "cwd": ""})])
        self.addCleanup(sb.tmp.cleanup)
        removed = os.path.join(sb.tmp.name, "removed")
        with open(os.path.join(sb.bin, "claude"), "a") as f:
            f.write(f'if [ "$1" = rm ]; then echo "$2" >> {removed}; exit 0; fi\n')
        sb.run(CLOSE, "S9-01", "stopped")
        self.assertEqual(sb.stops(), [])
        self.assertFalse(os.path.exists(removed))

    def test_sibling_lane_with_the_same_prefix_is_not_matched(self):
        sb = Sandbox()
        self.addCleanup(sb.tmp.cleanup)
        write_exec(
            os.path.join(sb.bin, "claude"),
            "#!/usr/bin/env bash\n"
            f"if [ \"$1\" = agents ]; then echo '[{{\"id\":\"sib001\",\"state\":\"idle\",\"cwd\":\"{sb.wt}-extra\"}}]'; exit 0; fi\n"
            f'if [ "$1" = stop ]; then echo "$2 x" >> {sb.stopped}; exit 0; fi\n',
        )
        sb.run(CLOSE, "S9-01", "stopped")
        self.assertEqual(sb.stops(), [])


def _extract(name):
    """The text of one top-level shell function of cook2-runner.sh (from `name() {` to the closing `}` at column 0)."""
    with open(RUNNER) as f:
        lines = f.read().split("\n")
    start = next(i for i, l in enumerate(lines) if l.startswith(name + "() {"))
    if lines[start].count("{") == lines[start].count("}"):
        return lines[start]
    end = next(i for i in range(start + 1, len(lines)) if lines[i] == "}")
    return "\n".join(lines[start : end + 1])


class RememberRulesHash(unittest.TestCase):
    """remember_leader_session keeps the hash of the rules a resumed conversation loaded; a new conversation takes the current one."""

    def run_seq(self, second_arg):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        wt = os.path.join(tmp.name, "wt")
        d = os.path.join(wt, ".cook2", "S9", "runner")
        os.makedirs(os.path.join(wt, ".claude", "skills", "workflow-stable"))
        os.makedirs(d)
        for rel in (".claude/skills/workflow-stable/SKILL.md", "CLAUDE.md"):
            with open(os.path.join(wt, rel), "w") as f:
                f.write("v1\n")
        funcs = "\n".join(_extract(n) for n in ("is_leader", "rules_hash", "rules_mark", "remember_leader_session"))
        script = f"""set -u
WT={wt}; DIR={d}; TARGET=S9; COOK2_LANE_OF=''; SHORT=s1
cook2_is_sprint() {{ [[ "$1" =~ ^S[0-9]+$ ]]; }}
leader_native_forget() {{ :; }}
leader_native_bind() {{ return 1; }}
{funcs}
SESSION=A; remember_leader_session; cat $DIR/leader-rules
echo v2 >> $WT/CLAUDE.md
SESSION=B; remember_leader_session {second_arg}; cat $DIR/leader-rules
"""
        r = subprocess.run(["bash", "-c", script], capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout.split()

    def test_resumed_session_keeps_the_old_hash(self):
        h1, h2 = self.run_seq("A")
        self.assertEqual(h1, h2)

    def test_new_session_takes_the_current_hash(self):
        h1, h2 = self.run_seq("")
        self.assertNotEqual(h1, h2)


class LeaderTurnParks(unittest.TestCase):
    """A leader turn that ended without COOK_RESULT (state done/stopped, e.g. after answering the owner's chat) parks the leader
    instead of counting as an abnormal end that opens a fresh session (S15, 11/12/2026)."""

    def parks(self, state, target="S9", lane="", short="264d1284"):
        script = f"""set -u
TARGET={target}; COOK2_LANE_OF='{lane}'; SHORT='{short}'
cook2_is_sprint() {{ [[ "$1" =~ ^S[0-9]+$ ]]; }}
{_extract("is_leader")}
{_extract("leader_turn_parks")}
leader_turn_parks '{state}' && echo park || echo no
"""
        r = subprocess.run(["bash", "-c", script], capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout.strip() == "park"

    def test_leader_done_parks(self):
        self.assertTrue(self.parks("done"))

    def test_stopped_or_failed_is_still_abnormal(self):
        self.assertFalse(self.parks("stopped"))
        self.assertFalse(self.parks("failed"))

    def test_working_or_empty_does_not_park(self):
        self.assertFalse(self.parks("working"))
        self.assertFalse(self.parks(""))

    def test_a_lane_never_parks_this_way(self):
        self.assertFalse(self.parks("done", target="S9-01", lane="S9"))
        self.assertFalse(self.parks("done", lane="S9"))

    def test_task_target_does_not_park(self):
        self.assertFalse(self.parks("done", target="S9-01"))

    def test_opencode_session_does_not_park(self):
        self.assertFalse(self.parks("done", short="oc-abc"))
        self.assertFalse(self.parks("done", short=""))


class AutoRespawnRed(unittest.TestCase):
    """auto_respawn_red: only RED events of dead lanes are handled by the runner (spawn), anything else wakes the leader."""

    def run_case(self, events, acked="", free=2, counts=None, spawn_rc=0, env=""):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        main, src, d = (os.path.join(tmp.name, x) for x in ("main", "src", "runner"))
        os.makedirs(os.path.join(main, ".cook2", "boards"))
        os.makedirs(os.path.join(src, "scripts"))
        os.makedirs(d)
        with open(os.path.join(main, ".cook2", "boards", "S9.events.md"), "w") as f:
            f.write(events)
        with open(os.path.join(main, ".cook2", "boards", "S9.events.acked"), "w") as f:
            f.write(acked)
        os.makedirs(os.path.join(d, "red-respawn"))
        for t, n in (counts or {}).items():
            with open(os.path.join(d, "red-respawn", t), "w") as f:
                f.write(str(n))
        calls = os.path.join(tmp.name, "calls")
        write_exec(
            os.path.join(src, "scripts", "cook2-lanes.sh"),
            "#!/usr/bin/env bash\n"
            f'[ "$1" = slots ] && {{ echo "1 3 {free}"; exit 0; }}\n'
            f'echo "$@" >> {calls}; exit {spawn_rc}\n',
        )
        os.makedirs(os.path.join(src, "scripts", "workflow-stable"))
        write_exec(os.path.join(src, "scripts", "workflow-stable", "fix-task.sh"), f'#!/usr/bin/env bash\necho "fix-task $@" >> {calls}; exit {spawn_rc}\n')
        script = f"""set -u
MAIN={main}; SRC={src}; DIR={d}; TARGET=S9; MERGE_MODE=auto
log() {{ :; }}
cook2_is_task() {{ [[ "$1" =~ ^S[0-9]+-[0-9]+[a-z]?$ ]]; }}
{env}
{_extract("auto_respawn_red")}
auto_respawn_red && echo handled || echo wake
"""
        r = subprocess.run(["bash", "-c", script], capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, 0, r.stderr)
        spawned = []
        if os.path.exists(calls):
            with open(calls) as f:
                spawned = f.read().split("\n")[:-1]
        return r.stdout.strip(), spawned

    def test_rerun_reopens_the_blocked_lane_without_waking(self):
        # the fix task it waited for is done (owner rule 11/12/2026)
        out, calls = self.run_case("RERUN S9-04: fix S9-16 done\n")
        self.assertEqual(out, "handled")
        self.assertEqual(calls, ["fix-task rerun S9-04 auto"])

    def test_red_and_rerun_of_the_same_task_spawn_once(self):
        out, calls = self.run_case("RED S9-04\nRERUN S9-04: fix S9-16 done\n", free=1)
        self.assertEqual(out, "handled")
        self.assertEqual(calls, ["fix-task rerun S9-04 auto"])

    def test_rerun_with_red_both_handled(self):
        out, calls = self.run_case("RED S9-02\nRERUN S9-04: fix S9-16 done\n")
        self.assertEqual(out, "handled")
        self.assertEqual(calls, ["fix-task rerun S9-04 auto", "spawn S9-02 S9 auto"])

    def test_fix_request_wakes_the_leader(self):
        out, calls = self.run_case("FIX S9-04: 4 test đỏ của S9-03\n")
        self.assertEqual(out, "wake")
        self.assertEqual(calls, [])

    def test_rerun_runs_even_when_the_leader_is_woken_for_something_else(self):
        out, calls = self.run_case("DONE S9-16: abc\nRERUN S9-04: fix S9-16 done\n")
        self.assertEqual(out, "wake")
        self.assertEqual(calls, ["fix-task rerun S9-04 auto"])

    def test_red_only_reopens_the_lane_without_waking(self):
        out, spawned = self.run_case("RED S9-02\n")
        self.assertEqual(out, "handled")
        self.assertEqual(spawned, ["spawn S9-02 S9 auto"])

    def test_another_event_wakes_the_leader(self):
        for ev in ("RED S9-02\nSLOT free=1 candidates=S9-03\n", "RESULT S9-02 blocked: x\n", "LANE S9-02 TREO\n"):
            out, spawned = self.run_case(ev)
            self.assertEqual((out, spawned), ("wake", []), ev)

    def test_an_acknowledged_red_is_not_touched(self):
        out, spawned = self.run_case("RED S9-02\n", acked="RED S9-02")
        self.assertEqual((out, spawned), ("wake", []))

    def test_no_free_slot_wakes_the_leader(self):
        self.assertEqual(self.run_case("RED S9-02\n", free=0), ("wake", []))

    def test_cap_reached_wakes_the_leader(self):
        self.assertEqual(self.run_case("RED S9-02\n", counts={"S9-02": 2}), ("wake", []))

    def test_below_the_cap_still_reopens(self):
        out, spawned = self.run_case("RED S9-02\n", counts={"S9-02": 1})
        self.assertEqual((out, spawned), ("handled", ["spawn S9-02 S9 auto"]))

    def test_failed_spawn_wakes_the_leader(self):
        out, spawned = self.run_case("RED S9-02\n", spawn_rc=1)
        self.assertEqual((out, len(spawned)), ("wake", 1))

    def test_two_reds_need_two_free_slots(self):
        self.assertEqual(self.run_case("RED S9-02\nRED S9-03\n", free=1), ("wake", []))
        out, spawned = self.run_case("RED S9-02\nRED S9-03\n", free=2)
        self.assertEqual((out, spawned), ("handled", ["spawn S9-02 S9 auto", "spawn S9-03 S9 auto"]))

    def test_switch_off_wakes_the_leader(self):
        self.assertEqual(self.run_case("RED S9-02\n", env="COOK2_RED_AUTO_RESPAWN=off"), ("wake", []))

    def test_empty_events_wake_nothing_to_do(self):
        self.assertEqual(self.run_case(""), ("wake", []))


class ReapSessions(unittest.TestCase):
    """reap_sessions: one session per worktree. Every other background session of the worktree, on every account, is stopped and
    removed from the list (owner rule 11/12/2026); kept ids and a foreign session that is working right now are left alone."""

    def run_reap(self, sessions, keep=(), accounts=("acc1",), symlink=False):
        sb = Sandbox(accounts=accounts)
        self.addCleanup(sb.tmp.cleanup)
        link = os.path.join(sb.tmp.name, "wt-link")
        if symlink:
            os.symlink(sb.wt, link)
        table = [{"acc": a, "kind": "background", **dict(s, cwd=s.get("cwd", sb.wt).replace("{link}", link))} for a, s in sessions]
        calls = os.path.join(sb.tmp.name, "calls")
        write_exec(
            os.path.join(sb.bin, "claude"),
            "#!/usr/bin/env bash\n"
            'acc=$(basename "${CLAUDE_CONFIG_DIR:-none}")\n'
            f"if [ \"$1\" = agents ]; then python3 -c 'import json,sys; print(json.dumps([s for s in json.loads(sys.argv[1]) if s[\"acc\"] in (None, sys.argv[2])]))' '{json.dumps(table)}' \"$acc\"; exit 0; fi\n"
            f'echo "$1 $2 $acc" >> {calls}\n',
        )
        script = f"""set -u
HOME={sb.home}; PATH={sb.bin}:$PATH
cook_account_dirs() {{ for d in "$HOME"/.claude "$HOME"/.claude-acc*; do [ -d "$d" ] && echo "$d"; done; }}
log() {{ echo "log: $*" >&2; }}
{_extract("wt_sessions")}
REAP_BUSY_SEEN=""
{_extract("reap_sessions")}
reap_sessions {" ".join(keep)} && echo rc=0 || echo rc=1
"""
        r = subprocess.run(["bash", "-c", script], cwd=sb.wt, capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, 0, r.stderr)
        done = open(calls).read().split("\n")[:-1] if os.path.exists(calls) else []
        return r.stdout.strip(), done

    def test_every_other_session_is_stopped_and_removed(self):
        rc, calls = self.run_reap([(".claude", {"id": "a1", "state": "working", "status": "idle"}), (".claude", {"id": "b2", "state": "done", "status": "idle"})])
        self.assertEqual(rc, "rc=0")
        self.assertEqual(sorted(calls), ["rm a1 .claude", "rm b2 .claude", "stop a1 .claude", "stop b2 .claude"])

    def test_a_stopped_entry_is_only_removed(self):
        # a stopped entry left in the list comes back to life when the owner messages it (S15, 11/12/2026)
        _, calls = self.run_reap([(".claude", {"id": "c3", "state": "stopped", "status": ""})])
        self.assertEqual(calls, ["rm c3 .claude"])

    def test_kept_ids_are_untouched(self):
        _, calls = self.run_reap([(".claude", {"id": "me", "state": "working", "status": "idle"}), (".claude", {"id": "old", "state": "done", "status": "idle"})], keep=("me",))
        self.assertEqual(sorted(calls), ["rm old .claude", "stop old .claude"])

    def test_a_working_foreign_session_is_left_for_later(self):
        rc, calls = self.run_reap([(".claude", {"id": "chat", "state": "working", "status": "busy"})])
        self.assertEqual(rc, "rc=1")
        self.assertEqual(calls, [])

    def test_every_account_with_its_own_config_dir(self):
        _, calls = self.run_reap([(".claude-acc1", {"id": "x1", "state": "stopped"}), (".claude", {"id": "x0", "state": "stopped"})])
        self.assertEqual(sorted(calls), ["rm x0 .claude", "rm x1 .claude-acc1"])

    def test_other_worktrees_and_interactive_sessions_are_ignored(self):
        _, calls = self.run_reap([(".claude", {"id": "sib", "state": "done", "cwd": "/elsewhere"}), (".claude", {"id": "term", "state": "working", "kind": "interactive"})])
        self.assertEqual(calls, [])

    def test_a_symlinked_session_cwd_still_matches_the_worktree(self):
        rc, calls = self.run_reap([(".claude", {"id": "link1", "state": "done", "status": "idle", "cwd": "{link}"})], symlink=True)
        self.assertEqual(rc, "rc=0")
        self.assertEqual(sorted(calls), ["rm link1 .claude", "stop link1 .claude"])

    def test_a_symlinked_subdirectory_of_the_worktree_matches(self):
        _, calls = self.run_reap([(".claude", {"id": "link2", "state": "done", "status": "idle", "cwd": "{link}/.cook2"})], symlink=True)
        self.assertEqual(sorted(calls), ["rm link2 .claude", "stop link2 .claude"])

    def test_a_session_without_cwd_is_ignored(self):
        rc, calls = self.run_reap([(".claude", {"id": "nocwd", "state": "done", "status": "idle", "cwd": ""})])
        self.assertEqual((rc, calls), ("rc=0", []))


class OtherBusy(unittest.TestCase):
    """other_busy: another busy Claude session of this checkout blocks a new one; paths are compared as physical paths."""

    def run_case(self, sessions, symlink=False):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        wt = os.path.join(tmp.name, "wt")
        os.makedirs(wt)
        link = os.path.join(tmp.name, "wt-link")
        if symlink:
            os.symlink(wt, link)
        bindir = os.path.join(tmp.name, "bin")
        os.makedirs(bindir)
        table = json.dumps([dict(s, cwd=s.get("cwd", wt).replace("{link}", link).replace("{wt}", wt)) for s in sessions])
        write_exec(
            os.path.join(bindir, "claude"),
            "#!/usr/bin/env bash\n"
            f"[ \"$1\" = agents ] && {{ echo '{table}'; exit 0; }}\n"
            "exit 0\n",
        )
        script = f"""set -u
PATH={bindir}:$PATH
SESSION=cur
{_extract("other_busy")}
other_busy && echo busy || echo free
"""
        r = subprocess.run(["bash", "-c", script], cwd=wt, capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout.strip()

    def test_a_symlinked_session_cwd_still_counts_as_busy(self):
        out = self.run_case([{"cwd": "{link}", "status": "busy", "sessionId": "other"}], symlink=True)
        self.assertEqual(out, "busy")

    def test_a_session_without_cwd_is_not_busy(self):
        out = self.run_case([{"cwd": "", "status": "busy", "sessionId": "other"}])
        self.assertEqual(out, "free")

    def test_a_sibling_path_with_the_same_prefix_is_not_busy(self):
        out = self.run_case([{"cwd": "{wt}-extra", "status": "busy", "sessionId": "other"}])
        self.assertEqual(out, "free")


class LeaderContinue(unittest.TestCase):
    """wake_leader / leader_continue / leader_plan with the real resume-check.py: the leader goes on in the SAME conversation, compacted
    in place when large; a fresh session only when nothing can be continued (owner rule 11/12/2026)."""

    def run_case(self, *, ctx=84000, transcript=True, launch_ok=True, orch="claude", resume_env=None, session="sess-old", saved=None):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        proj = os.path.join(tmp.name, "proj")
        d = os.path.join(tmp.name, "runner")
        os.makedirs(proj)
        os.makedirs(d)
        uuid = session or saved
        if transcript and uuid:
            with open(os.path.join(proj, uuid + ".jsonl"), "w") as f:
                f.write(json.dumps({"type": "assistant", "message": {"content": [{"type": "text", "text": "parked"}], "usage": {"input_tokens": ctx}}}) + "\n")
        if saved:
            with open(os.path.join(d, "leader-session"), "w") as f:
                f.write(saved + "\n")
        calls = os.path.join(tmp.name, "calls")
        funcs = "\n".join(_extract(n) for n in ("is_leader", "leader_plan", "leader_continue", "leader_prompt", "wake_leader"))
        script = f"""set -u
SRC='{ROOT}'; PROJDIR={proj}; DIR={d}; TARGET=S9; MERGE_MODE=auto; COOK2_LANE_OF=''; ORCH={orch}
SESSION='{session or ""}'; SHORT='{"old1" if session else ""}'; RESUME_SIG=""; LEADER_IDLE_POLLS=0; WAKE_HINT=""
cook2_is_sprint() {{ [[ "$1" =~ ^S[0-9]+$ ]]; }}
log() {{ echo "log: $*" >> {calls}; }}
prep_hint() {{ :; }}
dump_output() {{ echo "parked"; }}
claude() {{ echo "claude $*" >> {calls}; }}
leader_compact() {{ echo "compact $1" >> {calls}; SESSION=compacted-$1; }}
leader_native_forget() {{ echo "native_forget" >> {calls}; }}
leader_native_continue() {{ echo "native_continue" >> {calls}; return 1; }}
launch_claude() {{ echo "launch resume='${{2:-}}' prompt='$1'" >> {calls}; {"SHORT=new1; SESSION=${2:-fresh}; return 0" if launch_ok else '[ -z "${2:-}" ] || return 1; SHORT=new1; SESSION=fresh'}; }}
close_session() {{ echo "close $1" >> {calls}; }}
lock_release() {{ echo "lock_release" >> {calls}; }}
start_session() {{ echo "start_session hint=$WAKE_HINT" >> {calls}; SESSION=fresh; SHORT=s2; }}
{funcs}
wake_leader "do-the-tick"
echo "final SESSION=$SESSION sig=${{RESUME_SIG:+set}}" >> {calls}
"""
        env = {k: v for k, v in os.environ.items() if not k.startswith("COOK2_")}
        if resume_env:
            env["COOK2_LEADER_RESUME"] = resume_env
        r = subprocess.run(["bash", "-c", script], capture_output=True, text=True, timeout=30, env=env)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        with open(calls) as f:
            return f.read()

    def test_wake_continues_the_same_conversation(self):
        out = self.run_case()
        self.assertIn("launch resume='sess-old'", out)
        self.assertIn("Tiếp tục phiên leader S9 auto", out)
        self.assertIn("do-the-tick", out)
        self.assertIn("claude stop old1", out)
        self.assertNotIn("start_session", out)
        self.assertIn("sig=set", out)  # the main loop waits for a NEW reply

    def test_a_cold_or_old_session_is_still_continued(self):
        # no quiet-time limit any more: one leader session for the whole sprint
        self.assertNotIn("start_session", self.run_case(ctx=1000))

    def test_large_context_is_compacted_then_continued(self):
        out = self.run_case(ctx=130000)
        self.assertIn("compact sess-old", out)
        self.assertIn("launch resume='compacted-sess-old'", out)
        self.assertNotIn("start_session", out)

    def test_saved_id_is_used_when_the_runner_has_none(self):
        out = self.run_case(session=None, saved="sess-saved")
        self.assertIn("launch resume='sess-saved'", out)

    def test_failed_resume_opens_exactly_one_fresh_session(self):
        out = self.run_case(launch_ok=False)
        self.assertEqual(out.count("launch resume='sess-old'"), 1)
        self.assertEqual(out.count("start_session"), 1)
        self.assertIn("start_session hint=do-the-tick", out)

    def test_nothing_to_continue_opens_a_fresh_session(self):
        self.assertIn("start_session", self.run_case(transcript=False))
        self.assertIn("start_session", self.run_case(orch="opencode"))
        self.assertIn("start_session", self.run_case(resume_env="off"))


class OpenCodeLeaderRetention(unittest.TestCase):
    """The OpenCode leader keeps ONE explicit native SID across normal wakes (never --continue/--last) and renews only when the
    retained session is missing, incompatible with the current route, or past the configured call/context budget."""

    SID = "ses_Leader123abc"
    VERSION = "1.19.6"

    def harness(self, *, bound=True, export_rc=0, calls=0, context=0, model="deepseek-v4.1-flash",
                resume_env=None):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        wt = os.path.join(tmp.name, "wt")
        runner = os.path.join(wt, ".cook2", "S9", "runner")
        os.makedirs(runner)
        bindir = os.path.join(tmp.name, "bin")
        os.makedirs(bindir)
        fake = os.path.join(bindir, "opencode")
        write_exec(fake, "#!/bin/sh\n"
                         '[ "$1" = --version ] && { echo ' + self.VERSION + '; exit 0; }\n'
                         '[ "$1" = export ] && exit "${FAKE_EXPORT_RC:-0}"\n'
                         "exit 0\n")
        identity = os.path.join(tmp.name, "identity.json")
        with open(identity, "w") as f:
            json.dump({"provider": "opencode-go", "model": "deepseek-v4.1-flash"}, f)
        regfile = os.path.join(runner, "leader-native.json")
        if bound:
            bind = subprocess.run([sys.executable, os.path.join(ROOT, "scripts", "wfcoc", "jev-session.py"),
                                   "leader-bind", "--file", regfile, "--target", "S9", "--sid", self.SID,
                                   "--identity", identity, "--version", self.VERSION],
                                  capture_output=True, text=True)
            self.assertEqual(bind.returncode, 0, bind.stderr)
            if calls or context:
                events = os.path.join(tmp.name, "events.jsonl")
                with open(events, "w") as f:
                    for i in range(calls or (1 if context else 0)):
                        f.write(json.dumps({"type": "step_start", "sessionID": self.SID,
                                            "part": {"id": "seed%d" % i}}) + "\n")
                        f.write(json.dumps({"type": "step_finish", "sessionID": self.SID, "part": {
                            "id": "fseed%d" % i, "tokens": {"input": context, "output": 1,
                                                            "cache": {"read": 0, "write": 0}}}}) + "\n")
                account = subprocess.run([sys.executable, os.path.join(ROOT, "scripts", "wfcoc", "jev-session.py"),
                                          "leader-account", "--file", regfile, "--target", "S9", "--turn", "seed",
                                          "--sid", self.SID, "--events", events],
                                         capture_output=True, text=True)
                self.assertEqual(account.returncode, 0, account.stderr)
        calls_file = os.path.join(tmp.name, "calls")
        funcs = "\n".join(_extract(n) for n in (
            "is_leader", "leader_native", "leader_native_plan", "leader_native_forget",
            "leader_native_continue", "leader_continue"))
        script = f"""set -u
SRC='{ROOT}'; DIR='{runner}'; TARGET=S9; MERGE_MODE=auto; COOK2_LANE_OF=''; ORCH=opencode
SESSION=''; SHORT=''; LEADER_IDLE_POLLS=0; RESUME_SIG=''; RULES_HINT=''
LEADER_NATIVE="$DIR/leader-native.json"; LEADER_NATIVE_MAX_CALLS=5; LEADER_NATIVE_CONTEXT=120000
OC_MAX_CALLS=100; COOK2_OC_BIN='{fake}'; CALLS='{calls_file}'
cook2_is_sprint() {{ [[ "$1" =~ ^S[0-9]+$ ]]; }}
oc_orch_route() {{ echo "opencode-go {model}"; }}
oc_budget_note() {{ :; }}
oc_start() {{ echo "oc_start sid=${{2:-none}}" >> "$CALLS"; SHORT=oc-new; SESSION=${{2:-}}; return 0; }}
oc_close() {{ echo "oc_close $1" >> "$CALLS"; }}
oc_alive() {{ return 1; }}
leader_native_account_all() {{ :; }}
log() {{ echo "log: $*" >> "$CALLS"; }}
leader_prompt() {{ echo "P $1"; }}
rules_mark() {{ echo "rules_mark" >> "$CALLS"; }}
orch_refresh() {{ :; }}
{funcs}
leader_continue "wake-text"; echo "rc=$?" >> "$CALLS"
python3 '{ROOT}/scripts/wfcoc/jev-session.py' leader-usage --file "$LEADER_NATIVE" --target S9 >> "$CALLS"
"""
        env = {k: v for k, v in os.environ.items() if not k.startswith("COOK2_") and k != "FAKE_EXPORT_RC"}
        env["FAKE_EXPORT_RC"] = str(export_rc)
        if resume_env:
            env["COOK2_LEADER_RESUME"] = resume_env
        r = subprocess.run(["bash", "-c", script], capture_output=True, text=True, timeout=30, env=env)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        with open(calls_file) as f:
            return f.read()

    def test_a_normal_wake_resumes_the_retained_native_session(self):
        out = self.harness()
        self.assertIn("oc_start sid=" + self.SID, out)
        self.assertIn("rc=0", out)
        self.assertIn('"sid": "' + self.SID + '"', out)       # still retained for the next wake
        self.assertNotIn("--continue", out)
        self.assertNotIn("--last", out)

    def test_no_retained_session_opens_fresh(self):
        out = self.harness(bound=False)
        self.assertIn("rc=1", out)
        self.assertNotIn("oc_start sid=", out)

    def test_a_missing_native_session_renews_and_releases_the_binding(self):
        out = self.harness(export_rc=1)
        self.assertIn("rc=1", out)
        self.assertIn('"sid": null', out)

    def test_call_budget_renews_and_releases_the_binding(self):
        out = self.harness(calls=5)
        self.assertIn("rc=1", out)
        self.assertIn('"sid": null', out)

    def test_context_budget_renews(self):
        out = self.harness(context=130000)
        self.assertIn("rc=1", out)
        self.assertIn('"sid": null', out)

    def test_a_changed_route_renews(self):
        out = self.harness(model="glm-5.3")                   # the retained session ran another model
        self.assertIn("rc=1", out)
        self.assertIn('"sid": null', out)

    def test_the_owner_opt_out_still_opens_fresh(self):
        out = self.harness(resume_env="off")
        self.assertIn("rc=1", out)
        self.assertNotIn("oc_start sid=" + self.SID, out)


class StartLeader(unittest.TestCase):
    """start_leader on a runner restart: the saved leader conversation goes on (new rules handed over as a diff); fresh only when there
    is nothing to continue."""

    def harness(self, *, prev, rules_changed=False, with_rev=True, resume_ok=True, lane="", orch="claude"):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        wt = os.path.join(tmp.name, "wt")
        d = os.path.join(wt, ".cook2", "S9", "runner")
        os.makedirs(os.path.join(wt, ".claude", "skills", "workflow-stable"))
        os.makedirs(d)
        subprocess.run(["git", "init", "-q", wt], check=True)
        for rel in (".claude/skills/workflow-stable/SKILL.md", "CLAUDE.md"):
            with open(os.path.join(wt, rel), "w") as f:
                f.write("rules v1\n")
        g = ["git", "-C", wt, "-c", "user.name=t", "-c", "user.email=t@t"]
        subprocess.run(g + ["add", "-A"], check=True)
        subprocess.run(g + ["commit", "-qm", "v1"], check=True)
        calls = os.path.join(tmp.name, "calls")
        funcs = "\n".join(_extract(n) for n in ("is_leader", "rules_hash", "rules_mark", "remember_leader_session", "leader_prompt", "start_leader"))
        script = f"""set -u
WT={wt}; DIR={d}; TARGET=S9; MERGE_MODE=auto; COOK2_LANE_OF={lane!r}; SESSION=""; SHORT=""; ORCH={orch}; TICK_WOKE=0
log() {{ echo "log: $*" >> {calls}; }}
cook2_is_sprint() {{ [[ "$1" =~ ^S[0-9]+$ ]]; }}
orch_refresh() {{ :; }}
prep_hint() {{ :; }}
leader_native_forget() {{ echo "native_forget" >> {calls}; }}
leader_native_bind() {{ return 1; }}
leader_continue() {{ echo "continue SESSION=$SESSION prompt=$1" >> {calls}; {"SESSION=$SESSION; SHORT=s1; return 0" if resume_ok else "return 1"}; }}
start_session() {{ echo "start_session" >> {calls}; SESSION=fresh; SHORT=s2; remember_leader_session; }}
{funcs}
{"" if prev is None else f"SESSION={prev}; SHORT=s0; remember_leader_session; SESSION=''; SHORT=''"}
{"" if with_rev else "rm -f $DIR/leader-rules-rev"}
{"echo 'rules v2' >> $WT/CLAUDE.md; " + " ".join(g[:1]) + " -C $WT -c user.name=t -c user.email=t@t commit -qam v2" if rules_changed else ""}
start_leader
echo "final SESSION=$SESSION woke=$TICK_WOKE" >> {calls}
"""
        env = {k: v for k, v in os.environ.items() if not k.startswith("COOK2_")}
        r = subprocess.run(["bash", "-c", script], capture_output=True, text=True, timeout=30, env=env)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        with open(calls) as f:
            return f.read(), d

    def test_restart_continues_the_saved_leader(self):
        out, _ = self.harness(prev="prev111")
        self.assertIn("continue SESSION=prev111", out)
        self.assertIn("Runner vừa khởi động lại", out)
        self.assertNotIn("Luật", out)
        self.assertNotIn("start_session", out)
        self.assertNotIn("woke=0", out)  # the park that follows does not ping the owner

    def test_changed_rules_are_handed_over_as_a_diff(self):
        out, d = self.harness(prev="prev111", rules_changed=True)
        self.assertIn("continue SESSION=prev111", out)
        self.assertIn("git diff", out)
        self.assertNotIn("start_session", out)
        import hashlib

        with open(os.path.join(d, "leader-rules")) as f:  # the session now knows the new rules
            self.assertEqual(f.read().strip(), hashlib.sha1(b"rules v1\nrules v1\nrules v2\n").hexdigest())

    def test_changed_rules_without_a_commit_mark_reread_two_files(self):
        out, _ = self.harness(prev="prev111", rules_changed=True, with_rev=False)
        self.assertIn("continue SESSION=prev111", out)
        self.assertIn("ref/leader.md", out)

    def test_no_saved_session_opens_a_fresh_one(self):
        out, _ = self.harness(prev=None)
        self.assertIn("start_session", out)
        self.assertNotIn("continue", out)

    def test_an_opencode_restart_continues_the_retained_native_session(self):
        # No Claude leader-session file exists for an OpenCode leader: its retained native SID is the one to continue.
        out, _ = self.harness(prev=None, orch="opencode")
        self.assertIn("continue SESSION=", out)
        self.assertNotIn("start_session", out)

    def test_failed_continue_opens_exactly_one_fresh_session(self):
        out, _ = self.harness(prev="prev111", resume_ok=False)
        self.assertEqual(out.count("continue SESSION"), 1)
        self.assertEqual(out.count("start_session"), 1)

    def test_a_lane_never_writes_leader_session(self):
        out, d = self.harness(prev="prev111", lane="S9")
        self.assertFalse(os.path.exists(os.path.join(d, "leader-session")))
        self.assertFalse(os.path.exists(os.path.join(d, "leader-rules")))
        self.assertIn("start_session", out)


class RotateKeepsTheLeader(unittest.TestCase):
    """rotate (a session that died, a limit, a network error, a stall): the leader continues its conversation; a lane opens its next
    session from the short sprint report."""

    def run_case(self, *, target="S9", lane="", cont_ok=True, budget=False):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        calls = os.path.join(tmp.name, "calls")
        script = f"""set -u
cd {tmp.name}; TARGET={target}; COOK2_LANE_OF={lane!r}; MERGE_MODE=auto; STARTED=0; OC_MAX_ROTATIONS=12; BUDGET_ROTATION={"1" if budget else '""'}; budget_count=0; same_sig=""; same_count=0
HANDOFF={tmp.name}/handoff; SHORT=s1; SESSION=u1; NOTES_HINT=""
cook2_is_sprint() {{ [[ "$1" =~ ^S[0-9]+$ ]]; }}
state_field() {{ echo x; }}
log() {{ echo "log: $*" >> {calls}; }}
prep_hint() {{ :; }}
leader_native_forget() {{ echo "native_forget" >> {calls}; }}
close_session() {{ echo "close $1" >> {calls}; }}
cleanup_leftovers() {{ :; }}
unpark() {{ :; }}
notify() {{ echo "notify $1" >> {calls}; }}
leader_continue() {{ echo "continue" >> {calls}; {"return 0" if cont_ok else "return 1"}; }}
start_session() {{ echo "start_session" >> {calls}; }}
{_extract("is_leader")}
{_extract("leader_prompt")}
{_extract("rotate")}
rotate "phiên kết thúc bất thường"
"""
        r = subprocess.run(["bash", "-c", script], capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        with open(calls) as f:
            return f.read()

    def test_leader_continues(self):
        out = self.run_case()
        self.assertIn("continue", out)
        self.assertNotIn("start_session", out)
        self.assertNotIn("native_forget", out)

    def test_a_budget_handoff_renews_the_leader_instead_of_resuming_a_spent_session(self):
        out = self.run_case(budget=True, cont_ok=False)
        self.assertIn("native_forget", out)
        self.assertEqual(out.count("start_session"), 1)

    def test_leader_falls_back_to_one_fresh_session(self):
        out = self.run_case(cont_ok=False)
        self.assertEqual(out.count("start_session"), 1)

    def test_lane_opens_its_next_session(self):
        out = self.run_case(target="S9-01", lane="S9")
        self.assertNotIn("continue", out)
        self.assertIn("start_session", out)


class SessionLock(unittest.TestCase):
    """One session lock per target (owner rule 11/12/2026): no new session while the holder is alive; a lane reports it to its
    leader (<main>/.cook2/locks/<task>), and the lock is freed only once the holder is really gone."""

    def run_lock(self, body, *, alive_pid=None, listed=None, lane="S9"):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        d, main, calls = os.path.join(tmp.name, "runner"), os.path.join(tmp.name, "main"), os.path.join(tmp.name, "calls")
        os.makedirs(d); os.makedirs(main)
        funcs = "\n".join(_extract(n) for n in ("lock_holder_alive", "lock_take", "lock_release", "lock_wait"))
        script = f"""set -u
unset CLAUDE_CONFIG_DIR
DIR={d}; MAIN={main}; TARGET=S9-01; COOK2_LANE_OF='{lane}'; SHORT=new1; COOK2_LOCK_POLL=1; COOK2_LOCK_RELEASE_WAIT=1
LOCKF="$DIR/session.lock"
log() {{ echo "log: $*" >> {calls}; }}
notify() {{ echo "notify: $*" >> {calls}; }}
session_field() {{ echo 4242; }}
reap_sessions() {{ echo "reap" >> {calls}; }}
claude() {{ echo '{json.dumps(listed or [])}'; }}
{funcs}
{body}
"""
        r = subprocess.run(["bash", "-c", script], capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        out = open(calls).read() if os.path.exists(calls) else ""
        return r.stdout, out, d, main

    def test_take_writes_the_holder(self):
        stdout, _, d, _ = self.run_lock('lock_take; cat "$LOCKF"')
        self.assertTrue(stdout.startswith("new1 - 4242 "))

    def test_a_dead_holder_frees_the_lock_at_once(self):
        stdout, calls, _, _ = self.run_lock('echo "old - 99999999 t" > "$LOCKF"; lock_wait; [ -e "$LOCKF" ] && echo held || echo free')
        self.assertIn("free", stdout)
        self.assertNotIn("locks", calls)

    def test_a_live_holder_blocks_and_is_reported_to_the_leader(self):
        # the holder's process lives until the background sleep ends: lock_wait reports once, then opens when it is gone
        body = '(exec -a claude sleep 6) & h=$!; echo "old - $h t" > "$LOCKF"; (sleep 4; cat "$MAIN/.cook2/locks/S9-01" > "$DIR/seen") & lock_wait; echo waited; cat "$DIR/seen"; ls "$MAIN/.cook2/locks"'
        stdout, calls, _, _ = self.run_lock(body)
        self.assertIn("waited", stdout)
        self.assertIn("phiên old", stdout)          # the leader's event file existed while waiting
        self.assertNotIn("S9-01\n", stdout.split("waited")[1].split("phiên")[0])
        self.assertEqual(calls.count("chưa mở phiên mới"), 1)
        self.assertNotIn("notify", calls)

    def test_a_leader_holder_is_reported_to_the_owner(self):
        body = '(exec -a claude sleep 4) & h=$!; echo "old - $h t" > "$LOCKF"; lock_wait'
        _, calls, _, main = self.run_lock(body, lane="")
        self.assertIn("notify: ", calls)
        self.assertFalse(os.path.exists(os.path.join(main, ".cook2", "locks", "S9-01")))

    def test_release_keeps_the_lock_while_the_holder_lives(self):
        body = '(exec -a claude sleep 5) & h=$!; echo "old - $h t" > "$LOCKF"; lock_release && echo released || echo kept; kill $h'
        stdout, _, _, _ = self.run_lock(body)
        self.assertIn("kept", stdout)

    def test_a_listed_stopped_entry_without_process_is_not_alive(self):
        stdout, _, _, _ = self.run_lock('echo "old - - t" > "$LOCKF"; lock_holder_alive && echo alive || echo gone', listed=[{"id": "old", "state": "done", "pid": None}])
        self.assertIn("gone", stdout)


class LockAdopt(unittest.TestCase):
    """A runner that starts while its target's lock holder lives adopts that session instead of opening one, for a leader as for a
    lane; reap_sessions never sweeps the holder (owner rule 11/12/2026: a second leader/task session only after the open one is closed)."""

    def run_case(self, body, holder_cfg="-", lane=""):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        d = os.path.join(tmp.name, "runner"); os.makedirs(d)
        funcs = "\n".join(_extract(n) for n in ("is_leader", "lock_holder_alive", "lock_holder_short", "lock_adopt", "reap_sessions"))
        script = f"""set -u
DIR={d}; TARGET=S9; COOK2_LANE_OF='{lane}'; LOCKF="$DIR/session.lock"; REAP_BUSY_SEEN=""; unset CLAUDE_CONFIG_DIR
cook2_is_sprint() {{ [[ "$1" =~ ^S[0-9]+$ ]]; }}
log() {{ echo "log: $*"; }}
session_field() {{ echo "uuid-of-$1"; }}
wt_sessions() {{ printf '.claude\tholder\tworking\tidle\t-\n.claude\tstale\tdone\tidle\t-\n'; }}
claude() {{ echo "claude $*" >> $DIR/calls; }}
(exec -a claude sleep 5) & h=$!
echo "holder {holder_cfg} $h t" > "$LOCKF"
{funcs}
{body}
kill $h 2>/dev/null
"""
        r = subprocess.run(["bash", "-c", script], capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout, d

    def test_the_leader_adopts_the_open_session(self):
        out, d = self.run_case('lock_adopt && echo "adopted SHORT=$SHORT SESSION=$SESSION"')
        self.assertIn("adopted SHORT=holder SESSION=uuid-of-holder", out)
        self.assertEqual(open(os.path.join(d, "leader-session")).read().strip(), "uuid-of-holder")

    def test_a_lane_adopts_too(self):
        out, d = self.run_case('lock_adopt && echo "adopted $SHORT"', lane="S9")
        self.assertIn("adopted holder", out)
        self.assertFalse(os.path.exists(os.path.join(d, "leader-session")))

    def test_another_account_is_not_adopted(self):
        out, _ = self.run_case('lock_adopt && echo adopted || echo waits', holder_cfg="/x/.claude-acc2")
        self.assertIn("waits", out)

    def test_startup_cleans_helpers_only_when_nothing_is_adopted(self):
        # an adopted lane keeps its running phase.sh / claude -p and its handoff (review of #1722, A1)
        src = open(os.path.join(ROOT, "scripts/cook2-runner.sh")).read()
        i = src.index('if [ -z "$(lock_holder_short)" ]; then\n  cleanup_leftovers\n')
        self.assertLess(i, src.index("if lock_adopt; then"))

    def test_reap_never_sweeps_the_holder(self):
        _, d = self.run_case("reap_sessions")
        calls = open(os.path.join(d, "calls")).read()
        self.assertNotIn("holder", calls)
        self.assertIn("claude rm stale", calls)


class SessionLockPidReuse(SessionLock):
    """Only the cases below; the parent's tests are not run twice."""
    def test_take_writes_the_holder(self): pass
    def test_a_dead_holder_frees_the_lock_at_once(self): pass
    def test_a_live_holder_blocks_and_is_reported_to_the_leader(self): pass
    def test_a_leader_holder_is_reported_to_the_owner(self): pass
    def test_release_keeps_the_lock_while_the_holder_lives(self): pass
    def test_a_listed_stopped_entry_without_process_is_not_alive(self): pass

    def test_a_reused_pid_that_is_not_claude_does_not_hold_the_lock(self):
        stdout, _, _, _ = self.run_lock('sleep 5 & h=$!; echo "old - $h t" > "$LOCKF"; lock_holder_alive && echo alive || echo gone; kill $h')
        self.assertIn("gone", stdout)


class LeaderHold(unittest.TestCase):
    """leader_hold: a leader parks instead of exiting (owner rule 11/12/2026); a lane runner gets 1 and its caller notifies and exits."""

    def run_hold(self, lane):
        script = f"""set -u
TARGET=S9; COOK2_LANE_OF='{lane}'; MAX_HOURS=1; SHORT=abc; SESSION=uuid; parked=""; fails=3; net_fails=2; same_count=4; empty=9
cook2_is_sprint() {{ [[ "$1" =~ ^S[0-9]+$ ]]; }}
notify() {{ echo "notify: $*"; }}
close_session() {{ echo "close $1"; }}
{_extract("is_leader")}
{_extract("leader_hold")}
leader_hold "boom" && echo "rc=0 parked=$parked SHORT=$SHORT fails=$fails empty=$empty" || echo "rc=1 SHORT=$SHORT"
"""
        r = subprocess.run(["bash", "-c", script], capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout

    def test_a_leader_parks_and_keeps_running(self):
        out = self.run_hold("")
        self.assertIn("close giữ leader", out)
        self.assertIn("rc=0 parked=hold SHORT= fails=0 empty=0", out)
        self.assertNotIn("-watch", out)

    def test_a_lane_runner_is_left_to_its_caller(self):
        out = self.run_hold("S9")
        self.assertIn("rc=1 SHORT=abc", out)
        self.assertNotIn("notify", out)


class LeaderCompact(unittest.TestCase):
    """leader_compact requires a NEW compact boundary (the same id is resumed, so an old one may be there) and never leaves the
    compacting session running when it fails."""

    def run_compact(self, adds_boundary):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        tr = os.path.join(tmp.name, "uuid.jsonl")
        with open(tr, "w") as f:
            f.write(json.dumps({"type": "system", "subtype": "compact_boundary"}) + "\n")
        add = f"echo '{{\"subtype\":\"compact_boundary\"}}' >> {tr}" if adds_boundary else ":"
        script = f"""set -u
PROJDIR={tmp.name}; TARGET=S9; MERGE_MODE=auto; SHORT=""; SESSION=""
sleep() {{ :; }}
log() {{ echo "log: $*"; }}
claude() {{ echo "claude $*" >> {tmp.name}/calls; }}
lock_release() {{ echo "lock_release"; }}
session_field() {{ case "$2" in sessionId) echo uuid ;; status) echo idle ;; esac; }}
launch_claude() {{ SHORT=c1; SESSION=uuid; {add}; }}
{_extract("boundaries")}
{_extract("leader_compact")}
leader_compact uuid && echo "rc=0 SESSION=$SESSION SHORT=$SHORT" || echo "rc=1 SHORT=$SHORT"
cat {tmp.name}/calls 2>/dev/null
"""
        r = subprocess.run(["bash", "-c", script], capture_output=True, text=True, timeout=60)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout

    def test_an_old_boundary_alone_is_a_failure_and_the_session_is_closed(self):
        out = self.run_compact(False)
        self.assertIn("rc=1 SHORT=", out)
        self.assertIn("claude stop c1", out)
        self.assertIn("claude rm c1", out)
        self.assertIn("lock_release", out)

    def test_a_new_boundary_is_a_success(self):
        out = self.run_compact(True)
        self.assertIn("rc=0 SESSION=uuid SHORT=", out)


class PhaseSingleRun(unittest.TestCase):
    """common.sh cook2_single: one phase.sh per task; a second caller exits 75 at once, a dead holder's lock is taken over."""

    def run_single(self, pre=""):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        lines = open(os.path.join(ROOT, "scripts/workflow-stable/common.sh")).read()
        start = lines.index("# Files and lock dirs removed"); end = lines.index("\n}\n", lines.index("cook2_single()")) + 3
        script = f"""set -u
COOK2_ROOT={tmp.name}; COOK2_SPRINT=S9
. '{ROOT}/scripts/cook2-lib.sh'
cook2_now() {{ echo now; }}
{lines[start:end]}
{pre}
cook2_single phase-S9-01 "phase p1"
echo got-it
"""
        return subprocess.run(["bash", "-c", script], capture_output=True, text=True, timeout=30), tmp.name

    def test_first_caller_holds_and_frees_on_exit(self):
        r, root = self.run_single()
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("got-it", r.stdout)
        self.assertFalse(os.path.lexists(os.path.join(root, ".cook2/S9/lock-phase-S9-01")))

    def test_second_caller_exits_75_without_running(self):
        pre = 'mkdir -p "$COOK2_ROOT/.cook2/S9/lock-phase-S9-01"; sleep 30 & echo $! > "$COOK2_ROOT/.cook2/S9/lock-phase-S9-01/pid"; trap "kill $! 2>/dev/null" EXIT'
        r, _ = self.run_single(pre)
        self.assertEqual(r.returncode, 75)
        self.assertNotIn("got-it", r.stdout)
        self.assertIn("KHÔNG chạy lần hai", r.stderr)

    def test_a_dead_holder_is_taken_over(self):
        pre = 'mkdir -p "$COOK2_ROOT/.cook2/S9/lock-phase-S9-01"; echo 99999999 > "$COOK2_ROOT/.cook2/S9/lock-phase-S9-01/pid"'
        r, _ = self.run_single(pre)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("got-it", r.stdout)


class GateSingleRun(unittest.TestCase):
    """task-gate.sh / sprint-gate.sh / sprint-gate-run.sh: one run per task or sprint, machine-wide; a second call exits 75
    before any work (owner rule 11/12/2026)."""

    def held(self, name):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        holder = subprocess.Popen(["sleep", "30"])
        self.addCleanup(holder.kill)
        return tmp, holder.pid

    def test_task_and_sprint_gates_take_the_machine_wide_lock_before_any_work(self):
        for f, name in (("task-gate.sh", "task-gate-$T"), ("sprint-gate.sh", "sprint-gate-$T")):
            src = open(os.path.join(ROOT, "scripts/workflow-stable", f)).read()
            i = src.index('cook2_single "%s"' % name)
            self.assertIn('"$main/.cook2/gate-locks"', src[i:i + 120])
            self.assertLess(i, src.index("git fetch -q origin"), f)
            self.assertNotIn("trap 'rm -rf \"$GATES\"' EXIT", src, f)   # would drop the lock's cleanup trap

    def run_block(self, main, tail):
        src = open(os.path.join(ROOT, "scripts/workflow-stable/sprint-gate-run.sh")).read()
        i = src.index("# ONE SPRINT GATE RUN AT A TIME")
        end = src.index("\nfi\n", src.index("sprint-gate.sh). KHÔNG", i)) + 4
        script = f". '{ROOT}/scripts/cook2-lib.sh'\ncook_main() {{ echo {main}; }}\nSPRINT=S9\n{src[i:end]}\n{tail}\n"
        return subprocess.run(["bash", "-c", script], capture_output=True, text=True, timeout=30)

    def test_sprint_gate_run_refuses_while_the_gate_runs(self):
        tmp, pid = self.held("sprint-gate-S9")
        main = os.path.join(tmp.name, "main")
        lock = os.path.join(main, ".cook2/gate-locks/lock-sprint-gate-S9")
        os.makedirs(lock)
        with open(os.path.join(lock, "pid"), "w") as f:
            f.write(str(pid))
        r = self.run_block(main, "echo ran")
        self.assertEqual(r.returncode, 75, r.stdout + r.stderr)
        self.assertNotIn("ran", r.stdout)

    def test_two_callers_never_both_hold_the_lock(self):
        # 150 rounds of two callers racing for a lock left by a dead process: never both inside (review of #1728)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        out = os.path.join(tmp.name, "out")
        script = f""". '{ROOT}/scripts/cook2-lib.sh'
L={tmp.name}/lock
one() {{ bash -c ". '{ROOT}/scripts/cook2-lib.sh'; if cook_lock $L >/dev/null; then echo in >> $1; sleep 0.05; cook_unlock $L; fi"; }}
for r in $(seq 1 150); do
  ln -sfn 99999999 $L; : > {out}.$r
  one {out}.$r & one {out}.$r & wait
  echo "$(grep -c in {out}.$r)" >> {out}
done
"""
        r = subprocess.run(["bash", "-c", script], capture_output=True, text=True, timeout=240)
        self.assertEqual(r.returncode, 0, r.stderr)
        counts = open(out).read().split()
        self.assertEqual(len(counts), 150)
        self.assertNotIn("2", counts)
        self.assertIn("1", counts)

    def test_sprint_gate_run_takes_over_a_dead_lock(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        main = os.path.join(tmp.name, "main")
        lock = os.path.join(main, ".cook2/gate-locks/lock-sprint-gate-run-S9")
        os.makedirs(lock)
        with open(os.path.join(lock, "pid"), "w") as f:
            f.write("99999999")
        r = self.run_block(main, 'echo "$(cook_lock_pid "$RUNLOCK") me=$$"')
        self.assertEqual(r.returncode, 0, r.stderr)
        got, me = r.stdout.split(" me=")
        self.assertEqual(got.strip(), me.strip())


class FixTaskScript(unittest.TestCase):
    """fix-task.sh: the new row/section and id; join/list/rerun of the waits."""

    def snippet(self, n):
        src = open(os.path.join(ROOT, "scripts/workflow-stable/fix-task.sh")).read()
        return src.split("<<'PY'")[n].split("\nPY\n")[0].split("\n", 1)[1]

    def test_next_id_and_row_follow_the_table_layout(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        f = os.path.join(tmp.name, "S9.md")
        with open(f, "w", encoding="utf-8") as fh:
            fh.write("# S9\n\n| ID | Task | Phụ thuộc | Vùng nhạy cảm | Rủi ro | Độ phức tạp | Trạng thái |\n| --- | --- | --- | --- | --- | --- | --- |\n"
                     "| S9-01 | a | — | — | R1 | thấp | done |\n| S9-14 | b | S9-01 | — | R2 | cao | todo |\n\n## S9-01: a\n\nx\n")
        r = subprocess.run(["python3", "-c", self.snippet(1), f, "S9"], capture_output=True, text=True)
        self.assertEqual(r.stdout.strip(), "S9-15")
        r = subprocess.run(["python3", "-c", self.snippet(2), f, "S9-15", "4 test kênh", "R2", "channel-page.test.tsx đỏ", "S9-04, S9-03"], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        text = open(f, encoding="utf-8").read()
        self.assertIn("| S9-15 | Sửa cổng task đỏ: 4 test kênh (chặn S9-04, S9-03) | — | — | R2 | trung bình | todo |", text)
        lines = text.split("\n")
        self.assertEqual(lines.index("| S9-15 | Sửa cổng task đỏ: 4 test kênh (chặn S9-04, S9-03) | — | — | R2 | trung bình | todo |"), 6)   # right after the last row
        self.assertIn("## S9-15: sửa cổng task đỏ (4 test kênh)", text)
        self.assertIn("**Lỗi:** channel-page.test.tsx đỏ", text)

    def rerun_case(self, step="merged", step_before="merged", alive=True, restart_rc=0):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        repo = os.path.join(tmp.name, "spamkt")
        os.makedirs(os.path.join(repo, "scripts"))
        subprocess.run(["git", "init", "-q", repo], check=True)
        subprocess.run(["cp", "-R", os.path.join(ROOT, "scripts/workflow-stable"), os.path.join(repo, "scripts/")], check=True)
        subprocess.run(["cp", os.path.join(ROOT, "scripts/cook2-lib.sh"), os.path.join(repo, "scripts/")], check=True)
        calls = os.path.join(tmp.name, "calls")
        helpers = os.path.join(repo, "scripts", "workflow-stable")
        write_exec(os.path.join(helpers, "finished.sh"), "#!/usr/bin/env bash\nexit 1\n")
        write_exec(os.path.join(helpers, "restart-runner.sh"),
                   f'#!/usr/bin/env bash\necho "restart-runner $*" >> {calls}\necho "restart-runner $*"\nexit {restart_rc}\n')
        write_exec(os.path.join(repo, "scripts", "cook2-lanes.sh"),
                   f'#!/usr/bin/env bash\necho "lanes $*" >> {calls}\nexit 0\n')
        wait = os.path.join(repo, ".cook2", "waits", "S9-04")
        os.makedirs(os.path.dirname(wait))
        with open(wait, "w") as f:
            f.write("S9-16\n")
        wt = os.path.join(tmp.name, "spamkt-cook2-s9-04")
        d = os.path.join(wt, ".cook2", "S9-04")
        os.makedirs(os.path.join(d, "runner", "lock"))
        st = {"step": step, "updated_at": "old"}
        if step_before is not None:
            st["step_before_owner"] = step_before
        if step == "needs_owner":
            st["task_gate_red"] = {"sha": "x"}
        with open(os.path.join(d, "state.json"), "w") as f:
            json.dump(st, f)
        if alive:
            proc = subprocess.Popen(["sleep", "60"])
            self.addCleanup(proc.wait)
            self.addCleanup(proc.terminate)
            pid = str(proc.pid)
        else:
            pid = "99999999"
        with open(os.path.join(d, "runner", "lock", "pid"), "w") as f:
            f.write(pid)
        env = dict(os.environ, COMPOSE_PROJECT_NAME="t", COOK2_SPRINT="S9")
        r = subprocess.run(["bash", "scripts/workflow-stable/fix-task.sh", "rerun", "S9-04", "auto"],
                           cwd=repo, capture_output=True, text=True, env=env)
        if os.path.exists(calls):
            with open(calls) as f:
                got = f.read().split("\n")[:-1]
        else:
            got = []
        with open(os.path.join(d, "state.json")) as f:
            state = json.load(f)
        return r, got, state, os.path.exists(wait)

    def test_rerun_resumes_a_parked_runner_instead_of_skipping_it(self):
        r, calls, state, wait = self.rerun_case(step="needs_owner", alive=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(calls, ["restart-runner S9-04 --when-idle"])
        self.assertEqual(state["step"], "merged")
        self.assertNotIn("step_before_owner", state)
        self.assertNotIn("task_gate_red", state)
        self.assertFalse(wait)

    def test_rerun_blocked_without_before_owner_resumes_as_merged(self):
        r, calls, state, wait = self.rerun_case(step="blocked", step_before=None, alive=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(calls, ["restart-runner S9-04 --when-idle"])
        self.assertEqual(state["step"], "merged")
        self.assertFalse(wait)

    def test_rerun_skips_an_actively_running_lane(self):
        r, calls, state, wait = self.rerun_case(step="merged", alive=True)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("lane S9-04 is running: it runs its gate itself", r.stdout)
        self.assertEqual(calls, [])
        self.assertEqual(state["step"], "merged")
        self.assertFalse(wait)

    def test_rerun_spawns_when_the_runner_is_dead(self):
        r, calls, state, wait = self.rerun_case(step="merged", alive=False)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(calls, ["lanes release S9-04", "lanes spawn S9-04 S9 auto"])
        self.assertFalse(wait)

    def test_rerun_failure_to_restart_lets_the_leader_wake(self):
        r, calls, state, wait = self.rerun_case(step="needs_owner", alive=True, restart_rc=7)
        self.assertEqual(r.returncode, 7, r.stderr)
        self.assertEqual(calls, ["restart-runner S9-04 --when-idle"])
        self.assertFalse(wait)

    def test_join_and_list(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        repo = os.path.join(tmp.name, "spamkt")
        os.makedirs(os.path.join(repo, "scripts"))
        subprocess.run(["git", "init", "-q", repo], check=True)
        subprocess.run(["cp", "-R", os.path.join(ROOT, "scripts/workflow-stable"), os.path.join(repo, "scripts/")], check=True)
        subprocess.run(["cp", os.path.join(ROOT, "scripts/cook2-lib.sh"), os.path.join(repo, "scripts/")], check=True)
        env = dict(os.environ, COMPOSE_PROJECT_NAME="t", COOK2_SPRINT="S9")
        r = subprocess.run(["bash", "scripts/workflow-stable/fix-task.sh", "join", "S9-16", "S9-04", "S9-03"], cwd=repo, capture_output=True, text=True, env=env)
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(r.stdout.strip().split("\n")[-1], "S9-16")
        r = subprocess.run(["bash", "scripts/workflow-stable/fix-task.sh", "list"], cwd=repo, capture_output=True, text=True, env=env)
        self.assertEqual(sorted(r.stdout.split("\n")[:-1]), ["S9-03 -> S9-16", "S9-04 -> S9-16"])
        r = subprocess.run(["bash", "scripts/workflow-stable/fix-task.sh", "join", "S9-16", "bad"], cwd=repo, capture_output=True, text=True, env=env)
        self.assertEqual(r.returncode, 2)


class WtOrphaned(unittest.TestCase):
    """A runner whose worktree was removed and made again (lane-close, then a new spawn) sees itself orphaned."""

    def check(self, recreate):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        wt = os.path.join(tmp.name, "wt")
        os.makedirs(wt)
        # the runner stays in its directory while something else removes and makes it again (lane-close, then a new spawn)
        script = f"""set -u
WT={wt}; cd "$WT"
{_extract("wt_orphaned")}
{"( cd / && rmdir " + wt + " && mkdir " + wt + " )" if recreate else ""}
wt_orphaned && echo orphan || echo ok
"""
        r = subprocess.run(["bash", "-c", script], capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout.strip()

    def test_live_worktree(self):
        self.assertEqual(self.check(False), "ok")

    def test_removed_and_recreated_worktree(self):
        self.assertEqual(self.check(True), "orphan")

class HeavyTierRouting(unittest.TestCase):
    """Owner decision 11/12/2026: only the sprint (and full) tier takes the machine-wide heavy lock; the task tier's
    tests go through the medium queue; every other tier runs directly."""

    def test_heavy_routes_by_tier(self):
        src = open(os.path.join(ROOT, "scripts", "cook-local-ci.sh"), encoding="utf-8").read()
        line = next(l for l in src.splitlines() if l.startswith("heavy() {"))
        script = ("cook_heavy() { echo HEAVY; }\nmedium() { echo MEDIUM; }\nHEAVY_LABEL=x\n" + line + "\n"
                  "for t in sprint full task '' fast; do COOK_CI_TIER=$t; printf '%s=' \"$t\"; heavy echo DIRECT; done\n")
        out = subprocess.run(["bash", "-c", script], capture_output=True, text=True).stdout.split()
        self.assertEqual(out, ["sprint=HEAVY", "full=HEAVY", "task=MEDIUM", "=DIRECT", "fast=DIRECT"])


if __name__ == "__main__":
    unittest.main()
