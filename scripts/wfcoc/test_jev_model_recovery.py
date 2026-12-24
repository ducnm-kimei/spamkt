"""Model-recovery stage 1 (13/12/2026): behaviour of the durable availability facts and their use by the deterministic route.

Contract under test (recommended design, see .cook2/JEV-UPGRADE/model-recovery/red-report.md): a failed model invocation is
recorded as an ordinary Store event {kind: model_availability, failure_class, provider, backend, model, role, attempt,
observed_at, never_downgrade, ...} (no prose, no prompt, no ids of the provider session). Only an ordinary quota/exhaustion
report makes a provider unavailable, for the existing 300 minute provider hold; transient, timeout and execution reports never
do. The engine consults those facts for the deterministic route and the cached assessment: it never pays Jev again, never
overrides pins or never-downgrade floors, and never enables a disabled or reserve-only profile.
"""
import copy
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from jev.engine import resolve_run
from jev.state import Store

HERE = Path(__file__).resolve().parent
NOW = 1_800_000_000.0
HOLD = 300 * 60


class AvailabilityRoute(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.state = self.root / "state"
        self.state.mkdir()
        (self.state / "config.json").write_text(json.dumps({
            "schema_version": 1, "mode": "active", "scopes": ["code_model"],
            "profiles": ["go_flash", "go_glm53", "claude_sonnet55", "claude_opus55"]}))
        self.brief = self.root / "brief.json"
        self.brief.write_text(json.dumps({"task_id": "S1-01", "goal": "Use an existing pattern", "scope_revision": 1}))
        self.opts = {"role": "code", "complexity": "medium", "task": "S1-01", "area": "logic",
                     "state_dir": str(self.state), "task_brief": str(self.brief)}
        self.policy = json.loads((HERE / "policy.json").read_text())
        self.calls = []
        self.env = patch.dict(os.environ, {k: v for k, v in os.environ.items() if not k.startswith("WFC_")}, clear=True)
        self.env.start()
        self.addCleanup(self.env.stop)
        self.seq = 0

    def client(self, choice="go_glm53"):
        owner = self

        class FakeClient:
            def choose(self, state, options, instructions):
                owner.calls.append(copy.deepcopy((state, options)))
                return {"source": "jev", "choice": choice, "model": "jev-test", "usage": {"input_tokens": 50, "output_tokens": 4},
                        "confidence": 0.7, "probabilities": {}}
        return FakeClient

    def resolve(self, opts=None, choice="go_glm53"):
        return resolve_run(self.policy, opts or self.opts, self.client(choice), lambda: NOW)

    def report(self, provider, model, failure_class="quota", age=60, role="code", never_downgrade=False, **extra):
        self.seq += 1
        payload = {"kind": "model_availability", "failure_class": failure_class, "provider": provider,
                   "backend": "claude" if provider == "claude" else "opencode", "model": model, "role": role,
                   "attempt": self.seq, "observed_at": NOW - age, "never_downgrade": never_downgrade, **extra}
        Store(self.state).event("model-availability:%s:%d" % (provider, self.seq), payload)

    def paid_requests(self):
        folder = self.state / "requests"
        return len(list(folder.glob("*.json"))) if folder.is_dir() else 0

    def test_cached_assessment_uses_its_deterministic_fallback_when_its_provider_is_exhausted(self):
        first = self.resolve()
        self.assertEqual((first["provider"], first["model"]), ("opencode-go", "glm-5.3"))
        self.assertEqual((len(self.calls), self.paid_requests()), (1, 1))
        self.report("opencode-go", "glm-5.3")
        second = self.resolve()
        self.assertEqual((second["provider"], second["model"]), ("claude", "sonnet"))
        self.assertFalse(any(f["provider"] == "opencode-go" and f["model"] == "glm-5.3" for f in second["fallback"]))
        # the exhaustion is a cheap local fact: no new paid Jev request, the cached assessment is reused
        self.assertEqual((len(self.calls), self.paid_requests()), (1, 1))
        self.assertTrue(second["jev"]["cache_hit"])

    def test_unassessed_route_skips_a_provider_reported_exhausted_instead_of_paying_the_attempt_again(self):
        bare = {k: v for k, v in self.opts.items() if k != "task_brief"}
        before = self.resolve(bare)
        self.assertEqual((before["provider"], before["model"]), ("opencode-go", "deepseek-v4.1-flash"))
        self.report("opencode-go", "deepseek-v4.1-flash")
        after = self.resolve(bare)
        self.assertEqual((after["provider"], after["model"]), ("openai", "gpt-6-luna"))
        self.assertEqual((len(self.calls), self.paid_requests()), (0, 0))

    def test_report_expires_with_the_provider_hold(self):
        self.resolve()
        self.report("opencode-go", "glm-5.3", age=HOLD + 60)
        self.assertEqual(self.resolve()["model"], "glm-5.3")

    def test_only_ordinary_exhaustion_makes_a_provider_unavailable(self):
        self.resolve()
        for failure in ("transient", "timeout", "execution", "success"):
            self.report("opencode-go", "glm-5.3", failure_class=failure)
        self.assertEqual(self.resolve()["model"], "glm-5.3")

    def test_malformed_or_foreign_reports_are_ignored_not_fatal(self):
        self.resolve()
        Store(self.state).event("model-availability:bad1", {"kind": "model_availability", "failure_class": "quota",
                                                              "provider": ["x"], "model": 7, "observed_at": "now"})
        Store(self.state).event("model-availability:bad2", {"kind": "model_availability", "failure_class": "quota",
                                                              "provider": "nobody", "model": "ghost", "observed_at": NOW})
        Store(self.state).event("unrelated", {"target": "S1", "line": "SLOT S1-01"})
        self.assertEqual(self.resolve()["model"], "glm-5.3")

    def test_opus_floor_is_never_downgraded_by_a_report(self):
        opts = {**self.opts, "fix_round": 2}
        self.report("claude", "opus", never_downgrade=True)
        result = self.resolve(opts)
        self.assertEqual((result["provider"], result["model"]), ("claude", "opus"))
        self.assertTrue(result["never_downgrade"])
        self.assertEqual(result["fallback"], [])

    def test_user_pin_is_honoured_over_a_report(self):
        self.report("opencode-go", "glm-5.3")
        with patch.dict(os.environ, {"WFC_PROVIDER": "opencode-go", "WFC_MODEL": "glm-5.3"}):
            result = self.resolve()
        self.assertEqual((result["provider"], result["model"]), ("opencode-go", "glm-5.3"))
        self.assertEqual(result["fallback"], [])

    def test_another_model_of_the_same_provider_does_not_move_a_cached_assessment(self):
        """Availability is provider + model scoped, never provider-global (the trusted source names no account)."""
        self.resolve()   # cached assessment: opencode-go/glm-5.3
        self.report("opencode-go", "deepseek-v4.1-flash")
        route = self.resolve()
        self.assertEqual((route["provider"], route["model"]), ("opencode-go", "glm-5.3"))
        self.assertNotIn("availability", route)

    def test_glm_exhaustion_does_not_move_the_deepseek_baseline_route(self):
        bare = {k: v for k, v in self.opts.items() if k != "task_brief"}
        self.report("opencode-go", "glm-5.3")
        route = self.resolve(bare)
        self.assertEqual((route["provider"], route["model"]), ("opencode-go", "deepseek-v4.1-flash"))
        self.assertEqual([(f["provider"], f["model"]) for f in route["fallback"]],
                         [("openai", "gpt-6-luna"), ("claude", "sonnet"), ("xingchi", "gpt-6.1-sol")])

    def test_same_route_skips_but_the_other_model_stays_eligible(self):
        self.report("claude", "sonnet")   # exhausted: sonnet. glm-5.3 and flash are different routes
        bare = {k: v for k, v in self.opts.items() if k != "task_brief"}
        route = self.resolve(bare)
        self.assertEqual((route["provider"], route["model"]), ("opencode-go", "deepseek-v4.1-flash"))
        self.assertEqual([(f["provider"], f["model"]) for f in route["fallback"]],
                         [("openai", "gpt-6-luna"), ("xingchi", "gpt-6.1-sol")], "an exhausted fallback is dropped, never reordered ahead")
        self.assertEqual(self.resolve({**bare, "complexity": "high"})["provider"], "openai")   # SOL is next after Sonnet   # sonnet primary skipped, glm kept

    def test_explicit_expiry_extends_a_stated_window(self):
        self.resolve()
        self.report("opencode-go", "glm-5.3", age=HOLD + 600, expires_at=NOW + 120)   # reported long ago, window still open
        self.assertEqual(self.resolve()["model"], "sonnet")

    def test_explicit_expiry_in_the_past_means_available_again(self):
        bare = {k: v for k, v in self.opts.items() if k != "task_brief"}
        self.report("opencode-go", "deepseek-v4.1-flash", age=30, expires_at=NOW - 5)
        self.assertEqual(self.resolve(bare)["model"], "deepseek-v4.1-flash")

    def test_absurd_expiry_is_clamped_to_a_day(self):
        bare = {k: v for k, v in self.opts.items() if k != "task_brief"}
        self.report("opencode-go", "deepseek-v4.1-flash", age=2 * 86400, expires_at=NOW + 10 * 86400)
        self.assertEqual(self.resolve(bare)["model"], "deepseek-v4.1-flash")

    def test_all_candidates_exhausted_is_reported_instead_of_silently_reattempting(self):
        self.resolve()
        self.report("opencode-go", "glm-5.3")
        self.report("claude", "sonnet")
        self.report("openai", "gpt-6.1-sol")
        self.assertEqual(self.resolve()["provider"], "xingchi")
        self.report("xingchi", "gpt-6.1-sol")
        route = self.resolve()
        self.assertEqual((route["provider"], route["model"]), ("opencode-go", "glm-5.3"))   # route unchanged, nothing invented
        self.assertTrue(route["availability"]["all_unavailable"])
        self.assertEqual(len(self.calls), 1)

    def test_nothing_applies_when_the_mode_is_off(self):
        self.report("opencode-go", "deepseek-v4.1-flash")
        (self.state / "config.json").write_text(json.dumps({"schema_version": 1, "mode": "off", "scopes": []}))
        bare = {k: v for k, v in self.opts.items() if k != "task_brief"}
        route = self.resolve(bare)
        self.assertEqual((route["provider"], route["model"]), ("opencode-go", "deepseek-v4.1-flash"))
        self.assertNotIn("availability", route)

    def test_unreadable_state_is_not_exhaustion(self):
        (self.state / "state.json").write_text("{not json")
        bare = {k: v for k, v in self.opts.items() if k != "task_brief"}
        self.assertEqual(self.resolve(bare)["model"], "deepseek-v4.1-flash")

    def test_an_exhausted_final_fallback_does_not_enable_disabled_profiles(self):
        self.resolve()
        for provider, model in (("opencode-go", "glm-5.3"), ("opencode-go", "deepseek-v4.1-flash"),
                                ("claude", "sonnet"), ("claude", "opus"), ("openai", "gpt-6.1-sol"),
                                ("xingchi", "gpt-6.1-sol")):
            self.report(provider, model)
        result = self.resolve()
        routes = [(result["provider"], result["model"])] + [(f["provider"], f["model"]) for f in result["fallback"]]
        self.assertTrue(result["availability"]["all_unavailable"])
        self.assertEqual(routes[-1], ("xingchi", "gpt-6.1-sol"))
        self.assertNotIn("haiku", [model for _, model in routes])
        self.assertEqual(len(self.calls), 1)   # still no new paid request


class ReceiptClasses(unittest.TestCase):
    """Receipts are append-only attempt facts; a time limit must be distinguishable from exhaustion and from logic failure."""

    def receipt(self, exit_code, quota="0", log="ordinary failure\n", extra=()):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "log").write_text(log)
            command = [sys.executable, str(HERE / "jev" / "receipts.py"), "--directory", str(root / "r"), "--log", str(root / "log"),
                       "--start-line", "0", "--started-at", "1", "--attempt", "1", "--provider", "claude", "--backend", "claude",
                       "--model", "sonnet", "--role", "code", "--run-id", "r1", "--exit-code", str(exit_code), "--quota", quota, *extra]
            result = subprocess.run(command, cwd=root, text=True, capture_output=True, timeout=30)
            self.assertEqual(result.returncode, 0, result.stderr)
            return json.loads(next((root / "r").glob("*.json")).read_text())["failure_class"]

    def test_explicit_failure_class_wins_and_is_validated(self):
        self.assertEqual(self.receipt(1, extra=["--failure-class", "transient"]), "transient")
        self.assertEqual(self.receipt(124, quota="1", extra=["--failure-class", "timeout"]), "timeout")
        with tempfile.TemporaryDirectory() as directory:
            (Path(directory) / "log").write_text("x\n")
            bad = subprocess.run([sys.executable, str(HERE / "jev" / "receipts.py"), "--directory", directory + "/r", "--log", directory + "/log",
                                  "--start-line", "0", "--started-at", "1", "--attempt", "1", "--provider", "claude", "--backend", "claude",
                                  "--model", "sonnet", "--role", "code", "--run-id", "r1", "--exit-code", "1", "--failure-class", "bogus"],
                                 capture_output=True, text=True, timeout=30)
            self.assertNotEqual(bad.returncode, 0)

    def test_time_limit_is_its_own_class(self):
        self.assertEqual(self.receipt(124), "timeout")

    def test_guard_existing_classes_stay_compatible(self):
        self.assertEqual(self.receipt(0), "success")
        self.assertEqual(self.receipt(1), "execution")
        self.assertEqual(self.receipt(1, quota="1"), "quota")


if __name__ == "__main__":
    unittest.main()
