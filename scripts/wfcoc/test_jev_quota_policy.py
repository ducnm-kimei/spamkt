"""Recovery foundation: policy-only eligibility and durable preflight evidence, without executing a model."""
import json
import tempfile
from pathlib import Path
import unittest

import router
from jev.quota import bind_preflight, candidates, failure
from jev.state import Store


class QuotaPolicy(unittest.TestCase):
    def test_r3_offers_sol_as_an_explicit_equivalent_but_code_fix_floor_remains_opus(self):
        state = {'manifest': {'phases': [{'id': 'p', 'complexity': 'high', 'risk': 'R3'}]}, 'jobs': {}}
        job = {'phase': 'p', 'attempts': 2, 'status': 'needs_decision'}
        policy = router.load()
        offered = candidates(policy, state, job, 'review')
        self.assertEqual(offered['openai_sol_r3']['model'], 'gpt-6.1-sol')
        self.assertEqual(offered['openai_astra']['model'], 'gpt-6.3-astra')
        self.assertEqual(set(candidates(policy, state, job, 'code')), {'claude_opus55'})

    def test_preflight_links_only_real_exhaustion_without_resetting_expiry(self):
        with tempfile.TemporaryDirectory() as tmp:
            directory = Path(tmp)
            fact = {'kind': 'model_availability', 'failure_class': 'quota', 'provider': 'claude',
                    'model': 'opus', 'backend': 'claude', 'role': 'review', 'observed_at': 10, 'expires_at': 200}
            Store(directory).event('native:1', fact)
            bind_preflight(directory, directory, 'S1:plan_check', 'r1', 'review',
                           [{'provider': 'claude', 'model': 'opus'}], 100)
            receipt = failure(directory, 'S1:plan_check', 'r1')
            self.assertEqual(receipt['availability']['expires_at'], 200)
            self.assertIsNone(failure(directory, 'S1:plan_check', 'foreign'))
            with self.assertRaisesRegex(ValueError, 'evidence'):
                bind_preflight(directory, directory, 'S1:plan_check', 'r2', 'review',
                               [{'provider': 'openai', 'model': 'gpt-6.1-sol'}], 100)


if __name__ == '__main__':
    unittest.main()
