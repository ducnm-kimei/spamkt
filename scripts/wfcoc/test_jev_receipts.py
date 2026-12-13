"""Real dispatcher seams with a fake external model, never a paid API call."""
import json
import os
from pathlib import Path
import subprocess
import tempfile
import unittest

HERE = Path(__file__).resolve().parent


class DispatchReceipts(unittest.TestCase):
    def test_native_usage_survives_the_real_wrapper_without_private_event_fields(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            model = root / "opencode"
            event = {"type": "step_finish", "sessionID": "ses_fixture", "part": {
                "id": "step_fixture", "cost": 0.012,
                "private": "PRIVATE_EVENT_DO_NOT_COPY",
                "tokens": {"input": 12, "output": 8, "reasoning": 2,
                           "cache": {"read": 90, "write": 30}},
            }}
            forged = {"type": "text", "part": {"text": json.dumps({
                "type": "step_finish", "part": {"id": "forged", "cost": -5,
                    "tokens": {"input": -12, "output": 1}},
            })}}
            model.write_text("#!/bin/sh\n[ \"$1\" = --version ] && { echo 1.19.6; exit 0; }\n"
                             + '[ -z "${COOK2_OC_USAGE_FILE:-}" ] || exit 23\n'
                             + "printf '%s\\n' '" + json.dumps(forged) + "' '" + json.dumps(event) + "' '"
                             + json.dumps(event) + "'\n")
            model.chmod(0o700)
            auth = root / "auth.json"
            auth.write_text(json.dumps({"opencode-go": {"type": "api", "key": "fixture-key"}}))
            env = {k: v for k, v in os.environ.items() if not k.startswith(("WFC_", "COOK2_"))}
            env.update(PATH=str(root) + os.pathsep + env["PATH"], WFC_OC_AUTH=str(auth),
                       COOK2_OC_NOSANDBOX="1", COOK2_OC_HOLD_DIR=str(root / "holds"))
            result = subprocess.run([
                "bash", str(HERE / "dispatch.sh"), "code", "--complexity", "low",
                "--prompt", "PRIVATE_PROMPT_DO_NOT_COPY", "--log", str(root / "log"),
                "--receipts", str(root / "receipts"),
            ], cwd=root, env=env, text=True, capture_output=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            records = [json.loads(f.read_text()) for f in (root / "receipts").glob("*.json")]
            self.assertEqual(len(records), 1)
            self.assertEqual(records[0]["usage"]["input_tokens"], 12)
            self.assertEqual(records[0]["usage"]["output_tokens"], 8)
            self.assertEqual(records[0]["usage"]["reasoning_tokens"], 2)
            self.assertEqual(records[0]["usage"]["cache_read_tokens"], 90)
            self.assertEqual(records[0]["usage"]["cache_write_tokens"], 30)
            self.assertEqual(records[0]["reported_cost_usd"], 0.012)
            self.assertNotIn("PRIVATE_", json.dumps(records))
            self.assertNotIn("PRIVATE_EVENT", (root / "log").read_text())

    def test_mixed_native_step_ids_keep_incomplete_components_unknown_and_the_total(self):
        from jev.receipts import normalize
        events = [{"type": "step_finish", "part": {
            "id": "step1", "tokens": {"input": 12, "output": 8}}},
            {"type": "step_finish", "part": {"tokens": {"total": 10}}}]
        result = normalize("\n".join(map(json.dumps, events)) + "\ntokens used\n30\n", "opencode")
        self.assertIsNone(result["usage"]["input_tokens"])
        self.assertEqual(result["usage"]["reported_total_tokens"], 30)

    def test_dispatch_uses_the_recorded_task_choice_without_another_model_assessment(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            model = root / "opencode"
            model.write_text('#!/bin/sh\n[ "$COOK2_OC_MODEL" = "glm-5.3" ] || exit 21\nexit 0\n')
            model.chmod(0o700)
            from jev.routing import policy_hash
            policy = json.loads((HERE / "policy.json").read_text())
            assessment = root / "assessment.json"
            assessment.write_text(json.dumps({"schema_version": 1, "mode": "active", "task_id": "S1-01",
                                               "stage": "code", "profile_id": "go_glm53",
                                               "suitability": {"complexity": "medium", "risk": None, "area": None},
                                               "scope_hash": "a" * 64, "policy_hash": policy_hash(policy)}))
            env = {k: v for k, v in os.environ.items() if not k.startswith(("WFC_", "COOK2_"))}
            env.update(WFC_OPENCODE_SH=str(model), WFC_OC_AUTH=str(root / "no-auth"), WFC_JEV_MODE="active")
            result = subprocess.run(["bash", str(HERE / "dispatch.sh"), "code", "--complexity", "medium",
                                     "--prompt", "x", "--log", str(root / "log"), "--task", "S1-01",
                                     "--assessment", str(assessment), "--scope-hash", "a" * 64],
                                    env=env, text=True, capture_output=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("opencode-go/glm-5.3", result.stdout)

    def test_telemetry_failure_does_not_change_a_successful_model_into_a_retry(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            model = root / "claude"
            model.write_text("#!/bin/sh\nexit 0\n")
            model.chmod(0o700)
            occupied = root / "not-a-directory"
            occupied.write_text("keep")
            env = {k: v for k, v in os.environ.items() if not k.startswith(("WFC_", "COOK2_"))}
            env["WFC_CLAUDE_BIN"] = str(model)
            result = subprocess.run(["bash", str(HERE / "dispatch.sh"), "plan", "--complexity", "low",
                                     "--prompt", "x", "--log", str(root / "log"),
                                     "--receipts", str(occupied)], env=env, text=True, capture_output=True)
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("receipt", result.stderr)
            self.assertEqual(occupied.read_text(), "keep")

    def test_jev_api_key_is_not_inherited_by_the_model_worker(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            model = root / "claude"
            model.write_text('#!/bin/sh\n[ -z "${TYPESAFE_API_KEY:-}" ] || exit 19\nexit 0\n')
            model.chmod(0o700)
            env = {k: v for k, v in os.environ.items() if not k.startswith(("WFC_", "COOK2_"))}
            env.update(WFC_CLAUDE_BIN=str(model), WFC_OPENCODE_SH=str(model),
                       WFC_OC_AUTH=str(root / "no-auth"), TYPESAFE_API_KEY="test-key-not-for-worker")
            for role in ("plan", "code"):
                result = subprocess.run(["bash", str(HERE / "dispatch.sh"), role, "--complexity", "low",
                                         "--prompt", "x", "--log", str(root / "log")],
                                        env=env, text=True, capture_output=True)
                self.assertEqual(result.returncode, 0, result.stderr)

    def test_each_invocation_preserves_usage_without_prompt_or_result_text(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            model = root / "claude"
            model.write_text("#!/bin/sh\n" + "printf '%s\\n' '" + json.dumps({
                "type": "result", "result": "PRIVATE_RESULT_DO_NOT_COPY",
                "usage": {"input_tokens": 12, "output_tokens": 8,
                          "cache_creation_input_tokens": 30, "cache_read_input_tokens": 90},
                "modelUsage": {"claude-sonnet-5-5": {}}, "total_cost_usd": 0.001,
            }) + "'\n")
            model.chmod(0o700)
            env = {k: v for k, v in os.environ.items()
                   if not k.startswith(("WFC_", "COOK2_"))}
            env["WFC_CLAUDE_BIN"] = str(model)
            for _ in range(2):
                result = subprocess.run([
                    "bash", str(HERE / "dispatch.sh"), "plan", "--complexity", "low",
                    "--prompt", "PRIVATE_PROMPT_DO_NOT_COPY", "--log", str(root / "run.log"),
                    "--receipts", str(root / "receipts"),
                ], env=env, text=True, capture_output=True)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertIn("wfcoc: ran claude/sonnet", result.stdout)
            files = list((root / "receipts").glob("*.json"))
            self.assertEqual(len(files), 2, "overwritten logs must not overwrite attempt receipts")
            records = [json.loads(f.read_text()) for f in files]
            self.assertEqual(len({r["run_id"] for r in records}), 2)
            for record in records:
                self.assertEqual(record["usage"]["input_tokens"], 12)
                self.assertEqual(record["usage"]["cache_read_tokens"], 90)
                self.assertEqual(record["resolved_models"], ["claude-sonnet-5-5"])
                self.assertEqual(record["failure_class"], "success")
                self.assertNotIn("PRIVATE_", json.dumps(record))


if __name__ == "__main__":
    unittest.main()
