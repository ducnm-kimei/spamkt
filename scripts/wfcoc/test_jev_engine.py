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


if __name__ == "__main__":
    unittest.main()
