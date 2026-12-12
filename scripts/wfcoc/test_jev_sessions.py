import concurrent.futures
import json
from pathlib import Path
import tempfile
import unittest

from jev.sessions import Conflict, SessionError, SessionRegistry, all_retained_ids

SID = "ses_AbC123def456"
COMPAT = {"backend": "opencode", "provider": "go", "model": "glm-5.3",
          "version": "1.19.6", "data_dir_identity": "acc2-data-01"}
CTX = {"goal": "Ship S9-04 booking link", "plan": "phases a-e approved r3",
       "current_facts": {"head_sha": "a" * 40, "phase": "c"}, "delta": ["phase b verified"]}


def steps(*ids, text="private model prose"):
    events = [{"type": "text", "part": {"text": text}}]
    for i in ids:
        events.append({"type": "step_start", "sessionID": SID, "part": {"id": i, "type": "step-start"}})
        events.append({"type": "step_finish", "part": {"id": "f" + i, "tokens": {"input": 10, "output": 5}}})
    return events


def record_from_process(args):
    directory, turn = args
    reg = SessionRegistry(directory, "S9-04")
    reg.record_turn(turn, SID, steps(turn + "-1", turn + "-2"))
    return turn


class Registry(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.dir = self.temp.name
        self.reg = SessionRegistry(self.dir, "S9-04")

    def bind(self, reg=None, case="case-1", revision=1, step_ids=("p1",)):
        reg = reg or self.reg
        decision = reg.decide_wake(case, revision, COMPAT, CTX)
        reg.record_turn("turn-" + case, SID, steps(*step_ids))
        reg.park(case, revision, "evt-%d" % revision)
        return decision

    def test_first_wake_reseeds_then_later_wake_resumes_exact_session(self):
        first = self.bind()
        self.assertEqual(first["action"], "reseed")
        self.assertIsNone(first["sid"])
        self.assertIn("goal", json.loads(first["packet"]))
        second = self.reg.decide_wake("case-2", 1, COMPAT, CTX)
        self.assertEqual(second["action"], "resume")
        self.assertEqual(second["sid"], SID)
        self.assertEqual(second["args"], ["--session", SID])
        packet = json.loads(second["packet"])
        self.assertNotIn("goal", packet)
        self.assertEqual(packet["last_consumed"], "evt-1")
        self.assertNotIn("--continue", json.dumps(second))

    def test_duplicate_claim_after_reseed_bound_resumes_bound_session(self):
        self.reg.decide_wake("case-1", 1, COMPAT, CTX)
        self.reg.record_turn("turn-1", SID, steps("p1"))
        again = SessionRegistry(self.dir, "S9-04").decide_wake("case-1", 1, COMPAT, {"current_facts": {"x": 1}})
        self.assertEqual((again["action"], again["args"], again["duplicate"]), ("resume", ["--session", SID], True))

    def test_reseed_requires_goal_plan_and_current_facts(self):
        for key in ("goal", "plan", "current_facts"):
            ctx = dict(CTX)
            del ctx[key]
            with self.assertRaises(SessionError):
                SessionRegistry(self.dir, "T-" + key).decide_wake("c", 1, COMPAT, ctx)

    def test_malformed_ids_and_global_continue_are_rejected(self):
        for bad in ("", "../x", "a b", "-x"):
            with self.assertRaises(SessionError):
                SessionRegistry(self.dir, bad)
        self.reg.decide_wake("case-1", 1, COMPAT, CTX)
        for sid in ("--continue", "--last", "last", "ses_../x", "ses_", None):
            with self.assertRaises(SessionError):
                self.reg.record_turn("t", sid, [])
        for case in ("", "../c", None):
            with self.assertRaises(SessionError):
                self.reg.decide_wake(case, 1, COMPAT, CTX)
        with self.assertRaises(SessionError):
            self.reg.decide_wake("case-1", -1, COMPAT, CTX)

    def test_session_of_one_task_is_never_resumed_by_another(self):
        self.bind()
        other = SessionRegistry(self.dir, "S9-05")
        other.decide_wake("case-1", 1, COMPAT, CTX)
        with self.assertRaises(Conflict):
            other.record_turn("turn-x", SID, steps("z1"))
        self.assertEqual(other.retained_ids(), [])

    def test_incompatible_or_malformed_compat_reseeds_or_fails(self):
        self.bind()
        changed = dict(COMPAT, data_dir_identity="acc3-data")
        decision = self.reg.decide_wake("case-2", 1, changed, CTX)
        self.assertEqual((decision["action"], decision["reason"]), ("reseed", "incompatible"))
        for bad in ({k: v for k, v in COMPAT.items() if k != "version"}, dict(COMPAT, model=""),
                    dict(COMPAT, extra="x")):
            with self.assertRaises(SessionError):
                self.reg.decide_wake("case-3", 1, bad, CTX)

    def test_missing_native_session_reseeds_on_demand(self):
        self.bind()
        decision = self.reg.decide_wake("case-2", 1, COMPAT, CTX, exists=lambda sid: False)
        self.assertEqual((decision["action"], decision["reason"]), ("reseed", "missing"))

    def test_cumulative_unique_calls_survive_process_restart(self):
        self.reg.decide_wake("case-1", 1, COMPAT, CTX)
        self.reg.record_turn("turn-1", SID, steps("s1", "s2"))
        self.reg.record_turn("turn-1", SID, steps("s1", "s2", "s3"))  # re-read growing output
        restarted = SessionRegistry(self.dir, "S9-04")
        restarted.record_turn("turn-2", SID, steps("s3", "s4"))  # s3 is a duplicate delivery
        self.assertEqual(restarted.usage()["calls"], 4)
        self.assertEqual(restarted.usage()["tokens"], 60)

    def test_budget_flags_reseed_for_next_wake_only(self):
        reg = SessionRegistry(self.dir, "S9-04", handoff_calls=3, max_calls=5)
        reg.decide_wake("case-1", 1, COMPAT, CTX)
        reg.record_turn("turn-1", SID, steps("a", "b", "c"))
        self.assertTrue(reg.usage()["reseed_next_wake"])
        reg.park("case-1", 1, "evt-1")
        self.assertEqual(reg.status(), "asleep")
        self.assertEqual(reg.retained_ids(), [SID])
        decision = reg.decide_wake("case-2", 1, COMPAT, CTX)
        self.assertEqual((decision["action"], decision["reason"]), ("reseed", "budget"))
        reg.record_turn("turn-2", "ses_NewSession999", steps("n1"))
        self.assertEqual(reg.usage()["calls"], 1)
        self.assertEqual(reg.usage()["lifetime_calls"], 4)
        self.assertFalse(reg.usage()["reseed_next_wake"])

    def test_one_wake_per_case_revision_and_waiting_is_not_stopped(self):
        self.bind()
        first = self.reg.decide_wake("case-2", 4, COMPAT, CTX)
        again = SessionRegistry(self.dir, "S9-04").decide_wake("case-2", 4, COMPAT, CTX)
        self.assertEqual(again["wake_id"], first["wake_id"])
        self.assertTrue(again["duplicate"])
        self.assertEqual(self.reg.status(), "waiting_task_decision")
        with self.assertRaises(Conflict):
            self.reg.decide_wake("case-3", 1, COMPAT, CTX)
        self.reg.park("case-2", 4, "evt-9")
        with self.assertRaises(Conflict):
            self.reg.decide_wake("case-2", 3, COMPAT, CTX)
        with self.assertRaises(Conflict):
            self.reg.park("case-2", 4, "evt-10")

    def test_turns_require_an_active_wake(self):
        with self.assertRaises(Conflict):
            self.reg.record_turn("turn-1", SID, steps("x"))
        self.bind()
        with self.assertRaises(Conflict):
            self.reg.record_turn("turn-2", SID, steps("y"))
        self.reg.decide_wake("case-2", 1, COMPAT, CTX)
        with self.assertRaises(Conflict):
            self.reg.record_turn("turn-3", "ses_SomeoneElse01", steps("y"))

    def test_sweep_protects_only_registered_retained_sessions_and_disposal_waits(self):
        self.bind()
        other = SessionRegistry(self.dir, "S9-05")
        self.assertEqual(all_retained_ids(self.dir), [SID])
        with self.assertRaises(Conflict):
            self.reg.dispose(open_jobs=1, open_cases=0)
        with self.assertRaises(Conflict):
            self.reg.dispose(open_jobs=0, open_cases=2)
        self.reg.decide_wake("case-2", 1, COMPAT, CTX)
        with self.assertRaises(Conflict):
            self.reg.dispose(open_jobs=0, open_cases=0)
        self.reg.park("case-2", 1, "evt-2")
        self.assertEqual(self.reg.dispose(open_jobs=0, open_cases=0), SID)
        self.assertEqual(all_retained_ids(self.dir), [])
        self.assertEqual(self.reg.status(), "disposed")
        with self.assertRaises(Conflict):
            self.reg.decide_wake("case-3", 1, COMPAT, CTX)
        self.assertEqual(other.retained_ids(), [])

    def test_packet_is_bounded_and_secret_free(self):
        with self.assertRaises(SessionError):
            self.reg.decide_wake("c", 1, COMPAT, dict(CTX, plan="x" * 9300))
        for leak in ({"cookie": "abc"}, {"nested": {"API_KEY": "k"}}, {"note": "Bearer abcdef123456"}):
            with self.assertRaises(SessionError):
                self.reg.decide_wake("c", 1, COMPAT, dict(CTX, current_facts=leak))
        decision = self.reg.decide_wake("c", 1, COMPAT, CTX)
        self.assertLessEqual(len(decision["packet"].encode()), 9 * 1024)

    def test_accounting_file_holds_no_prose_or_raw_step_ids(self):
        self.reg.decide_wake("case-1", 1, COMPAT, CTX)
        self.reg.record_turn("turn-1", SID, steps("stepRAW1", text="customer said hello"))
        raw = "".join(p.read_text() for p in Path(self.dir).rglob("*.json"))
        for forbidden in ("customer said hello", "stepRAW1", "Ship S9-04", "phase b verified"):
            self.assertNotIn(forbidden, raw)

    def test_concurrent_processes_do_not_lose_usage(self):
        self.reg.decide_wake("case-1", 1, COMPAT, CTX)
        with concurrent.futures.ProcessPoolExecutor(max_workers=4) as pool:
            list(pool.map(record_from_process, [(self.dir, "t%d" % i) for i in range(8)]))
        self.assertEqual(self.reg.usage()["calls"], 16)

    def test_corrupt_registry_is_not_silently_reset(self):
        self.bind()
        path = next(Path(self.dir).glob("*.json"))
        path.write_text("{\"schema_version\": 99}")
        with self.assertRaises(SessionError):
            self.reg.status()


if __name__ == "__main__":
    unittest.main()
