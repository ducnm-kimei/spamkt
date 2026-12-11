import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("resume_check", os.path.join(HERE, "resume-check.py"))
rc = importlib.util.module_from_spec(spec)
spec.loader.exec_module(rc)


def transcript(*usages, extra=()):
    f = tempfile.NamedTemporaryFile("w", suffix=".jsonl", delete=False)
    f.write(json.dumps({"type": "user", "message": {"content": "hi"}}) + "\n")
    for x in usages:
        if x == "COMPACT":
            f.write(json.dumps({"type": "system", "subtype": "compact_boundary"}) + "\n")
        else:
            f.write(json.dumps({"type": "assistant", "message": {"id": "m", "usage": x}}) + "\n")
    for line in extra:
        f.write(line + "\n")
    f.close()
    return f.name


def u(total):
    return {"input_tokens": 2, "cache_creation_input_tokens": 1000, "cache_read_input_tokens": total - 1002}


class ResumeCheck(unittest.TestCase):
    def test_small_resumes(self):
        self.assertEqual(rc.plan(transcript(u(60000), u(84000)))[0], "resume")

    def test_uses_the_last_call_not_the_largest(self):
        self.assertEqual(rc.plan(transcript(u(200000), u(90000)))[0], "resume")

    def test_large_context_is_compacted_not_replaced(self):
        p, why = rc.plan(transcript(u(84000), u(130000)))
        self.assertEqual(p, "compact")
        self.assertIn("130k", why)

    def test_a_cold_cache_still_resumes(self):
        # owner rule 11/12/2026: one leader session, a long pause is no reason for a fresh one
        path = transcript(u(84000))
        old = time.time() - 5 * 3600
        os.utime(path, (old, old))
        self.assertEqual(rc.plan(path)[0], "resume")

    def test_just_compacted_resumes(self):
        p, why = rc.plan(transcript(u(150000), "COMPACT"))
        self.assertEqual(p, "resume")
        self.assertIn("sau khi nén", why)

    def test_usage_after_compaction_counts(self):
        self.assertEqual(rc.plan(transcript(u(150000), "COMPACT", u(30000)))[0], "resume")
        self.assertEqual(rc.plan(transcript(u(150000), "COMPACT", u(125000)))[0], "compact")

    def test_limit_is_a_parameter(self):
        self.assertEqual(rc.plan(transcript(u(84000)), compact_ctx=80000)[0], "compact")

    def test_missing_or_empty_transcript_starts_fresh(self):
        self.assertEqual(rc.plan("/nonexistent/x.jsonl")[0], "fresh")
        self.assertEqual(rc.plan(transcript())[0], "fresh")

    def test_broken_lines_are_skipped(self):
        self.assertEqual(rc.plan(transcript(u(84000), extra=["{not json", ""]))[0], "resume")

    def test_cli_prints_plan_and_exits_zero(self):
        r = subprocess.run([sys.executable, os.path.join(HERE, "resume-check.py"), transcript(u(130000)), "120000"], capture_output=True, text=True)
        self.assertEqual(r.returncode, 0)
        self.assertTrue(r.stdout.startswith("compact "), r.stdout)


if __name__ == "__main__":
    unittest.main()
