import concurrent.futures
import copy
import json
from pathlib import Path
import tempfile
import unittest

from jev.context import ContextGap, digest, render
from jev.state import Conflict, Store
from jev.receipts import normalize


def submit_event(args):
    directory, event_id = args
    return Store(directory).event(event_id, {"phase": event_id})


class DurableState(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.store = Store(self.temp.name)

    def test_events_survive_restart_and_duplicate_delivery_without_revision_change(self):
        first = self.store.event("phase-a", {"status": "verified"})
        self.assertEqual(self.store.event("phase-a", {"status": "verified"}), first)
        restarted = Store(self.temp.name).read()
        self.assertEqual(restarted["revision"], 1)
        self.assertEqual(restarted["events"]["phase-a"]["payload"], {"status": "verified"})
        with self.assertRaises(Conflict):
            self.store.event("phase-a", {"status": "different"})

    def test_stale_decisions_and_actions_outside_the_legal_set_are_rejected(self):
        self.store.event("slot", {"candidates": ["A", "B"]})
        with self.assertRaises(Conflict):
            self.store.decide("slot", 0, "B", ["A", "B"])
        with self.assertRaises(Conflict):
            self.store.decide("slot", 1, "unapproved", ["A", "B"])
        self.assertEqual(self.store.read()["revision"], 1)

    def test_acknowledging_slot_does_not_drop_an_unrelated_fix(self):
        self.store.event("slot", {"kind": "slot"})
        self.store.event("fix", {"kind": "fix"})
        decision = self.store.decide("slot", 2, "B", ["A", "B"])
        self.store.ack("slot", decision["id"])
        snapshot = self.store.read()
        self.assertEqual(snapshot["events"]["slot"]["status"], "acked")
        self.assertEqual(snapshot["events"]["fix"]["status"], "pending")
        self.assertEqual(self.store.ack("slot", decision["id"])["revision"], snapshot["revision"])

    def test_parallel_producers_do_not_lose_events(self):
        with concurrent.futures.ProcessPoolExecutor(max_workers=4) as pool:
            list(pool.map(submit_event, [(self.temp.name, str(i)) for i in range(12)]))
        snapshot = self.store.read()
        self.assertEqual(len(snapshot["events"]), 12)
        self.assertEqual(snapshot["revision"], 12)

    def test_symlink_state_is_not_followed(self):
        outside = Path(self.temp.name) / "outside.json"
        valid_external_state = '{"schema_version":1,"revision":9,"events":{},"decisions":{}}'
        outside.write_text(valid_external_state)
        (Path(self.temp.name) / "state.json").symlink_to(outside)
        with self.assertRaisesRegex(ValueError, "safely"):
            self.store.read()
        self.assertEqual(outside.read_text(), valid_external_state)


class PhaseContext(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        (self.root / "prompt.md").write_text("# Approved phase B\nKeep tests and required project skills.\n")
        (self.root / "output.json").write_text('{"schema_version": 1}')
        self.contract = {
            "schema_version": 1, "task_id": "S1-01", "phase_id": "S1-01b", "plan_revision": 1,
            "prompt": {"path": "prompt.md", "sha256": digest((self.root / "prompt.md").read_bytes())},
            "inputs": [{"name": "phase_a_schema", "path": "output.json",
                        "sha256": digest((self.root / "output.json").read_bytes())}],
            "semantic_approval": "approved-plan-review-1",
        }
        self.facts = {"plan_revision": 1, "branch": "cook2/S1-01b", "head_sha": "a" * 40}

    def test_fresh_context_contains_approved_instructions_and_named_predecessor_not_history(self):
        result = render(self.root, self.contract, self.facts)
        self.assertIn("Keep tests and required project skills.", result["text"])
        self.assertIn("phase_a_schema", result["text"])
        self.assertIn("a" * 40, result["text"])
        self.assertEqual(result["sha256"], digest(result["text"].encode()))
        self.assertLessEqual(result["bytes"], 9216)

    def test_missing_or_modified_prompt_and_input_never_become_guessed_instructions(self):
        for filename in ("prompt.md", "output.json"):
            with self.subTest(filename=filename):
                original = (self.root / filename).read_bytes()
                (self.root / filename).write_text("changed contract")
                with self.assertRaisesRegex(ContextGap, "differs from the approved hash"):
                    render(self.root, self.contract, self.facts)
                (self.root / filename).write_bytes(original)
        (self.root / "output.json").unlink()
        with self.assertRaisesRegex(ContextGap, "missing"):
            render(self.root, self.contract, self.facts)

    def test_stale_plan_or_absent_semantic_approval_blocks_start(self):
        for key, value in (("plan_revision", 2), ("semantic_approval", "")):
            contract = copy.deepcopy(self.contract)
            contract[key] = value
            with self.assertRaisesRegex(ContextGap, "revision|approval"):
                render(self.root, contract, self.facts)

    def test_required_instructions_are_not_truncated_to_fit_the_budget(self):
        prompt = "Mandatory acceptance criterion\n" * 500
        (self.root / "prompt.md").write_text(prompt)
        self.contract["prompt"]["sha256"] = digest(prompt.encode())
        with self.assertRaisesRegex(ContextGap, "budget"):
            render(self.root, self.contract, self.facts)
        self.assertEqual((self.root / "prompt.md").read_text(), prompt)

    def test_review_repair_references_the_approved_prompt_without_crowding_out_findings(self):
        prompt = 'Mandatory acceptance criterion\n' * 250
        (self.root / 'prompt.md').write_text(prompt)
        self.contract['prompt']['sha256'] = digest(prompt.encode())
        facts = {**self.facts, 'accepted_review_findings': {'reviewed_sha': self.facts['head_sha'],
                 'findings': [{'path': 'adapter.ts', 'finding': 'Validate the upstream result.',
                               'verification': 'Expected a scoped failure. ' * 80}]}}
        self.assertLessEqual(render(self.root, self.contract, self.facts)['bytes'], 9216)
        result = render(self.root, self.contract, facts)
        self.assertLessEqual(result['bytes'], 9216)
        self.assertIn(self.contract['prompt']['sha256'], result['text'])
        self.assertIn('Validate the upstream result.', result['text'])

    def test_symlink_and_path_escape_are_not_context_inputs(self):
        for path in ("../prompt.md", "/etc/passwd", "link.md"):
            (self.root / "link.md").unlink(missing_ok=True)
            (self.root / "link.md").symlink_to(self.root / "prompt.md")
            contract = copy.deepcopy(self.contract)
            contract["prompt"]["path"] = path
            with self.assertRaisesRegex(ContextGap, "path escapes|symlink"):
                render(self.root, contract, self.facts)


class NativeUsage(unittest.TestCase):
    def test_opencode_duplicate_steps_do_not_double_count_reasoning_or_cache(self):
        step = {"type": "step_finish", "part": {"id": "step-1", "tokens": {
            "input": 40, "output": 5, "reasoning": 2, "cache": {"read": 12, "write": 3}}, "cost": 0.01}}
        result = normalize(json.dumps(step) + "\n" + json.dumps(step), "opencode")
        self.assertEqual(result["usage"]["input_tokens"], 40)
        self.assertEqual(result["usage"]["reasoning_tokens"], 2)
        self.assertIsNone(result["usage"]["reported_total_tokens"])
        self.assertEqual(result["reported_cost_usd"], 0.01)

    def test_missing_components_remain_unknown_not_zero(self):
        result = normalize("tokens used\n1,234\n", "opencode")
        self.assertEqual(result["usage"]["reported_total_tokens"], 1234)
        self.assertIsNone(result["usage"]["input_tokens"])
        self.assertIsNone(result["reported_cost_usd"])


if __name__ == "__main__":
    unittest.main()
