"""Planning guidance must name only jobs the controller runs (owner decision 14/12/2026, A-ii)."""
from pathlib import Path
import sys
import unittest

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from jev import planning  # noqa: E402


TASK = {
    'id': 'S99-01',
    'brief': {'sha256': 'a' * 64},
    'footprint': ['apps/demo/'],
    'complexity': 'high',
    'risk': 'R3',
}


class PlanRequest(unittest.TestCase):
    def request(self):
        return planning.plan_request(TASK, 'commissioned brief', {'analysis': 'settled', 'decided_questions': []})

    def test_plan_request_names_only_the_existing_controller_jobs(self):
        text = self.request()
        self.assertIn('brainstorm, plan, plan_check, spawn, phase, ship, finish', text)
        self.assertIn('never invent a new controller job or step', text)

    def test_plan_request_forbids_a_nonexistent_test_red_checkpoint_job(self):
        text = self.request()
        self.assertIn('no task-scoped test-red checkpoint job', text)
        self.assertIn('task-gate/manual obligation', text)
        self.assertIn('never something a controller step will produce before a phase', text)

    def test_plan_request_requires_external_evidence_as_a_supplied_or_requested_input(self):
        text = self.request()
        self.assertIn('referenced input with path and sha256', text)
        self.assertIn('blocking input request', text)
        self.assertIn('instead of assuming an automatic collection step', text)

    def test_plan_request_embeds_the_requirements_hash_and_the_commission(self):
        text = self.request()
        self.assertIn('Requirements hash must be ' + TASK['brief']['sha256'], text)
        self.assertIn('"commission"', text)
        self.assertIn('"S99-01"', text)


class PlanCheckRequest(unittest.TestCase):
    def test_plan_check_tells_the_reviewer_to_reject_nonexistent_jobs_and_inputs(self):
        text = planning.check_request(Path('.'), 'brief', {'artifacts': {}}, 'b' * 64)
        self.assertIn('Reject any plan that assumes a controller job/step', text)
        self.assertIn('task-scoped test-red checkpoint job', text)
        self.assertIn('blocking input', text)


if __name__ == '__main__':
    unittest.main()
