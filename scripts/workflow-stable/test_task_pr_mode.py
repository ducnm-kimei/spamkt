"""One task = one PR (owner 29/12/2026): `make wfcoc(-bg)` defaults to it like `make wf` (TASK_PR=0: one PR per phase), lanes
follow the leader's marker, and a task that already has per-phase PRs is never switched mid-way. No Docker, network or model."""
import os
import subprocess
import tempfile
import unittest

from test_lane_scripts import ROOT, Sandbox, _extract, write_exec


def dry_run(*args):
    env = {k: v for k, v in os.environ.items() if k not in ("MAKEFLAGS", "MFLAGS", "MAKELEVEL", "TASK_PR", "TRIAL_GRANT")}
    p = subprocess.run(["make", "-n", "--no-print-directory", *args], cwd=ROOT, env=env, capture_output=True, text=True, timeout=60)
    assert p.returncode == 0, p.stderr
    return [l for l in p.stdout.split("\n") if "cook2-runner.sh" in l and "WFC_FLOW=1" in l]


class MakeDefaults(unittest.TestCase):
    def check(self, expected, *args):
        for target in ("wfcoc", "wfcoc-bg"):
            lines = dry_run(target, "T=S9", *args)
            self.assertEqual(len(lines), 1, "%s: %s" % (target, lines))
            self.assertIn("COOK2_TASK_PR=%s " % expected, lines[0], target)

    def test_default_is_one_task_one_pr(self):
        self.check("1")

    def test_task_pr_0_goes_back_to_one_pr_per_phase(self):
        self.check("0", "TASK_PR=0")

    def test_candidate_branch_trial_stays_per_phase(self):
        self.check("0", "TRIAL_GRANT=/tmp/grant.json")


class RunnerMarker(unittest.TestCase):
    """set_task_pr: what the runner records in .cook2/<target>/task-pr."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.repo = os.path.join(tmp.name, "repo")
        self.bin = os.path.join(tmp.name, "bin")
        os.makedirs(self.bin)
        subprocess.run(["git", "init", "-q", self.repo], check=True)
        self.git("-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init", "--allow-empty")
        self.calls = os.path.join(tmp.name, "gh-calls")
        self.prs()

    def git(self, *args):
        subprocess.run(["git", "-C", self.repo, *args], check=True, capture_output=True)

    def prs(self, *heads, rc=0):
        """A fake gh: `pr list` answers these head branches (the runner's --jq already dropped closed PRs)."""
        out = "".join("echo '%s'\n" % h for h in heads)
        write_exec(os.path.join(self.bin, "gh"), '#!/usr/bin/env bash\necho "$*" >> %s\n%sexit %d\n' % (self.calls, out, rc))

    def marker(self, target):
        return os.path.join(self.repo, ".cook2", target, "task-pr")

    def start(self, target="S9-01", task_pr="1", had=False, trial=""):
        os.makedirs(os.path.dirname(self.marker(target)), exist_ok=True)
        if had:
            open(self.marker(target), "w").close()
        funcs = "\n".join(_extract(n) for n in ("per_phase_work", "set_task_pr"))
        script = (
            'set -uo pipefail\n. "%s/scripts/cook2-lib.sh"\n'
            "TARGET=%s; TRIAL_GRANT='%s'; log() { echo \"$*\"; }\n%s\nset_task_pr\n"
        ) % (ROOT, target, trial, funcs)
        env = {k: v for k, v in os.environ.items() if not k.startswith(("COOK2_", "WFC_"))}
        env["PATH"] = self.bin + ":" + env["PATH"]
        if task_pr is not None:
            env["COOK2_TASK_PR"] = task_pr
        p = subprocess.run(["bash", "-c", script], cwd=self.repo, env=env, capture_output=True, text=True, timeout=60)
        self.assertEqual(p.returncode, 0, p.stdout + p.stderr)
        self.out = p.stdout
        return os.path.exists(self.marker(target))

    def test_new_task_gets_the_marker(self):
        self.assertTrue(self.start())
        with open(self.calls) as f:
            self.assertIn("head:cook2/S9-01", f.read())

    def test_task_pr_0_removes_it(self):
        self.assertFalse(self.start(task_pr="0", had=True))

    def test_no_choice_keeps_what_is_recorded(self):
        self.assertTrue(self.start(task_pr=None, had=True))
        self.assertFalse(self.start(target="S9-02", task_pr=None))

    def test_merged_or_open_phase_pr_is_not_switched(self):
        self.prs("cook2/S9-01a-names")
        self.assertFalse(self.start())
        self.assertIn("phase", self.out)

    def test_phase_pr_named_after_the_task_is_not_switched(self):
        self.prs("cook2/S9-01-owner-report")
        self.assertFalse(self.start())

    def test_phase_branch_without_a_pr_yet_is_not_switched(self):
        self.git("branch", "cook2/S9-01a-names")
        self.assertFalse(self.start())

    def test_phase_branch_is_found_among_many_refs(self):
        """grep -q would stop early, SIGPIPE git and (pipefail) report "no phase work"."""
        head = subprocess.run(["git", "-C", self.repo, "rev-parse", "HEAD"], capture_output=True, text=True, check=True).stdout.strip()
        refs = ["refs/heads/cook2/S9-01a-names"] + ["refs/heads/cook2/S9-99-%05d" % i for i in range(3000)]
        subprocess.run(["git", "-C", self.repo, "update-ref", "--stdin"], input="".join("create %s %s\n" % (n, head) for n in refs),
                       text=True, check=True)
        for _ in range(5):
            self.assertFalse(self.start())

    def test_pushed_phase_branch_is_not_switched(self):
        self.git("update-ref", "refs/remotes/origin/cook2/S9-01b-list", "HEAD")
        self.assertFalse(self.start())

    def test_the_task_branch_and_other_tasks_are_not_phase_work(self):
        self.git("branch", "cook2/S9-01")
        self.git("branch", "cook2/S9-02a-other")
        self.prs("cook2/S9-01", "cook2/S9-010a-other")
        self.assertTrue(self.start())

    def test_unknown_pr_state_is_not_switched(self):
        self.prs(rc=1)
        self.assertFalse(self.start())

    def test_recorded_marker_is_kept_without_asking_again(self):
        self.prs(rc=1)
        self.assertTrue(self.start(had=True))

    def test_sprint_leader_has_no_tasks_of_its_own(self):
        self.git("branch", "cook2/S9-01a-names")
        self.assertTrue(self.start(target="S9"))

    def test_candidate_branch_trial_is_never_switched(self):
        self.assertFalse(self.start(trial="/tmp/grant.json"))


class PromptNote(unittest.TestCase):
    """task_pr_note: the line added to the session prompt names the rules of the flow that runs."""

    def note(self, marker=True, wfc=""):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        d = os.path.join(tmp.name, ".cook2", "S9-01")
        os.makedirs(d)
        if marker:
            open(os.path.join(d, "task-pr"), "w").close()
        script = "set -u\nTARGET=S9-01; WFC_FLOW='%s'; WFC_PROMPT=/src/scripts/wfcoc/orchestrator-addendum.md\n%s\ntask_pr_note\n" % (
            wfc,
            _extract("task_pr_note"),
        )
        p = subprocess.run(["bash", "-c", script], cwd=tmp.name, capture_output=True, text=True, timeout=60)
        self.assertEqual(p.returncode, 0, p.stderr)
        return p.stdout

    def test_workflow_stable_reads_ref_task_pr(self):
        self.assertIn("ref/task-pr.md", self.note())

    def test_wfcoc_reads_addendum_section_j(self):
        out = self.note(wfc="1")
        self.assertIn("§J", out)
        self.assertIn("/src/scripts/wfcoc/orchestrator-addendum.md", out)
        self.assertIn("phase-wfcoc.sh", out)
        self.assertNotIn("ref/task-pr.md", out)

    def test_no_marker_no_note(self):
        self.assertEqual(self.note(marker=False, wfc="1"), "")


class LaneInheritance(unittest.TestCase):
    """A wfcoc lane gets the leader's mode through the real cook2-lanes.sh spawn (fake make)."""

    def spawn(self, leader_has_marker):
        sb = Sandbox()
        self.addCleanup(sb.tmp.cleanup)
        subprocess.run(
            ["git", "-C", sb.main, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "i", "--allow-empty"], check=True
        )
        leader = os.path.join(sb.tmp.name, "main-cook2-s9", ".cook2", "S9")
        os.makedirs(leader)
        with open(os.path.join(leader, "flow"), "w") as f:
            f.write("wfcoc\n")
        if leader_has_marker:
            open(os.path.join(leader, "task-pr"), "w").close()
        seen = os.path.join(sb.tmp.name, "seen")
        write_exec(os.path.join(sb.bin, "make"), '#!/usr/bin/env bash\necho "${COOK2_TASK_PR:-unset} ${WFC_FLOW:-unset}" > %s\n' % seen)
        write_exec(os.path.join(sb.bin, "sleep"), "#!/usr/bin/env bash\nexit 0\n")
        # the fake make starts no runner, so spawn reports failure; only the environment it passed matters here
        sb.run(os.path.join(ROOT, "scripts", "cook2-lanes.sh"), "spawn", "S9-02", "S9")
        with open(seen) as f:
            return f.read().split()

    def test_lane_of_a_one_pr_leader(self):
        self.assertEqual(self.spawn(True), ["1", "1"])

    def test_lane_of_a_per_phase_leader(self):
        self.assertEqual(self.spawn(False), ["unset", "1"])


if __name__ == "__main__":
    unittest.main()
