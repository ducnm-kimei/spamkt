import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from jev.client import Client, JevError

HERE = Path(__file__).resolve().parent


def response(choice="B"):
    return {"model": "jev-1", "answers": {"decision": {
        "type": "choice", "choice": choice, "confidence": 0.8,
        "probabilities": {"A": 0.1, "B": 0.8, "ABSTAIN": 0.1}}},
        "usage": {"input_tokens": 99, "output_tokens": 5}}


class ChoiceBoundary(unittest.TestCase):
    def test_adapter_loads_only_a_private_key_assignment_without_executing_the_file(self):
        from unittest.mock import patch
        from jev.client import configured_key
        with tempfile.TemporaryDirectory() as directory:
            file = Path(directory) / "jev.env"
            marker = Path(directory) / "should-not-exist"
            file.write_text("export TYPESAFE_API_KEY='private-fixture-key'\n")
            file.chmod(0o600)
            with patch.dict("os.environ", {"TYPESAFE_API_KEY": "", "TYPESAFE_API_KEY_FILE": str(file)}):
                self.assertEqual(configured_key(), "private-fixture-key")
                file.write_text("export TYPESAFE_API_KEY=$(touch " + str(marker) + ")\n")
                with self.assertRaises(JevError):
                    configured_key()
                self.assertFalse(marker.exists())
                file.write_text("export TYPESAFE_API_KEY='private-fixture-key'\n")
                file.chmod(0o644)
                with self.assertRaises(JevError):
                    configured_key()

    def test_typed_non_first_choice_and_real_usage_are_preserved(self):
        requests = []

        def transport(payload):
            requests.append(payload)
            return response()

        result = Client(transport=transport).choose({"task": "scope"}, {"A": "first", "B": "second"}, "Select next work")
        self.assertEqual(result["choice"], "B")
        self.assertEqual(result["usage"]["input_tokens"], 99)
        self.assertEqual(requests[0]["questions"]["decision"]["type"], "choice")
        self.assertIn("ABSTAIN", requests[0]["questions"]["decision"]["criteria"])

    def test_out_of_set_choice_nan_missing_usage_and_bad_probabilities_are_rejected(self):
        variants = []
        bad = response("RUN ARBITRARY COMMAND"); variants.append(bad)
        bad = response(); bad["answers"]["decision"]["confidence"] = float("nan"); variants.append(bad)
        bad = response(); del bad["usage"]; variants.append(bad)
        bad = response(); bad["answers"]["decision"]["probabilities"]["B"] = 5; variants.append(bad)
        for value in variants:
            with self.subTest(value=value):
                with self.assertRaisesRegex(JevError, "invalid|response"):
                    Client(transport=lambda _: value).choose({}, {"A": "a", "B": "b"}, "Choose")

    def test_missing_key_does_not_attempt_network(self):
        with self.assertRaisesRegex(JevError, "not configured"):
            Client(key="").choose({}, {"A": "a", "B": "b"}, "Choose")


class RoutedAssessment(unittest.TestCase):
    def test_phase_wrapper_inherits_the_task_assessment_in_plan_mode(self):
        import os
        from jev.routing import policy_hash
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            work = root / ".cook2" / "S9" / "S9-01"
            work.mkdir(parents=True)
            (work / "state.json").write_text('{"complexity":"medium"}')
            (work / "prompt-S9-01a.md").write_text("edit apps/web/button.tsx")
            f = root / "assessment.json"
            f.write_text(json.dumps({"schema_version": 1, "mode": "active", "task_id": "S9-01",
                                     "stage": "code", "profile_id": "go_glm53", "scope_hash": "b" * 64,
                                     "suitability": {"complexity": "medium", "risk": "R1", "area": "ui"},
                                     "policy_hash": policy_hash(json.loads((HERE / "policy.json").read_text()))}))
            env = {k: v for k, v in os.environ.items() if not k.startswith(("WFC_", "COOK2_", "COOK3_"))}
            env.update(COOK2_SPRINT="S9", WFC_JEV_MODE="active", WFC_JEV_ASSESSMENT=str(f),
                       WFC_JEV_SCOPE_HASH="b" * 64)
            result = subprocess.run(["bash", str(HERE / "phase-wfcoc.sh"), "S9-01", "S9-01a",
                                     "cook2/S9-01a", "--plan"], cwd=root, env=env,
                                    text=True, capture_output=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout.splitlines()[0], "opencode-go opencode glm-5.3")

    def test_haiku_is_not_a_writer_even_through_an_override(self):
        import os
        env = {k: v for k, v in os.environ.items() if not k.startswith("WFC_")}
        env.update(WFC_PROVIDER="claude", WFC_MODEL="haiku")
        result = subprocess.run([sys.executable, str(HERE / "router.py"), "resolve", "--role", "code",
                                 "--complexity", "low"], env=env, text=True, capture_output=True)
        self.assertEqual(result.returncode, 2)

    def test_active_assessment_changes_code_model_but_never_overrides_compulsory_opus(self):
        with tempfile.TemporaryDirectory() as directory:
            f = Path(directory) / "assessment.json"
            policy = json.loads((HERE / "policy.json").read_text())
            import hashlib
            policy_hash = hashlib.sha256(json.dumps(policy, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
            f.write_text(json.dumps({"schema_version": 1, "mode": "active", "task_id": "S1-01",
                                     "stage": "code", "profile_id": "go_glm53", "policy_hash": policy_hash,
                                     "scope_hash": "b" * 64,
                                     "suitability": {"complexity": "medium", "risk": None, "area": "logic"}}))
            args = [sys.executable, str(HERE / "router.py"), "resolve", "--role", "code",
                    "--complexity", "medium", "--area", "logic", "--task", "S1-01", "--assessment", str(f),
                    "--scope-hash", "b" * 64]
            import os
            env = {k: v for k, v in os.environ.items() if not k.startswith("WFC_")}
            # Applying a recorded decision is explicitly opt-in, never an implicit environment change.
            env["WFC_JEV_MODE"] = "active"
            env["WFC_TIMEOUT"] = "123"
            env["WFC_BUDGET_USD"] = "0.50"
            run = subprocess.run(args, env=env, text=True, capture_output=True)
            self.assertEqual(run.returncode, 0, run.stderr)
            self.assertEqual(json.loads(run.stdout)["model"], "glm-5.3")
            self.assertEqual(json.loads(run.stdout)["timeout_s"], 123)
            for fallback in json.loads(run.stdout)["fallback"]:
                self.assertEqual(fallback["timeout_s"], 123, "fallback must respect the invocation timeout")
                self.assertEqual(fallback["max_budget_usd"], 0.5, "fallback must respect the invocation budget")
            baseline_env = {**env, "WFC_JEV_MODE": "off"}
            baseline = subprocess.run(args, env=baseline_env, text=True, capture_output=True)
            for fallback in json.loads(baseline.stdout)["fallback"]:
                self.assertEqual(fallback["timeout_s"], 123)
                self.assertEqual(fallback["max_budget_usd"], 0.5)
            changed = subprocess.run(args + ["--area", "ui"], env=env, text=True, capture_output=True)
            self.assertEqual(changed.returncode, 2, "changed work class must not silently inherit an old assessment")
            invalid = json.loads(f.read_text())
            invalid["scope_hash"] = "c" * 64
            f.write_text(json.dumps(invalid))
            stale = subprocess.run(args, env=env, text=True, capture_output=True)
            self.assertEqual(stale.returncode, 2, "a different task scope must not reuse the decision")
            run = subprocess.run(args + ["--fix-round", "2"], env=env, text=True, capture_output=True)
            result = json.loads(run.stdout)
            self.assertEqual(result["model"], "opus")
            self.assertTrue(result["never_downgrade"])

    def test_off_mode_and_shadow_never_apply_a_model_decision(self):
        import os
        with tempfile.TemporaryDirectory() as directory:
            f = Path(directory) / "assessment.json"
            f.write_text('{"profile_id":"go_glm53"}')
            for mode in ("off", "shadow"):
                env = {k: v for k, v in os.environ.items() if not k.startswith("WFC_")}
                env["WFC_JEV_MODE"] = mode
                run = subprocess.run([sys.executable, str(HERE / "router.py"), "resolve",
                                      "--role", "code", "--complexity", "medium", "--assessment", str(f)],
                                     env=env, text=True, capture_output=True)
                self.assertEqual(run.returncode, 0, run.stderr)
                self.assertEqual(json.loads(run.stdout)["model"], "deepseek-v4.1-flash")


if __name__ == "__main__":
    unittest.main()
