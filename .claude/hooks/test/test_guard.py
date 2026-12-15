"""Tests for guard.py: one blocked and one allowed case per rule. Run: make hooks-test (host python3)."""
import json
import os
import subprocess
import sys
import tempfile
import unittest

GUARD = os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "guard.py")


def run(payload, env=None):
    e = {k: v for k, v in os.environ.items() if k not in ("COMPOSE_PROJECT_NAME", "COOK2_SESSION")}
    e.update(env or {})
    p = subprocess.run([sys.executable, GUARD], input=json.dumps(payload), capture_output=True, text=True, env=e)
    return p.returncode, p.stderr


def bash(cmd, cwd="/tmp", env=None):
    return run({"tool_name": "Bash", "tool_input": {"command": cmd}, "cwd": cwd}, env)


def edit(path, env=None):
    return run({"tool_name": "Edit", "tool_input": {"file_path": path, "old_string": "a", "new_string": "b"}}, env)


def git(cwd, *args):
    subprocess.run(["git", "-C", cwd, *args], check=True, capture_output=True)


class MergeRule(unittest.TestCase):
    def test_blocks_raw_merge(self):
        for cmd in ("gh pr merge 12 --squash", "cd x && gh pr merge 12", "FOO=1 gh pr merge 3",
                    "gh -R o/r pr merge 1", "gh pr -R o/r merge 1", "bash -c 'gh pr merge 1'", "sh -c \"gh pr merge 2\"",
                    "eval gh pr merge 3",
                    "echo hi\ngh pr merge 4", "command gh pr merge 5", "/opt/homebrew/bin/gh pr merge 6",
                    "gh api -X PUT repos/o/r/pulls/7/merge",
                    "gh api graphql -f query='mutation{mergePullRequest(input:{})}'"):
            rc, err = bash(cmd)
            self.assertEqual(rc, 2, cmd)
            self.assertIn("guard[merge]", err)

    def test_allows_gated_scripts_and_mentions(self):
        for cmd in ("scripts/workflow-stable/finish.sh S3-01 a 12 'review'", "scripts/merge-pr.sh 12 --auto R1",
                    "grep -n 'gh pr merge' scripts/workflow-stable/finish.sh", "gh pr view 12 --json state",
                    "gh pr list --state merged", "echo \"gh pr merge 1\""):
            self.assertEqual(bash(cmd)[0], 0, cmd)

    def test_unparseable_still_checked(self):
        self.assertEqual(bash("gh pr merge 1 'unbalanced")[0], 2)


class OwnerRule(unittest.TestCase):
    """--owner merges are the owner's own act: never from a cook2 session (option A, 09/11/2026)."""
    BLOCKED = (
        "COOK2_GATE=--owner COOK2_REVIEWED=abc1234 scripts/workflow-stable/finish.sh S3-01 a 12 'r'",
        "COOK2_GATE=\"--owner\" bash scripts/workflow-stable/finish.sh S3-01 a 12 'r'",
        "export COOK2_GATE=--owner; scripts/workflow-stable/finish.sh S3-01 a 12 'r'",
        "env COOK2_GATE=--owner COOK2_REVIEWED=abc1234 scripts/workflow-stable/finish.sh S3-01 a 12 'r'",
        "scripts/merge-pr.sh 12 --owner",
        "bash scripts/merge-pr.sh 12 --owner --reviewed abc1234",
        "cd /x && /x/scripts/merge-pr.sh 12 --owner",
        "scripts/cook-stack-merge.sh --owner --yes -r 1=none 1",
        "bash -c 'scripts/merge-pr.sh 12 --owner'",
        "timeout 1800 scripts/merge-pr.sh 12 --owner",
        "bash -x scripts/merge-pr.sh 12 --owner",
        "nice -n 5 scripts/cook-stack-merge.sh --owner --yes -r 1=none 1",
        "timeout 1800 env COOK2_GATE=--owner COOK2_REVIEWED=abc1234 scripts/workflow-stable/finish.sh S3-01 a 12 'r'",
        "G=--owner; export COOK2_GATE=$G; scripts/workflow-stable/finish.sh S3-01 a 12 'r'",
        "bash -lc 'scripts/merge-pr.sh 12 --owner'",
        "caffeinate -i timeout -s INT 1800 scripts/merge-pr.sh 12 --owner",
    )
    ALLOWED_IN_COOK2 = (
        "COOK2_NO_MERGE=1 COOK2_GATE=--owner COOK2_REVIEWED=abc1234 scripts/workflow-stable/finish.sh S3-01 a 12 'r'",
        "COOK2_GATE=\"--auto R3\" COOK2_REVIEWED=abc1234 scripts/workflow-stable/finish.sh S3-01 a 12 'r'",
        "scripts/merge-pr.sh 12 --auto R2",
        "scripts/cook-merge-check.sh 12 --owner --reviewed abc1234",
        "grep -n -- --owner scripts/merge-pr.sh",
        # telling the owner the command to run is not running it (#628 re-review)
        "gh pr comment 12 --body-file - <<EOF\nChủ dự án chạy: scripts/merge-pr.sh 12 --owner --reviewed abc1234\nEOF",
        "echo scripts/merge-pr.sh 12 --owner",
        "export COOK2_GATE=--owner; cat scripts/workflow-stable/finish.sh",
    )

    def setUp(self):
        self.cook2 = os.path.join(tempfile.mkdtemp(), "spamkt-cook2-s9")
        os.makedirs(self.cook2)
        git(self.cook2, "init", "-q")

    def test_blocked_in_cook2_worktree_and_session(self):
        for cmd in self.BLOCKED:
            rc, err = bash(cmd, self.cook2)
            self.assertEqual(rc, 2, cmd)
            self.assertIn("guard[owner]", err)
            self.assertEqual(bash(cmd, "/tmp", {"COOK2_SESSION": "1"})[0], 2, cmd)

    def test_allowed_in_cook2(self):
        for cmd in self.ALLOWED_IN_COOK2:
            self.assertEqual(bash(cmd, self.cook2)[0], 0, cmd)

    def test_owner_merges_outside_cook2(self):
        for cmd in self.BLOCKED:
            self.assertEqual(bash(cmd, "/tmp")[0], 0, cmd)


class LeaderRule(unittest.TestCase):
    """Inside a cook2 session the sprint leader is not shut down (owner rule 11/12/2026); lanes and restarts stay allowed."""
    BLOCKED = (
        "make cook2-stop T=S15",
        "make cook2-stop T=S15 FORCE=1",
        "cd /x && make cook2-pause",
        "kill -TERM $(cat ../spamkt-cook2-s15/.cook2/S15/runner/lock/pid)",
        "pkill -f 'cook2-runner.sh S15'",
        "pkill -f \"cook2-runner\\.sh S15( |$)\"",
        "pkill -f cook2-runner",
        "make cook2-switch A=acc2",
        "scripts/cook2-account.sh pause",
        "bash scripts/cook2-account.sh switch acc2",
        "kill -0 $(cat .cook2/S15/runner/lock/pid) && kill -TERM $(cat .cook2/S15/runner/lock/pid)",
        "p=$(cat ../spamkt-cook2-s15/.cook2/S15/runner/lock/pid); kill -0 $p && kill -TERM $p",
        "pkill -u $USER -x node 2>/dev/null; true",
        "killall node",
        "pkill vitest",
        "pkill -x 'claude'",
        "timeout 5 pkill node",
        "pkill '^node$'",
        "pkill -f 'vitest run'",
        "pkill -f node_modules/.bin/vitest",
        "pgrep node | xargs kill",
        "kill $(pgrep -x node)",
        "sudo pkill -x node",
        "pgrep -f vitest | xargs -r kill -9",
        "pkill -f /usr/bin/node",
    )
    ALLOWED = (
        "make cook2-stop T=S15-03",
        "scripts/workflow-stable/restart-runner.sh S15",
        "kill -TERM $(cat .cook2/S15-03/runner/lock/pid)",
        "pkill -f 'cook2-runner.sh S15-03'",
        "make cook2-status T=S15",
        "echo make cook2-stop T=S15",
        "kill -0 $(cat ../spamkt-cook2-s15/.cook2/S15/runner/lock/pid)",
        "scripts/cook2-account.sh status",
        "pkill -f '/Volumes/World War/Workspace/spamkt-cook2-s15-03/apps/web'",
        "pkill -0 node",
        "pkill -f 'spamkt-cook2-s15-03/node_modules/.bin/vitest'",
        "pgrep -fl node",
        'git commit -m "guard: block pkill node machine-wide"',
        'echo "never pkill node"',
        "cat <<'EOF'\nuse pkill -f vitest\nEOF",
        'pkill -f "$WT/node_modules/.bin/vitest"',
        'pkill -f "$(pwd)/apps/web"',
    )

    def setUp(self):
        self.cook2 = os.path.join(tempfile.mkdtemp(), "spamkt-cook2-s15")
        os.makedirs(self.cook2)
        git(self.cook2, "init", "-q")

    def test_blocked_in_cook2(self):
        for cmd in self.BLOCKED:
            rc, err = bash(cmd, self.cook2)
            self.assertEqual(rc, 2, cmd)
            self.assertIn("guard[leader]", err)

    def test_allowed_in_cook2(self):
        for cmd in self.ALLOWED:
            self.assertEqual(bash(cmd, self.cook2)[0], 0, cmd)

    def test_the_owner_outside_cook2_may_stop_it(self):
        for cmd in self.BLOCKED:
            self.assertEqual(bash(cmd, "/tmp")[0], 0, cmd)


class PushRule(unittest.TestCase):
    def test_blocks(self):
        for cmd in ("git push --force origin s3/x", "git push -f", "git push -uf origin x", "git push --force-with-lease",
                    "git push origin +s3/x", "git push origin main", "git push origin HEAD:main",
                    "git push origin HEAD:refs/heads/dev", "git push origin :s3/x", "git push --delete origin s3/x",
                    "git -C /repo push origin dev"):
            rc, err = bash(cmd)
            self.assertEqual(rc, 2, cmd)
            self.assertIn("guard[push]", err)

    def test_allows(self):
        for cmd in ("git push -u origin s3/S3-07b-mentions", "git push -q -u origin harness/p1", "git push",
                    "git status && git log -1", "git pull --ff-only origin dev"):
            self.assertEqual(bash(cmd)[0], 0, cmd)


class PushOnProtectedBranch(unittest.TestCase):
    def setUp(self):
        self.repo = tempfile.mkdtemp()
        git(self.repo, "init", "-q", "-b", "dev")
        git(self.repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "x")

    def test_bare_push_on_dev_blocked(self):
        for cmd in ("git push", "git push origin", "git push origin HEAD", "git push -u origin HEAD"):
            self.assertEqual(bash(cmd, self.repo)[0], 2, cmd)

    def test_feature_branch_allowed(self):
        git(self.repo, "switch", "-q", "-c", "s3/x")
        for cmd in ("git push", "git push -u origin HEAD", "git push origin s3/x"):
            self.assertEqual(bash(cmd, self.repo)[0], 0, cmd)


class VolumesRule(unittest.TestCase):
    def setUp(self):
        self.root = tempfile.mkdtemp()
        self.main = os.path.join(self.root, "spamkt")
        self.wt = os.path.join(self.root, "spamkt-cook2-s3")
        os.makedirs(self.main)
        os.makedirs(self.wt)
        self.bare = os.path.join(self.root, "harness-p5b")  # worktree without .env, compose.yaml says name: spamkt
        os.makedirs(self.bare)
        with open(os.path.join(self.bare, "compose.yaml"), "w") as f:
            f.write("# dev stack\nname: spamkt\n\nservices: {}\n")
        with open(os.path.join(self.wt, ".env"), "w") as f:
            f.write("FOO=1\nCOMPOSE_PROJECT_NAME=spa-cook2-s3\n")

    def test_blocks_shared_project(self):
        for cmd, cwd in (("docker compose down -v", self.main), ("docker compose -p spamkt down --volumes", self.wt),
                         ("COMPOSE_PROJECT_NAME=spamkt docker compose down -v", self.wt),
                         ("cd %s && docker compose down -v" % self.main, self.wt),
                         ("docker volume rm spamkt_pgdata", self.wt), ("docker volume prune -f", self.wt),
                         ("make zalo-reset", self.main), ("make clean", self.main),
                         ("docker compose down -v", self.bare), ("make zalo-reset", self.bare),
                         ("docker compose down -v", os.path.join(self.bare, "apps")),
                         # a bare assignment is not exported: docker and make never see it (#628 review)
                         ("COMPOSE_PROJECT_NAME=spa-s3; docker compose down -v", self.main),
                         ("COMPOSE_PROJECT_NAME=spa-s3; make clean", self.main)):
            rc, err = bash(cmd, cwd)
            self.assertEqual(rc, 2, cmd)
            self.assertIn("guard[volumes]", err)

    def test_allows_own_project(self):
        for cmd, cwd in (("docker compose down -v", self.wt), ("docker compose down", self.main),
                         ("docker compose -p spa-localci-abc down -v --remove-orphans", self.main),
                         ("make zalo-reset", self.wt), ("docker volume rm spa-cook2-s3_pgdata", self.main),
                         ("make down", self.main),
                         ("export COMPOSE_PROJECT_NAME=spa-s3; docker compose down -v", self.main),
                         ("COMPOSE_PROJECT_NAME=spa-s3; export COMPOSE_PROJECT_NAME; make clean", self.main)):
            self.assertEqual(bash(cmd, cwd)[0], 0, cmd)

    def test_compose_file_without_name_uses_its_folder(self):
        with open(os.path.join(self.wt, "compose.yaml"), "w") as f:
            f.write("services: {}\n")
        os.remove(os.path.join(self.wt, ".env"))
        self.assertEqual(bash("docker compose down -v", self.wt)[0], 0)

    def test_env_var_project(self):
        self.assertEqual(bash("docker compose down -v", self.main, {"COMPOSE_PROJECT_NAME": "spa-x"})[0], 0)


class FileRules(unittest.TestCase):
    def setUp(self):
        base = tempfile.mkdtemp()
        self.repo = os.path.join(base, "spamkt")
        self.cook2 = os.path.join(base, "spamkt-cook2-s3")
        os.makedirs(os.path.join(self.repo, "apps/api/db/migrations"))
        os.makedirs(os.path.join(self.repo, "docs/brief"))
        os.makedirs(os.path.join(self.repo, "scripts"))
        for rel in ("apps/api/db/migrations/0001_old.sql", "docs/brief/brief.md", "scripts/cook-merge-check.sh"):
            with open(os.path.join(self.repo, rel), "w") as f:
                f.write("x\n")
        git(self.repo, "init", "-q")
        git(self.repo, "-c", "user.email=t@t", "-c", "user.name=t", "add", ".")
        git(self.repo, "-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init")
        git(self.repo, "update-ref", "refs/remotes/origin/dev", "HEAD")
        git(self.repo, "worktree", "add", "-q", "--detach", self.cook2)

    def p(self, rel, root=None):
        return os.path.join(root or self.repo, rel)

    def test_brief_read_only(self):
        rc, err = edit(self.p("docs/brief/brief.md"))
        self.assertEqual(rc, 2)
        self.assertIn("guard[brief]", err)
        self.assertEqual(edit(self.p("docs/plan/notes.md"))[0], 0)

    def test_merged_migration(self):
        rc, err = edit(self.p("apps/api/db/migrations/0001_old.sql"))
        self.assertEqual(rc, 2)
        self.assertIn("guard[migration]", err)
        self.assertEqual(edit(self.p("apps/api/db/migrations/0002_new.sql"))[0], 0)
        self.assertEqual(edit(self.p("apps/api/db/migrations/meta/_journal.json"))[0], 0)

    def test_gate_files_only_in_cook2(self):
        self.assertEqual(edit(self.p("scripts/cook-merge-check.sh"))[0], 0)
        rc, err = edit(self.p("scripts/cook-merge-check.sh", self.cook2))
        self.assertEqual(rc, 2)
        self.assertIn("guard[gate]", err)
        self.assertEqual(edit(self.p(".claude/settings.json"), {"COOK2_SESSION": "1"})[0], 2)
        self.assertEqual(edit(self.p("scripts/workflow-stable/ship.sh", self.cook2))[0], 0)

    def test_outside_git_and_bad_payload(self):
        self.assertEqual(edit("/nonexistent/dir/file.sql")[0], 0)
        p = subprocess.run([sys.executable, GUARD], input="not json", capture_output=True, text=True)
        self.assertEqual(p.returncode, 0)


class ModelRule(unittest.TestCase):
    """Agent calls of a cook session use the model of their role (scripts/workflow-stable/models.json, 14/11/2026)."""
    REPO = os.path.dirname(os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__)))))

    def setUp(self):
        import shutil
        self.cook2 = os.path.join(tempfile.mkdtemp(), "spamkt-cook2-s9-01")
        os.makedirs(os.path.join(self.cook2, "scripts"))
        git(self.cook2, "init", "-q")
        shutil.copytree(os.path.join(self.REPO, "scripts", "workflow-stable"), os.path.join(self.cook2, "scripts", "workflow-stable"))
        self.plain = tempfile.mkdtemp()
        git(self.plain, "init", "-q")

    def agent(self, desc, model=None, sub=None, cwd=None):
        inp = {"description": desc, "prompt": "p"}
        if model:
            inp["model"] = model
        if sub:
            inp["subagent_type"] = sub
        return run({"tool_name": "Agent", "tool_input": inp, "cwd": cwd or self.cook2})

    def test_allowed_by_policy(self):
        for desc, model, sub in (("[plan low] brainstorm S9-01", "sonnet", None), ("[plan medium] plan", "sonnet", None),
                                 ("[plan high] plan", "opus", None), ("[review R1] PR 12", "sonnet", None),
                                 ("[review R2] PR 12", "sonnet", None), ("[review R3] PR 12", "opus", None),
                                 ("[risk] PR 12", "sonnet", None), ("[spec] S9-01a", "sonnet", None),
                                 ("[chore] follow-up text", "haiku", None), ("[implement medium R1] S9-01a", "sonnet", None),
                                 ("[implement low R3] S9-01a", "opus", None),
                                 ("review PR 12", None, "tenant-reviewer"), ("review PR 12", "opus", "zalo-reviewer"),
                                 ("security PR 12", None, "security-reviewer")):
            rc, err = self.agent(desc, model, sub)
            self.assertEqual(rc, 0, (desc, model, sub, err))

    def test_blocked_against_policy(self):
        for desc, model, sub in (("[plan medium] plan", "opus", None), ("[plan high] plan", "sonnet", None),
                                 ("[review R2] PR 12", "opus", None), ("[review R3] PR 12", "sonnet", None),
                                 ("[review] PR 12", "sonnet", None), ("[review R1] PR 12", "haiku", None),
                                 ("[risk] PR 12", "haiku", None), ("[risk] PR 12", "opus", None),
                                 ("[plan medium] plan", None, None), ("plan S9-01", "sonnet", None),
                                 ("[chore] status", "fable", None), ("[chore] status", "sonnet", None),
                                 ("review PR 12", "sonnet", "tenant-reviewer"), ("review PR 12", "haiku", "security-reviewer"),
                                 ("[chore] x", None, "fork")):
            rc, err = self.agent(desc, model, sub)
            self.assertEqual(rc, 2, (desc, model, sub))
            self.assertIn("guard[model]", err)

    def test_complexity_must_match_state(self):
        os.makedirs(os.path.join(self.cook2, ".cook2", "S9-01"))
        with open(os.path.join(self.cook2, ".cook2", "S9-01", "state.json"), "w") as f:
            json.dump({"complexity": "high"}, f)
        self.assertEqual(self.agent("[plan medium] plan", "sonnet")[0], 2)
        self.assertEqual(self.agent("[plan high] plan", "opus")[0], 0)

    def test_policy_missing_blocks(self):
        import shutil
        shutil.rmtree(os.path.join(self.cook2, "scripts", "workflow-stable"))
        self.assertEqual(self.agent("[risk] PR 12", "sonnet")[0], 2)

    def test_malformed_policy_blocks(self):
        with open(os.path.join(self.cook2, "scripts", "workflow-stable", "models.json"), "w") as f:
            json.dump({"implement": {}}, f)
        rc, err = self.agent("[risk] PR 12", "sonnet")
        self.assertEqual(rc, 2)
        self.assertIn("guard[model]", err)

    def test_task_tool_name_and_implement_needs_risk(self):
        rc, _ = run({"tool_name": "Task", "tool_input": {"description": "[risk] PR 1", "model": "opus"}, "cwd": self.cook2})
        self.assertEqual(rc, 2)
        self.assertEqual(self.agent("[implement medium] S9-01a", "sonnet")[0], 2)

    def test_not_checked_outside_cook_sessions(self):
        self.assertEqual(self.agent("anything", "opus", cwd=self.plain)[0], 0)

    def test_policy_files_are_gate_files(self):
        for f in ("scripts/workflow-stable/models.json", "scripts/workflow-stable/model.py",
                  "scripts/workflow-stable/trial-gate.sh",
                  "scripts/wfcoc/policy.json", "scripts/wfcoc/router.py",
                  "scripts/wfcoc/jev/engine.py", "scripts/wfcoc/jev-cli.py",
                  "scripts/wfcoc/jev-trial.py", "scripts/wfcoc/jev-runner.py",
                  "scripts/wfcoc/trial-runner.sh", "scripts/wfcoc/dispatch.sh",
                  "scripts/wfcoc/phase-wfcoc.sh"):
            rc, err = edit(os.path.join(self.cook2, f))
            self.assertEqual(rc, 2, f)


if __name__ == "__main__":
    unittest.main()
