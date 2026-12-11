"""cook2-lanes.sh reap must not close a lane whose spawn is in progress; cook2-lane-close.sh must stop every live session of the lane's
worktree on every account; a restarted leader runner resumes its saved session only when that is safe (S15, 10/12/2026).
A fake `claude` and a fake `docker` on PATH, a sandbox HOME; no Docker, no network, no real Claude."""
import json
import os
import subprocess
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
        table = [{"acc": a, **dict(s, cwd=self.wt)} for a, s in sessions]
        write_exec(
            os.path.join(self.bin, "claude"),
            "#!/usr/bin/env bash\n"
            'acc=$(basename "${CLAUDE_CONFIG_DIR:-none}")\n'
            f"if [ \"$1\" = agents ]; then python3 -c 'import json,sys; print(json.dumps([s for s in json.loads(sys.argv[1]) if s[\"acc\"] in (None, sys.argv[2])]))' '{json.dumps(table)}' \"$acc\"; exit 0; fi\n"
            f'if [ "$1" = stop ]; then echo "$2 $acc" >> {self.stopped}; exit 0; fi\n',
        )
        write_exec(os.path.join(self.bin, "docker"), "#!/usr/bin/env bash\nexit 1\n")  # `docker info` fails: no Docker steps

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
        funcs = "\n".join(_extract(n) for n in ("is_leader", "rules_hash", "remember_leader_session"))
        script = f"""set -u
WT={wt}; DIR={d}; TARGET=S9; COOK2_LANE_OF=''; SHORT=s1
cook2_is_sprint() {{ [[ "$1" =~ ^S[0-9]+$ ]]; }}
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


class WakeLeaderRemovesOldEntry(unittest.TestCase):
    """wake_leader drops the old leader entry (claude rm) only after the resumed session started."""

    def calls(self, launch_ok):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        bindir = os.path.join(tmp.name, "bin")
        os.makedirs(bindir)
        log = os.path.join(tmp.name, "calls")
        write_exec(os.path.join(bindir, "claude"), f'#!/usr/bin/env bash\necho "$@" >> {log}\n')
        script = f"""set -u
DIR={tmp.name}; TARGET=S9; MERGE_MODE=auto; SESSION=sess-old; SHORT=old1; PATH={bindir}:$PATH
leader_resume_check() {{ echo ok; return 0; }}
dump_output() {{ echo reply; }}
prep_hint() {{ :; }}
log() {{ :; }}
stop_orphan_sessions() {{ :; }}
close_session() {{ :; }}
start_session() {{ :; }}
launch_claude() {{ {"SHORT=new1; SESSION=sess-new; return 0" if launch_ok else "return 1"}; }}
{_extract("wake_leader")}
wake_leader "hint"
"""
        r = subprocess.run(["bash", "-c", script], capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, 0, r.stderr)
        with open(log) as f:
            return f.read().split("\n")[:-1]

    def test_old_entry_removed_after_a_successful_resume(self):
        self.assertEqual(self.calls(True), ["stop old1", "rm old1"])

    def test_old_entry_kept_when_the_resume_failed(self):
        self.assertEqual(self.calls(False), ["stop old1"])


class LeaderLiveSessions(unittest.TestCase):
    """The real leader_live_sessions with a fake `claude`: only running background sessions of this worktree count."""

    def live(self, state, kind="background"):
        sb = Sandbox()
        self.addCleanup(sb.tmp.cleanup)
        write_exec(
            os.path.join(sb.bin, "claude"),
            "#!/usr/bin/env bash\n"
            f"[ \"$1\" = agents ] && echo '[{{\"id\":\"old1\",\"state\":\"{state}\",\"kind\":\"{kind}\",\"cwd\":\"{sb.main}\"}}]'\n",
        )
        script = f"""set -u
cook_account_dirs() {{ printf '%s\\n' "$HOME/.claude"; }}
{_extract("leader_live_sessions")}
leader_live_sessions
"""
        e = {k: v for k, v in os.environ.items() if k != "CLAUDE_CONFIG_DIR"}
        e.update(PATH=sb.bin + ":" + os.environ["PATH"], HOME=sb.home)
        r = subprocess.run(["bash", "-c", script], cwd=sb.main, env=e, capture_output=True, text=True, timeout=30)
        self.assertEqual(r.returncode, 0, r.stderr)
        return r.stdout.strip()

    def test_running_sessions_count(self):
        self.assertEqual(self.live("idle"), "old1")
        self.assertEqual(self.live("working"), "old1")

    def test_finished_sessions_do_not_count(self):
        for st in ("stopped", "done", "failed"):
            self.assertEqual(self.live(st), "", st)

    def test_other_kinds_do_not_count(self):
        self.assertEqual(self.live("idle", kind="interactive"), "")


class StartLeader(unittest.TestCase):
    """start_leader / remember_leader_session / rules_hash from the real runner, with the Claude-facing functions stubbed."""

    def harness(self, *, prev, rules_changed=False, live="", check_ok=True, resume_ok=True, lane="", resume_env=None, orch="claude", hash_broken=False):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        wt = os.path.join(tmp.name, "wt")
        d = os.path.join(wt, ".cook2", "S9", "runner")
        os.makedirs(os.path.join(wt, ".claude", "skills", "workflow-stable"))
        os.makedirs(d)
        for rel in (".claude/skills/workflow-stable/SKILL.md", "CLAUDE.md"):
            with open(os.path.join(wt, rel), "w") as f:
                f.write("rules v1\n")
        calls = os.path.join(tmp.name, "calls")
        funcs = "\n".join(_extract(n) for n in ("is_leader", "rules_hash", "remember_leader_session", "start_leader"))
        script = f"""set -u
WT={wt}; DIR={d}; TARGET=S9; MERGE_MODE=auto; COOK2_LANE_OF={lane!r}; SESSION=""; SHORT=""; ORCH={orch}
log() {{ echo "log: $*" >> {calls}; }}
cook2_is_sprint() {{ [[ "$1" =~ ^S[0-9]+$ ]]; }}
orch_refresh() {{ :; }}
prep_hint() {{ :; }}
stop_orphan_sessions() {{ echo "orphans" >> {calls}; }}
dump_output() {{ echo "parked reply"; }}
RESUME_SIG=""
leader_live_sessions() {{ printf '%s' {live!r}; }}
leader_resume_check() {{ {"echo cache-warm; return 0" if check_ok else "echo cold; return 1"}; }}
launch_claude() {{ echo "launch resume='${{2:-}}'" >> {calls}; {"" if resume_ok else '[ -z "${2:-}" ] || { SESSION=""; return 1; };'} SESSION=${{2:+resumed-}}new; SHORT=s1; remember_leader_session "${{2:-}}"; }}
start_session() {{ echo "start_session" >> {calls}; SESSION=fresh; SHORT=s2; remember_leader_session; }}
{funcs}
{"rules_hash() { :; }" if hash_broken else ""}
{"" if prev is None else f"SESSION={prev}; SHORT=s0; remember_leader_session; SESSION=''; SHORT=''"}
{"echo 'rules v2' >> $WT/CLAUDE.md" if rules_changed else ""}
start_leader
echo "final SESSION=$SESSION" >> {calls}
echo "resume_sig=$RESUME_SIG" >> {calls}
"""
        env = {k: v for k, v in os.environ.items() if not k.startswith("COOK2_")}
        if resume_env:
            env["COOK2_LEADER_RESUME"] = resume_env
        r = subprocess.run(["bash", "-c", script], capture_output=True, text=True, timeout=30, env=env)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        with open(calls) as f:
            return f.read(), d

    def assertResumed(self, out):
        self.assertIn("launch resume='prev111'", out)
        self.assertNotIn("start_session", out)

    def assertFresh(self, out):
        self.assertIn("start_session", out)
        self.assertNotIn("launch resume='prev111'", out)

    def test_resumes_the_saved_leader_when_everything_allows(self):
        out, d = self.harness(prev="prev111")
        self.assertResumed(out)
        with open(os.path.join(d, "leader-session")) as f:
            self.assertEqual(f.read().strip(), "resumed-new")

    def test_resume_keeps_the_rules_hash_of_the_conversation(self):
        _, d = self.harness(prev="prev111")
        with open(os.path.join(d, "leader-rules")) as f:
            h = f.read().strip()
        # sha1 of "rules v1\nrules v1\n" (SKILL.md then CLAUDE.md), taken when the first session was remembered
        import hashlib

        self.assertEqual(h, hashlib.sha1(b"rules v1\nrules v1\n").hexdigest())

    def test_empty_rules_hash_opens_a_fresh_session(self):
        # no python3 hashing available (rules_hash prints nothing): never resume on "unknown equals unknown"
        out, _ = self.harness(prev="prev111", hash_broken=True)
        self.assertFresh(out)

    def test_no_saved_session_opens_a_fresh_one(self):
        out, _ = self.harness(prev=None)
        self.assertFresh(out)

    def test_changed_rules_open_a_fresh_session(self):
        out, _ = self.harness(prev="prev111", rules_changed=True)
        self.assertFresh(out)

    def test_resume_check_refusing_opens_a_fresh_session(self):
        out, _ = self.harness(prev="prev111", check_ok=False)
        self.assertFresh(out)

    def test_a_live_session_blocks_the_resume(self):
        out, _ = self.harness(prev="prev111", live="abc")
        self.assertFresh(out)

    def test_failed_resume_opens_exactly_one_fresh_session(self):
        out, _ = self.harness(prev="prev111", resume_ok=False)
        self.assertEqual(out.count("launch resume='prev111'"), 1)
        self.assertEqual(out.count("start_session"), 1)
        self.assertIn("orphans", out)

    def test_resume_off_opens_a_fresh_session(self):
        out, _ = self.harness(prev="prev111", resume_env="off")
        self.assertFresh(out)

    def test_other_orchestrator_opens_a_fresh_session(self):
        out, _ = self.harness(prev="prev111", orch="opencode")
        self.assertFresh(out)

    def test_resume_waits_for_a_new_reply(self):
        # the resumed transcript still ends with the parked reply: RESUME_SIG must be its signature, not empty
        out, _ = self.harness(prev="prev111")
        want = subprocess.run("echo 'parked reply' | cksum", shell=True, capture_output=True, text=True).stdout.strip()
        self.assertIn("resume_sig=" + want, out)

    def test_a_lane_never_writes_leader_session(self):
        out, d = self.harness(prev="prev111", lane="S9")
        self.assertFalse(os.path.exists(os.path.join(d, "leader-session")))
        self.assertFalse(os.path.exists(os.path.join(d, "leader-rules")))
        self.assertIn("start_session", out)


if __name__ == "__main__":
    unittest.main()
