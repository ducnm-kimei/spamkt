"""One retained native leader session per sprint/worktree, kept apart from the task-coordinator registry.

A normal OpenCode leader wake resumes the one explicitly recorded native SID (never global --continue/--last); a fresh
session is opened only when the retained one is missing, incompatible with the current route, or past the configured
call/context budget, and the old identity is then released so oc_sweep may delete it. No Docker, no real model, no network.
"""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from jev.leader import LeaderError, LeaderRegistry
from jev.sessions import SessionRegistry, all_retained_ids

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
SESSION_PY = HERE / "jev-session.py"
OC_BACKEND = HERE.parent / "workflow-stable" / "oc-backend.sh"

SID = "ses_Leader123abc"
OTHER_SID = "ses_Leader456def"
COMPAT = {"backend": "opencode", "provider": "opencode-go", "model": "deepseek-v4.1-flash",
          "version": "1.19.6", "data_dir_identity": "acc-data-01"}
COORD_SID = "ses_Coord123abc"
COORD_COMPAT = {"backend": "opencode", "provider": "opencode-go", "model": "deepseek-v4.1-flash",
                "version": "1.19.6", "data_dir_identity": "acc-data-01"}
COORD_CTX = {"goal": "resolve one task case", "plan": "phases a-b",
             "current_facts": {"head_sha": "a" * 40}}


def steps(sid, *ids, context=0):
    events = []
    for i in ids:
        events.append({"type": "step_start", "sessionID": sid, "part": {"id": i}})
        events.append({"type": "step_finish", "sessionID": sid,
                       "part": {"id": "f" + i, "tokens": {"input": context, "output": 5,
                                                          "cache": {"read": 0, "write": 0}}}})
    return events


class LeaderRegistryTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.dir = Path(self.temp.name)
        self.file = self.dir / "leader-native.json"
        self.reg = LeaderRegistry(self.file, "S9", max_calls=5, context_limit=120000)

    def bind(self, reg=None, sid=SID, compat=None, **events):
        reg = reg or self.reg
        ids = events.get("ids") or (("seed",) if events.get("context") else ())
        reg.bind(sid, compat or COMPAT, steps(sid, *ids, context=events.get("context", 0)))
        return sid

    def test_first_wake_is_fresh_and_never_uses_a_global_continue(self):
        decision = self.reg.plan(COMPAT)
        self.assertEqual((decision["action"], decision["sid"], decision["args"], decision["reason"]),
                         ("fresh", None, [], "unbound"))
        self.assertNotIn("--continue", json.dumps(decision))
        self.assertNotIn("--last", json.dumps(decision))

    def test_bound_compatible_session_is_resumed_by_explicit_id_on_every_normal_wake(self):
        self.bind()
        for _ in range(3):
            decision = self.reg.plan(COMPAT)
            self.assertEqual((decision["action"], decision["sid"], decision["args"]),
                             ("resume", SID, ["--session", SID]))
            self.assertNotIn("--continue", json.dumps(decision))
            self.assertNotIn("--last", json.dumps(decision))
        self.assertEqual(self.reg.usage()["calls"], 0)          # a wake decision records nothing by itself
        self.assertEqual(self.reg.retained_ids(), [SID])

    def test_missing_native_session_renews(self):
        self.bind()
        decision = self.reg.plan(COMPAT, exists=lambda sid: False)
        self.assertEqual((decision["action"], decision["reason"]), ("fresh", "missing"))

    def test_route_or_account_change_is_incompatible_and_renews(self):
        self.bind()
        changed = dict(COMPAT, model="glm-5.3")
        self.assertEqual((self.reg.plan(changed)["action"], self.reg.plan(changed)["reason"]), ("fresh", "incompatible"))
        changed = dict(COMPAT, data_dir_identity="another-account")
        self.assertEqual(self.reg.plan(changed)["reason"], "incompatible")
        for bad in ({k: v for k, v in COMPAT.items() if k != "version"}, dict(COMPAT, provider=""),
                    dict(COMPAT, extra="x")):
            with self.assertRaises(LeaderError):
                self.reg.plan(bad)

    def test_call_budget_is_cumulative_across_cli_turns_and_processes(self):
        self.bind(ids=("s1", "s2", "s3"))
        self.assertEqual(self.reg.usage()["calls"], 3)
        restarted = LeaderRegistry(self.file, "S9", max_calls=5, context_limit=120000)
        restarted.record_turn("turn-2", SID, steps(SID, "s3", "s4"))   # s3 is a duplicate delivery
        self.assertEqual(restarted.usage()["calls"], 4)
        self.assertEqual(restarted.plan(COMPAT)["action"], "resume")
        restarted.record_turn("turn-3", SID, steps(SID, "s5"))
        self.assertEqual(restarted.usage()["calls"], 5)
        decision = restarted.plan(COMPAT)
        self.assertEqual((decision["action"], decision["reason"]), ("fresh", "calls"))
        self.assertEqual(restarted.usage()["lifetime_calls"], 5)

    def test_context_budget_renews_and_is_reset_by_the_next_binding(self):
        self.bind(context=130000)
        decision = self.reg.plan(COMPAT)
        self.assertEqual((decision["action"], decision["reason"]), ("fresh", "context"))
        self.reg.forget()
        self.bind(sid=OTHER_SID, context=1000)
        self.assertEqual(self.reg.plan(COMPAT)["reason"] if self.reg.plan(COMPAT)["action"] == "fresh" else "resume",
                         "resume")
        self.assertEqual(self.reg.retained_ids(), [OTHER_SID])
        self.assertEqual(self.reg.usage()["context"], 1000)

    def test_a_total_only_token_report_still_counts_as_context(self):
        events = [{"type": "step_start", "sessionID": SID, "part": {"id": "t1"}},
                  {"type": "step_finish", "sessionID": SID, "part": {"id": "ft1", "tokens": {"total": 140000}}}]
        self.reg.bind(SID, COMPAT, events)
        self.assertEqual(self.reg.usage()["context"], 140000)
        self.assertEqual(self.reg.plan(COMPAT)["reason"], "context")

    def test_renewal_releases_the_old_identity_and_keeps_a_new_one_separate(self):
        self.bind()
        self.assertEqual(self.reg.retained_ids(), [SID])
        self.reg.forget()
        self.assertEqual((self.reg.retained_ids(), self.reg.usage()["sid"]), ([], None))
        self.bind(sid=OTHER_SID, ids=("n1",))
        self.assertEqual(self.reg.retained_ids(), [OTHER_SID])
        self.assertEqual(self.reg.plan(COMPAT)["sid"], OTHER_SID)

    def test_binding_itself_is_idempotent_but_a_second_sid_replaces_the_binding(self):
        self.bind(ids=("a",))
        self.reg.bind(SID, COMPAT)                      # the runner reads the same SID again after a poll
        self.assertEqual(self.reg.usage()["calls"], 1)
        self.reg.bind(OTHER_SID, COMPAT)                # a renewed session under the same route
        self.assertEqual(self.reg.retained_ids(), [OTHER_SID])
        self.assertEqual(self.reg.usage()["calls"], 0)

    def test_a_turn_of_another_or_unbound_session_is_refused(self):
        with self.assertRaises(LeaderError):
            self.reg.record_turn("turn-1", SID, steps(SID, "x"))
        self.bind()
        with self.assertRaises(LeaderError):
            self.reg.record_turn("turn-2", OTHER_SID, steps(OTHER_SID, "y"))
        self.assertEqual(self.reg.retained_ids(), [SID])

    def test_leader_and_task_coordinator_identities_stay_separate(self):
        coordinators = self.dir / "coordinators"
        coord = SessionRegistry(coordinators, "S9-04")
        coord.decide_wake("case-1", 1, COORD_COMPAT, COORD_CTX)
        coord.record_turn("turn-1", COORD_SID, steps(COORD_SID, "c1"))
        coord.park("case-1", 1, "evt-1")
        self.bind(sid=SID)
        self.assertEqual(all_retained_ids(coordinators), [COORD_SID])
        self.assertEqual(self.reg.retained_ids(), [SID])
        self.assertNotIn(SID, all_retained_ids(coordinators))
        self.assertNotIn(COORD_SID, self.reg.retained_ids())
        with self.assertRaises(LeaderError):              # the leader never adopts a coordinator's native session
            self.reg.record_turn("turn-9", COORD_SID, steps(COORD_SID, "c9"))

    def test_registry_holds_numbers_and_identifiers_but_no_model_text(self):
        self.reg.bind(SID, COMPAT, steps(SID, "raw-step-id") + [
            {"type": "text", "part": {"text": "secret leader prose"}}])
        raw = self.file.read_text()
        for forbidden in ("secret leader prose", "raw-step-id"):
            self.assertNotIn(forbidden, raw)
        self.assertIn(SID, raw)

    def test_ids_and_corruption_are_refused_not_reset(self):
        for bad in ("", "../S9", "S9 1", "-S9"):
            with self.assertRaises(LeaderError):
                LeaderRegistry(self.dir / "x.json", bad)
        self.bind()
        self.file.write_text('{"schema_version": 99}')
        with self.assertRaises(LeaderError):
            self.reg.plan(COMPAT)
        self.file.write_text('{"schema_version": 1, "target": "S9", "session": null, "lifetime_calls": 0}')
        decision = self.reg.plan(COMPAT)                   # a reset registry file still loads
        self.assertEqual(decision["action"], "fresh")


class LeaderSweepSeam(unittest.TestCase):
    """The real oc_session_delete keeps a bound leader SID and deletes it once the binding is released."""

    def run_delete(self, root, binary):
        script = ('source "$1"; SRC="$2"; TARGET=S9; DIR=.cook2/S9/runner; COOK2_OC_BIN="$3"; '
                  'oc_session_delete "$4"')
        return subprocess.run(["bash", "-c", script, "fixture", str(OC_BACKEND), str(ROOT), str(binary), SID],
                              cwd=root, text=True, capture_output=True)

    def test_retained_leader_survives_sweep_until_renewed(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / ".cook2/S9/runner").mkdir(parents=True)
            reg = LeaderRegistry(root / ".cook2/S9/runner/leader-native.json", "S9")
            reg.bind(SID, COMPAT, [])
            binary = root / "fake-opencode"
            binary.write_text('#!/bin/sh\ntouch "' + str(root / "deleted") + '"\n')
            binary.chmod(0o700)
            run = self.run_delete(root, binary)
            self.assertEqual(run.returncode, 0, run.stderr)
            self.assertFalse((root / "deleted").exists(), "a retained leader session must survive a sweep")
            reg.forget()
            run = self.run_delete(root, binary)
            self.assertEqual(run.returncode, 0, run.stderr)
            self.assertTrue((root / "deleted").exists(), "a released leader session is swept")


class LeaderBridge(unittest.TestCase):
    """jev-session.py: the shell sees one decision line and never a global continue flag."""

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.file = self.root / "leader-native.json"
        self.identity = self.root / "identity.json"
        self.identity.write_text(json.dumps({"provider": "opencode-go", "model": "deepseek-v4.1-flash"}))
        self.bin = self.root / "opencode"
        self.bin.write_text('#!/bin/sh\n[ "$1" = --version ] && { echo 1.19.6; exit 0; }\n'
                            '[ "$1" = export ] && exit "${FAKE_EXPORT_RC:-0}"\nexit 0\n')
        self.bin.chmod(0o700)

    def session(self, *args, env=None):
        e = {**os.environ, "COOK2_OC_BIN": str(self.bin), **(env or {})}
        return subprocess.run([sys.executable, str(SESSION_PY), *args], text=True, capture_output=True, env=e)

    def bind(self, sid=SID):
        run = self.session("leader-bind", "--file", str(self.file), "--target", "S9", "--sid", sid,
                           "--identity", str(self.identity), "--version", "1.19.6")
        self.assertEqual(run.returncode, 0, run.stderr)

    def plan(self, model="deepseek-v4.1-flash", env=None):
        run = self.session("leader-plan", "--file", str(self.file), "--target", "S9",
                           "--provider", "opencode-go", "--model", model, "--version", "1.19.6",
                           "--max-calls", "100", "--context-limit", "120000", env=env)
        self.assertEqual(run.returncode, 0, run.stderr)
        return run.stdout.strip().split()

    def test_bridge_prints_resume_with_the_exact_sid_or_fresh_with_a_reason(self):
        self.bind()
        self.assertEqual(self.plan(), ["resume", SID])
        self.assertEqual(self.plan(model="glm-5.3"), ["fresh", "incompatible"])
        self.assertEqual(self.plan(env={"FAKE_EXPORT_RC": "1"}), ["fresh", "missing"])

    def test_released_session_is_not_retained_and_usage_names_no_sid(self):
        self.bind()
        self.assertTrue(self.session("leader-usage", "--file", str(self.file), "--target", "S9").stdout.startswith("{"))
        self.assertEqual(self.session("leader-forget", "--file", str(self.file), "--target", "S9").returncode, 0)
        usage = json.loads(self.session("leader-usage", "--file", str(self.file), "--target", "S9").stdout)
        self.assertIsNone(usage["sid"])
        self.assertEqual(self.session("leader-retained", "--file", str(self.file), "--target", "S9",
                                       "--sid", SID).returncode, 1)


if __name__ == "__main__":
    unittest.main()
