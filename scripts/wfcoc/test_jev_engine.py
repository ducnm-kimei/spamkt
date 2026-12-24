import copy
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from jev.engine import resolve_run
from jev.client import JevError

HERE = Path(__file__).resolve().parent


class ModelEngine(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.brief = self.root / "brief.json"
        self.brief.write_text(json.dumps({"task_id": "S1-01", "goal": "Use an existing pattern", "scope_revision": 1}))
        self.opts = {"role": "code", "complexity": "medium", "task": "S1-01", "area": "logic",
                     "state_dir": str(self.root / "state"), "task_brief": str(self.brief)}
        self.policy = json.loads((HERE / "policy.json").read_text())
        self.calls = []
        self.env = patch.dict(os.environ, {k: v for k, v in os.environ.items() if not k.startswith("WFC_")}, clear=True)
        self.env.start(); self.addCleanup(self.env.stop)

    def configure(self, mode):
        p = self.root / "state"
        p.mkdir(exist_ok=True)
        (p / "config.json").write_text(json.dumps({"schema_version": 1, "mode": mode,
                                                   "scopes": ["code_model"],
                                                   "profiles": ["go_flash", "go_glm53", "claude_sonnet55", "claude_opus55"]}))

    def client(self):
        owner = self

        class FakeClient:
            def choose(self, state, options, instructions):
                owner.calls.append(copy.deepcopy((state, options)))
                return {"source": "jev", "choice": "go_glm53", "model": "jev-test",
                        "usage": {"input_tokens": 50, "output_tokens": 4},
                        "confidence": 0.7, "probabilities": {}}
        return FakeClient()

    def test_off_does_not_call_jev_or_write_assessment(self):
        self.configure("off")
        result = resolve_run(self.policy, self.opts, self.client)
        self.assertEqual(result["model"], "deepseek-v4.1-flash")
        self.assertEqual(self.calls, [])
        self.assertFalse((self.root / "state" / "assessments").exists())

    def test_shadow_records_decision_but_keeps_real_model(self):
        self.configure("shadow")
        result = resolve_run(self.policy, self.opts, self.client)
        self.assertEqual(result["model"], "deepseek-v4.1-flash")
        self.assertEqual(result["jev"]["status"], "shadow")
        self.assertEqual(len(self.calls), 1)

    def test_active_task_choice_is_reused_across_phases_without_another_api_call(self):
        self.configure("active")
        first = resolve_run(self.policy, self.opts, self.client)
        second = resolve_run(self.policy, self.opts, self.client)
        self.assertEqual(first["model"], "glm-5.3")
        self.assertEqual(second["model"], "glm-5.3")
        self.assertTrue(second["jev"]["cache_hit"])
        self.assertEqual(len(self.calls), 1)
        self.assertNotIn("xingchi_sol_reserve", self.calls[0][1])
        self.assertNotIn("claude_haiku55", self.calls[0][1])
        self.brief.write_text(json.dumps({"task_id": "S1-01", "goal": "A different scope", "scope_revision": 2}))
        resolve_run(self.policy, self.opts, self.client)
        self.assertEqual(len(self.calls), 2)
        resolve_run(self.policy, {**self.opts, "risk": "R3"}, self.client)
        self.assertEqual(len(self.calls), 3, "material suitability facts must not reuse an old choice")

    def test_failure_falls_back_without_restarting_or_changing_the_task(self):
        self.configure("active")

        class Unavailable:
            def choose(self, *args):
                raise JevError("offline")

        result = resolve_run(self.policy, self.opts, Unavailable)
        self.assertEqual(result["model"], "deepseek-v4.1-flash")
        self.assertEqual(result["jev"]["status"], "fallback")
        failures = list((self.root / "state" / "requests").glob("*.json"))
        self.assertEqual(len(failures), 1, "failed/unknown-usage API attempts must remain visible")
        self.assertEqual(json.loads(failures[0].read_text())["failure_class"], "unavailable")

    def test_low_confidence_choice_is_an_abstention_and_keeps_the_router_default(self):
        self.configure("active")   # S22-01, 17/12/2026: Jev sent a UI task to Sonnet at confidence 0.42, router said Flash

        class Unsure:
            def choose(self, *args):
                return {"source": "jev", "choice": "claude_sonnet55", "model": "jev-test", "confidence": 0.42,
                        "usage": {"input_tokens": 50, "output_tokens": 4}, "probabilities": {}}

        result = resolve_run(self.policy, self.opts, Unsure)
        self.assertEqual(result["model"], "deepseek-v4.1-flash")
        self.assertEqual(result["jev"]["status"], "fallback")
        record = json.loads(next((self.root / "state" / "requests").glob("*.json")).read_text())
        self.assertEqual((record["failure_class"], record["reason"]), ("abstain", "low_confidence"))
        self.assertEqual(list((self.root / "state" / "assessments").glob("*.json")), [], "no usable assessment is cached")

    def test_confident_choice_is_applied_and_the_floor_is_overridable(self):
        self.configure("active")
        result = resolve_run(self.policy, self.opts, self.client)   # FakeClient: confidence 0.7 -> GLM
        self.assertEqual(result["jev"]["status"], "active")
        self.assertEqual(result["jev"]["profile_id"], "go_glm53")
        def fresh(name):   # a failed assessment is cached negatively per state dir, so each case gets its own
            d = self.root / name
            d.mkdir()
            (d / "config.json").write_text((self.root / "state" / "config.json").read_text())
            return {**self.opts, "state_dir": str(d)}

        with patch.dict(os.environ, {"WFC_JEV_MIN_CONFIDENCE": "0.9"}):
            self.assertEqual(resolve_run(self.policy, fresh("high"), self.client)["jev"]["status"], "fallback")
        with patch.dict(os.environ, {"WFC_JEV_MIN_CONFIDENCE": "banana"}):   # unparsable: the default floor, not a crash
            self.assertEqual(resolve_run(self.policy, fresh("junk"), self.client)["jev"]["status"], "active")

    def test_compulsory_opus_and_review_uses_policy_chain_without_jev(self):
        self.configure("active")
        result = resolve_run(self.policy, {**self.opts, "fix_round": "2"}, self.client)
        self.assertEqual(result["model"], "opus")
        # Owner decision 14/12/2026: R3 review runs Sonnet with Opus, then SOL, then GLM behind it.
        result = resolve_run(self.policy, {**self.opts, "role": "review", "risk": "R3"}, self.client)
        self.assertEqual(result["model"], "sonnet")
        self.assertEqual([(f["provider"], f["model"]) for f in result["fallback"]],
                         [("claude", "opus"), ("openai", "gpt-6.1-sol"), ("opencode-go", "glm-5.3"), ("xingchi", "gpt-6.1-sol")])
        self.assertEqual(self.calls, [])

    def test_plan_mode_reuses_existing_assessment_but_never_spends_to_create_one(self):
        self.configure("active")
        result = resolve_run(self.policy, {**self.opts, "no_assess": "true"}, self.client)
        self.assertEqual(result["model"], "deepseek-v4.1-flash")
        self.assertEqual(self.calls, [])
        resolve_run(self.policy, self.opts, self.client)
        result = resolve_run(self.policy, {**self.opts, "no_assess": "true"}, self.client)
        self.assertEqual(result["model"], "glm-5.3")
        self.assertEqual(len(self.calls), 1)

    def _state_with_profiles(self, name, scopes, profiles, mode="active"):
        directory = self.root / name
        directory.mkdir()
        (directory / "config.json").write_text(json.dumps({
            "schema_version": 1, "mode": mode, "scopes": scopes, "profiles": profiles}))
        return directory

    @staticmethod
    def _v2(**changes):
        brief = {
            "schema_version": 2, "task_id": "S1-01", "scope_revision": 1, "stage": "plan",
            "goal": "Use an existing pattern", "task_kind": "test_fix", "work_nature": "routine",
            "risk": "R1", "complexity": "low", "area": "ui", "open_design_questions": 0,
            "settled_decisions": ["Q-1 settled"], "expected_files": ["test/example.test.ts"],
            "pattern_refs": ["test/example.test.ts:1"], "verification": ["vitest run test/example.test.ts"],
            "risk_controls": ["test-only change"], "acceptance": ["test passes"], "evidence": ["test/example.test.ts:1"],
        }
        brief.update(changes)
        return brief

    def test_brainstorm_low_defaults_to_haiku(self):
        directory = self._state_with_profiles("off-brainstorm", ["model"], ["go_flash", "claude_haiku55"], mode="off")
        result = resolve_run(self.policy, {**self.opts, "role": "brainstorm", "complexity": "low", "state_dir": str(directory)}, self.client)
        self.assertEqual((result["provider"], result["model"]), ("claude", "haiku"))
        self.assertEqual(self.calls, [])

    def test_brainstorm_candidates_drop_opus_and_allow_haiku(self):
        directory = self._state_with_profiles(
            "bst-state", ["model"], ["go_flash", "go_glm53", "claude_haiku55", "claude_sonnet55", "claude_opus55"])

        class HaikuClient:
            def choose(self, state, options, instructions):
                self.calls = (state, options, instructions)
                return {"source": "jev", "choice": "claude_haiku55", "model": "jev-test",
                        "usage": {"input_tokens": 50, "output_tokens": 4},
                        "confidence": 0.7, "probabilities": {}}

        client = HaikuClient()
        result = resolve_run(self.policy, {**self.opts, "role": "brainstorm", "complexity": "high",
                                           "state_dir": str(directory)}, lambda: client)
        self.assertEqual(result["model"], "haiku")
        self.assertIn("claude_haiku55", client.calls[1])
        self.assertNotIn("claude_opus55", client.calls[1])
        self.assertIn("cost_tier", client.calls[1]["claude_haiku55"])
        self.assertIn("claude_haiku55", client.calls[2])

    def test_brief_v2_scope_fields_reach_jev_and_are_validated(self):
        directory = self._state_with_profiles(
            "brief-v2-state", ["model"], ["go_flash", "go_glm53", "claude_haiku55", "claude_sonnet55", "claude_opus55"])
        opts = {**self.opts, "role": "plan", "complexity": "low", "risk": "R1", "state_dir": str(directory)}
        self.brief.write_text(json.dumps(self._v2()))
        resolve_run(self.policy, opts, self.client)
        self.assertEqual(self.calls[0][0]["task"]["task_kind"], "test_fix")
        self.assertEqual(self.calls[0][0]["task"]["work_nature"], "routine")
        self.assertEqual(self.calls[0][0]["task"]["open_design_questions"], 0)
        self.assertEqual(self.calls[0][0]["task"]["pattern_refs"], ["test/example.test.ts:1"])
        for bad in (self._v2(task_kind="nonsense"), self._v2(expected_files="not-a-list"), {**self._v2(), "schema_version": 3}):
            self.brief.write_text(json.dumps(bad))
            with self.assertRaises(ValueError):
                resolve_run(self.policy, opts, self.client)

    def test_costlier_than_baseline_needs_upgrade_confidence_and_novel_or_safety_brief(self):
        profiles = ["go_flash", "go_glm53", "claude_haiku55", "claude_sonnet55", "claude_opus55"]
        class OpusClient:
            def __init__(self, confidence):
                self.confidence = confidence
            def choose(self, state, options, instructions):
                return {"source": "jev", "choice": "claude_opus55", "model": "jev-test",
                        "usage": {"input_tokens": 50, "output_tokens": 4},
                        "confidence": self.confidence, "probabilities": {}}

        def run(name, brief, confidence):
            directory = self._state_with_profiles(name, ["model"], profiles)
            self.brief.write_text(json.dumps(brief))
            return resolve_run(self.policy, {**self.opts, "role": "plan", "complexity": "medium",
                                             "risk": "R2", "state_dir": str(directory)}, lambda: OpusClient(confidence))

        routine = run("upgrade-routine", self._v2(), 0.9)
        self.assertEqual(routine["model"], "sonnet")   # Opus is never a justified upgrade on a routine brief
        record = json.loads(next((self.root / "upgrade-routine" / "requests").glob("*.json")).read_text())
        self.assertEqual((record["failure_class"], record["reason"]), ("abstain", "upgrade_not_justified"))

        low = run("upgrade-lowconf", self._v2(work_nature="novel_design"), 0.6)
        self.assertEqual(low["model"], "sonnet")       # below the 0.65 upgrade floor

        ok = run("upgrade-novel", self._v2(work_nature="novel_design"), 0.7)
        self.assertEqual(ok["model"], "opus")          # high confidence + novel design may upgrade Sonnet -> Opus

    def test_brainstorm_never_offers_opus_even_to_a_confident_client(self):
        directory = self._state_with_profiles(
            "bst-no-opus", ["model"], ["go_flash", "go_glm53", "claude_haiku55", "claude_sonnet55", "claude_opus55"])

        class OpusClient:
            def choose(self, state, options, instructions):
                self.options = options
                return {"source": "jev", "choice": "claude_opus55", "model": "jev-test",
                        "usage": {"input_tokens": 50, "output_tokens": 4},
                        "confidence": 0.9, "probabilities": {}}

        client = OpusClient()
        brief = self._v2()
        self.brief.write_text(json.dumps(brief))
        result = resolve_run(self.policy, {**self.opts, "role": "brainstorm", "complexity": "high",
                                           "state_dir": str(directory)}, lambda: client)
        self.assertEqual(result["model"], "sonnet")   # Opus is absent from brainstorm candidates -> invalid, fallback Sonnet
        self.assertNotIn("claude_opus55", client.options)
        record = json.loads(next((directory / "requests").glob("*.json")).read_text())
        self.assertEqual(record["failure_class"], "invalid")


if __name__ == "__main__":
    unittest.main()
