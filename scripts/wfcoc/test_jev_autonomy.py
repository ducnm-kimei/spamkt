"""Autonomous production Jev (owner decision 14/12/2026): publication authority comes from the authorized plan, like the
legacy flow's ship.sh/finish.sh behind the origin/dev merge gate, and an escalated case returns the task to the legacy
leader instead of halting it. A candidate-branch trial keeps its owner-private grant and its halt. Host only."""
import json
import os
from pathlib import Path
import stat
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from jev import production  # noqa: E402
from jev.callbacks import Runner  # noqa: E402
from jev.context import digest  # noqa: E402
from jev.controller import Controller  # noqa: E402


class FirstChoice:
    def choose(self, state, options, instructions):
        return {"source": "test", "choice": next(iter(options)), "usage": None}


class Base(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.tmp = Path(tmp.name)
        self.home = self.tmp / "home"
        self.home.mkdir(mode=0o700)
        self.root = self.tmp / "spamkt-cook2-s9-01"
        self.root.mkdir()
        for args in (["init", "-q"], ["remote", "add", "origin", "https://github.com/acme/spamkt.git"]):
            subprocess.run(["git", "-C", str(self.root), *args], check=True)
        self.directory = self.root / ".cook2/S9-01/jev"
        (self.root / "prompt-a.md").write_text("Approved A. Edit apps/example/a.ts.")
        (self.root / "prompt-b.md").write_text("Approved B. Edit apps/example/b.ts.")
        self.controller = Controller(self.root, self.directory, client=FirstChoice())
        patcher = patch.dict(os.environ, {"HOME": str(self.home)})
        patcher.start()
        self.addCleanup(patcher.stop)

    def phase(self, suffix, paths=None, risk="R1"):
        path = "prompt-" + suffix + ".md"
        return {"id": "S9-01" + suffix, "branch": "cook2/S9-01" + suffix, "base": "origin/dev",
                "prompt": {"path": path, "sha256": digest((self.root / path).read_bytes())},
                "inputs": [], "allowed_paths": paths or ["apps/example/" + suffix + ".ts"],
                "acceptance": ["AC-" + suffix], "title": "feat: S9-01 " + suffix, "complexity": "low", "risk": risk}

    def register(self, authorized=True, phases=None):
        self.controller.register({"schema_version": 1, "kind": "task", "target": "S9-01", "plan_revision": 1,
                                  "execution_authorized": authorized, "semantic_approval": "plan-check-1",
                                  "requirements_hash": "a" * 64, "phases": phases or [self.phase("a"), self.phase("b")]})
        view = self.controller.read()
        production.record_approved(self.root, "S9-01", view["manifest_hash"])  # as trusted lane inheritance does
        return view

    def auto_dir(self):
        return self.home / ".local/state/spamkt-jev"


class AutoGrant(Base):
    def test_an_authorized_production_task_gets_a_private_dev_grant_bound_to_its_plan(self):
        state = self.register()
        file = production.ensure_auto_grant(self.root, self.directory, state)
        self.assertEqual(file.parent, self.auto_dir())
        self.assertEqual(stat.S_IMODE(file.stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.auto_dir().stat().st_mode), 0o700)
        self.assertEqual(production.registered(self.directory), file)
        grant = production.load_grant(self.root, file, state)
        self.assertEqual((grant["mode"], grant["base_branch"], grant["repository"]), ("production", "dev", "acme/spamkt"))
        self.assertEqual(grant["manifest_hash"], state["manifest_hash"])
        # The plan risk stays the floor (finish raises it); the ceiling is the legacy auto gate, never a halt.
        self.assertEqual({e["max_gate"] for e in grant["phases"].values()}, {"R3"})
        self.assertEqual(production.ensure_auto_grant(self.root, self.directory, state), file)

    def test_no_grant_before_the_plan_is_authorized(self):
        state = self.register(authorized=False)
        self.assertIsNone(production.ensure_auto_grant(self.root, self.directory, state))
        self.assertIsNone(production.registered(self.directory))
        self.assertFalse(self.auto_dir().exists())

    def test_a_trial_never_gets_an_automatic_grant(self):
        state = self.register()
        (self.directory.parent / "trial").mkdir(parents=True)
        (self.directory.parent / "trial/config.json").write_text("{}")
        self.assertIsNone(production.ensure_auto_grant(self.root, self.directory, state))
        self.assertIsNone(production.registered(self.directory))

    def test_an_owner_supplied_grant_is_kept(self):
        state = self.register()
        own = self.tmp / "owner"
        own.mkdir(mode=0o700)
        file = own / "grant.json"
        file.write_text(json.dumps(production.template(state, "acme/spamkt")))
        file.chmod(0o600)
        production.register(self.root, self.directory, file, state)
        self.assertEqual(production.ensure_auto_grant(self.root, self.directory, state), file)

    def test_a_repaired_plan_gets_a_new_grant_and_the_old_one_no_longer_binds(self):
        first = production.ensure_auto_grant(self.root, self.directory, self.register())
        state = self.controller.read()
        state = {**state, "manifest_hash": "f" * 64}
        production.record_approved(self.root, "S9-01", "f" * 64)   # an independently checked repair
        second = production.ensure_auto_grant(self.root, self.directory, state)
        self.assertNotEqual(first, second)
        self.assertEqual(production.load_grant(self.root, second, state)["manifest_hash"], "f" * 64)

    def test_a_checkout_without_a_github_origin_gets_no_grant_and_no_handback(self):
        subprocess.run(["git", "-C", str(self.root), "remote", "set-url", "origin", "/srv/git/spamkt.git"], check=True)
        self.assertIsNone(production.ensure_auto_grant(self.root, self.directory, self.register()))
        self.assertIsNone(production.registered(self.directory))

    def test_concurrent_lanes_never_lose_an_approval(self):
        script = ("import sys; sys.path.insert(0, sys.argv[1]); from jev import production; "
                  "[production.record_approved(sys.argv[2], 'S9-%02d' % int(sys.argv[3]), '%064x' % i) for i in range(40)]")
        procs = [subprocess.Popen([sys.executable, "-c", script, str(HERE), str(self.root), str(n)]) for n in range(4)]
        self.assertEqual([p.wait() for p in procs], [0] * 4)
        data = json.loads(production.approved_file(self.root).read_text())
        self.assertEqual({k: len(v) for k, v in data.items()}, {"S9-%02d" % n: 40 for n in range(4)})

    def test_a_manifest_not_recorded_by_trusted_code_gets_no_grant(self):
        state = self.register()
        forged = {**state, "manifest_hash": "e" * 64}   # e.g. .cook2 state edited by hand or by a model
        self.assertIsNone(production.ensure_auto_grant(self.root, self.directory, forged))
        self.assertIsNone(production.registered(self.directory))
        self.assertTrue(str(production.approved_file(self.root)).startswith(str(self.root / ".git")))

    def test_a_phase_reaching_workflow_code_is_refused(self):
        (self.root / "prompt-c.md").write_text("Edit the runner.")
        state = self.register(phases=[self.phase("c", paths=["scripts/cook2-runner.sh"])])
        with self.assertRaises(ValueError):
            production.ensure_auto_grant(self.root, self.directory, state)
        self.assertIsNone(production.registered(self.directory))


class Handback(Base):
    """An escalated production case returns the task to the legacy leader with what it needs to continue."""

    def escalate(self, ship_pr=None):
        self.register()
        (self.directory / "config.json").write_text(json.dumps(
            {"schema_version": 1, "mode": "active", "scopes": ["phase"]}))
        (self.directory.parent / "flow").write_text("wfcoc\n")
        (self.directory.parent / "state.json").write_text(json.dumps(
            {"target": "S9-01", "task": "S9-01", "step": "planned", "phase": None,
             "phases": ["S9-01a", "S9-01b"], "base": "dev"}))
        job = self.controller.choose()
        self.controller.complete(job["job_id"], job["run_id"], {"outcome": "success", "head_sha": "1" * 40,
                                                                "verified_light": True})
        if ship_pr:
            job = self.controller.choose()
            self.controller.complete(job["job_id"], job["run_id"], {"outcome": "success", "head_sha": "1" * 40,
                                                                    "pr": ship_pr, "risk": "R1",
                                                                    "changed_files": ["apps/example/a.ts"]})
        job = self.controller.choose()
        self.controller.complete(job["job_id"], job["run_id"], {"outcome": "failed", "reason": "registered helper failed"})
        view = self.controller.read()
        case = view["case"] or view["cases"][-1]
        self.controller.choose()
        self.controller.resolve_case(case["id"], "escalate", self.controller.read()["revision"])
        self.assertEqual(self.controller.read()["status"], "escalated")
        return case

    def test_escalation_hands_the_task_to_the_legacy_leader(self):
        case = self.escalate(ship_pr=41)
        result = Runner(self.root, "S9-01").step()
        self.assertEqual((result["ownership"], result["status"]), ("legacy", "handed_back"))
        self.assertEqual(json.loads((self.directory / "config.json").read_text())["mode"], "off")
        legacy = json.loads((self.directory.parent / "state.json").read_text())
        self.assertEqual((legacy["phase"], legacy["pr"], legacy["step"]), ("S9-01a", 41, "pr_open"))
        self.assertEqual(legacy["jev_handback"]["case_id"], case["id"])
        notes = (self.directory.parent / "handoff-notes.md").read_text()
        self.assertIn(case["id"], notes)
        self.assertIn("registered helper failed", notes)
        self.assertIn("#41", notes)
        self.assertIn("owner-spot-check", notes)
        # Afterwards the target is the legacy leader's, never the controller's again by itself.
        self.assertEqual(Runner(self.root, "S9-01").step()["ownership"], "legacy")

    def test_a_phase_without_a_pr_resumes_at_its_code_step(self):
        self.escalate()
        Runner(self.root, "S9-01").step()
        legacy = json.loads((self.directory.parent / "state.json").read_text())
        self.assertEqual((legacy["phase"], legacy.get("pr"), legacy["step"]), ("S9-01a", None, "planned"))

    def test_notes_wait_until_running_jobs_have_drained(self):
        self.escalate(ship_pr=41)
        view = self.controller.read()
        running = dict(view["jobs"]["S9-01a:spec"], status="running", run_id="r1")
        with patch.object(Controller, "read", lambda c: {**view, "jobs": {**view["jobs"], "S9-01a:spec": running}}):
            first = Runner(self.root, "S9-01")._handback(self.controller, "escalated")
        self.assertEqual(first["status"], "draining")
        self.assertFalse((self.directory.parent / "handoff-notes.md").exists())
        self.assertEqual(json.loads((self.directory.parent / "state.json").read_text())["step"], "planned")
        result = Runner(self.root, "S9-01").step()   # drained: Jev is off, nothing runs
        self.assertEqual((result["ownership"], result["status"]), ("legacy", "handed_back"))
        self.assertIn("#41", (self.directory.parent / "handoff-notes.md").read_text())
        self.assertEqual(Runner(self.root, "S9-01").step()["status"], "off")

    def test_a_handed_back_lane_reports_its_green_task_gate_to_the_parent(self):
        self.escalate()
        Runner(self.root, "S9-01").step()
        calls = []
        with patch.object(Controller, "complete_task", lambda c, *a: calls.append(a)):
            state = json.loads((self.directory / "state.json").read_text())
            state["parent_origin"] = {"parent_directory": str(self.tmp / "p/.cook2/S9/jev"), "parent_target": "S9",
                                      "spawn_run_id": "spawn-1"}
            (self.directory / "state.json").write_text(json.dumps(state))
            self.assertEqual(Runner(self.root, "S9-01").report_handback_done(), {"reported": False})
            (self.directory.parent / "task-gate.json").write_text(json.dumps({"ok": True, "sha": "2" * 40}))
            self.assertEqual(Runner(self.root, "S9-01").report_handback_done(), {"reported": True})
        self.assertEqual(calls[0][:2], ("S9-01", "spawn-1"))
        self.assertEqual(calls[0][2]["evidence"]["merged_head_sha"], "2" * 40)

    def test_a_trial_escalation_still_halts(self):
        self.escalate()
        (self.directory.parent / "trial").mkdir()
        (self.directory.parent / "trial/config.json").write_text("{}")
        result = Runner(self.root, "S9-01").step()
        self.assertEqual(result["ownership"], "controller")
        self.assertEqual(json.loads((self.directory / "config.json").read_text())["mode"], "active")
        self.assertFalse((self.directory.parent / "handoff-notes.md").exists())


class HandbackHint(Base):
    def test_the_next_legacy_session_is_told_once_to_read_the_notes(self):
        target = self.root / ".cook2/S9-01"
        (target / "jev").mkdir(parents=True, exist_ok=True)
        (target / "jev/config.json").write_text(json.dumps({"schema_version": 1, "mode": "off", "scopes": [],
                                                           "handed_back": {"case_id": "c9", "at": 1}}))
        (target / "handoff-notes.md").write_text("notes")
        run = target / "runner"
        run.mkdir()
        script = ('log() { echo "$*" >> "$DIR/runner.log"; }; SRC="$1" WT="$2" TARGET=S9-01 DIR="$3"; '
                  '. "$SRC/scripts/wfcoc/jev-runner.sh"; for i in 1 2; do NOTES_HINT=""; jev_handback_hint; '
                  'echo "hint=$NOTES_HINT"; done')
        done = subprocess.run(["bash", "-c", script, "bash", str(HERE.parents[1]), str(self.root), str(run)],
                              capture_output=True, text=True)
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual(done.stdout.splitlines(), ["hint=Jev trả task về sau khi escalate", "hint="])
        self.assertIn("c9", (run / "runner.log").read_text())


TASKS = """# Task S9

| ID | Task | Phụ thuộc | Vùng nhạy cảm | Rủi ro | Độ phức tạp | Trạng thái |
| --- | --- | --- | --- | --- | --- | --- |
| S9-01 | Gateway lookup | S8-02 | zca | R3 | cao | todo |
| S9-02 | Schema | S9-01 | RLS | R2 | trung bình | todo |
| S9-03 | Old | — | — | R1 | thấp | done |

## S9-01: gateway lookup

Phạm vi: apps/zalo-gateway.

## S9-02: schema

Phạm vi: apps/api/db.
"""


class Commission(Base):
    """jev-commission.py: the leader hands a sprint to Jev; brief/risk/complexity/dependencies come from the task file."""

    def cli(self, *args):
        return subprocess.run([sys.executable, str(HERE / "jev-commission.py"), *args, "--root", str(self.root),
                               "--target", "S9"], capture_output=True, text=True)

    def setUp(self):
        super().setUp()
        (self.root / "docs/plan/tasks").mkdir(parents=True)
        (self.root / "docs/plan/tasks/S9.md").write_text(TASKS)
        self.sprint = self.root / ".cook2/S9/jev"

    def test_a_partial_commission_registers_the_chosen_task_and_holds_the_sprint_gate(self):
        done = self.cli("commission", "--tasks", "S9-01", "--footprint", "S9-01=apps/zalo-gateway/,packages/shared/src/")
        self.assertEqual(done.returncode, 0, done.stderr)
        state = Controller(self.root, self.sprint).read()
        m = state["manifest"]
        self.assertEqual((m["kind"], m["execution_authorized"], [t["id"] for t in m["tasks"]]), ("sprint", False, ["S9-01"]))
        task = m["tasks"][0]
        self.assertEqual((task["risk"], task["complexity"], task["depends"]), ("R3", "high", []))
        self.assertEqual(task["footprint"], ["apps/zalo-gateway/", "packages/shared/src/"])
        brief = (self.root / task["brief"]["path"]).read_text()
        self.assertTrue(brief.startswith("## S9-01: gateway lookup"))
        self.assertNotIn("S9-02", brief)
        self.assertTrue((self.sprint / "hold-sprint-gate").exists())
        self.assertIn("S9-01:brainstorm", state["ready"])

    def test_the_whole_open_sprint_keeps_dependencies_and_no_hold(self):
        done = self.cli("commission", "--footprint", "S9-01=apps/zalo-gateway/", "--footprint", "S9-02=apps/api/db/")
        self.assertEqual(done.returncode, 0, done.stderr)
        m = Controller(self.root, self.sprint).read()["manifest"]
        self.assertEqual([(t["id"], t["depends"]) for t in m["tasks"]], [("S9-01", []), ("S9-02", ["S9-01"])])
        self.assertFalse((self.sprint / "hold-sprint-gate").exists())

    def test_a_footprint_is_required_and_done_tasks_are_refused(self):
        self.assertIn("footprint", self.cli("commission", "--tasks", "S9-01").stderr)
        self.assertIn("todo", self.cli("commission", "--tasks", "S9-03", "--footprint", "S9-03=docs/").stderr)
        self.assertFalse((self.sprint / "state.json").exists())

    def test_a_task_whose_open_dependency_is_not_commissioned_is_refused(self):
        done = self.cli("commission", "--tasks", "S9-02", "--footprint", "S9-02=apps/api/db/")
        self.assertIn("S9-02 needs S9-01", done.stderr)
        self.assertFalse((self.sprint / "state.json").exists())

    def test_a_commissioned_sprint_cannot_be_commissioned_again(self):
        self.assertEqual(self.cli("commission", "--footprint", "S9-01=a/", "--footprint", "S9-02=b/").returncode, 0)
        again = self.cli("commission", "--tasks", "S9-01", "--footprint", "S9-01=a/")
        self.assertIn("already commissioned", again.stderr)
        self.assertFalse((self.sprint / "hold-sprint-gate").exists())

    def test_authorization_waits_for_every_plan_check(self):
        self.cli("commission", "--tasks", "S9-01", "--footprint", "S9-01=apps/zalo-gateway/")
        self.assertIn("--hash", self.cli("authorize").stderr)
        done = self.cli("authorize", "--hash", "0" * 64)
        self.assertNotEqual(done.returncode, 0)
        self.assertIn("plan check", done.stderr)
        self.assertFalse(Controller(self.root, self.sprint).read()["manifest"]["execution_authorized"])


class LeaderHint(Base):
    def hint(self, target, config, status=None, state=False, flow="wfcoc"):
        jev = self.root / ".cook2" / target / "jev"
        jev.mkdir(parents=True, exist_ok=True)
        (jev / "config.json").write_text(json.dumps(config))
        if state:
            (jev / "state.json").write_text("{}")
        if flow:
            (jev.parent / "flow").write_text(flow + "\n")
        run = self.root / ".cook2" / target / "runner"
        run.mkdir(exist_ok=True)
        if status:
            (run / "jev-status.json").write_text(json.dumps({"status": status, "authorization_hash": "b" * 64}))
        script = ('SRC="$1" WT="$2" TARGET="$3" DIR="$4" JEV_TASKS=S9-01; . "$SRC/scripts/wfcoc/jev-runner.sh"; '
                  'jev_leader_hint; echo "$JEV_LEADER_HINT"')
        return subprocess.run(["bash", "-c", script, "bash", str(HERE.parents[1]), str(self.root), target, str(run)],
                              capture_output=True, text=True).stdout

    ACTIVE = {"schema_version": 1, "mode": "active", "scopes": ["model", "code_model", "planning_return", "leader", "phase"]}

    def test_an_unregistered_active_sprint_asks_the_leader_to_commission(self):
        out = self.hint("S9", self.ACTIVE)
        self.assertIn("jev-commission.py commission --root . --target S9 --tasks S9-01", out)

    def test_a_planning_barrier_asks_the_leader_to_authorize(self):
        self.assertIn("jev-commission.py authorize --root . --target S9 --hash " + "b" * 64,
                      self.hint("S9", self.ACTIVE, "planning_barrier", True))

    def test_decisions_ride_along_with_the_planning_wake_and_a_partial_sprint_is_never_turned_off(self):
        (self.root / ".cook2/S9").mkdir(parents=True, exist_ok=True)
        (self.root / ".cook2/S9/jev-decisions.md").write_text("## S9-01\n\n1. q\n   - Chọn (70%): a\n2. r\n")
        out = self.hint("S9", self.ACTIVE, "planning_barrier", True)
        self.assertIn("Jev đã tự quyết 2 câu hỏi", out)
        self.assertIn("KHÔNG tắt Jev", out)
        self.assertNotIn("MODE=off", out)
        self.assertNotIn("tự quyết", self.hint("S9", self.ACTIVE, "owned", True), "decisions never wake the leader")

    def test_tasks_lanes_and_inactive_jev_get_no_hint(self):
        self.assertEqual(self.hint("S9-01", self.ACTIVE).strip(), "")
        self.assertEqual(self.hint("S9", {**self.ACTIVE, "mode": "off"}).strip(), "")
        self.assertEqual(self.hint("S9", self.ACTIVE, "owned", True).strip(), "")
        self.assertEqual(self.hint("S9", self.ACTIVE, flow="3").strip(), "", "a non-wfcoc flow is never told to hand work to Jev")


if __name__ == "__main__":
    unittest.main()
