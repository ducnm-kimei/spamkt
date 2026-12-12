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
import unittest

from jev.jobs import Conflict, Supervisor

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


if __name__ == "__main__":
    unittest.main()
