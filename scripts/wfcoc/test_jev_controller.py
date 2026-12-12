import copy
from pathlib import Path
import tempfile
import unittest

from jev.context import digest
from jev.controller import Controller
from jev.state import Conflict


class FakeChoice:
    def __init__(self, choice):
        self.choice = choice
        self.calls = 0

    def choose(self, state, options, instructions):
        self.calls += 1
        assert self.choice in options
        return {"source": "jev", "choice": self.choice, "model": "jev-test",
                "confidence": 0.7, "probabilities": {},
                "usage": {"input_tokens": 30, "output_tokens": 2}}


class FirstChoice:
    def choose(self, state, options, instructions):
        return {"source": "test", "choice": next(iter(options)), "usage": None}


class WorkflowController(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.state = self.root / ".cook2/S9-01/jev"
        (self.root / "prompt-a.md").write_text("Approved A. Edit apps/example/a.ts. Preserve tests.")
        (self.root / "prompt-b.md").write_text("Approved B. Edit apps/example/b.ts. Preserve tests.")
        self.manifest = {"schema_version": 1, "kind": "task", "target": "S9-01", "plan_revision": 1,
                         "execution_authorized": True, "semantic_approval": "plan-check-1",
                         "requirements_hash": "a" * 64, "phases": [self.phase("a"), self.phase("b")]}
        self.controller = Controller(self.root, self.state, client=FirstChoice())

    def phase(self, suffix):
        path = "prompt-" + suffix + ".md"
        return {"id": "S9-01" + suffix, "branch": "cook2/S9-01" + suffix, "base": "origin/dev",
                "prompt": {"path": path, "sha256": digest((self.root / path).read_bytes())},
                "inputs": [], "allowed_paths": ["apps/example/" + suffix + ".ts"],
                "acceptance": ["AC-" + suffix], "title": "feat: S9-01 " + suffix,
                "complexity": "low", "risk": "R1"}

    def finish(self, choice, **values):
        return self.controller.complete(choice["job_id"], choice["run_id"], {"outcome": "success", **values})

    def through_ship(self):
        self.controller.register(self.manifest)
        first = self.controller.choose()
        self.assertEqual(first["job_id"], "S9-01a:write")
        self.finish(first, head_sha="1" * 40, verified_light=True)
        ship = self.controller.choose()
        self.assertEqual(ship["job_id"], "S9-01a:ship")
        self.finish(ship, head_sha="1" * 40, pr=19, risk="R2", changed_files=["apps/example/a.ts"])

    def test_two_phases_wait_for_real_review_merge_and_final_task_gate(self):
        self.through_ship()
        self.assertNotIn("S9-01b:write", self.controller.read()["ready"])
        while True:
            state = self.controller.read()
            ready = state["ready"]
            if "S9-01a:finish" in ready:
                break
            job = self.controller.choose()
            self.finish(job, reviewed_sha="1" * 40, verdict="clean", findings=[],
                        checked_acceptance=["AC-a"], files_checked=["apps/example/a.ts"],
                        decision="approve", review_markdown="Reviewed actual code")
        merge = self.controller.choose()
        self.finish(merge, merged=True, reviewed_sha="1" * 40)
        self.assertIn("S9-01b:write", self.controller.read()["ready"])
        self.assertNotIn("S9-01:task_gate", self.controller.read()["ready"])
        self.assertEqual(self.controller.read()["coordinator_wakes"], 0)

    def test_jev_not_sorted_order_selects_the_next_independent_job(self):
        self.through_ship()
        client = FakeChoice("S9-01a:risk")
        self.controller.client = client
        chosen = self.controller.choose()
        self.assertEqual(chosen["job_id"], "S9-01a:risk")
        self.assertEqual(chosen["decision"]["source"], "jev")
        self.assertEqual(client.calls, 1)
        self.assertEqual(self.controller.choose()["status"], "running")

    def test_bad_sha_or_unverified_findings_cannot_reach_finish(self):
        self.through_ship()
        job = self.controller.choose()
        self.controller.complete(job["job_id"], job["run_id"], {
            "outcome": "success", "reviewed_sha": "2" * 40, "verdict": "clean", "findings": []})
        state = self.controller.read()
        self.assertEqual(state["status"], "needs_task_decision")
        self.assertNotIn("S9-01a:finish", state["ready"])
        case_id = state["case"]["id"]
        self.assertEqual(self.controller.choose()["case_id"], case_id)
        self.assertEqual(self.controller.choose()["case_id"], case_id)
        self.assertEqual(self.controller.read()["coordinator_wakes"], 1)

    def test_initial_plan_barrier_does_not_start_code_early(self):
        self.manifest["execution_authorized"] = False
        self.controller.register(self.manifest)
        self.assertEqual(self.controller.choose()["status"], "planning_barrier")
        self.controller.authorize(self.controller.read()["manifest_hash"])
        self.assertEqual(self.controller.choose()["job_id"], "S9-01a:write")

    def test_duplicate_callback_is_idempotent_but_a_stale_run_is_refused(self):
        self.controller.register(self.manifest)
        job = self.controller.choose()
        receipt = {"outcome": "success", "head_sha": "1" * 40, "verified_light": True}
        self.controller.complete(job["job_id"], job["run_id"], receipt)
        revision = self.controller.read()["revision"]
        self.controller.complete(job["job_id"], job["run_id"], receipt)
        self.assertEqual(self.controller.read()["revision"], revision)
        with self.assertRaises(Conflict):
            self.controller.complete(job["job_id"], "stale-run", receipt)

    def test_patch_is_cas_and_does_not_erase_completed_work_or_reset_budgets(self):
        self.controller.register(self.manifest)
        job = self.controller.choose()
        self.finish(job, head_sha="1" * 40, verified_light=True)
        revision = self.controller.read()["revision"]
        updated = copy.deepcopy(self.manifest)
        updated["plan_revision"] = 2
        with self.assertRaises(Conflict):
            self.controller.patch(revision - 1, updated)
        self.controller.patch(revision, updated)
        self.assertEqual(self.controller.read()["jobs"]["S9-01a:write"]["status"], "done")
        self.assertEqual(self.controller.read()["jobs"]["S9-01a:write"]["attempts"], 1)
        altered = copy.deepcopy(updated)
        altered["plan_revision"] = 3
        altered["phases"][0]["allowed_paths"] = ["apps/elsewhere.ts"]
        with self.assertRaises(Conflict):
            self.controller.patch(self.controller.read()["revision"], altered)

    def test_manifest_cannot_smuggle_a_shell_command_or_traversal(self):
        for mutate in (lambda m: m["phases"][0].update(command="rm -rf /"),
                       lambda m: m["phases"][0]["prompt"].update(path="../outside.md")):
            manifest = copy.deepcopy(self.manifest)
            mutate(manifest)
            with self.assertRaises(ValueError):
                self.controller.register(manifest)


if __name__ == "__main__":
    unittest.main()
