"""cook2-usage.py with a seen file counts each API message once, however many times the same (leader) session is recorded."""
import json
import os
import subprocess
import sys
import tempfile
import unittest

USAGE = os.path.join(os.path.dirname(os.path.abspath(__file__)), "..", "cook2-usage.py")


class SeenFile(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.tr = os.path.join(self.tmp.name, "sid.jsonl")
        self.seen = os.path.join(self.tmp.name, "seen")

    def add(self, mid, out):
        with open(self.tr, "a") as f:
            f.write(json.dumps({"type": "assistant", "message": {"id": mid, "model": "claude-x", "usage": {"input_tokens": 0, "output_tokens": out}}}) + "\n")

    def record(self, seen=True):
        args = [sys.executable, USAGE, self.tmp.name, "sid", "S9", "-", "why"] + ([self.seen] if seen else [])
        return subprocess.run(args, capture_output=True, text=True, check=True).stdout

    def test_each_message_is_counted_once(self):
        self.add("m1", 1000)
        self.assertIn("turns=1 ctx_max=0k main_eq=5k", self.record())
        self.add("m2", 2000)
        self.assertIn("turns=1 ctx_max=0k main_eq=10k", self.record())

    def test_nothing_new_prints_nothing(self):
        self.add("m1", 1000)
        self.record()
        self.assertEqual(self.record(), "")

    def test_without_seen_file_counts_everything(self):
        self.add("m1", 1000)
        self.add("m2", 1000)
        self.assertIn("turns=2", self.record(seen=False))
        self.assertIn("turns=2", self.record(seen=False))


if __name__ == "__main__":
    unittest.main()
