"""quota-recover.py: the owner's one-command recovery after a quota stop (S22-01, 17/12/2026)."""
import json
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from jev import availability  # noqa: E402
from jev.state import Store  # noqa: E402

SCRIPT = HERE / "quota-recover.py"


class QuotaRecover(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.dir = self.root / ".cook2" / "S22-01"
        (self.dir / "jev").mkdir(parents=True)
        (self.dir / "jev" / "config.json").write_text(json.dumps({"schema_version": 1, "mode": "active", "scopes": ["model"]}))
        self.now = time.time()

    def hold(self, provider="claude", model="sonnet"):
        availability.record(self.dir / "jev", "r-%s" % provider, 1,
                            {"provider": provider, "backend": "claude", "model": model, "role": "brainstorm",
                             "failure_class": "quota", "reason": "usage_limit", "http_status": 429}, now=self.now)

    def state(self, **fields):
        value = {"target": "S22-01", "step": "needs_owner", "step_before_owner": "brainstorm_pending_quota", "phase": "S22-01a", **fields}
        (self.dir / "state.json").write_text(json.dumps(value))

    def read(self):
        return json.loads((self.dir / "state.json").read_text())

    def test_clears_the_hold_and_puts_the_step_back(self):
        self.hold(); self.state()
        import importlib.util
        spec = importlib.util.spec_from_file_location("quota_recover", SCRIPT)
        mod = importlib.util.module_from_spec(spec); spec.loader.exec_module(mod)
        got = mod.recover(self.dir, "claude", now=self.now + 5)
        self.assertEqual(got, {"cleared": 1, "restored": "brainstorm_pending_quota"})
        st = self.read()
        self.assertEqual(st["step"], "brainstorm_pending_quota")
        self.assertNotIn("step_before_owner", st)
        self.assertEqual(st["phase"], "S22-01a")
        self.assertNotIn(("claude", "sonnet"), availability.unavailable(self.dir / "jev", self.now + 10))
        note = (self.dir / "sprint-report.md").read_text()
        self.assertIn("KHÔNG còn cần chủ dự án quyết", note)
        self.assertIn("brainstorm_pending_quota", note)

    def test_another_providers_hold_is_left_alone(self):
        self.hold("claude"); self.hold("openai", "gpt-6.1-sol"); self.state()
        out = subprocess.run([sys.executable, "-I", str(SCRIPT), "S22-01", "--root", str(self.root)], capture_output=True, text=True, timeout=30)
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertIn(("openai", "gpt-6.1-sol"), availability.unavailable(self.dir / "jev", time.time()))
        self.assertNotIn(("claude", "sonnet"), availability.unavailable(self.dir / "jev", time.time()))

    def test_a_step_parked_for_another_reason_is_not_touched(self):
        self.state(step_before_owner="plan_review")
        out = subprocess.run([sys.executable, "-I", str(SCRIPT), "S22-01", "--root", str(self.root)], capture_output=True, text=True, timeout=30)
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertEqual(self.read()["step"], "needs_owner")
        self.assertFalse((self.dir / "sprint-report.md").exists())
        self.assertIn("unchanged", out.stdout)

    def test_a_running_step_is_not_touched_and_missing_pieces_are_fine(self):
        self.state(step="coding"); (self.dir / "jev" / "state.json").unlink(missing_ok=True)
        out = subprocess.run([sys.executable, "-I", str(SCRIPT), "S22-01", "--root", str(self.root)], capture_output=True, text=True, timeout=30)
        self.assertEqual(out.returncode, 0, out.stderr)
        self.assertEqual(self.read()["step"], "coding")

    def test_bad_target_and_missing_directory_fail_cleanly(self):
        bad = subprocess.run([sys.executable, "-I", str(SCRIPT), "../x", "--root", str(self.root)], capture_output=True, text=True, timeout=30)
        self.assertNotEqual(bad.returncode, 0)
        gone = subprocess.run([sys.executable, "-I", str(SCRIPT), "S9-09", "--root", str(self.root)], capture_output=True, text=True, timeout=30)
        self.assertEqual(gone.returncode, 2)
        self.assertIn("no such target directory", gone.stderr)


if __name__ == "__main__":
    unittest.main()
