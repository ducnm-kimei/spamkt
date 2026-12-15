"""Decision/case ledger: request telemetry, FIFO semantic cases, safe resolution, negative assessment cache."""
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from jev import ledger
from jev.client import JevError
from jev.context import digest
from jev.controller import Controller
from jev.engine import resolve_run
from jev.state import Conflict, Store

HERE = Path(__file__).resolve().parent
USAGE = {"input_tokens": 40, "output_tokens": 3}
REVIEW = {"verdict": "clean", "findings": [], "checked_acceptance": ["AC-a"],
          "files_checked": ["apps/example/a.ts"], "decision": "approve"}


class Clock:
    def __init__(self, now=1000.0):
        self.now = now

    def __call__(self):
        return self.now


class Scripted:
    """Fake Choice client: answers from a script, counts paid calls."""

    def __init__(self, *answers, hook=None):
        self.answers, self.calls, self.hook = list(answers), 0, hook

    def choose(self, state, options, instructions):
        self.calls += 1
        if self.hook:
            self.hook()
        answer = self.answers.pop(0) if self.answers else "FIRST"
        if answer is JevError:
            raise JevError("offline")
        choice = next(iter(options)) if answer == "FIRST" else answer
        return {"source": "jev", "choice": choice, "model": "jev-test", "confidence": 0.6,
                "probabilities": {}, "usage": dict(USAGE)}


class ControllerLedger(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.dir = self.root / ".cook2/S9-01/jev"
        (self.root / "prompt-a.md").write_text("Approved A. Edit apps/example/a.ts.")
        phase = {"id": "S9-01a", "branch": "cook2/S9-01a", "base": "origin/dev",
                 "prompt": {"path": "prompt-a.md", "sha256": digest((self.root / "prompt-a.md").read_bytes())},
                 "inputs": [], "allowed_paths": ["apps/example/a.ts"], "acceptance": ["AC-a"],
                 "title": "feat: S9-01 a", "complexity": "low", "risk": "R2"}
        self.manifest = {"schema_version": 1, "kind": "task", "target": "S9-01", "plan_revision": 1,
                         "execution_authorized": True, "semantic_approval": "plan-check-1",
                         "requirements_hash": "a" * 64, "phases": [phase]}
        self.clock = Clock()
        self.client = Scripted()
        self.controller = Controller(self.root, self.dir, client=self.client, clock=self.clock)

    def done(self, choice, **values):
        return self.controller.complete(choice["job_id"], choice["run_id"], {"outcome": "success", **values})

    def reject(self, choice, reason):
        return self.controller.complete(choice["job_id"], choice["run_id"], {"outcome": "failed", "reason": reason})

    def through_ship(self, risk="R2"):
        self.controller.register(self.manifest)
        self.done(self.controller.choose(), head_sha="1" * 40, verified_light=True)
        self.done(self.controller.choose(), head_sha="1" * 40, pr=19, risk=risk, changed_files=["apps/example/a.ts"])

    def revision(self):
        return self.controller.read()["revision"]

    def test_single_legal_action_is_a_rule_without_a_paid_call_or_request(self):
        self.controller.register(self.manifest)
        chosen = self.controller.choose()
        self.assertEqual((chosen["job_id"], chosen["decision"]["source"]), ("S9-01a:write", "rule"))
        self.assertEqual(self.client.calls, 0)
        self.assertEqual(ledger.requests(self.dir), [])

    def test_each_orchestration_request_is_persisted_with_kind_usage_and_id(self):
        self.through_ship()
        chosen = self.controller.choose()
        records = ledger.requests(self.dir)
        self.assertEqual(len(records), 1)
        record = records[0]
        self.assertEqual(record["kind"], "orchestration")
        self.assertEqual(record["request_id"], chosen["decision"]["request_id"])
        self.assertEqual((record["usage"], record["choice"], record["failure_class"]), (USAGE, chosen["job_id"], None))
        self.assertEqual(ledger.requests(self.dir, kind="model_assessment"), [])

    def test_request_is_persisted_even_when_the_revision_races(self):
        self.through_ship()
        self.client.hook = lambda: Store(self.dir).event("external-1", {"x": 1})
        self.assertEqual(self.controller.choose()["status"], "changed")
        self.assertEqual([r["usage"] for r in ledger.requests(self.dir)], [USAGE])

    def test_requests_and_cases_survive_a_controller_restart(self):
        self.through_ship()
        self.reject(self.controller.choose(), "spec mismatch")
        restarted = Controller(self.root, self.dir, client=Scripted(), clock=self.clock)
        self.assertEqual(len(ledger.requests(restarted.directory)), 1)
        self.assertEqual(restarted.choose()["case"]["reason"], "spec mismatch")

    def test_jev_error_runs_first_legal_action_as_fallback_without_waking(self):
        self.through_ship()
        self.client.answers = [JevError]
        chosen = self.controller.choose()
        self.assertEqual((chosen["status"], chosen["job_id"]), ("launch", "S9-01a:spec"))
        self.assertEqual(chosen["decision"]["source"], "fallback")
        state = self.controller.read()
        self.assertEqual((state["coordinator_wakes"], state["case"]), (0, None))
        [record] = ledger.requests(self.dir)
        self.assertEqual((record["failure_class"], record["usage"]), ("unavailable", None))

    def test_abstain_runs_first_legal_action_and_keeps_billed_usage(self):
        self.through_ship()
        self.client.answers = ["ABSTAIN"]
        chosen = self.controller.choose()
        self.assertEqual((chosen["job_id"], chosen["decision"]["source"]), ("S9-01a:spec", "fallback"))
        self.assertEqual(self.controller.read()["coordinator_wakes"], 0)
        [record] = ledger.requests(self.dir)
        self.assertEqual((record["failure_class"], record["usage"]), ("abstain", USAGE))

    def test_distinct_failures_are_fifo_with_one_wake_each_and_deferral_requeues(self):
        self.through_ship()
        self.reject(self.controller.choose(), "spec failed")
        first = self.controller.choose()
        self.assertEqual(self.controller.choose()["case_id"], first["case_id"])
        self.assertEqual(self.controller.read()["coordinator_wakes"], 1)
        with self.assertRaises(Conflict):
            self.controller.resolve_case(first["case_id"], "defer", self.revision())
        self.controller.resolve_case(first["case_id"], "defer", self.revision(), {"type": "time", "at": 1060})
        review = self.controller.choose()
        self.assertEqual(review["job_id"], "S9-01a:review")
        self.reject(review, "review failed")
        second = self.controller.choose()
        self.assertNotEqual(second["case_id"], first["case_id"])
        self.clock.now = 1061
        self.assertEqual(self.controller.choose()["case_id"], second["case_id"])
        self.assertEqual(self.controller.read()["coordinator_wakes"], 2)
        self.controller.resolve_case(second["case_id"], "retry", self.revision())
        again = self.controller.choose()
        self.assertEqual(again["case_id"], first["case_id"])
        self.assertEqual(self.controller.read()["coordinator_wakes"], 3)
        cases = self.controller.read()["cases"]
        self.assertEqual([c["reason"] for c in cases], ["spec failed", "review failed"])

    def test_event_trigger_is_persisted_and_fires_from_a_recorded_event(self):
        self.through_ship()
        self.reject(self.controller.choose(), "spec failed")
        case = self.controller.choose()["case_id"]
        self.controller.resolve_case(case, "defer", self.revision(), {"type": "event", "event_id": "owner-reply"})
        restarted = Controller(self.root, self.dir, client=Scripted(), clock=self.clock)
        stored = next(c for c in restarted.read()["cases"] if c["id"] == case)
        self.assertEqual((stored["status"], stored["trigger"]["event_id"]), ("deferred", "owner-reply"))
        Store(self.dir).event("owner-reply", {"answer": "retry"})
        self.assertEqual(restarted.choose()["case_id"], case)
        self.assertEqual(restarted.read()["coordinator_wakes"], 2)

    def test_retry_preserves_attempts_is_finite_and_escalation_stops_without_waking(self):
        self.through_ship()
        for attempt in (1, 2, 3):
            job = self.controller.choose()
            self.assertEqual(job["job_id"], "S9-01a:spec")
            self.assertEqual(self.controller.read()["jobs"]["S9-01a:spec"]["attempts"], attempt)
            self.reject(job, "spec failed %d" % attempt)
            case = self.controller.choose()["case_id"]
            if attempt < ledger.MAX_ATTEMPTS:
                self.controller.resolve_case(case, "retry", self.revision())
                self.assertEqual(self.controller.read()["jobs"]["S9-01a:spec"]["attempts"], attempt)
        with self.assertRaises(Conflict):
            self.controller.resolve_case(case, "retry", self.revision())
        wakes = self.controller.read()["coordinator_wakes"]
        self.controller.resolve_case(case, "escalate", self.revision())
        self.assertEqual(self.controller.choose()["status"], "escalated")
        self.assertEqual(self.controller.read()["coordinator_wakes"], wakes)

    def test_resolution_is_cas_bound_and_refuses_unknown_cases_and_failed_job_resume(self):
        self.through_ship()
        self.reject(self.controller.choose(), "spec failed")
        case = self.controller.choose()["case_id"]
        for args in ((case, "retry", self.revision() - 1), ("nope", "retry", self.revision()),
                     (case, "resume", self.revision()), (case, "retry", self.revision(), {"type": "time", "at": 1})):
            with self.subTest(args=args), self.assertRaises(Conflict):
                self.controller.resolve_case(*args)

    def test_retry_keeps_the_compulsory_security_floor(self):
        self.manifest["phases"][0]["risk"] = "R3"
        self.through_ship(risk="R0")
        self.client.answers = ["S9-01a:security"]
        security = self.controller.choose()
        self.assertEqual(security["job_id"], "S9-01a:security")
        self.reject(security, "security findings")
        self.controller.resolve_case(self.controller.choose()["case_id"], "retry", self.revision())
        state = self.controller.read()
        self.assertEqual(state["jobs"]["S9-01a:security"]["status"], "pending")
        self.assertNotIn("S9-01a:finish", state["ready"])


class LedgerUnit(unittest.TestCase):
    def state(self, status="needs_decision"):
        return {"revision": 4, "manifest": {"kind": "task", "plan_revision": 1},
                "jobs": {"P:review": {"id": "P:review", "status": status, "attempts": 1}}}

    def test_same_fingerprint_and_revision_is_deduplicated_but_distinct_failures_are_kept(self):
        state = self.state()
        ledger.open_case(state, "bad", {"job_id": "P:review", "receipt": {"x": 1}}, 1.0)
        ledger.open_case(state, "bad", {"job_id": "P:review", "receipt": {"x": 1}}, 2.0)
        ledger.open_case(state, "bad", {"job_id": "P:review", "receipt": {"x": 2}}, 3.0)
        self.assertEqual(len(state["cases"]), 2)
        state["manifest"]["plan_revision"] = 2
        ledger.open_case(state, "bad", {"job_id": "P:review", "receipt": {"x": 1}}, 4.0)
        self.assertEqual(len(state["cases"]), 3)

    def test_successful_jobs_are_never_rerun(self):
        for status in ("done", "skipped", "starting"):
            state = self.state(status)
            case = ledger.open_case(state, "bad", {"job_id": "P:review"}, 1.0)
            ledger.deliver(state, 1.0)
            with self.subTest(status=status), self.assertRaises(Conflict):
                ledger.resolve(state, case["id"], "retry", None, 2.0)
            self.assertEqual(state["jobs"]["P:review"]["status"], status)


class EngineLedger(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        brief = self.root / "brief.json"
        brief.write_text(json.dumps({"task_id": "S1-01", "goal": "Use an existing pattern"}))
        self.state = self.root / "state"
        self.state.mkdir()
        (self.state / "config.json").write_text(json.dumps({
            "schema_version": 1, "mode": "active", "scopes": ["code_model"],
            "profiles": ["go_flash", "go_glm53", "claude_sonnet55", "claude_opus55"]}))
        self.opts = {"role": "code", "complexity": "medium", "task": "S1-01", "area": "logic",
                     "state_dir": str(self.state), "task_brief": str(brief)}
        self.policy = json.loads((HERE / "policy.json").read_text())
        env = patch.dict(os.environ, {k: v for k, v in os.environ.items() if not k.startswith("WFC_")}, clear=True)
        env.start()
        self.addCleanup(env.stop)
        self.clock = Clock()

    def run_with(self, client):
        return resolve_run(self.policy, self.opts, lambda: client, clock=self.clock)

    def test_assessment_requests_are_tagged_model_assessment(self):
        self.run_with(Scripted("go_glm53"))
        [record] = ledger.requests(self.state)
        self.assertEqual((record["kind"], record["usage"], record["choice"]), ("model_assessment", USAGE, "go_glm53"))

    def test_unavailable_and_abstain_are_cached_for_a_bounded_ttl_without_billing_hits(self):
        for answer, failure, usage in ((JevError, "unavailable", None), ("ABSTAIN", "abstain", USAGE)):
            with self.subTest(failure=failure):
                self.setUp()
                client = Scripted(answer, answer)
                baseline = self.run_with(client)["model"]
                self.clock.now += ledger.NEGATIVE_TTL - 1
                hit = self.run_with(client)
                self.assertEqual((client.calls, hit["model"], hit["jev"]["status"]), (1, baseline, "fallback"))
                self.assertTrue(hit["jev"]["cache_hit"])
                self.assertFalse(list((self.state / "assessments").glob("*.json")),
                                 "a failed assessment must never be stored as a success")
                records = ledger.requests(self.state)
                self.assertEqual([(r["failure_class"], r["usage"]) for r in records], [(failure, usage)])
                self.clock.now += 2
                self.run_with(client)
                self.assertEqual((client.calls, len(ledger.requests(self.state))), (2, 2))

    def test_ineligible_choice_keeps_billed_usage_in_one_failure_record(self):
        self.run_with(Scripted("claude_haiku55"))
        [record] = ledger.requests(self.state)
        self.assertEqual((record["failure_class"], record["usage"]), ("invalid", USAGE))


if __name__ == "__main__":
    unittest.main()
