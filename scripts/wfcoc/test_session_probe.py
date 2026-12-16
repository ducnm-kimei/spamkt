"""Native session export probe: OpenCode 2.x `session export` with a 1.x `export` fallback."""
import inspect
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from jev import coordinator
from jev.leader import LeaderRegistry
from jev.sessions import export_commands, native_session_exists

SESSION_PY = Path(__file__).resolve().parent / "jev-session.py"
SID = "ses_Probe123abc"
OTHER = "ses_Other123abc"
V2 = "opencode v2.5.1"
V1 = "1.19.6"
NEW = "session export " + SID
OLD = "export " + SID

FAKE = '''#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_LOG"
[ -n "$FAKE_SLEEP" ] && sleep "$FAKE_SLEEP"
case "$FAKE_CLI:$1" in
  2:--version) echo "opencode v2.5.1"; exit 0 ;;
  1:--version) echo "1.19.6"; exit 0 ;;
  2:session) [ "$2" = export ] && [ "$3" = "$FAKE_KNOWN" ] && { echo '{"info":{}}'; exit 0; }
             echo "Session not found: $3" >&2; exit 1 ;;
  2:export) echo "Unexpected positional argument: \\"$2\\"" >&2; exit 1 ;;
  1:export) [ "$2" = "$FAKE_KNOWN" ] && { echo '{}'; exit 0; }; exit 1 ;;
  1:session) exit "${FAKE_V1_SESSION_RC:-0}" ;;
esac
exit 1
'''


class FakeCli(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.bin = self.root / "opencode"
        self.bin.write_text(FAKE)
        self.bin.chmod(0o700)
        self.log = self.root / "calls.log"

    def fake(self, cli, known=SID, **extra):
        env = {"FAKE_CLI": str(cli), "FAKE_KNOWN": known, "FAKE_LOG": str(self.log),
               "FAKE_SLEEP": "", "FAKE_V1_SESSION_RC": "", **extra}
        return patch.dict(os.environ, env)

    def calls(self):
        return self.log.read_text().splitlines() if self.log.exists() else []

    def clear(self):
        self.log.unlink(missing_ok=True)


class NativeProbe(FakeCli):
    def check(self, cli, version, known, expected, lines, **extra):
        self.clear()
        with self.fake(cli, known, **extra):
            self.assertIs(native_session_exists(SID, version, str(self.bin)), expected)
        self.assertEqual(self.calls(), lines)

    def test_2x_uses_session_export(self):
        self.check(2, V2, SID, True, [NEW])

    def test_2x_missing_session_does_not_fall_back(self):
        self.check(2, V2, OTHER, False, [NEW])

    def test_1x_uses_export(self):
        self.check(1, V1, SID, True, [OLD])

    def test_1x_never_trusts_a_successful_unknown_session_subcommand(self):
        self.check(1, V1, OTHER, False, [OLD])

    def test_unparsed_version_tries_2x_first(self):
        for version in ("fixture-1", "", None):
            with self.subTest(version=version):
                self.check(2, version, SID, True, [NEW])

    def test_unparsed_version_falls_back_to_1x(self):
        self.check(1, "fixture-1", SID, True, [NEW, OLD], FAKE_V1_SESSION_RC="1")

    def test_unparsed_version_reports_missing_after_both_forms(self):
        self.check(1, None, OTHER, False, [NEW, OLD], FAKE_V1_SESSION_RC="1")

    def test_invalid_sid_starts_no_process(self):
        for sid in ("", "-rf", "ses_", "ses_abc", "../ses_abcdef1", None):
            with self.subTest(sid=sid), self.fake(2):
                self.assertIs(native_session_exists(sid, V2, str(self.bin)), False)
        self.assertEqual(self.calls(), [])

    def test_missing_binary_is_not_an_error(self):
        self.assertIs(native_session_exists(SID, V2, str(self.root / "absent")), False)

    def test_timeout_does_not_try_the_next_form(self):
        started = time.monotonic()
        with self.fake(2, FAKE_SLEEP="5"):
            self.assertIs(native_session_exists(SID, None, str(self.bin), timeout=1), False)
        self.assertLess(time.monotonic() - started, 4)
        self.assertEqual(len(self.calls()), 1)

    def test_export_commands_by_major_version(self):
        new, old = ["session", "export", SID], ["export", SID]
        self.assertEqual(export_commands(SID, V2), [new])
        self.assertEqual(export_commands(SID, V1), [old])
        self.assertEqual(export_commands(SID, "x"), [new, old])


class ProbeBridge(FakeCli):
    def setUp(self):
        super().setUp()
        self.file = self.root / "leader-native.json"
        self.identity = self.root / "identity.json"
        self.identity.write_text(json.dumps({"provider": "opencode-go", "model": "deepseek-v4.1-flash"}))

    def session(self, *args):
        env = {**os.environ, "COOK2_OC_BIN": str(self.bin)}
        run = subprocess.run([sys.executable, str(SESSION_PY), *args], text=True, capture_output=True, env=env)
        self.assertEqual(run.returncode, 0, run.stderr)
        return run.stdout.strip()

    def bind_and_plan(self, version, *extra, times=1):
        self.session("leader-bind", "--file", str(self.file), "--target", "S9", "--sid", SID,
                     "--identity", str(self.identity), "--version", version)
        self.clear()
        out = [self.session("leader-plan", "--file", str(self.file), "--target", "S9",
                            "--provider", "opencode-go", "--model", "deepseek-v4.1-flash",
                            "--version", version, *extra) for _ in range(times)]
        return out if times > 1 else out[0]

    def retained(self):
        return LeaderRegistry(self.file, "S9").retained_ids()

    def test_2x_live_session_is_resumed(self):
        with self.fake(2):
            self.assertEqual(self.bind_and_plan(V2), "resume " + SID)
        self.assertEqual(self.retained(), [SID])

    def test_2x_missing_session_is_fresh_and_plan_writes_nothing(self):
        with self.fake(2, OTHER):
            self.assertEqual(self.bind_and_plan(V2), "fresh missing")
        self.assertEqual(self.retained(), [SID])

    def test_1x_bridge_keeps_working(self):
        for known, expected in ((SID, "resume " + SID), (OTHER, "fresh missing")):
            with self.subTest(known=known), self.fake(1, known):
                self.assertEqual(self.bind_and_plan(V1), expected)

    def test_no_probe_starts_no_process(self):
        with self.fake(2, OTHER):
            self.assertEqual(self.bind_and_plan(V2, "--no-probe"), "resume " + SID)
        self.assertEqual(self.calls(), [])

    def test_next_wakes_keep_the_session(self):
        with self.fake(2):
            self.assertEqual(self.bind_and_plan(V2, times=3), ["resume " + SID] * 3)


class CoordinatorProbe(FakeCli):
    def test_session_exists_uses_the_path_binary(self):
        path = str(self.root) + os.pathsep + os.environ.get("PATH", "")
        for cli, version in ((2, V2), (1, V1)):
            for known, expected in ((SID, True), (OTHER, False)):
                with self.subTest(cli=cli, known=known), self.fake(cli, known, PATH=path):
                    self.assertIs(coordinator.session_exists(SID, version), expected)

    def test_wake_probes_through_the_shared_helper(self):
        source = inspect.getsource(coordinator.wake)
        self.assertIn("session_exists(", source)
        self.assertNotIn("'export'", source)


if __name__ == "__main__":
    unittest.main()
