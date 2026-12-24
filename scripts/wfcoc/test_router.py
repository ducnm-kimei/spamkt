"""Tests of the wfcoc model router (scripts/wfcoc/router.py), run by make wfcoc-test.

wfcoc (owner 12/12/2026): a cheap OpenCode/DeepSeek-Flash coordinator dispatches every role through a
deterministic router; the router picks the backend (Claude or OpenCode) and the model from policy.json, with a
cross-provider fallback order. These tests pin that policy."""
import json
import os
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "router.py")


def run(*args, **env_extra):
    env = {k: v for k, v in os.environ.items() if not k.startswith("WFC_")}
    env.update(env_extra)
    r = subprocess.run([sys.executable, SCRIPT] + list(args), env=env, capture_output=True, text=True)
    return r


def resolve(*args, **env_extra):
    r = run("resolve", *args, **env_extra)
    if r.returncode != 0:
        return r.returncode, None
    return 0, json.loads(r.stdout)


class OrchestrateAndCheapRoles(unittest.TestCase):
    def test_orchestrator_is_deepseek_flash_with_claude_fallback(self):
        # Flash and GLM share the opencode-go quota (owner 13/12/2026): a GLM fallback is skipped whenever Flash is out, so it falls to Claude
        rc, o = resolve("--role", "orchestrate")
        self.assertEqual(rc, 0)
        self.assertEqual((o["provider"], o["backend"], o["model"]), ("opencode-go", "opencode", "deepseek-v4.1-flash"))
        self.assertEqual([(f["provider"], f["model"]) for f in o["fallback"]], [("claude", "sonnet"), ("openai", "gpt-6.1-sol"), ("xingchi", "gpt-6.1-sol")])

    def test_brainstorm_low_haiku_and_medium_high_sonnet_with_sol_fallback(self):
        rc, o = resolve("--role", "brainstorm", "--complexity", "low")
        self.assertEqual(rc, 0)
        self.assertEqual((o["provider"], o["model"]), ("claude", "haiku"))
        self.assertEqual([(f["provider"], f["model"]) for f in o["fallback"]],
                         [("claude", "sonnet"), ("openai", "gpt-6.1-sol"), ("opencode-go", "glm-5.3"), ("xingchi", "gpt-6.1-sol")])
        for cx in ("medium", "high"):
            rc, o = resolve("--role", "brainstorm", "--complexity", cx)
            self.assertEqual(rc, 0)
            self.assertEqual((o["provider"], o["model"]), ("claude", "sonnet"))
            self.assertEqual([(f["provider"], f["model"]) for f in o["fallback"]], [("openai", "gpt-6.1-sol"), ("opencode-go", "glm-5.3"), ("xingchi", "gpt-6.1-sol")])

    def test_brainstorm_never_defaults_to_opus(self):
        for cx in ("low", "medium", "high"):
            rc, o = resolve("--role", "brainstorm", "--complexity", cx)
            self.assertEqual(rc, 0)
            self.assertNotEqual(o["model"], "opus")
            self.assertNotIn("opus", [f["model"] for f in o["fallback"]])

    def test_plan_sonnet_with_sol_fallback(self):
        for cx in ("low", "medium", "high"):
            rc, o = resolve("--role", "plan", "--complexity", cx)
            self.assertEqual(rc, 0)
            self.assertEqual((o["provider"], o["model"]), ("claude", "sonnet"))
            self.assertEqual([f["model"] for f in o["fallback"]], ["gpt-6.1-sol", "glm-5.3", "gpt-6.1-sol"])


class PlanEffortPolicy(unittest.TestCase):
    """P0 (owner 19/12/2026): lean plan effort for low/medium risk R0-R2; R3 or missing risk keeps medium."""

    def test_low_and_medium_plan_at_r0_r2_use_low_effort_with_same_budget(self):
        for cx, budget, timeout in (("low", 4, 1800), ("medium", 10, 2700)):
            for risk in ("R0", "R1", "R2"):
                with self.subTest(cx=cx, risk=risk):
                    rc, o = resolve("--role", "plan", "--complexity", cx, "--risk", risk)
                    self.assertEqual(rc, 0)
                    self.assertEqual((o["provider"], o["model"]), ("claude", "sonnet"))
                    self.assertEqual((o["effort"], o["max_budget_usd"], o["timeout_s"]), ("low", budget, timeout))
                    self.assertTrue(all(f["effort"] is None for f in o["fallback"] if f["provider"] != "claude"))
                    self.assertTrue(all(f["effort"] == "low" for f in o["fallback"] if f["provider"] == "claude"))

    def test_medium_plan_at_r3_or_unknown_risk_keeps_medium_effort(self):
        for risk in ("R3", None):
            with self.subTest(risk=risk):
                args = ["--role", "plan", "--complexity", "medium"]
                if risk:
                    args += ["--risk", risk]
                rc, o = resolve(*args)
                self.assertEqual(rc, 0)
                self.assertEqual(o["effort"], "medium")
                self.assertTrue(all(f["effort"] is None for f in o["fallback"] if f["provider"] != "claude"))
                self.assertTrue(all(f["effort"] == "medium" for f in o["fallback"] if f["provider"] == "claude"))

    def test_high_complexity_plan_keeps_high_effort_even_at_r2(self):
        rc, o = resolve("--role", "plan", "--complexity", "high", "--risk", "R2")
        self.assertEqual(rc, 0)
        self.assertEqual(o["effort"], "high")

    def test_owner_effort_override_still_wins(self):
        rc, o = resolve("--role", "plan", "--complexity", "medium", "--risk", "R2", WFC_EFFORT="medium")
        self.assertEqual(rc, 0)
        self.assertEqual(o["effort"], "medium")

    def test_claude_fallback_also_gets_the_plan_effort_cap(self):
        with open(os.path.join(HERE, "policy.json")) as f:
            policy = json.load(f)
        policy["roles"]["plan"]["medium"]["fallback"] = [["claude", "opus"], ["openai", "gpt-6.1-sol"]]
        with tempfile.NamedTemporaryFile("w", suffix=".json") as tmp:
            json.dump(policy, tmp)
            tmp.flush()
            rc, o = resolve("--role", "plan", "--complexity", "medium", "--risk", "R2", WFC_POLICY_FILE=tmp.name)
        self.assertEqual(rc, 0)
        self.assertEqual([(f["provider"], f["effort"]) for f in o["fallback"]], [("claude", "low"), ("openai", None)])


class CodePolicy(unittest.TestCase):
    """Owner 12/12/2026: DeepSeek Flash for UI and low/medium logic, Sonnet for high logic, Opus only after 2 fix rounds."""

    def test_ui_always_deepseek_even_when_complex(self):
        rc, o = resolve("--role", "code", "--complexity", "high", "--area", "ui")
        self.assertEqual(rc, 0)
        self.assertEqual((o["provider"], o["model"]), ("opencode-go", "deepseek-v4.1-flash"))
        self.assertEqual([(f["provider"], f["model"]) for f in o["fallback"]], [("openai", "gpt-6-luna"), ("claude", "sonnet"), ("xingchi", "gpt-6.1-sol")])

    def test_low_and_medium_logic_are_deepseek_with_luna_then_sonnet_fallback(self):
        for cx in ("low", "medium"):
            rc, o = resolve("--role", "code", "--complexity", cx, "--area", "logic")
            self.assertEqual(rc, 0)
            self.assertEqual((o["provider"], o["model"]), ("opencode-go", "deepseek-v4.1-flash"))
            self.assertEqual([(f["provider"], f["model"]) for f in o["fallback"]], [("openai", "gpt-6-luna"), ("claude", "sonnet"), ("xingchi", "gpt-6.1-sol")])

    def test_high_logic_is_sonnet_with_sol_fallback(self):
        rc, o = resolve("--role", "code", "--complexity", "high", "--area", "logic")
        self.assertEqual(rc, 0)
        self.assertEqual((o["provider"], o["model"]), ("claude", "sonnet"))
        self.assertEqual([(f["provider"], f["model"]) for f in o["fallback"]], [("openai", "gpt-6.1-sol"), ("opencode-go", "glm-5.3"), ("xingchi", "gpt-6.1-sol")])

    def test_second_fix_round_escalates_to_opus_and_never_downgrades(self):
        rc, o = resolve("--role", "code", "--complexity", "low", "--area", "ui", "--fix-round", "2")
        self.assertEqual(rc, 0)
        self.assertEqual((o["provider"], o["model"]), ("claude", "opus"))
        self.assertTrue(o["escalated"])
        self.assertTrue(o["never_downgrade"])
        self.assertEqual(o["fallback"], [])

    def test_r3_alone_does_not_escalate_code(self):
        # owner 12/12/2026: Opus only after 2 fix rounds, not for R3 code (deviation from models.json, deliberate)
        rc, o = resolve("--role", "code", "--complexity", "low", "--area", "ui", "--risk", "R3")
        self.assertEqual(rc, 0)
        self.assertEqual((o["provider"], o["model"]), ("opencode-go", "deepseek-v4.1-flash"))
        self.assertFalse(o["never_downgrade"])

    def test_missing_complexity_is_refused(self):
        self.assertEqual(resolve("--role", "code", "--area", "logic")[0], 2)


class ReviewPolicy(unittest.TestCase):
    def test_low_risk_reviews_use_sonnet_with_sol_fallback(self):
        for risk in ("R0", "R1", "R2"):
            rc, o = resolve("--role", "review", "--risk", risk)
            self.assertEqual(rc, 0)
            self.assertEqual((o["provider"], o["model"]), ("claude", "sonnet"))
            self.assertEqual([f["model"] for f in o["fallback"]], ["gpt-6.1-sol", "glm-5.3", "gpt-6.1-sol"])

    def test_r3_review_falls_back_opus_then_sol_then_glm(self):
        rc, o = resolve("--role", "review", "--risk", "R3")
        self.assertEqual(rc, 0)
        self.assertEqual((o["provider"], o["model"]), ("claude", "sonnet"))
        self.assertEqual([(f["provider"], f["model"]) for f in o["fallback"]],
                         [("claude", "opus"), ("openai", "gpt-6.1-sol"), ("opencode-go", "glm-5.3"), ("xingchi", "gpt-6.1-sol")])

    def test_pinned_reviewers_stay_opus_never_downgraded(self):
        rc, o = resolve("--role", "review_pinned")
        self.assertEqual(rc, 0)
        self.assertEqual((o["provider"], o["model"]), ("claude", "opus"))
        self.assertTrue(o["never_downgrade"])
        self.assertEqual(o["fallback"], [])

    def test_review_without_risk_is_refused(self):
        self.assertEqual(resolve("--role", "review")[0], 2)


class AreaDetection(unittest.TestCase):
    def test_ui_paths(self):
        r = run("area", "--paths", "apps/web/src/chat/MessageList.tsx", "packages/ui/button.tsx")
        self.assertEqual((r.returncode, r.stdout.strip()), (0, "ui"))

    def test_logic_paths_win_when_mixed(self):
        r = run("area", "--paths", "apps/web/src/x.tsx", "apps/api/src/tenant/repository.ts")
        self.assertEqual((r.returncode, r.stdout.strip()), (0, "logic"))

    def test_unknown_defaults_to_logic(self):
        r = run("area", "--paths", "README.md")
        self.assertEqual((r.returncode, r.stdout.strip()), (0, "logic"))

    def test_ui_prefix_does_not_match_a_longer_name(self):
        r = run("area", "--paths", "apps/webhook/src/x.ts")
        self.assertEqual((r.returncode, r.stdout.strip()), (0, "logic"))


class Output(unittest.TestCase):
    def test_ordinary_routes_end_with_xingchi_sol(self):
        roles = [("orchestrate",), ("code", "--complexity", "high", "--area", "ui")]
        roles += [(role, "--complexity", cx) for role in ("brainstorm", "plan", "code")
                  for cx in ("low", "medium", "high")]
        roles += [("review", "--risk", risk) for risk in ("R0", "R1", "R2", "R3")]
        for role, *args in roles:
            with self.subTest(role=role, args=args):
                rc, route = resolve("--role", role, *args)
                self.assertEqual(rc, 0)
                last = route["fallback"][-1]
                self.assertEqual((last["provider"], last["backend"], last["model"]),
                                 ("xingchi", "opencode", "gpt-6.1-sol"))

    def test_order_prints_primary_then_fallbacks(self):
        r = run("order", "--role", "code", "--complexity", "low", "--area", "logic")
        self.assertEqual(r.returncode, 0)
        lines = [ln.split() for ln in r.stdout.splitlines() if ln.strip()]
        self.assertEqual(lines, [["opencode-go", "opencode", "deepseek-v4.1-flash"],
                                 ["openai", "opencode", "gpt-6-luna"],
                                 ["claude", "claude", "sonnet"],
                                 ["xingchi", "opencode", "gpt-6.1-sol"]])

    def test_overrides_win(self):
        rc, o = resolve("--role", "brainstorm", "--complexity", "low",
                        WFC_PROVIDER="opencode-go", WFC_MODEL="glm-5.3")
        self.assertEqual(rc, 0)
        self.assertEqual((o["provider"], o["model"]), ("opencode-go", "glm-5.3"))
        self.assertEqual(o["fallback"], [])

    def test_unknown_role_and_models_are_refused(self):
        self.assertEqual(resolve("--role", "banana")[0], 2)
        self.assertEqual(resolve("--role", "orchestrate", WFC_MODEL="fable")[0], 2)
        self.assertEqual(resolve("--role", "orchestrate", WFC_PROVIDER="nope")[0], 2)


if __name__ == "__main__":
    unittest.main()
