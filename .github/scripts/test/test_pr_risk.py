"""Tests for pr_risk.py owner_only (P5). Each case: a scratch repo, one commit on top of origin/dev."""
import json
import os
import subprocess
import sys
import tempfile
import unittest

PR_RISK = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "pr_risk.py")


def sh(cwd, *args):
    subprocess.run(args, cwd=cwd, check=True, capture_output=True)


def grade(files, delete=()):
    repo = tempfile.mkdtemp()
    sh(repo, "git", "init", "-q")
    base = {"apps/api/test/a.test.ts": "it('a', () => {})\n", "README.md": "x\n"}
    for rel, body in base.items():
        os.makedirs(os.path.dirname(os.path.join(repo, rel)) or repo, exist_ok=True)
        open(os.path.join(repo, rel), "w").write(body)
    sh(repo, "git", "add", ".")
    sh(repo, "git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "base")
    sh(repo, "git", "update-ref", "refs/remotes/origin/dev", "HEAD")
    for rel, body in files.items():
        os.makedirs(os.path.dirname(os.path.join(repo, rel)) or repo, exist_ok=True)
        open(os.path.join(repo, rel), "w").write(body)
    for rel in delete:
        os.remove(os.path.join(repo, rel))
    sh(repo, "git", "add", "-A")
    sh(repo, "git", "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "change")
    out = subprocess.run([sys.executable, PR_RISK, "origin/dev"], cwd=repo, capture_output=True, text=True, check=True)
    return json.loads(out.stdout)


class OwnerOnly(unittest.TestCase):
    def test_r3_feature_is_not_owner_only(self):
        d = grade({"apps/api/db/migrations/0050_x.sql": "create policy p on t using (true);\n",
                   "apps/api/src/modules/rbac/scope.ts": "export const a = 1;\n"})
        self.assertEqual(d["level"], "R3")
        self.assertFalse(d["owner_only"], d["owner_reasons"])

    def test_owner_only_paths(self):
        for rel in ("scripts/cook-merge-check.sh", "scripts/merge-pr.sh", ".github/scripts/pr_risk.py",
                    ".claude/settings.json", ".claude/hooks/guard.py", ".claude/agents/x.md",
                    ".claude/skills/tenant-data/SKILL.md", "CLAUDE.md", "docs/plan/workflow/agent-workflow.md",
                    "deploy/server/caddy", "compose.yaml", ".env.example",
                    "apps/api/src/platform/crypto/key.ts", "apps/zalo-gateway/src/session/store.ts"):
            d = grade({rel: "x\n"})
            self.assertTrue(d["owner_only"], rel)

    def test_weakened_tests_are_owner_only(self):
        self.assertTrue(grade({}, delete=["apps/api/test/a.test.ts"])["owner_only"])
        self.assertTrue(grade({"apps/api/test/a.test.ts": "it.skip('a', () => {})\n"})["owner_only"])

    def test_plain_code_and_tools(self):
        for rel in ("apps/web/src/x.tsx", "scripts/ui-shots/run.mjs", "docs/plan/tasks/S3.md"):
            self.assertFalse(grade({rel: "x\n"})["owner_only"], rel)


if __name__ == "__main__":
    unittest.main()
