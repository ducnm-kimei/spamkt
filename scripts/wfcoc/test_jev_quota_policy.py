"""Recovery foundation: policy-only eligibility and durable preflight evidence, without executing a model."""
import json
import tempfile
from pathlib import Path
import unittest

import router
from jev.quota import bind_preflight, candidates, failure
from jev.state import Store


class QuotaPolicy(unittest.TestCase):
    def test_pinned_review_offers_sol_as_an_explicit_equivalent_but_code_fix_floor_remains_opus(self):
        state = {'manifest': {'phases': [{'id': 'p', 'complexity': 'high', 'risk': 'R3'}]}, 'jobs': {}}
        job = {'phase': 'p', 'attempts': 2, 'status': 'needs_decision'}
        policy = router.load()
        offered = candidates(policy, state, job, 'review_pinned')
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

    def test_later_timeout_or_execution_failure_overrides_an_earlier_quota(self):
        for later in ('timeout', 'execution', 'transient'):
            with self.subTest(later=later), tempfile.TemporaryDirectory() as tmp:
                store = Store(tmp)
                base = {'job_id': 'S1:write', 'job_run_id': 'r1', 'provider': 'claude', 'model': 'sonnet'}
                store.event('quota', {**base, 'failure_class': 'quota', 'observed_at': 100})
                store.event('later', {**base, 'failure_class': later, 'observed_at': 101})
                self.assertIsNone(failure(tmp, 'S1:write', 'r1'))

    def test_low_and_medium_code_offer_gpt_luna_as_the_opencode_go_quota_backup(self):
        for cx in ('low', 'medium'):
            state = {'manifest': {'phases': [{'id': 'p', 'complexity': cx, 'risk': 'R1'}]}, 'jobs': {}}
            job = {'phase': 'p', 'attempts': 0, 'status': 'pending'}
            offered = candidates(router.load(), state, job, 'code')
            self.assertEqual(offered['openai_luna']['model'], 'gpt-6-luna')
            self.assertIn('claude_sonnet55', offered)

    def test_a_lower_ship_receipt_cannot_lower_the_approved_r3_floor(self):
        state = {'manifest': {'phases': [{'id': 'p', 'complexity': 'high', 'risk': 'R3'}]},
                 'jobs': {'p:ship': {'receipt': {'risk': 'R0'}}}}
        job = {'phase': 'p', 'attempts': 1, 'status': 'needs_decision'}
        offered = candidates(router.load(), state, job, 'review')
        # R3 = Sonnet with Opus, SOL and GLM behind it; the floor still cannot be lowered to R0.
        self.assertEqual(set(offered), {'claude_sonnet55', 'claude_opus55', 'openai_sol', 'go_glm53', 'xingchi_sol_reserve'})
        self.assertIn('claude_opus55', offered)


if __name__ == '__main__':
    unittest.main()
