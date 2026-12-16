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


class RedCheckpointPlanning(unittest.TestCase):
    """A commissioned task may opt in to the controller RED checkpoint (issue #1931); everyone else is unchanged."""
    RED_TASK = {**TASK, 'red_checkpoint': True}

    def test_opted_in_plan_request_describes_the_real_red_job_instead_of_forbidding_it(self):
        text = planning.plan_request(self.RED_TASK, 'brief', {'analysis': 'a', 'decided_questions': []})
        self.assertIn('"red"', text)
        self.assertIn('red_write', text)
        self.assertIn('red_check', text)
        self.assertNotIn('There is no task-scoped test-red checkpoint job', text)
        self.assertIn('never invent a new controller job', text)

    def test_default_plan_request_is_byte_for_byte_the_legacy_guidance(self):
        self.assertEqual(planning.plan_request(TASK, 'b', {'analysis': 'a'}), planning.plan_request(dict(TASK), 'b', {'analysis': 'a'}))
        self.assertIn('There is no task-scoped test-red checkpoint job', planning.plan_request(TASK, 'b', {'analysis': 'a'}))

    def test_opted_in_check_request_requires_the_checkpoint_and_stops_rejecting_it(self):
        text = planning.check_request(Path('.'), 'brief', {'artifacts': {}}, 'b' * 64, red=True)
        self.assertIn('red_write', text)
        self.assertIn('Reject a plan', text)
        self.assertNotIn('for example a task-scoped test-red checkpoint job', text)

    def test_prepare_requires_a_red_phase_for_an_opted_in_task_and_binds_the_commission(self):
        import tempfile
        from jev.context import digest
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            prompt = 'operative instructions'
            phase = {'id': 'S99-01a', 'branch': 'cook2/S99-01a', 'prompt': {'path': 'prompt-S99-01a.md', 'sha256': digest(prompt.encode())},
                     'allowed_paths': ['apps/demo/'], 'acceptance': ['x'], 'title': 't', 'complexity': 'high', 'risk': 'R3'}
            manifest = {'schema_version': 1, 'kind': 'task', 'target': 'S99-01', 'plan_revision': 1, 'execution_authorized': False,
                        'semantic_approval': 'plan', 'requirements_hash': 'a' * 64, 'phases': [phase]}
            bundle = {'manifest': manifest, 'contents': {'plan.md': 'plan', 'prompt-S99-01a.md': prompt}}
            planning.prepare(root, root / '.cook2/S99/jev', TASK, bundle)   # not opted in: legacy behaviour
            with self.assertRaisesRegex(ValueError, 'red'):
                planning.prepare(root, root / '.cook2/S99/jev', self.RED_TASK, bundle)
            bundle['manifest']['phases'][0]['red'] = {'tests': ['apps/demo/test/a.test.ts'], 'expect': []}
            planning.prepare(root, root / '.cook2/S99/jev', self.RED_TASK, bundle)


if __name__ == '__main__':
    unittest.main()
