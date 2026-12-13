"""Real-process tests for the durable supervised job foundation (no mocks, no real APIs)."""
import concurrent.futures
import json
import os
from pathlib import Path
import signal
import socket
import stat
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest

from jev.jobs import Conflict, Supervisor, safe_env

RUN = "0123456789abcdef0123456789abcdef"
FIXTURE = textwrap.dedent("""
    import os, signal, socket, subprocess, sys, time
    sock, counter, mode = sys.argv[1:4]
    with open(counter, "a") as f:
        f.write(f"{os.getpid()}\\n")
    if mode == "ok":
        print("helper-stdout-secret"); print("helper-stderr", file=sys.stderr)
        sys.exit(int(sys.argv[4]))
    if mode == "tree":
        signal.signal(signal.SIGTERM, signal.SIG_IGN)
        kid = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(600)"])
    s = socket.socket(socket.AF_UNIX); s.connect(sock)
    s.sendall(f"{os.getpid()} {kid.pid if mode == 'tree' else 0}\\n".encode())
    s.recv(10)                      # blocks until released, or forever
    time.sleep(600) if mode == "tree" else None
""")


def alive(pid):
    try:
        text = Path(f"/proc/{pid}/stat").read_text()
    except FileNotFoundError:
        return False
    return text.rsplit(")", 1)[1].split()[0] != "Z"


def concurrent_start(args):
    directory, root, run_id = args
    return Supervisor(root, directory).start(run_id)["state"]


def concurrent_submit(args):
    directory, root, run_id, argv = args
    return Supervisor(root, directory).submit(run_id, argv, root, timeout=30)["spec_sha256"]


class Harness(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        base = Path(os.path.realpath(temp.name))
        self.root = base / "root"
        self.root.mkdir()
        self.state = base / "state"
        self.fixture = base / "fixture.py"
        self.fixture.write_text(FIXTURE)
        self.counter = base / "counter"
        self.counter.touch()
        self.sock_path = str(base / "s")
        self.server = socket.socket(socket.AF_UNIX)
        self.server.bind(self.sock_path)
        self.server.listen(8)
        self.server.settimeout(20)
        self.addCleanup(self.server.close)
        self.sup = Supervisor(self.root, self.state)
        self.addCleanup(self._reap)

    def _reap(self):
        for run in self.state.glob("*/worker.json"):
            sid = json.loads(run.read_text()).get("pid")
            for entry in Path("/proc").iterdir():          # only this test's worker sessions
                if entry.name.isdigit() and alive(entry.name):
                    try:
                        if os.getsid(int(entry.name)) == sid:
                            os.kill(int(entry.name), signal.SIGKILL)
                    except (ProcessLookupError, PermissionError):
                        pass

    def argv(self, mode, *extra):
        return [sys.executable, "-I", str(self.fixture), self.sock_path, str(self.counter), mode, *extra]

    def executions(self):
        return len(self.counter.read_text().split())

    def accept(self):
        conn, _ = self.server.accept()
        conn.settimeout(20)
        self.addCleanup(conn.close)
        child, grandchild = (int(x) for x in conn.makefile().readline().split())
        return conn, child, grandchild


class Submission(Harness):
    def test_intent_is_persisted_validated_idempotent_and_conflicting_specs_rejected(self):
        intent = self.sup.submit(RUN, self.argv("ok", "0"), self.root, timeout=30)
        self.assertEqual(self.sup.submit(RUN, self.argv("ok", "0"), self.root, timeout=30), intent)
        with self.assertRaises(Conflict):
            self.sup.submit(RUN, self.argv("ok", "1"), self.root, timeout=30)
        self.assertTrue((self.state / RUN / "intent.json").exists())
        self.assertFalse((self.state / RUN / "worker.json").exists())
        self.assertEqual(self.sup.status(RUN)["state"], "submitted")
        self.assertEqual(Supervisor(self.root, self.state).status(RUN)["state"], "submitted")
        self.assertEqual(self.sup.status("f" * 32)["state"], "absent")

    def test_invalid_identity_argv_cwd_and_symlinks_are_refused(self):
        outside = self.root.parent / "outside"
        outside.mkdir()
        (self.root / "link").symlink_to(outside)
        (self.root / "real").mkdir()
        (self.root / "via").symlink_to(self.root / "real")
        good = self.argv("ok", "0")
        for run_id, argv, cwd in [
            ("ABC", good, self.root), ("0" * 31, good, self.root), (RUN.upper(), good, self.root),
            (RUN, "echo hi; rm -rf /", self.root), (RUN, ["python3", "x"], self.root),
            (RUN, [], self.root), (RUN, [good[0], "a\0b"], self.root),
            (RUN, good, outside), (RUN, good, self.root / "link"), (RUN, good, self.root / "via"),
            (RUN, good, self.root / "real" / ".." / "real"), (RUN, good, "relative"),
        ]:
            with self.subTest(run_id=run_id, argv=argv, cwd=cwd), self.assertRaises(ValueError):
                self.sup.submit(run_id, argv, cwd, timeout=30)
        for timeout in (0, -1, 10**9, True, "5"):
            with self.subTest(timeout=timeout), self.assertRaises(ValueError):
                self.sup.submit(RUN, good, self.root, timeout=timeout)
        self.assertFalse((self.state / RUN).exists())
        link_state = self.root.parent / "state-link"
        link_state.symlink_to(self.state)
        with self.assertRaises(ValueError):
            Supervisor(self.root, link_state)

    def test_concurrent_submissions_from_processes_agree(self):
        args = [(str(self.state), str(self.root), RUN, self.argv("ok", "0"))] * 6
        with concurrent.futures.ProcessPoolExecutor(6) as pool:
            self.assertEqual(len(set(pool.map(concurrent_submit, args))), 1)


class Execution(Harness):
    def test_success_and_failure_receipts_are_immutable_and_logs_private(self):
        for run_id, code, outcome in ((RUN, "0", "succeeded"), ("a" * 32, "3", "failed")):
            self.sup.submit(run_id, self.argv("ok", code), self.root, timeout=30)
            self.sup.start(run_id)
            status = self.sup.wait(run_id, timeout=20)
            self.assertEqual(status["state"], "completed")
            receipt = status["receipt"]
            self.assertEqual((receipt["outcome"], receipt["exit_code"]), (outcome, int(code)))
            receipt_path = self.state / run_id / "receipt.json"
            self.assertNotIn("helper-stdout-secret", receipt_path.read_text())
            logs = self.state / run_id
            self.assertIn("helper-stdout-secret", (logs / "stdout.log").read_text())
            self.assertIn("helper-stderr", (logs / "stderr.log").read_text())
            for name in ("stdout.log", "stderr.log", "receipt.json", "intent.json"):
                self.assertEqual(stat.S_IMODE((logs / name).stat().st_mode) & 0o077, 0, name)
            self.assertEqual(self.sup.start(run_id)["receipt"], receipt)
        self.assertEqual(self.executions(), 2)

    def test_spawn_failure_still_writes_a_receipt(self):
        self.sup.submit(RUN, [str(self.root / "missing-helper")], self.root, timeout=30)
        self.sup.start(RUN)
        receipt = self.sup.wait(RUN, timeout=20)["receipt"]
        self.assertEqual((receipt["outcome"], receipt["exit_code"]), ("spawn_failed", None))

    def test_timeout_terminates_the_whole_group_even_if_sigterm_is_ignored(self):
        self.sup.submit(RUN, self.argv("tree"), self.root, timeout=2, grace=0.5)
        self.sup.start(RUN)
        _, child, grandchild = self.accept()
        receipt = self.sup.wait(RUN, timeout=20)["receipt"]
        self.assertEqual(receipt["outcome"], "timed_out")
        self.assertFalse(alive(child))
        self.assertFalse(alive(grandchild))

    def test_job_survives_coordinator_exit_and_concurrent_restarts_never_duplicate(self):
        self.sup.submit(RUN, self.argv("block"), self.root, timeout=60)
        # A coordinator crashes immediately after spawning, before any PID is recorded.
        code = ("import sys,os; sys.path.insert(0, sys.argv[1]); from jev.jobs import Supervisor;"
                "Supervisor(sys.argv[2], sys.argv[3])._spawn(sys.argv[4]); os._exit(0)")
        subprocess.run([sys.executable, "-c", code, str(Path(__file__).parent), str(self.root),
                        str(self.state), RUN], check=True, timeout=20)
        conn, child, _ = self.accept()
        args = [(str(self.state), str(self.root), RUN)] * 5
        with concurrent.futures.ProcessPoolExecutor(5) as pool:
            self.assertEqual(set(pool.map(concurrent_start, args)), {"running"})
        reg = self.sup.status(RUN)["worker"]
        self.assertEqual(os.getsid(child), reg["pid"])        # job tree is in the worker's session
        self.assertNotEqual(os.getsid(reg["pid"]), os.getsid(0))
        conn.sendall(b"go")
        self.assertEqual(self.sup.wait(RUN, timeout=20)["receipt"]["outcome"], "succeeded")
        self.assertEqual(self.sup.start(RUN)["state"], "completed")
        self.assertEqual(self.executions(), 1)

    def test_lost_worker_mid_effect_requires_reconciliation_and_is_never_repeated(self):
        self.sup.submit(RUN, self.argv("block"), self.root, timeout=60)
        self.sup.start(RUN)
        _, child, _ = self.accept()
        worker = self.sup.status(RUN)["worker"]["pid"]
        os.kill(worker, signal.SIGKILL)
        self.assertEqual(self.sup.wait(RUN, timeout=20)["state"], "reconciliation_required")
        status = self.sup.start(RUN)
        self.assertEqual((status["state"], status["child_alive"]), ("reconciliation_required", True))
        self.assertEqual(self.executions(), 1)
        status = self.sup.stop(RUN, grace=1)
        self.assertEqual((status["state"], status["child_alive"]), ("reconciliation_required", False))
        self.assertFalse(alive(child))
        self.assertNotIn("receipt", self.sup.status(RUN))


ENV_FIXTURE = textwrap.dedent("""
    import json, os, sys
    json.dump(dict(os.environ), open(sys.argv[1], "w"))
""")
CREDENTIALS = {"GH_TOKEN": "FAKE_SENTINEL_GH", "OPENAI_API_KEY": "FAKE_SENTINEL_OPENAI", "ANTHROPIC_API_KEY": "FAKE_SENTINEL_ANTHROPIC",
               "ANY_FUTURE_SECRET": "FAKE_SENTINEL_FUTURE", "HTTPS_PROXY": "http://user:FAKE_SENTINEL_PROXY@proxy.invalid:3128",
               "OPENCODE_CONFIG_CONTENT": "{\"apiKey\": \"FAKE_SENTINEL_CONFIG\"}"}
SAFE = {"PATH": "/usr/bin:/bin", "HOME": "/tmp/fake-home", "XDG_DATA_HOME": "/tmp/fake-home/.local/share", "LANG": "C.UTF-8",
        "NO_PROXY": "localhost"}


class EnvironmentBoundary(Harness):
    """B3: the spec is persisted where a same-user sandboxed writer can read it, so only nonsecret env may enter it."""

    def run_env(self, mode_env, run_id=RUN):
        out = self.root.parent / ("seen-" + run_id)
        env_fixture = self.root.parent / "env_fixture.py"
        env_fixture.write_text(ENV_FIXTURE)
        argv = [sys.executable, "-I", str(env_fixture), str(out)]
        return out, argv

    def test_submit_persists_only_an_allow_list_of_nonsecret_environment(self):
        out, argv = self.run_env(None)
        intent = self.sup.submit(RUN, argv, self.root, timeout=30, env={**SAFE, **CREDENTIALS})
        persisted = (self.state / RUN / "intent.json").read_text()
        for name, value in CREDENTIALS.items():
            self.assertNotIn(value, persisted, name + " was persisted")
            self.assertNotIn(name, intent["spec"]["env"])
        self.assertEqual(intent["spec"]["env"], SAFE)
        self.sup.start(RUN)
        self.assertEqual(self.sup.wait(RUN, timeout=20)["receipt"]["outcome"], "succeeded")
        seen = json.loads(out.read_text())
        self.assertEqual(seen, SAFE)
        # idempotent: the same unsafe request is the same job; a different safe value is a conflict
        self.assertEqual(self.sup.submit(RUN, argv, self.root, timeout=30, env={**SAFE, **CREDENTIALS}), intent)
        with self.assertRaises(Conflict):
            self.sup.submit(RUN, argv, self.root, timeout=30, env={**SAFE, "LANG": "C"})

    def test_worker_does_not_forward_secrets_from_a_legacy_intent(self):
        out, argv = self.run_env(None, "b" * 32)
        run_id = "b" * 32
        self.sup.submit(run_id, argv, self.root, timeout=30, env=SAFE)
        path = self.state / run_id / "intent.json"
        intent = json.loads(path.read_text())
        intent["spec"]["env"] = {**SAFE, **CREDENTIALS}       # an intent written before the allow-list existed
        path.write_text(json.dumps(intent))
        self.sup.start(run_id)
        self.assertEqual(self.sup.wait(run_id, timeout=20)["receipt"]["outcome"], "succeeded")
        self.assertEqual(json.loads(out.read_text()), SAFE)

    def test_native_launch_locations_are_a_closed_opt_in_set_never_a_prefix_rule(self):
        locations = {"COOK2_OC_ENV": "/srv/trusted/launch.env", "COOK2_OC_AUTH": "/srv/trusted/auth.json",
                     "COOK2_OC_BIN": "/opt/oc/bin/opencode"}
        extras = {"COOK2_OC_ENV_PASS": "FAKE_SENTINEL_ENVPASS", "COOK2_ANY": "FAKE_SENTINEL_COOK2", "WFC_ANY": "FAKE_SENTINEL_WFC",
                  "COOK2_OC_KEY_ENV": "FAKE_SENTINEL_KEYENV"}
        every = {**SAFE, **locations, **extras, **CREDENTIALS}
        out, argv = self.run_env(None, "e" * 32)
        generic = self.sup.submit("e" * 32, argv, self.root, timeout=30, env=every)
        self.assertEqual(generic["spec"]["env"], SAFE)                  # a generic job never carries the native locations
        self.assertNotIn("native", generic["spec"])
        out, argv = self.run_env(None, "f" * 32)
        native = self.sup.submit("f" * 32, argv, self.root, timeout=30, env=every, native=True)
        self.assertEqual(native["spec"]["env"], {**SAFE, **locations})
        for value in (*extras.values(), *CREDENTIALS.values()):
            self.assertNotIn(value, (self.state / ("f" * 32) / "intent.json").read_text())
        self.assertEqual(safe_env({"COOK2_OC_BIN": "a\nb"}, native=True), {})   # multi-line value is not a location
        # a legacy/forged intent cannot widen the set: the worker re-applies the same closed constant
        path = self.state / ("f" * 32) / "intent.json"
        intent = json.loads(path.read_text())
        intent["spec"]["env"] = {**SAFE, **locations, **extras, **CREDENTIALS}
        path.write_text(json.dumps(intent))
        self.sup.start("f" * 32)
        self.assertEqual(self.sup.wait("f" * 32, timeout=20)["receipt"]["outcome"], "succeeded")
        self.assertEqual(json.loads(out.read_text()), {**SAFE, **locations})

    def test_env_none_still_inherits_and_types_are_validated(self):
        out, argv = self.run_env(None, "c" * 32)
        self.sup.submit("c" * 32, argv, self.root, timeout=30)
        self.assertIsNone(json.loads((self.state / ("c" * 32) / "intent.json").read_text())["spec"]["env"])
        with self.assertRaises(ValueError):
            self.sup.submit("d" * 32, argv, self.root, timeout=30, env={"A": 1})


class Stopping(Harness):
    def test_stop_terminates_own_group_and_spares_unrelated_processes(self):
        decoy = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(600)"])
        self.addCleanup(decoy.wait)
        self.addCleanup(decoy.kill)
        self.sup.submit(RUN, self.argv("block"), self.root, timeout=60)
        self.sup.start(RUN)
        _, child, _ = self.accept()
        self.sup.stop(RUN, grace=1)
        self.assertEqual(self.sup.wait(RUN, timeout=20)["receipt"]["outcome"], "stopped")
        self.assertFalse(alive(child))
        self.assertIsNone(decoy.poll())

    def test_forged_or_reused_pid_registration_is_never_signalled(self):
        decoy = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(600)"],
                                 process_group=0)
        self.addCleanup(decoy.wait)
        self.addCleanup(decoy.kill)
        self.sup.submit(RUN, self.argv("ok", "0"), self.root, timeout=30)
        forged = {"pid": decoy.pid, "start": "1", "boot": "x", "sid": decoy.pid,
                  "child": {"pid": decoy.pid, "start": "1", "sid": decoy.pid}}
        (self.state / RUN / "worker.json").write_text(json.dumps(forged))
        status = self.sup.stop(RUN, grace=0.2)
        self.assertEqual((status["state"], status["child_alive"]), ("reconciliation_required", False))
        self.assertIsNone(decoy.poll())
        self.assertEqual(self.sup.start(RUN)["state"], "reconciliation_required")
        self.assertEqual(self.executions(), 0)

    def test_stop_before_start_cancels_without_executing(self):
        self.sup.submit(RUN, self.argv("ok", "0"), self.root, timeout=30)
        self.assertEqual(self.sup.stop(RUN)["receipt"]["outcome"], "cancelled")
        self.assertEqual(self.sup.start(RUN)["receipt"]["outcome"], "cancelled")
        self.assertEqual(self.executions(), 0)

    def test_drain_refuses_new_starts_and_reports_active_runs(self):
        other = "b" * 32
        self.sup.submit(RUN, self.argv("block"), self.root, timeout=60)
        self.sup.submit(other, self.argv("ok", "0"), self.root, timeout=30)
        self.sup.start(RUN)
        conn, _, _ = self.accept()
        self.assertEqual(self.sup.drain(), [RUN])
        with self.assertRaises(Conflict):
            self.sup.start(other)
        self.assertEqual(self.sup.status(other)["state"], "submitted")
        conn.sendall(b"go")
        self.sup.wait(RUN, timeout=20)
        self.assertEqual(self.sup.drain(), [])
        self.sup.resume()
        self.sup.start(other)
        self.assertEqual(self.sup.wait(other, timeout=20)["state"], "completed")


# Native topology (oc-backend.sh oc_start): the wake script waits on a CLI that `perl setpgrp` moved into its OWN process
# group, still inside the worker's session. "block" waits for it; "exit" returns 0 and leaves it behind.
NATIVE_FIXTURE = textwrap.dedent("""
    import os, socket, subprocess, sys, time
    sock, mode, ready = sys.argv[1:4]
    sleeper = ("import os,signal,sys,time\\n"
               "if sys.argv[2] == 'ignore': signal.signal(signal.SIGTERM, signal.SIG_IGN)\\n"
               "open(sys.argv[1] + '.tmp', 'w').write(f'{os.getpid()} {os.getpgid(0)}')\\n"
               "os.rename(sys.argv[1] + '.tmp', sys.argv[1])\\n"
               "time.sleep(600)")
    kid = subprocess.Popen(["perl", "-e", "setpgrp(0, 0); exec @ARGV", sys.executable, "-c", sleeper, ready,
                            "ignore" if mode.endswith("ignore") else "plain"])
    while not os.path.exists(ready):
        time.sleep(0.02)
    s = socket.socket(socket.AF_UNIX); s.connect(sock)
    s.sendall(f"{os.getpid()} {kid.pid} {os.getpgid(0)} {open(ready).read().split()[1]}\\n".encode())
    if mode.startswith("exit"):
        sys.exit(0)
    kid.wait()
""")


def identity(pid):
    return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[19]


def kill_exact(pid, start):
    """SIGKILL one process only if it is still the exact recorded process (pid + start time)."""
    try:
        if identity(pid) == start:
            os.kill(pid, signal.SIGKILL)
    except (FileNotFoundError, ProcessLookupError, IndexError):
        pass


class SessionCleanup(Harness):
    """B6: a terminal receipt must mean no member of the job's session is left, in any process group."""

    def setUp(self):
        super().setUp()
        self.native = self.fixture.parent / "native_fixture.py"
        self.native.write_text(NATIVE_FIXTURE)
        self.ready = str(self.fixture.parent / "ready")

    def native_argv(self, mode):
        return [sys.executable, "-I", str(self.native), self.sock_path, mode, self.ready]

    def accept_native(self):
        conn, _ = self.server.accept()
        conn.settimeout(20)
        self.addCleanup(conn.close)
        parent, child, parent_group, child_group = (int(x) for x in conn.makefile().readline().split())
        for pid in (parent, child):       # exact-identity cleanup even when the assertions below fail
            start = identity(pid)
            self.addCleanup(kill_exact, pid, start)
        self.assertNotEqual(parent_group, child_group, "fixture must reproduce the separate-process-group topology")
        return parent, child

    def decoys(self):
        same_session = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(600)"])
        other_session = subprocess.Popen([sys.executable, "-c", "import time; time.sleep(600)"],
                                         start_new_session=True)
        for decoy in (same_session, other_session):
            self.addCleanup(decoy.wait)
            self.addCleanup(decoy.kill)
        return same_session, other_session

    def assert_decoys_alive(self, decoys):
        for decoy in decoys:
            self.assertIsNone(decoy.poll())

    def test_timeout_leaves_no_descendant_in_a_separate_process_group(self):
        decoys = self.decoys()
        self.sup.submit(RUN, self.native_argv("block"), self.root, timeout=1.5, grace=0.5)
        self.sup.start(RUN)
        parent, child = self.accept_native()
        receipt = self.sup.wait(RUN, timeout=20)["receipt"]
        self.assertEqual(receipt["outcome"], "timed_out")
        self.assertFalse(alive(parent))
        self.assertFalse(alive(child), "the separate-group descendant outlived the timed_out receipt")
        self.assert_decoys_alive(decoys)

    def test_explicit_stop_leaves_no_descendant_in_a_separate_process_group(self):
        decoys = self.decoys()
        self.sup.submit(RUN, self.native_argv("block"), self.root, timeout=60, grace=0.5)
        self.sup.start(RUN)
        parent, child = self.accept_native()
        self.sup.stop(RUN, grace=0.5)
        receipt = self.sup.wait(RUN, timeout=20)["receipt"]
        self.assertEqual(receipt["outcome"], "stopped")
        self.assertFalse(alive(parent))
        self.assertFalse(alive(child), "the separate-group descendant outlived the stopped receipt")
        self.assert_decoys_alive(decoys)

    def test_normal_completion_leaves_no_stray_in_a_separate_process_group(self):
        decoys = self.decoys()
        self.sup.submit(RUN, self.native_argv("exit"), self.root, timeout=30, grace=0.5)
        self.sup.start(RUN)
        _, child = self.accept_native()
        receipt = self.sup.wait(RUN, timeout=20)["receipt"]
        self.assertEqual((receipt["outcome"], receipt["exit_code"]), ("succeeded", 0))
        self.assertFalse(alive(child), "a stray outlived the succeeded receipt")
        self.assert_decoys_alive(decoys)

    def test_descendant_ignoring_sigterm_is_killed_before_the_receipt(self):
        self.sup.submit(RUN, self.native_argv("block-ignore"), self.root, timeout=1.5, grace=0.5)
        self.sup.start(RUN)
        _, child = self.accept_native()
        self.assertEqual(self.sup.wait(RUN, timeout=20)["receipt"]["outcome"], "timed_out")
        self.assertFalse(alive(child))

    def test_receipt_is_withheld_when_cleanup_cannot_be_proven(self):
        # A worker whose member signalling is a no-op cannot prove the session empty: no terminal receipt, so the
        # run stays reconciliation_required (child_alive) and is never claimed finished or executed again.
        self.sup.submit(RUN, self.native_argv("block"), self.root, timeout=1, grace=0.3)
        ready, write = os.pipe()
        code = ("import sys; sys.path.insert(0, sys.argv[1]); import jev.jobs as j;"
                "j._signal_verified = lambda *a: False; j.CLEANUP_SETTLE = 0.5; j._worker(sys.argv[2], int(sys.argv[3]))")
        subprocess.run([sys.executable, "-c", code, str(Path(__file__).parent), str(self.state / RUN), str(write)],
                       pass_fds=[write], start_new_session=True, check=True, timeout=30,
                       stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        os.close(write)
        self.addCleanup(os.close, ready)
        _, child = self.accept_native()
        deadline = time.monotonic() + 20
        while time.monotonic() < deadline and self.sup.status(RUN)["state"] == "running":
            time.sleep(0.05)
        status = self.sup.status(RUN)
        self.assertEqual(status["state"], "reconciliation_required", "a terminal receipt was written without proof of cleanup")
        self.assertTrue(status["child_alive"])
        self.assertTrue(alive(child))
        self.assertFalse((self.state / RUN / "receipt.json").exists())
        self.assertEqual(self.sup.start(RUN)["state"], "reconciliation_required")
        self.assertEqual(self.sup.stop(RUN, grace=0.5)["child_alive"], False)   # the owner-approved reconcile path reaps
        self.assertFalse(alive(child))
        self.assertFalse((self.state / RUN / "receipt.json").exists())


if __name__ == "__main__":
    unittest.main()
