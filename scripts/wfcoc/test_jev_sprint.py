"""Sprint controller safety: plan barrier, dependency-aware lanes, external task completion."""
import copy
from pathlib import Path
import tempfile
import unittest

from jev.context import digest
from jev.controller import Controller
from jev.state import Conflict

PLAN = "b" * 64


class RecordingChoice:
    """Fake Choice: always the first legal option; records every option set offered."""

    def __init__(self):
        self.offered = []

    def choose(self, state, options, instructions):
        self.offered.append(list(options))
        return {"source": "test", "choice": next(iter(options)), "usage": None}


class SprintController(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.client = RecordingChoice()
        self.controller = Controller(self.root, self.root / ".cook2/S9/jev", client=self.client)

    def task(self, suffix, depends=(), footprint=None):
        path = "brief-" + suffix + ".json"
        (self.root / path).write_text('{"task": "%s"}' % suffix)
        task = {"id": "S9-" + suffix, "depends": ["S9-" + d for d in depends],
                "brief": {"path": path, "sha256": digest((self.root / path).read_bytes())},
                "complexity": "medium", "risk": "R2"}
        if footprint is not None:
            task["footprint"] = footprint
        return task

    def sprint(self, tasks, **extra):
        return {"schema_version": 1, "kind": "sprint", "target": "S9", "plan_revision": 1,
                "execution_authorized": False, "semantic_approval": "sprint-plan-1",
                "requirements_hash": "c" * 64, "tasks": tasks, **extra}

    def plan_all(self):
        receipts = {"brainstorm": {}, "plan": {"plan_sha256": PLAN},
                    "plan_check": {"verdict": "approve", "plan_sha256": PLAN}}
        while True:
            choice = self.controller.choose()
            if choice["status"] != "launch":
                return choice
            kind = self.controller.read()["jobs"][choice["job_id"]]["kind"]
            self.assertIn(kind, receipts, "execution started before the planning barrier")
            self.controller.complete(choice["job_id"], choice["run_id"], {"outcome": "success", **receipts[kind]})

    def authorize(self):
        barrier = self.plan_all()
        self.assertEqual(barrier["status"], "planning_barrier")
        return self.controller.authorize(barrier["authorization_hash"])

    def spawn(self, task):
        choice = self.controller.choose()
        self.assertEqual(choice.get("job_id"), "S9-" + task + ":spawn", choice)
        self.controller.complete(choice["job_id"], choice["run_id"], {"outcome": "success"})
        return choice["run_id"]

    @staticmethod
    def gate(**evidence):
        return {"task_gate_passed": True,
                "evidence": {"merged_head_sha": "d" * 40, "gate_log_sha256": "e" * 64, **evidence}}

    # (4) + (5): authorization binds the validated plan receipts.
    def test_authorization_requires_every_plan_check_and_binds_plan_receipts(self):
        manifest = self.sprint([self.task("A1", footprint=["apps/a/"]), self.task("A2", footprint=["apps/b/"])])
        original = copy.deepcopy(manifest)
        self.controller.register(manifest)
        with self.assertRaises(Conflict):
            self.controller.authorize(self.controller.read()["manifest_hash"])
        barrier = self.plan_all()
        self.assertEqual(barrier["status"], "planning_barrier")
        self.assertNotEqual(barrier["authorization_hash"], barrier["manifest_hash"])
        with self.assertRaises(Conflict):
            self.controller.authorize(barrier["manifest_hash"])
        self.controller.authorize(barrier["authorization_hash"])
        revision = self.controller.read()["revision"]
        self.assertEqual(self.controller.register(original)["revision"], revision)
        changed = copy.deepcopy(original)
        changed["tasks"][0]["risk"] = "R3"
        with self.assertRaises(Conflict):
            self.controller.register(changed)
        self.spawn("A1")

    def test_commissioned_execution_flag_does_not_open_lanes_without_plan_authorization(self):
        self.controller.register(self.sprint([self.task("A1", footprint=["apps/a/"])], execution_authorized=True))
        self.assertEqual(self.plan_all()["status"], "planning_barrier")

    def test_plan_check_without_approval_evidence_needs_a_decision(self):
        self.controller.register(self.sprint([self.task("A1", footprint=["apps/a/"])]))
        for _ in range(2):
            choice = self.controller.choose()
            receipt = {"plan_sha256": PLAN} if choice["job_id"].endswith(":plan") else {}
            self.controller.complete(choice["job_id"], choice["run_id"], {"outcome": "success", **receipt})
        choice = self.controller.choose()
        self.assertEqual(choice["job_id"], "S9-A1:plan_check")
        state = self.controller.complete(choice["job_id"], choice["run_id"],
                                         {"outcome": "success", "verdict": "approve", "plan_sha256": "f" * 64})
        self.assertEqual(state["jobs"]["S9-A1:plan_check"]["status"], "needs_decision")

    def test_authorization_from_a_previous_plan_revision_is_stale(self):
        manifest = self.sprint([self.task("A1", footprint=["apps/a/"])])
        self.controller.register(manifest)
        self.authorize()
        patched = copy.deepcopy(manifest)
        patched.update(plan_revision=2, execution_authorized=True)
        self.controller.patch(self.controller.read()["revision"], patched)
        self.assertEqual(self.plan_all()["status"], "planning_barrier")

    def patched(self, manifest):
        revised = copy.deepcopy(manifest)
        revised.update(plan_revision=self.controller.read()["manifest"]["plan_revision"] + 1)
        return revised

    def test_sprint_patch_after_any_spawn_is_rejected_and_leaves_state_unchanged(self):
        manifest = self.sprint([self.task("A1", footprint=["apps/a/"]), self.task("A2", footprint=["apps/b/"]),
                                self.task("A3", footprint=["apps/c/"])], max_lanes=3)
        self.controller.register(manifest)
        self.authorize()
        run1 = self.spawn("A1")
        self.controller.complete_task("S9-A1", run1, self.gate())
        run2 = self.spawn("A2")  # active lane: spawn done, task gate still pending
        before = self.controller.read()
        for revision in (before["revision"], before["revision"] - 1):
            with self.subTest(revision=revision), self.assertRaises(Conflict):
                self.controller.patch(revision, self.patched(manifest))
            self.assertEqual(self.controller.read(), before)
        self.assertEqual(before["jobs"]["S9-A2:spawn"]["run_id"], run2)
        # The active lane keeps its run binding and still counts; no duplicate spawn is offered.
        self.spawn("A3")
        self.assertEqual(self.controller.choose()["status"], "waiting")
        self.controller.complete_task("S9-A2", run2, self.gate())

    def test_sprint_patch_after_only_a_completed_task_is_rejected(self):
        manifest = self.sprint([self.task("A1", footprint=["apps/a/"]), self.task("A2", footprint=["apps/b/"])],
                               max_lanes=1)
        self.controller.register(manifest)
        self.authorize()
        self.controller.complete_task("S9-A1", self.spawn("A1"), self.gate())
        before = self.controller.read()
        with self.assertRaises(Conflict):
            self.controller.patch(before["revision"], self.patched(manifest))
        self.assertEqual(self.controller.read(), before)

    def test_pre_execution_sprint_patch_invalidates_plan_receipts_but_keeps_attempt_budgets(self):
        manifest = self.sprint([self.task("A1", footprint=["apps/a/"])])
        self.controller.register(manifest)
        old_hash = self.authorize()["authorization"]["hash"]
        view = self.controller.patch(self.controller.read()["revision"], self.patched(manifest))
        self.assertIsNone(view["authorization"])
        for kind in ("brainstorm", "plan", "plan_check"):
            job = view["jobs"]["S9-A1:" + kind]
            self.assertEqual((job["status"], job["attempts"], job.get("receipt")), ("pending", 1, None), kind)
        barrier = self.plan_all()
        self.assertEqual(barrier["status"], "planning_barrier")
        self.assertNotEqual(barrier["authorization_hash"], old_hash)
        self.assertEqual(self.controller.read()["jobs"]["S9-A1:plan"]["attempts"], 2)

    def test_noncanonical_footprints_are_rejected_at_the_manifest_boundary(self):
        for path in (".", "./", "./apps/a/", "apps//a/", "apps/./a/", "apps/a/.", "apps/a//"):
            with self.subTest(path=path), self.assertRaisesRegex(ValueError, "canonical"):
                self.controller.register(self.sprint([self.task("A1", footprint=["apps/a/"]),
                                                      self.task("A2", footprint=[path])]))
        self.assertEqual(self.controller.read()["status"], "unregistered")

    # (3): dependencies wait for the actual task gate, reported externally.
    def test_dependent_spawn_and_sprint_gate_wait_for_external_task_completion(self):
        self.controller.register(self.sprint([self.task("A1", footprint=["apps/a/"]),
                                              self.task("A2", depends=["A1"], footprint=["apps/b/"])]))
        self.authorize()
        run = self.spawn("A1")
        state = self.controller.read()
        self.assertEqual(state["jobs"]["S9-A1:task_done"]["status"], "pending")
        self.assertEqual(self.controller.choose()["status"], "waiting")
        with self.assertRaises(Conflict):
            self.controller.complete("S9-A1:task_done", None, self.gate())
        with self.assertRaises(Conflict):
            self.controller.complete_task("S9-A1", "other-run", self.gate())
        for bad in ({"task_gate_passed": False, "evidence": self.gate()["evidence"]},
                    {"task_gate_passed": True}, self.gate(merged_head_sha="nope"),
                    {"task_gate_passed": "true", "evidence": self.gate()["evidence"]}):
            with self.assertRaises(ValueError):
                self.controller.complete_task("S9-A1", run, bad)
        self.assertEqual(self.controller.read()["jobs"]["S9-A1:task_done"]["status"], "pending")
        self.controller.complete_task("S9-A1", run, self.gate())
        revision = self.controller.read()["revision"]
        self.controller.complete_task("S9-A1", run, self.gate())
        self.assertEqual(self.controller.read()["revision"], revision)
        with self.assertRaises(Conflict):
            self.controller.complete_task("S9-A1", run, self.gate(gate_log_sha256="0" * 64))
        run2 = self.spawn("A2")
        self.assertEqual(self.controller.choose()["status"], "waiting")
        self.controller.complete_task("S9-A2", run2, self.gate())
        gate = self.controller.choose()
        self.assertEqual(gate["job_id"], "S9:sprint_gate")
        done = self.controller.complete(gate["job_id"], gate["run_id"], {"outcome": "success", "gate_passed": True})
        self.assertEqual(done["status"], "done")
        offered = {job for options in self.client.offered for job in options}
        self.assertFalse(any(job.endswith(":task_done") for job in offered), offered)

    def test_task_completion_before_its_spawn_finished_is_refused(self):
        self.controller.register(self.sprint([self.task("A1", footprint=["apps/a/"])]))
        self.authorize()
        choice = self.controller.choose()
        with self.assertRaises(Conflict):
            self.controller.complete_task("S9-A1", choice["run_id"], self.gate())

    # (6): lane cap and footprints.
    def test_max_lanes_is_validated_between_one_and_three(self):
        for value in (0, 4, "2", True, 2.0):
            with self.subTest(value=value), self.assertRaises(ValueError):
                self.controller.register(self.sprint([self.task("A1", footprint=["apps/a/"])], max_lanes=value))

    def test_lane_cap_counts_spawned_lanes_until_their_task_completes(self):
        self.controller.register(self.sprint([self.task(s, footprint=["apps/" + s + "/"]) for s in ("A1", "A2", "A3")],
                                             max_lanes=2))
        self.authorize()
        run = self.spawn("A1")
        self.spawn("A2")
        blocked = self.controller.choose()
        self.assertEqual(blocked["status"], "blocked")
        self.assertIn("lane", blocked["blocked"]["S9-A3:spawn"])
        self.controller.complete_task("S9-A1", run, self.gate())
        self.spawn("A3")

    def test_default_lane_cap_is_three(self):
        self.controller.register(self.sprint([self.task(s, footprint=["apps/" + s + "/"])
                                              for s in ("A1", "A2", "A3", "A4")]))
        self.authorize()
        for s in ("A1", "A2", "A3"):
            self.spawn(s)
        self.assertIn("lane", self.controller.choose()["blocked"]["S9-A4:spawn"])

    def test_overlapping_footprints_cannot_run_in_parallel(self):
        self.controller.register(self.sprint([self.task("A1", footprint=["apps/a/"]),
                                              self.task("A2", footprint=["apps/a/x.ts"]),
                                              self.task("A3", footprint=["apps/ab.ts", "apps/a"])]))
        self.authorize()
        run = self.spawn("A1")
        blocked = self.controller.choose()
        self.assertEqual(blocked["status"], "blocked")
        self.assertIn("footprint", blocked["blocked"]["S9-A2:spawn"])
        self.assertIn("footprint", blocked["blocked"]["S9-A3:spawn"])
        self.controller.complete_task("S9-A1", run, self.gate())
        self.spawn("A2")

    def test_disjoint_sibling_prefix_is_not_an_overlap(self):
        self.controller.register(self.sprint([self.task("A1", footprint=["apps/a/"]),
                                              self.task("A2", footprint=["apps/ab.ts", "apps/abc/"])]))
        self.authorize()
        self.spawn("A1")
        self.spawn("A2")

    def test_unknown_footprint_blocks_spawn_with_an_explicit_reason(self):
        self.controller.register(self.sprint([self.task("A1"), self.task("A2", footprint=[])]))
        self.authorize()
        blocked = self.controller.choose()
        self.assertEqual(blocked["status"], "blocked")
        self.assertIn("footprint", blocked["blocked"]["S9-A1:spawn"])
        self.assertIn("footprint", blocked["blocked"]["S9-A2:spawn"])
        self.assertEqual(self.controller.read()["jobs"]["S9-A1:spawn"]["status"], "pending")


if __name__ == "__main__":
    unittest.main()
