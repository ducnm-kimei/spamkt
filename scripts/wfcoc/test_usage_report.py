"""usage-report.py counts runs apart from attempts, never invents a cost, and counts leader wake-ups by event kind."""
import importlib.util
import json
import os
import tempfile
import unittest

SPEC = importlib.util.spec_from_file_location("usage_report", os.path.join(os.path.dirname(__file__), "usage-report.py"))
report = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(report)


def receipt(role, model, run, cost=None, failure="success", out=10):
    return {"role": role, "provider": "claude" if cost is not None else "opencode-go", "model": model, "run_id": run,
            "failure_class": failure, "reported_cost_usd": cost,
            "usage": {"input_tokens": 1, "cache_write_tokens": 2, "cache_read_tokens": 3, "output_tokens": out}}


class Summary(unittest.TestCase):
    def test_fallback_chain_is_one_run_two_attempts(self):
        rows = report.summarize([receipt("plan", "sonnet", "r1", 1.0, failure="quota"), receipt("plan", "sonnet", "r1", 2.0)])
        row = rows[("plan", "claude/sonnet")]
        self.assertEqual((len(row["runs"]), row["attempts"], row["failed"]), (1, 2, 1))
        self.assertAlmostEqual(row["cost"], 3.0)

    def test_missing_cost_is_not_estimated(self):
        rows = report.summarize([receipt("code", "flash", "r1")])
        text = report.render("S9", rows, None)
        self.assertIn("| n/a |", text)
        self.assertIn("1 attempts have no reported cost", text)

    def test_reads_only_numeric_receipt_files(self):
        with tempfile.TemporaryDirectory() as base:
            os.makedirs(os.path.join(base, "usage-receipts"))
            with open(os.path.join(base, "usage-receipts", "a.json"), "w") as stream:
                json.dump(receipt("review", "sonnet", "r1", 0.5), stream)
            with open(os.path.join(base, "usage-receipts", "bad.json"), "w") as stream:
                stream.write("{not json")
            self.assertEqual(len(report.receipts(base)), 1)


class Wakes(unittest.TestCase):
    def test_counts_by_event_kind(self):
        with tempfile.NamedTemporaryFile("w", suffix=".out", delete=False) as stream:
            stream.write("2026-12-16 22:17:29 leader-tick: có việc cần phán đoán (SLOT free=1 candidates=S21-05;); mở phiên leader\n"
                         "2026-12-16 22:39:23 leader-tick: có việc cần phán đoán (FIX S21-03: red;); mở phiên leader\n"
                         "unrelated line\n")
        self.addCleanup(os.unlink, stream.name)
        total, counts = report.wakes(stream.name)
        self.assertEqual((total, counts["SLOT"], counts["FIX"]), (2, 1, 1))

    def test_missing_file_is_none(self):
        self.assertIsNone(report.wakes("/nonexistent/make-cook2-S9.out"))


if __name__ == "__main__":
    unittest.main()
