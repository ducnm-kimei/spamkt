"""Tests of the cook3 model policy (scripts/workflow-stable/model.py), run by make hooks-test."""
import os
import subprocess
import sys
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
SCRIPT = os.path.join(HERE, "model.py")


def pick(cx="medium", risk="R1", fix="0", **extra):
    env = {k: v for k, v in os.environ.items() if not k.startswith("COOK3_")}
    env.update(COOK3_COMPLEXITY=cx, COOK3_RISK=risk, COOK3_FIX_ROUND=fix, **extra)
    r = subprocess.run([sys.executable, SCRIPT, "implement"], env=env, capture_output=True, text=True)
    return r.returncode, r.stdout.strip()


class ModelPolicy(unittest.TestCase):
    def test_cheap_by_default(self):
        self.assertEqual(pick("low"), (0, "sonnet low 4 1800"))
        self.assertEqual(pick("medium"), (0, "sonnet medium 10 2700"))

    def test_opus_for_high_r3_and_second_fix_round(self):
        self.assertEqual(pick("high", "R2")[1].split()[0], "opus")
        self.assertEqual(pick("medium", "R3")[1].split()[0], "opus")
        self.assertEqual(pick("medium", "R1", "2")[1].split()[0], "opus")
        self.assertEqual(pick("medium", "R1", "1")[1].split()[0], "sonnet")

    def test_fix_round_halves_budget_and_caps_effort(self):
        self.assertEqual(pick("medium", "R1", "1"), (0, "sonnet medium 5 2700"))
        self.assertEqual(pick("high", "R2", "1"), (0, "opus medium 12.5 2700"))

    def test_overrides_win(self):
        self.assertEqual(pick("low", COOK3_MODEL="opus", COOK3_EFFORT="high", COOK3_BUDGET_USD="7"), (0, "opus high 7 1800"))

    def test_refuses_fable_and_unknown_values(self):
        self.assertEqual(pick(COOK3_MODEL="fable")[0], 2)
        self.assertEqual(pick("banana")[0], 2)
        self.assertEqual(pick(risk="R9")[0], 2)
        self.assertEqual(pick(fix="x")[0], 2)


def role(name, **env):
    e = {k: v for k, v in os.environ.items() if not k.startswith("COOK3_")}
    e.update(env)
    r = subprocess.run([sys.executable, SCRIPT, "role", name], env=e, capture_output=True, text=True)
    return r.returncode, r.stdout.strip()


class RolePolicy(unittest.TestCase):
    """Owner decision 14/11/2026: sonnet by default, opus for high plans and R3 reviews, haiku only for chores."""

    def test_plan_by_complexity(self):
        self.assertEqual(role("plan", COOK3_COMPLEXITY="low"), (0, "sonnet"))
        self.assertEqual(role("plan", COOK3_COMPLEXITY="medium"), (0, "sonnet"))
        self.assertEqual(role("plan", COOK3_COMPLEXITY="high"), (0, "opus"))

    def test_review_by_risk_and_cheap_roles(self):
        for r in ("R0", "R1", "R2"):
            self.assertEqual(role("review", COOK3_RISK=r), (0, "sonnet"))
        self.assertEqual(role("review", COOK3_RISK="R3"), (0, "opus"))
        self.assertEqual(role("risk"), (0, "sonnet"))
        self.assertEqual(role("spec"), (0, "sonnet"))
        self.assertEqual(role("chore"), (0, "haiku"))

    def test_review_without_risk_is_refused(self):
        self.assertEqual(role("review")[0], 2)
        self.assertEqual(role("plan")[0], 2)

    def test_haiku_only_for_chore(self):
        import json
        cfg = json.load(open(os.path.join(HERE, "models.json")))
        roles = cfg["roles"]
        seen = [roles["risk"], roles["spec"]] + list(roles["plan"].values()) + list(roles["review"].values())
        self.assertNotIn("haiku", seen)
        self.assertEqual({v for k, v in cfg["pinned_agents"].items() if not k.startswith("_")}, {"opus"})



class OpenCodePolicy(unittest.TestCase):
    """models.json "opencode" (owner 09/12/2026): sonnet/haiku tier -> DeepSeek Flash, opus tier -> GLM 5.3."""

    def oc(self, tier):
        r = subprocess.run([sys.executable, SCRIPT, "oc", tier], capture_output=True, text=True)
        return r.returncode, r.stdout.strip()

    def test_tiers_map_to_opencode_go_models(self):
        self.assertEqual(self.oc("sonnet"), (0, "opencode-go deepseek-v4.1-flash"))
        self.assertEqual(self.oc("haiku"), (0, "opencode-go deepseek-v4.1-flash"))
        self.assertEqual(self.oc("opus"), (0, "opencode-go glm-5.3"))
        self.assertEqual(self.oc("orchestrator"), (0, "opencode-go deepseek-v4.1-flash"))
        self.assertEqual(self.oc("planner"), (0, "opencode-go glm-5.3"))

    def test_unknown_tier_is_refused(self):
        self.assertEqual(self.oc("fable")[0], 2)

if __name__ == "__main__":
    unittest.main()
