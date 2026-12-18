"""Target ids of cook2-runner (S24-05a): a sprint (S24) or a task id with an optional single letter (S24-03a) is accepted
everywhere, and the host ports of a task never collide with those of its lettered fix task.
Host python3, bash only; no Docker, no network. The runner is never started with a valid id."""
import os
import re
import subprocess
import unittest

ROOT = os.path.abspath(os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", ".."))
LIB = os.path.join(ROOT, "scripts", "cook2-lib.sh")
RUNNER = os.path.join(ROOT, "scripts", "cook2-runner.sh")
WS = os.path.join(ROOT, "scripts", "workflow-stable")


def bash(script, *args):
    return subprocess.run(["bash", "-c", script, "bash", *args], capture_output=True, text=True, timeout=30)


def is_target(value):
    return bash('. "$1"; cook2_is_target "$2"; echo $?', LIB, value).stdout.strip()


def port_base(value):
    r = bash('. "$1"; cook2_port_base "$2"', LIB, value)
    return r.returncode, r.stdout.strip()


def read(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


class CookIsTarget(unittest.TestCase):
    def test_accepted(self):
        for v in ["S2", "S24", "S24-03", "S24-03a", "S24-03z"]:
            with self.subTest(v=v):
                self.assertEqual(is_target(v), "0")

    def test_rejected(self):
        for v in ["S24-03ab", "S24-03-", "S24-a", "S24-", "24-03a", "", "S24-03a;x"]:
            with self.subTest(v=v):
                self.assertNotEqual(is_target(v), "0")


class CookPortBase(unittest.TestCase):
    def test_values(self):
        expected = {
            "S2": "42000", "S2-03": "42030", "S24": "44000", "S24-03": "44030",
            "S24-04": "44040", "S24-03a": "44330", "S24-03b": "44630",
        }
        for v, want in expected.items():
            with self.subTest(v=v):
                self.assertEqual(port_base(v), (0, want))

    def test_distinct_and_in_range(self):
        vals = [int(port_base(v)[1]) for v in ["S24-03", "S24-03a", "S24-03b", "S24-04"]]
        self.assertEqual(len(set(vals)), 4)
        for n in vals:
            self.assertTrue(40000 <= n <= 59990)
            self.assertEqual(n % 10, 0)

    def test_invalid(self):
        self.assertEqual(port_base("S24-03ab"), (1, ""))


class RunnerRejectsBadTargets(unittest.TestCase):
    def run_runner(self, target):
        env = {k: v for k, v in os.environ.items() if k != "CLAUDE_CONFIG_DIR" and not k.startswith("COOK2_")}
        return subprocess.run(["bash", RUNNER, target], cwd=ROOT, env=env, capture_output=True, text=True, timeout=30)

    def test_rejects(self):
        for t in ["S24-03aa", "S24-"]:
            with self.subTest(t=t):
                r = self.run_runner(t)
                self.assertEqual(r.returncode, 2)
                self.assertIn("target must look like", r.stderr)


class RunnerSource(unittest.TestCase):
    def test_guards(self):
        text = read(RUNNER)
        self.assertNotIn("^S[0-9]+(-[0-9]+)?$", text)
        lines = text.splitlines()
        check = [i for i, l in enumerate(lines)
                 if 'cook2_is_target "$TARGET"' in l and "target must look like" in l]
        self.assertTrue(check, "target check using cook2_is_target (sprint or task id) not found")
        apply_idx = next(i for i, l in enumerate(lines) if "cook_account_apply" in l)
        self.assertLess(check[0], apply_idx)
        self.assertIn("cook2_port_base", text)
        lib = read(LIB)
        self.assertRegex(lib, r'cook2_is_target\(\) \{ cook2_is_sprint "\$1" \|\| cook2_is_task "\$1"; \}')


class DriftGuard(unittest.TestCase):
    def test_other_scripts_accept_suffix(self):
        for name in ["fix-task.sh", "mark-done.sh", "restart-runner.sh"]:
            text = read(os.path.join(WS, name))
            m = re.search(r'=~ (\^S\[0-9\]\S*\$)', text)
            self.assertIsNotNone(m, name)
            pat = m.group(1)
            for ok in ["S24-03", "S24-03a"]:
                self.assertIsNotNone(re.fullmatch(pat, ok), f"{name} {pat} should accept {ok}")
            for bad in ["S24-03ab", "S24-a"]:
                self.assertIsNone(re.fullmatch(pat, bad), f"{name} {pat} should reject {bad}")


if __name__ == "__main__":
    unittest.main()
