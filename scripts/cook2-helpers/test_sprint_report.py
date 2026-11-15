"""Tests of sprint-report.py (make hooks-test): fixture repo, no gh (COOK2_REPORT_OFFLINE=1)."""
import json
import os
import subprocess
import tempfile
import unittest

SCRIPT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "sprint-report.py")

TASKS = """# Task S9

| ID | Task | Phụ thuộc | Vùng nhạy cảm | Rủi ro | Trạng thái |
| --- | --- | --- | --- | --- | --- |
| S9-01 | Thiết kế | — | — | R0 | done |
| S9-02 | API cấu hình | S9-01 | ✅ RLS | R3 | todo |

## S9-01: thiết kế
nội dung
## S9-02: API cấu hình
dòng 1
dòng 2
"""

PLAN = """# S9-02 plan
## Phase
### S9-02a: quyền
a
### S9-02b: API
b1
b2
## Tiêu chí xong
"""


def run(repo, target, gh=None):
    env = dict(os.environ, COOK2_REPORT_OFFLINE="1")
    if gh is not None:  # fake gh on PATH: (exit code, stdout)
        env.pop("COOK2_REPORT_OFFLINE")
        b = os.path.join(repo, "fakebin")
        os.makedirs(b, exist_ok=True)
        open(os.path.join(b, "out.json"), "w").write(gh[1])
        with open(os.path.join(b, "gh"), "w") as f:
            f.write(f"#!/bin/sh\ncat '{b}/out.json'\nexit {gh[0]}\n")
        os.chmod(os.path.join(b, "gh"), 0o755)
        env["PATH"] = b + os.pathsep + env["PATH"]
    out = subprocess.run(["python3", SCRIPT, target], cwd=repo, env=env, capture_output=True, text=True)
    return out, os.path.join(repo, ".cook2", target, "sprint-report.md")


class SprintReport(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        r = self.repo = self.tmp.name
        subprocess.run(["git", "init", "-q", r], check=True)
        os.makedirs(f"{r}/docs/plan/tasks")
        open(f"{r}/docs/plan/tasks/S9.md", "w").write(TASKS)
        w = f"{r}/.cook2/S9/S9-02"
        os.makedirs(w)
        open(f"{w}/plan.md", "w").write(PLAN)
        open(f"{w}/metrics.md", "w").write("x\n- S9-02a PR #11 merged 2026-11-15T01:00:00Z (gate: --auto R3)\n")
        open(f"{w}/fix-rounds-S9-02b", "w").write("1\n")
        os.makedirs(f"{r}/.cook2/S9/S9-01")
        open(f"{r}/.cook2/S9/S9-01/task-gate.json", "w").write(
            json.dumps({"task": "S9-01", "sha": "abcdef123", "ok": True, "at": "2026-11-14T00:00:00Z"}))
        open(f"{w}/codex-S9-02b.log", "w").write("work\nEXIT=0\n")
        json.dump({"target": "S9", "task": "S9-02", "phase": "S9-02b", "step": "verifying", "pr": 12,
                   "phases": ["S9-02a", "S9-02b"], "queue": {"S9-01": "done", "S9-02": "current"},
                   "codex_log": ".cook2/S9/S9-02/codex-S9-02b.log", "codex_pid": 999999999},
                  open(f"{r}/.cook2/S9/state.json", "w"))
        open(f"{r}/.cook2/S9/progress.log", "w").write("".join(f"2026-11-15 10:0{i} việc {i}\n" for i in range(10)))

    def tearDown(self):
        self.tmp.cleanup()

    def test_report_has_state_tasks_and_line_ranges(self):
        out, path = run(self.repo, "S9")
        self.assertEqual(out.returncode, 0, out.stderr)
        rep = open(path).read()
        self.assertIn("task **S9-02**, phase **S9-02b**", rep)
        self.assertIn("step=verifying", rep)
        self.assertIn("làm tiếp kiểm chứng (§6.4)", rep)
        self.assertIn("`sed -n 5,7p .cook2/S9/S9-02/plan.md`", rep)  # this phase only, not the next "##"
        self.assertIn("`sed -n 10,12p docs/plan/tasks/S9.md`", rep)  # only this task's section
        self.assertIn("pid 999999999 đã thoát, EXIT=0", rep)
        self.assertIn("vòng sửa đã dùng (fix-rounds-S9-02b): 1/2", rep)
        self.assertIn("| S9-01 | done | done |", rep)
        self.assertIn("xanh abcdef1 2026-11-14", rep)
        self.assertIn("a #11✓, b (verifying)", rep)
        self.assertIn("việc 9", rep)
        self.assertNotIn("việc 1\n", rep)  # only the last 8 progress lines

    def test_never_fails(self):
        open(f"{self.repo}/.cook2/S9/state.json", "w").write("{broken")
        out, path = run(self.repo, "S9")
        self.assertEqual(out.returncode, 0)
        self.assertIn("S9-02", open(path).read())
        out, _ = run(self.repo, "S8")  # no .cook2/S8: nothing written, still exit 0
        self.assertEqual(out.returncode, 0)

    def test_single_task_target(self):
        os.rename(f"{self.repo}/.cook2/S9/S9-02", f"{self.repo}/.cook2/S9-02")
        os.rename(f"{self.repo}/.cook2/S9/state.json", f"{self.repo}/.cook2/S9-02/state.json")
        out, path = run(self.repo, "S9-02")
        self.assertEqual(out.returncode, 0, out.stderr)
        rep = open(path).read()
        self.assertIn("| S9-02 | todo |", rep)
        self.assertNotIn("\n| S9-01 |", rep)
        self.assertIn("a #11✓", rep)


    def test_gh_failure_is_reported(self):
        out, path = run(self.repo, "S9", gh=(1, ""))
        rep = open(path).read()
        self.assertIn("gh lỗi", rep)
        self.assertNotIn("PR cook2-trial đang mở", rep)

    def test_open_prs_listed_even_without_phase_id_and_open_beats_newer_closed(self):
        prs = [
            {"number": 30, "title": "feat: x (S9-02b)", "state": "CLOSED", "labels": []},
            {"number": 20, "title": "feat: y (S9-02b)", "state": "OPEN", "labels": [{"name": "needs-owner"}]},
            {"number": 21, "title": "docs(plan): S9 task plan", "state": "OPEN", "labels": []},
            {"number": 22, "title": "docs(S9): mark S9-02 done", "state": "OPEN", "labels": []},
        ]
        out, path = run(self.repo, "S9", gh=(0, json.dumps(prs)))
        rep = open(path).read()
        self.assertIn("- #20 S9-02b (needs-owner)", rep)
        self.assertIn("- #21 ? (không nhãn)", rep)
        self.assertIn("b #20…", rep)
        self.assertIn("-done #22…", rep)

    def test_five_column_task_table(self):
        open(f"{self.repo}/docs/plan/tasks/S9.md", "w").write(
            "| ID | Task | Phụ thuộc | Vùng nhạy cảm | Trạng thái |\n| --- | --- | --- | --- | --- |\n"
            "| S9-01 | A | — | — | done |\n| S9-02 | B | S9-01 | ✅ | todo |\n")
        out, path = run(self.repo, "S9")
        rep = open(path).read()
        self.assertIn("| S9-01 | done | done | — |  |", rep)
        self.assertIn("| S9-02 | todo | current | S9-01 |  |", rep)

    def test_all_state_keys_shown(self):
        st = json.load(open(f"{self.repo}/.cook2/S9/state.json"))
        st.update(step="needs_owner", step_before_owner="reviewing", custom_flag="x1")
        json.dump(st, open(f"{self.repo}/.cook2/S9/state.json", "w"))
        rep = open(run(self.repo, "S9")[1]).read()
        self.assertIn("step_before_owner=reviewing", rep)
        self.assertIn("custom_flag=x1", rep)

    def test_build_error_replaces_stale_report(self):
        run(self.repo, "S9")
        st = json.load(open(f"{self.repo}/.cook2/S9/state.json"))
        st["queue"] = ["not", "a", "dict"]
        json.dump(st, open(f"{self.repo}/.cook2/S9/state.json", "w"))
        out, path = run(self.repo, "S9")
        self.assertEqual(out.returncode, 0)
        self.assertIn("LỖI khi sinh", open(path).readline())

    def test_invalid_utf8_log_does_not_break(self):
        open(f"{self.repo}/.cook2/S9/S9-02/codex-S9-02b.log", "wb").write(b"\xff\xfe bad\nEXIT=0\n")
        rep = open(run(self.repo, "S9")[1]).read()
        self.assertIn("EXIT=0", rep)
        self.assertNotIn("LỖI", rep)


if __name__ == "__main__":
    unittest.main()
