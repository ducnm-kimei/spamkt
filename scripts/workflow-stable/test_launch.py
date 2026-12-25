"""Lanes and runner-reopened leaders run the SAME workflow scripts and the SAME modes as the leader that opened them, whatever
branch the main checkout is on (S34, 25/12/2026: `make wf` from another worktree, lanes ran the old scripts of the main checkout
and lost TASK_PR). Sandbox: main checkout on an old commit, leader worktree on a new one, fake make/claude/gh/docker/sleep.
No Docker, no network, no real model."""
import json
import os
import shutil
import subprocess
import tempfile
import time
import unittest

ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))

FAKE_MAKE = r'''#!/usr/bin/env python3
import json, os, sys
args, where = sys.argv[1:], os.getcwd()
if "-C" in args:
    i = args.index("-C"); where = args[i + 1]; del args[i:i + 2]
kv = dict(a.split("=", 1) for a in args if "=" in a)
try:
    version = open(os.path.join(where, "scripts", "VERSION")).read().strip()
except OSError:
    version = "?"
keep = {k: v for k, v in os.environ.items() if k.startswith(("COOK2_", "WFC_", "JEV_"))}
with open(os.environ["FAKE_MAKE_LOG"], "a") as f:
    f.write(json.dumps({"dir": where, "version": version, "args": args, "env": keep}) + "\n")
if "workflow-stable-bg" in args and os.environ.get("FAKE_RUNNER_PID"):
    t = kv["T"]
    lock = os.path.join(os.environ["FAKE_WT_PREFIX"] + t.lower(), ".cook2", t, "runner", "lock")
    os.makedirs(lock, exist_ok=True)
    open(os.path.join(lock, "pid"), "w").write(os.environ["FAKE_RUNNER_PID"])
'''


def write(path, text, mode=None):
    os.makedirs(os.path.dirname(path), exist_ok=True)
    with open(path, "w") as f:
        f.write(text)
    if mode:
        os.chmod(path, mode)


def read(path):
    with open(path) as f:
        return f.read().strip()


class Sandbox:
    """"<tmp>/World War/main" stays on the OLD commit; .../main-leader-src is a worktree on the NEW one (where the owner ran make)."""

    def __init__(self):
        self.tmp = tempfile.TemporaryDirectory()
        t = os.path.realpath(self.tmp.name)
        base = os.path.join(t, "World War")
        self.main = os.path.join(base, "main")
        self.src = os.path.join(base, "main-leader-src")
        self.prefix = os.path.join(base, "main-cook2-")
        ignore = shutil.ignore_patterns("__pycache__", "*.pyc", "ui-shots", "e2e-*", "cook*-helpers")
        os.makedirs(self.main)
        shutil.copytree(os.path.join(ROOT, "scripts"), os.path.join(self.main, "scripts"), ignore=ignore)
        for skill in ("workflow-stable", "wfcoc"):
            shutil.copytree(os.path.join(ROOT, ".claude", "skills", skill), os.path.join(self.main, ".claude", "skills", skill))
        shutil.copy(os.path.join(ROOT, "Makefile"), self.main)
        write(os.path.join(self.main, ".env.example"), "COMPOSE_PROJECT_NAME=x\n")
        write(os.path.join(self.main, ".gitignore"), ".cook2/\n.env\n")
        write(os.path.join(self.main, "scripts", "VERSION"), "old\n")
        self.git(self.main, "init", "-q", "-b", "stale")
        self.commit(self.main, "old")
        self.git(self.main, "worktree", "add", "-q", "-b", "dev", self.src)
        write(os.path.join(self.src, "scripts", "VERSION"), "new\n")
        with open(os.path.join(self.src, "scripts", "cook2-lib.sh"), "a") as f:
            f.write("# newer flow script\n")
        self.commit(self.src, "new")
        origin = os.path.join(t, "origin.git")
        self.git(t, "clone", "-q", "--bare", self.main, origin)
        self.git(self.main, "remote", "add", "origin", origin)
        self.git(self.main, "fetch", "-q", "origin")
        self.bin = os.path.join(t, "bin")
        self.home = os.path.join(t, "home")
        os.makedirs(os.path.join(self.home, ".claude"))
        self.log = os.path.join(t, "make.log")
        write(os.path.join(self.bin, "claude"), "#!/usr/bin/env bash\n"
              'case "$1" in auth) echo \'{"loggedIn": true}\' ;; agents) echo "[]" ;; esac\n', 0o755)
        write(os.path.join(self.bin, "gh"), "#!/usr/bin/env bash\necho '[]'\n", 0o755)
        write(os.path.join(self.bin, "docker"), "#!/usr/bin/env bash\nexit 1\n", 0o755)
        write(os.path.join(self.bin, "sleep"), "#!/usr/bin/env bash\nexit 0\n", 0o755)
        self.fake_runner = subprocess.Popen(["/bin/sleep", "600"])

    def cleanup(self):
        self.fake_runner.kill()
        self.fake_runner.wait()
        self.tmp.cleanup()

    def git(self, cwd, *args):
        subprocess.run(["git", "-C", cwd, *args], check=True, capture_output=True)

    def commit(self, cwd, message):
        self.git(cwd, "add", "-A")
        self.git(cwd, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", message)

    def fake_make(self):
        write(os.path.join(self.bin, "make"), FAKE_MAKE, 0o755)

    def wt(self, target):
        return self.prefix + target.lower()

    def mark(self, target, wt=None, **markers):
        """Marker files of a target whose runner ran: <control worktree>/.cook2/<target>/<name>."""
        d = os.path.join(wt or self.wt(target), ".cook2", target)
        os.makedirs(os.path.join(d, "runner"), exist_ok=True)
        for name, value in markers.items():
            write(os.path.join(d, name.replace("_", "-")), value + "\n")

    def pin(self):
        r = self.run(["bash", "-c", '. scripts/cook2-lib.sh; . scripts/cook2-launch.sh; cook2_pin_tooling "$PWD"'], cwd=self.src)
        assert r.returncode == 0, r.stderr
        return r.stdout.strip()

    def run(self, argv, cwd=None, **env):
        e = {k: v for k, v in os.environ.items()
             if not k.startswith(("COOK2_", "COOK_", "WFC_", "JEV_", "MAKE", "MFLAGS", "GIT_"))
             and k not in ("CLAUDE_CONFIG_DIR", "DISPLAY", "WAYLAND_DISPLAY", "COMPOSE_PROJECT_NAME")}
        e.update(PATH=self.bin + ":" + os.environ["PATH"] if os.path.isdir(self.bin) else os.environ["PATH"], HOME=self.home,
                 XDG_RUNTIME_DIR=os.path.dirname(self.home), FAKE_MAKE_LOG=self.log, FAKE_WT_PREFIX=self.prefix,
                 FAKE_RUNNER_PID=str(self.fake_runner.pid))
        e.update(env)
        return subprocess.run(argv, cwd=cwd or self.src, env=e, capture_output=True, text=True, timeout=120)

    def launches(self):
        if not os.path.exists(self.log):
            return []
        with open(self.log) as f:
            return [l for l in map(json.loads, f) if "workflow-stable-bg" in l["args"]]


MODES = {
    "wf": dict(orchestrator=None, implementer=None, flow=None, task_pr=""),
    "wfcoc": dict(orchestrator="opencode", implementer="opencode", flow="wfcoc", task_pr=None),
    "wfcoc-jev": dict(orchestrator="opencode", implementer="opencode", flow="wfcoc", task_pr=None),
}
JEV = '{"schema_version": 1, "mode": "active", "scopes": ["model", "code_model"], "profiles": ["go_flash"]}'


class Base(unittest.TestCase):
    def setUp(self):
        self.sb = Sandbox()
        self.addCleanup(self.sb.cleanup)
        self.sb.fake_make()

    def leader(self, mode, target="S97", merge="auto"):
        tool = self.sb.pin()
        markers = {k: v for k, v in MODES[mode].items() if v is not None}
        self.sb.mark(target, tooling=tool, merge=merge, **markers)
        if mode == "wfcoc-jev":
            write(os.path.join(self.sb.wt(target), ".cook2", target, "jev", "config.json"), JEV)
        return tool

    def assertMode(self, launch, mode):
        env = launch["env"]
        self.assertEqual(launch["version"], "new", "ran the scripts of the main checkout: %s" % launch["dir"])
        if mode == "wf":
            self.assertEqual((env.get("COOK2_ORCH"), env.get("COOK2_IMPLEMENTER"), env.get("COOK2_TASK_PR"), env.get("WFC_FLOW")),
                             ("claude", "claude", "1", "0"))
        else:
            self.assertEqual((env.get("COOK2_ORCH"), env.get("COOK2_IMPLEMENTER"), env.get("WFC_FLOW")), ("opencode", "opencode", "1"))
            self.assertNotIn("COOK2_TASK_PR", env)


STALE_ENV = dict(COOK2_ORCH="opencode", COOK2_IMPLEMENTER="opencode", COOK2_OC_MODEL="leftover", COOK2_TASK_PR="0", WFC_FLOW="1",
                 JEV_TASKS="S1-01", COOK2_FALLBACK_UNTIL="999")


class LanesFollowTheLeader(Base):
    def check_spawn(self, mode):
        self.leader(mode)
        # leftover variables of the calling shell never decide: the leader's markers do
        env = STALE_ENV if mode == "wf" else dict(COOK2_ORCH="claude", COOK2_TASK_PR="1", WFC_FLOW="0")
        r = self.sb.run(["bash", "scripts/cook2-lanes.sh", "spawn", "S97-01", "S97"], **env)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        (launch,) = self.sb.launches()
        self.assertMode(launch, mode)
        self.assertEqual(launch["env"].get("COOK2_LANE_OF"), "S97")
        for leftover in ("COOK2_OC_MODEL", "JEV_TASKS", "COOK2_FALLBACK_UNTIL"):
            self.assertNotIn(leftover, launch["env"])

    def test_spawn_wf(self):
        self.check_spawn("wf")

    def test_spawn_wfcoc(self):
        self.check_spawn("wfcoc")

    def test_spawn_wfcoc_jev(self):
        self.check_spawn("wfcoc-jev")

    def test_task_pr_off_reaches_a_restored_lane(self):
        self.sb.mark("S97", tooling=self.sb.pin())  # leader switched to TASK_PR=0: no marker
        self.sb.mark("S97-01", task_pr="")  # restored lane state still holds the old marker
        r = self.sb.run(["bash", "scripts/cook2-lanes.sh", "spawn", "S97-01", "S97"], COOK2_TASK_PR="1")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertEqual(self.sb.launches()[0]["env"].get("COOK2_TASK_PR"), "0")

    def test_owner_merge_is_never_weakened(self):
        self.leader("wf", merge="owner")
        r = self.sb.run(["bash", "scripts/cook2-lanes.sh", "spawn", "S97-01", "S97"])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertIn("MERGE=owner", self.sb.launches()[0]["args"])

    def test_leader_worktree_removed(self):
        tool = self.leader("wf")
        r = self.sb.run(["bash", "-c", '. scripts/cook2-lib.sh; . scripts/cook2-launch.sh; cook2_save_mode S97 "$1"', "_",
                         self.sb.wt("S97")])
        self.assertEqual(r.returncode, 0, r.stderr)
        shutil.rmtree(self.sb.wt("S97"))
        shutil.copytree(os.path.join(self.sb.src, "scripts"), os.path.join(self.sb.tmp.name, "caller", "scripts"))
        self.sb.git(self.sb.main, "worktree", "remove", "--force", self.sb.src)  # the checkout the leader started from is gone too
        r = self.sb.run(["bash", os.path.join(tool, "scripts", "cook2-lanes.sh"), "spawn", "S97-01", "S97"], cwd=self.sb.main)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        (launch,) = self.sb.launches()
        self.assertEqual(launch["dir"], tool)
        self.assertMode(launch, "wf")


class ReopenedLeadersKeepTheirMode(Base):
    def check_restart(self, mode):
        tool = self.leader(mode, merge="owner")
        r = self.sb.run(["bash", "scripts/workflow-stable/restart-runner.sh", "S97"], cwd=self.sb.src, **STALE_ENV
                        if mode == "wf" else dict(COOK2_ORCH="claude", WFC_FLOW="0"))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        (launch,) = self.sb.launches()
        self.assertMode(launch, mode)
        self.assertEqual(launch["dir"], tool)
        self.assertIn("MERGE=owner", launch["args"])
        self.assertNotIn("COOK2_LANE_OF", launch["env"])

    def test_restart_wf(self):
        self.check_restart("wf")

    def test_restart_wfcoc(self):
        self.check_restart("wfcoc")

    def test_restart_wfcoc_jev(self):
        self.check_restart("wfcoc-jev")

    def test_restart_reload_takes_the_callers_scripts(self):
        self.leader("wf")
        write(os.path.join(self.sb.src, "scripts", "VERSION"), "newer\n")
        r = self.sb.run(["bash", "scripts/workflow-stable/restart-runner.sh", "S97", "--reload"], COOK2_ALLOW_STALE="1")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        (launch,) = self.sb.launches()
        self.assertEqual(launch["version"], "newer")
        self.assertNotIn("COOK2_RELOAD_TOOLING", launch["env"])

    def test_account_switch(self):
        self.leader("wf")
        write(os.path.join(self.sb.main, ".cook2", "paused.json"),
              json.dumps([{"target": "S97", "merge": "auto", "lane_of": "", "account": "", "paused_at": "x"}]))
        r = self.sb.run(["bash", "scripts/cook2-account.sh", "resume"])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertMode(self.sb.launches()[0], "wf")


class PreparedSprintInherits(Base):
    def check_prep(self, mode):
        self.leader(mode)
        r = self.sb.run(["bash", "scripts/cook2-lanes.sh", "prep", "S98", "auto"], cwd=self.sb.src,
                        COOK2_IMPLEMENTER="opencode" if mode == "wf" else "claude")
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        (launch,) = self.sb.launches()
        self.assertEqual(launch["args"][-2:], ["T=S98", "MERGE="])
        self.assertMode(launch, mode)
        jev = os.path.join(self.sb.main, ".cook2", "S98", "jev", "config.json")
        self.assertEqual(os.path.exists(jev), mode == "wfcoc-jev")

    def test_prep_wf(self):
        self.check_prep("wf")

    def test_prep_wfcoc(self):
        self.check_prep("wfcoc")

    def test_prep_wfcoc_jev(self):
        self.check_prep("wfcoc-jev")


class RunnerPinsItsScripts(unittest.TestCase):
    """The real runner, started from another worktree; the fake claude cannot open a session, so it exits after recording."""

    def test_snapshot_and_markers(self):
        sb = Sandbox()
        self.addCleanup(sb.cleanup)
        r = sb.run(["bash", "scripts/cook2-runner.sh", "S97-01", "owner"], COOK2_TASK_PR="1", COOK2_ORCH="claude",
                   COOK2_IMPLEMENTER="claude")
        self.assertIn("không khởi động được phiên", r.stdout + r.stderr)
        record = os.path.join(sb.main, ".cook2", "modes", "S97-01")
        tool = read(os.path.join(record, "tooling"))
        self.assertTrue(tool.startswith(os.path.join(sb.main, ".cook2", "tooling") + os.sep), tool)
        self.assertEqual(read(os.path.join(tool, "scripts", "VERSION")), "new")
        self.assertEqual(read(os.path.join(record, "merge")), "owner")
        self.assertTrue(os.path.exists(os.path.join(record, "task-pr")))


    def test_launch_with_the_real_make_and_makefile(self):
        """make -C <snapshot>: the runner of a lane starts from the snapshot and logs into the main checkout's .cook2."""
        sb = Sandbox()
        self.addCleanup(sb.cleanup)
        write(os.path.join(sb.bin, "docker"), '#!/usr/bin/env bash\n[ "$1" = info ]\n', 0o755)   # the runner's --check
        tool = sb.pin()
        sb.mark("S97", tooling=tool, task_pr="")
        r = sb.run(["bash", "-c", '. scripts/cook2-lib.sh; . scripts/cook2-launch.sh; cook2_launch S97-01 S97 auto COOK2_LANE_OF=S97'])
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        out = os.path.join(sb.main, ".cook2", "make-cook2-S97-01.out")
        record = os.path.join(sb.main, ".cook2", "modes", "S97-01")
        for _ in range(100):
            if os.path.exists(os.path.join(record, "tooling")) and "không khởi động được phiên" in read(out):
                break
            time.sleep(0.2)
        self.assertEqual(read(os.path.join(record, "tooling")), tool, read(out))
        self.assertTrue(os.path.exists(os.path.join(record, "task-pr")))
        for _ in range(100):  # let the lane runner finish closing before the sandbox is removed
            if "đóng luồng phụ" in read(out):
                break
            time.sleep(0.2)
        time.sleep(1)


class StaleCheckoutStops(unittest.TestCase):
    def setUp(self):
        self.sb = Sandbox()
        self.addCleanup(self.sb.cleanup)
        self.sb.git(self.sb.src, "push", "-q", "origin", "dev")

    def fresh(self, cwd, **env):
        # the checker of the NEW worktree, pointed at cwd through `make` (the real Makefile of that checkout)
        return self.sb.run(["make", "--no-print-directory", "cook2-fresh"], cwd=cwd, **env)

    def test_old_checkout_stops_with_the_fix(self):
        for target in ("wf", "wfoc", "wfcoc", "wfcoc-bg", "wfcoc-jev", "wfcoc-jev-bg", "workflow-stable",
                       "workflow-stable-bg", "workflow-stable-oc", "workflow-stable-ocfull"):
            r = self.sb.run(["make", "--no-print-directory", target, "T=S97"], cwd=self.sb.main)
            self.assertNotEqual(r.returncode, 0, target)
            self.assertIn("COOK2_ALLOW_STALE=1", r.stdout + r.stderr, target)
        self.assertFalse(os.path.exists(os.path.join(self.sb.main, ".cook2", "S97")), "wfcoc-jev wrote a config before stopping")

    def test_override_and_up_to_date_pass(self):
        self.assertEqual(self.fresh(self.sb.main, COOK2_ALLOW_STALE="1").returncode, 0)
        r = self.fresh(self.sb.src)
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)


class SharedDataStaysInTheMainCheckout(unittest.TestCase):
    def setUp(self):
        self.sb = Sandbox()
        self.addCleanup(self.sb.cleanup)

    def config(self, root, *parts):
        return os.path.join(root, ".cook2", *parts, "config.json")

    def test_jev_config_from_another_worktree(self):
        for argv in (["wfcoc-jev-config", "T=S97", "MODE=active"], ["wfcoc-jev-default", "MODE=active"]):
            r = self.sb.run(["make", "--no-print-directory", *argv])
            self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertTrue(os.path.exists(self.config(self.sb.main, "S97", "jev")))
        self.assertTrue(os.path.exists(self.config(self.sb.main, "jev-default")))
        r = self.sb.run(["make", "--no-print-directory", "workflow-stable-fallback", "V=on"])
        self.assertEqual(read(os.path.join(self.sb.main, ".cook2", "limit-fallback")), "on", r.stderr)

    def test_the_target_worktree_keeps_its_own_config(self):
        """A leader session switches Jev off for its own sprint (jev_leader_hint): that config stays where its runner reads."""
        self.sb.git(self.sb.main, "worktree", "add", "-q", "--detach", self.sb.wt("S97"), "dev")
        r = self.sb.run(["make", "--no-print-directory", "wfcoc-jev-config", "T=S97", "MODE=off"], cwd=self.sb.wt("S97"))
        self.assertEqual(r.returncode, 0, r.stdout + r.stderr)
        self.assertTrue(os.path.exists(self.config(self.sb.wt("S97"), "S97", "jev")))


if __name__ == "__main__":
    unittest.main()
