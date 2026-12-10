import importlib.util
import json
import os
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
    for u in usages:
        f.write(json.dumps({"type": "assistant", "message": {"id": "m", "usage": u}}) + "\n")
    for line in extra:
        f.write(line + "\n")
    f.close()
    return f.name


def u(total):
    return {"input_tokens": 2, "cache_creation_input_tokens": 1000, "cache_read_input_tokens": total - 1002}


class ResumeCheck(unittest.TestCase):
    def test_warm_and_small_resumes(self):
        ok, _ = rc.check(transcript(u(60000), u(84000)))
        self.assertTrue(ok)

    def test_uses_the_last_call_not_the_largest(self):
        ok, why = rc.check(transcript(u(200000), u(90000)))
        self.assertTrue(ok, why)

    def test_large_context_starts_fresh(self):
        ok, why = rc.check(transcript(u(84000), u(150000)))
        self.assertFalse(ok)
        self.assertIn("150k", why)

    def test_cold_cache_starts_fresh(self):
        p = transcript(u(84000))
        old = time.time() - 56 * 60
        os.utime(p, (old, old))
        ok, why = rc.check(p)
        self.assertFalse(ok)
        self.assertIn("nguội", why)

    def test_limits_are_parameters(self):
        p = transcript(u(84000))
        self.assertFalse(rc.check(p, max_ctx=80000)[0])
        self.assertTrue(rc.check(p, max_min=55, now=time.time() + 30 * 60)[0])
        self.assertFalse(rc.check(p, max_min=20, now=time.time() + 30 * 60)[0])

    def test_missing_or_empty_transcript_starts_fresh(self):
        self.assertFalse(rc.check("/nonexistent/x.jsonl")[0])
        self.assertFalse(rc.check(transcript())[0])

    def test_broken_lines_are_skipped(self):
        ok, _ = rc.check(transcript(u(84000), extra=["{not json", ""]))
        self.assertTrue(ok)


if __name__ == "__main__":
    unittest.main()
