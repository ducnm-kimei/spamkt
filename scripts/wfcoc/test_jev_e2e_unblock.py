"""Regressions for what blocked the live S11-01 trial: stale tools dependencies, a runner without the Jev key and an
`unavailable` with no reason. Host only: no Docker, no network, no real key."""
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE))
from jev.client import JevError  # noqa: E402
from jev.controller import Controller  # noqa: E402
from jev.context import digest  # noqa: E402


class ToolsEntrypoint(unittest.TestCase):
    """The lock stamp lives in a volume; nested node_modules live in the worktree. Both must be present to skip."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.repo = self.tmp / "repo"
        (self.repo / "apps/web").mkdir(parents=True)
        (self.repo / "package-lock.json").write_text("{}")
        text = (ROOT / "deploy/docker/tools.Dockerfile").read_text()
        body = re.search(r"<<'EOF' /usr/local/bin/tools-entrypoint\n(.*?)\nEOF\n", text, re.S).group(1)
        self.script = self.tmp / "entrypoint.sh"
        self.script.write_text(body.replace("cd /repo", 'cd "%s"' % self.repo))
        bin_dir = self.tmp / "bin"
        bin_dir.mkdir()
        (bin_dir / "npm").write_text("#!/bin/sh\necho ci >> \"%s/npm.log\"\n"
                                     "mkdir -p node_modules/.bin apps/web/node_modules/openapi-typescript\n" % self.tmp)
        (bin_dir / "flock").write_text("#!/bin/sh\nexit 0\n")
        for name in ("npm", "flock"):
            (bin_dir / name).chmod(0o755)
        self.env = {"PATH": "%s:%s" % (bin_dir, os.environ["PATH"])}

    def run_tools(self):
        subprocess.run(["bash", str(self.script), "true"], env=self.env, check=True, capture_output=True)
        return (self.tmp / "npm.log").read_text().count("ci")

    def test_unchanged_checkout_installs_once(self):
        self.assertEqual(self.run_tools(), 1)
        self.assertEqual(self.run_tools(), 1)

    def test_recreated_worktree_with_the_same_volume_reinstalls_nested_dependencies(self):
        self.run_tools()
        shutil.rmtree(self.repo / "apps/web/node_modules")  # a new worktree; the volume keeps the stamp
        self.assertEqual(self.run_tools(), 2)
        self.assertTrue((self.repo / "apps/web/node_modules/openapi-typescript").is_dir())


class RunnerKey(unittest.TestCase):
    """The runner hands the key to the controller process only, and refuses to run active Jev without one."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.src, self.wt, self.home = self.tmp / "src", self.tmp / "wt", self.tmp / "home"
        shutil.copytree(HERE / "jev", self.src / "scripts/wfcoc/jev")
        shutil.copy(HERE / "jev-runner.sh", self.src / "scripts/wfcoc/jev-runner.sh")
        (self.src / "scripts/wfcoc/jev-runner.py").write_text(
            "import os\nopen(%r, 'w').write(os.environ.get('TYPESAFE_API_KEY_FILE', ''))\n" % str(self.tmp / "seen"))
        self.jev = self.wt / ".cook2/S9-01/jev"
        self.jev.mkdir(parents=True)
        (self.jev / "state.json").write_text("{}")
        self.home.mkdir()

    def probe(self, mode="active"):
        (self.jev / "config.json").write_text(json.dumps({"schema_version": 1, "mode": mode, "scopes": ["phase"]}))
        (self.wt / "run").mkdir(exist_ok=True)
        script = ('log() { echo "$*" >&2; }; SRC="$1" WT="$2" TARGET=S9-01 DIR="$2/run"; '
                  '. "$SRC/scripts/wfcoc/jev-runner.sh"; jev_runner_probe; rc=$?; '
                  'echo "outer=${TYPESAFE_API_KEY_FILE:-}"; exit $rc')
        return subprocess.run(["bash", "-c", script, "bash", str(self.src), str(self.wt)], capture_output=True, text=True,
                              env={"PATH": os.environ["PATH"], "HOME": str(self.home)})

    def key_file(self):
        path = self.home / ".config/spamkt/jev.env"
        path.parent.mkdir(parents=True)
        path.write_text("export TYPESAFE_API_KEY='test-not-a-key'\n")
        path.chmod(0o600)
        return path

    def test_stored_key_reaches_the_controller_and_not_the_runner_shell(self):
        path = self.key_file()
        done = self.probe()
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual((self.tmp / "seen").read_text(), str(path))
        self.assertEqual(done.stdout.strip(), "outer=")

    def test_active_jev_without_a_key_stops_before_the_controller(self):
        done = self.probe()
        self.assertNotEqual(done.returncode, 0)
        self.assertIn("TYPESAFE_API_KEY", done.stderr)
        self.assertFalse((self.tmp / "seen").exists())

    def test_jev_not_active_needs_no_key(self):
        done = self.probe(mode="shadow")
        self.assertEqual(done.returncode, 0, done.stderr)


class UnavailableReason(unittest.TestCase):
    def test_orchestration_record_says_why_jev_was_unavailable(self):
        class NoKey:
            def choose(self, *_):
                raise JevError("TYPESAFE_API_KEY is not configured")

        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        phases = []
        for suffix in ("a", "b"):
            path = "prompt-%s.md" % suffix
            (root / path).write_text("Approved %s. Edit apps/example/%s.ts." % (suffix, suffix))
            phases.append({"id": "S9-01" + suffix, "branch": "cook2/S9-01" + suffix, "base": "origin/dev",
                           "prompt": {"path": path, "sha256": digest((root / path).read_bytes())}, "inputs": [],
                           "allowed_paths": ["apps/example/%s.ts" % suffix], "complexity": "low", "risk": "R1",
                           "depends": [], "acceptance": ["ok"]})
        controller = Controller(root, root / ".cook2/S9-01/jev", client=NoKey())
        state = {"jobs": {}}
        manifest = {"target": "S9-01", "plan_revision": 1}
        got = controller._decide(manifest, state, {"one": "a", "two": "b"}, 1)
        self.assertEqual(got["source"], "fallback")
        record = json.loads(next((root / ".cook2/S9-01/jev/requests").glob("*.json")).read_text())
        self.assertEqual(record["reason"], "TYPESAFE_API_KEY is not configured")


class HaltAttention(unittest.TestCase):
    """An escalated case halts Jev for good: the owner must find out where, why and what to do, once per halt."""

    def run_attention(self, tmp, times=1):
        main, run = tmp / "main", tmp / "wt/.cook2/S9-01/runner"
        run.mkdir(parents=True)
        (main / ".cook2").mkdir(parents=True)
        (run / "jev-status.json").write_text(json.dumps({"status": "escalated", "case_id": "c1", "attention": {
            "id": "escalated:c1", "detail": "Jev escalated case c1: registered helper failed with exit 4"}}))
        script = ('log() { echo "$*" >> "$DIR/runner.log"; }; SRC="$1" MAIN="$2" WT="$3" TARGET=S9-01 DIR="$4"; '
                  '. "$SRC/scripts/wfcoc/jev-runner.sh"; for i in $(seq %d); do jev_attention; done' % times)
        done = subprocess.run(["bash", "-c", script, "bash", str(ROOT), str(main), str(tmp / "wt"), str(run)],
                              capture_output=True, text=True, env={"PATH": os.environ["PATH"], "HOME": str(tmp)})
        self.assertEqual(done.returncode, 0, done.stderr)
        return main / ".cook2/jev-attention.md", run / "runner.log"

    def test_a_halt_is_recorded_once_with_the_case_and_where_to_look(self):
        with tempfile.TemporaryDirectory() as name:
            report, log = self.run_attention(Path(name), times=3)
            text = report.read_text()
            self.assertEqual(text.count("escalated:c1"), 1)
            self.assertIn("registered helper failed with exit 4", text)
            self.assertIn(".cook2/S9-01/runner/jev-status.json", text)
            self.assertIn(".cook2/S9-01/jev/state.json", text)
            notices = [line for line in log.read_text().splitlines() if "NOTIFY" in line]
            self.assertEqual(len(notices), 1)
            self.assertIn(".cook2/jev-attention.md", notices[0])
            self.assertNotIn("OWNER-REPORT.md", notices[0])


if __name__ == "__main__":
    unittest.main()
