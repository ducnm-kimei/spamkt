import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent


class JevCommands(unittest.TestCase):
    def run_cli(self, *args):
        env = {k: v for k, v in os.environ.items() if not k.startswith("WFC_")}
        return subprocess.run([sys.executable, str(HERE / "jev-cli.py"), *args],
                              env=env, text=True, capture_output=True)

    def test_configuration_is_target_local_and_status_does_not_advertise_callbacks_as_ready(self):
        with tempfile.TemporaryDirectory() as d:
            run = self.run_cli("configure", "--state-dir", d, "--mode", "off")
            self.assertEqual(run.returncode, 0, run.stderr)
            run = self.run_cli("status", "--state-dir", d)
            self.assertEqual(run.returncode, 0, run.stderr)
            status = json.loads(run.stdout)
            self.assertEqual(status["config"]["mode"], "off")
            self.assertFalse(status["capabilities"]["autonomous_callbacks"])
            self.assertFalse(status["capabilities"]["native_task_resume"])

    def test_unknown_scope_and_unready_reserve_cannot_be_enabled(self):
        with tempfile.TemporaryDirectory() as d:
            for args in (("--scopes", "unknown_scope"), ("--profiles", "xingchi_sol_reserve")):
                run = self.run_cli("configure", "--state-dir", d, "--mode", "active", *args)
                self.assertEqual(run.returncode, 2, run.stderr)
                self.assertFalse((Path(d) / "config.json").exists())

    def test_callback_configuration_advertises_implemented_but_not_live_merge_qualification(self):
        with tempfile.TemporaryDirectory() as d:
            run = self.run_cli('configure', '--state-dir', d, '--mode', 'active',
                               '--scopes', 'leader,planning_return,phase', '--coordinator-profile', 'openai_sol')
            self.assertEqual(run.returncode, 0, run.stderr)
            run = self.run_cli('status', '--state-dir', d)
            value = json.loads(run.stdout)
            self.assertTrue(value['capabilities']['runner_callbacks_implemented'])
            self.assertTrue(value['capabilities']['atomic_plan_content_repair'])
            self.assertFalse(value['capabilities']['live_merge_e2e_qualified'])

    def test_malformed_configuration_stops_cleanly_without_a_traceback(self):
        with tempfile.TemporaryDirectory() as d:
            (Path(d) / "config.json").write_text("[]")
            run = self.run_cli("status", "--state-dir", d)
            self.assertEqual(run.returncode, 2)
            self.assertNotIn("Traceback", run.stderr)


if __name__ == "__main__":
    unittest.main()
