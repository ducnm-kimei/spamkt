"""Quota recovery preserves approved work; only a leader-selected legal route resumes it."""
import json
import os
from pathlib import Path
import unittest
import tempfile
import subprocess
import sys
from unittest.mock import patch

import test_jev_sprint as fixtures
from jev.state import Conflict
from jev import quota


class QuotaLeader(unittest.TestCase):
    task = fixtures.SprintController.task
    sprint = fixtures.SprintController.sprint

    def setUp(self):
        fixtures.SprintController.setUp(self)
        holds = patch.dict(os.environ, {'COOK2_OC_HOLD_DIR': str(self.root/'empty-holds')})
        holds.start()
        self.addCleanup(holds.stop)
    def test_model_question_is_single_choice_and_only_offers_available_models(self):
        proposal = {'role': 'plan', 'options': {
            'empty': {'available': False, 'provider': 'claude', 'model': 'opus'},
            'sol': {'available': True, 'provider': 'openai', 'model': 'sol', 'backend': 'opencode'},
            'glm': {'available': True, 'provider': 'go', 'model': 'glm', 'backend': 'opencode'}},
            'recommendation': {'choice': 'glm', 'probabilities': {'glm': .8, 'sol': .2}}}
        question = quota.model_question(proposal)['questions'][0]
        self.assertFalse(question['multiple'])
        self.assertFalse(question['custom'])
        self.assertEqual([o['label'] for o in question['options']], ['glm', 'sol'])
        self.assertIn('Jev đề xuất', question['options'][0]['description'])
        self.assertNotIn('WAIT', [o['label'] for o in question['options']])

    def test_quota_is_typed_and_recommendations_are_case_bound(self):
        self.controller.register(self.sprint([self.task('A1', footprint=['apps/a/'])]))
        first = self.controller.choose()
        receipt = {'outcome': 'quota', 'reason': 'provider exhausted',
                   'availability': {'provider': 'claude', 'model': 'sonnet', 'role': 'brainstorm',
                                    'expires_at': 9999999999}}
        state = self.controller.complete(first['job_id'], first['run_id'], receipt)
        self.assertEqual(state['case']['reason'], 'model quota requires leader selection')
        self.assertEqual(state['jobs'][first['job_id']]['quota_attempts'], 1)
        self.assertEqual(state['jobs'][first['job_id']]['attempts'], 0)
        self.controller.choose()  # delivery is required before a leader directive
        with patch('router.load') as load:
            from pathlib import Path
            load.return_value = json.loads((Path(__file__).parent/'policy.json').read_text())
            proposal = self.controller.recommend_models(state['case']['id'])
            self.assertIn('options', proposal)
            self.assertIn('probabilities', proposal['recommendation'])
            current = self.controller.read()
            with self.assertRaises(Conflict):
                self.controller.resolve_case(current['case']['id'], 'select_model', current['revision'],
                                             {'profile': 'not-a-policy-model'})
            current = self.controller.read()
            result = self.controller.resolve_case(current['case']['id'], 'select_model', current['revision'],
                                                  {'profile': 'openai_sol'})
        job = result['jobs'][first['job_id']]
        self.assertEqual(job['status'], 'pending')
        self.assertEqual(job['model_selection']['profile'], 'openai_sol')
        self.assertIsNone(result['case'])
        self.assertEqual(result['jobs']['S9-A1:plan']['status'], 'pending')

    def test_real_preference_probabilities_are_cached_and_known_provider_holds_are_excluded(self):
        self.controller.register(self.sprint([self.task('A1', footprint=['apps/a/'])]))
        j = self.controller.choose()
        state = self.controller.complete(j['job_id'], j['run_id'], {'outcome': 'quota', 'availability': {
            'provider': 'claude', 'model': 'sonnet', 'role': 'brainstorm', 'expires_at': 9999999999}})
        calls = []

        class Ranked:
            def choose(self, state, options, instructions):
                calls.append(options)
                self_options = set(options)
                assert self_options == {'openai_sol'}, self_options
                return {'source': 'jev', 'choice': 'openai_sol', 'confidence': .9,
                        'probabilities': {'openai_sol': .9, 'WAIT': .08, 'ABSTAIN': .02}, 'usage': None}

        self.controller.client = Ranked()
        holds = self.root/'holds'
        holds.mkdir()
        (holds/'opencode-go').write_text('9999999999')
        with patch.dict(os.environ, {'COOK2_OC_HOLD_DIR': str(holds)}):
            first = self.controller.recommend_models(state['case']['id'])
            second = self.controller.recommend_models(state['case']['id'])
        self.assertEqual(first, second)
        self.assertEqual(len(calls), 1, 'unchanged case must not pay Jev again')
        self.assertEqual(first['recommendation']['probabilities']['openai_sol'], .9)
        self.assertFalse(first['options']['go_glm53']['available'])
        raw = json.loads((self.controller.directory/'state.json').read_text())
        self.assertEqual(raw['case']['model_proposal'], first, 'the leader reading raw state must see the same proposal')

    def test_owner_rescue_profiles_are_offered_only_after_every_policy_route_is_exhausted(self):
        import router
        from jev.state import Store
        self.controller.clock = lambda: 100
        self.controller.register(self.sprint([self.task('A1', footprint=['apps/a/'])]))
        job = self.controller.choose()
        state = self.controller.complete(job['job_id'], job['run_id'], {'outcome': 'quota', 'availability': {
            'provider': 'claude', 'model': 'sonnet', 'role': 'brainstorm', 'expires_at': 200}})
        self.controller.choose()
        policy = router.load()
        policy['providers']['codex'] = 'codex'
        policy['jev_profiles']['codex_sol62'] = {'provider': 'codex', 'model': 'gpt-6.2-sol',
            'roles': ['brainstorm'], 'enabled': True, 'fallback': []}
        policy['quota_rescue_profiles'] = {'brainstorm': ['codex_sol62']}
        for index, route in enumerate(quota.candidates(policy, state, state['jobs'][job['job_id']], 'brainstorm').values()):
            Store(self.controller.directory).event('exhausted:%s:%s' % (index, route['model']), {
                'kind': 'model_availability', 'failure_class': 'quota', 'provider': route['provider'],
                'backend': route['backend'], 'model': route['model'], 'role': 'brainstorm',
                'observed_at': 90, 'expires_at': 200})
        with patch('router.load', return_value=policy):
            proposal = self.controller.recommend_models(state['case']['id'])
        self.assertIn('codex_sol62', proposal['options'])
        self.assertTrue(proposal['options']['codex_sol62']['available'])
        self.assertEqual(proposal['options']['codex_sol62']['backend'], 'codex')
        self.controller.clock = lambda: 201  # an ordinary quota reset does not invalidate an already offered rescue option
        with patch('router.load', return_value=policy):
            current = self.controller.read()
            resumed = self.controller.resolve_case(current['case']['id'], 'select_model', current['revision'],
                                                   {'profile': 'codex_sol62'})
            self.assertEqual(resumed['jobs'][job['job_id']]['status'], 'pending')
            self.assertEqual(quota.selected(policy, self.controller.directory, job['job_id'], 'brainstorm')['backend'], 'codex')

    def test_rescue_profiles_are_hidden_while_any_policy_route_is_available(self):
        import router
        self.controller.register(self.sprint([self.task('A1', footprint=['apps/a/'])]))
        job = self.controller.choose()
        state = self.controller.complete(job['job_id'], job['run_id'], {'outcome': 'quota', 'availability': {
            'provider': 'claude', 'model': 'sonnet', 'role': 'brainstorm', 'expires_at': 9999999999}})
        self.controller.choose()
        policy = router.load()
        policy['providers']['codex'] = 'codex'
        policy['jev_profiles']['codex_sol62'] = {'provider': 'codex', 'model': 'gpt-6.2-sol',
            'roles': ['brainstorm'], 'enabled': True, 'fallback': []}
        policy['quota_rescue_profiles'] = {'brainstorm': ['codex_sol62']}
        with patch('router.load', return_value=policy):
            proposal = self.controller.recommend_models(state['case']['id'])
        self.assertNotIn('codex_sol62', proposal['options'])

    def test_wait_resumes_only_failed_job_after_deadline(self):
        self.controller.register(self.sprint([self.task('A1', footprint=['apps/a/'])]))
        for _ in range(2):
            j = self.controller.choose()
            self.controller.complete(j['job_id'], j['run_id'],
                                     {'outcome': 'success', **({'plan_sha256': 'b'*64} if j['job_id'].endswith(':plan') else {})})
        j = self.controller.choose()
        self.controller.complete(j['job_id'], j['run_id'], {'outcome': 'quota', 'reason': 'quota',
            'availability': {'provider': 'claude', 'model': 'opus', 'role': 'review', 'expires_at': 200}})
        self.controller.clock = lambda: 100
        self.controller.choose()
        current = self.controller.read()
        self.controller.resolve_case(current['case']['id'], 'wait_quota', current['revision'])
        self.assertEqual(self.controller.choose()['status'], 'waiting_quota')
        self.controller.clock = lambda: 201
        resumed = self.controller.choose()
        self.assertEqual(resumed['job_id'], j['job_id'])
        self.assertNotEqual(resumed['run_id'], j['run_id'])
        state = self.controller.read()
        self.assertEqual(state['jobs']['S9-A1:brainstorm']['status'], 'done')
        self.assertEqual(state['jobs']['S9-A1:plan']['status'], 'done')

    def test_the_leader_cli_selects_a_proposed_model_and_board_reads_without_an_api_call(self):
        self.controller.register(self.sprint([self.task('A1', footprint=['apps/a/'])]))
        j = self.controller.choose()
        state = self.controller.complete(j['job_id'], j['run_id'], {'outcome': 'quota', 'availability': {
            'provider': 'claude', 'model': 'sonnet', 'role': 'brainstorm', 'expires_at': 9999999999}})
        self.controller.choose()
        self.controller.recommend_models(state['case']['id'])
        state = self.controller.read()
        trigger = self.root/'selection.json'
        trigger.write_text('{"profile":"openai_sol"}')
        cli = Path(__file__).parent/'jev-cli.py'
        args = ['--root', str(self.root), '--state-dir', str(self.controller.directory)]
        env = {k: v for k, v in os.environ.items() if not k.startswith(('WFC_', 'TYPESAFE_'))}
        chosen = subprocess.run([sys.executable, str(cli), 'case', *args, '--case-id', state['case']['id'],
            '--revision', str(state['revision']), '--directive', 'select_model', '--trigger-file', str(trigger)],
            capture_output=True, text=True, env=env, timeout=10)
        self.assertEqual(chosen.returncode, 0, chosen.stderr)
        self.assertEqual(json.loads(chosen.stdout)['jobs'][j['job_id']]['model_selection']['profile'], 'openai_sol')
        shown = subprocess.run([sys.executable, str(cli), 'board', *args], capture_output=True, text=True, env=env, timeout=10)
        self.assertEqual(shown.returncode, 0, shown.stderr)
        self.assertIn('Jev S9', shown.stdout)

    def test_r3_replacement_requires_a_catalogued_equivalent_and_preserves_the_floor(self):
        import router
        policy = router.load()
        # The equivalents apply to a never-downgrade floor; R3 is no longer one by default, so this fixture pins it.
        policy['roles']['review']['R3'] = {'default': ['claude', 'opus'], 'fallback': [], 'never_downgrade': True}
        task = self.task('A1', footprint=['apps/a/'])
        task['risk'] = 'R3'
        self.controller.register(self.sprint([task]))
        for _ in range(2):
            j = self.controller.choose()
            self.controller.complete(j['job_id'], j['run_id'], {'outcome': 'success', 'plan_sha256': 'b'*64})
        j = self.controller.choose()
        self.controller.complete(j['job_id'], j['run_id'], {'outcome': 'quota', 'availability': {
            'provider': 'claude', 'model': 'opus', 'role': 'review', 'expires_at': 9999999999}})
        self.controller.choose()
        # External model fixture: this is not a production Astra identifier.
        policy['jev_profiles']['equivalent_fixture'] = {'provider': 'openai', 'model': 'equivalent-fixture',
                                                      'enabled': True, 'roles': ['review']}
        policy['quota_equivalents']['opus'].append('equivalent_fixture')
        with patch.object(router, 'load', return_value=policy):
            state = self.controller.read()
            proposal = self.controller.recommend_models(state['case']['id'])
            self.assertIn('equivalent_fixture', proposal['options'])
            self.assertEqual(proposal['options']['openai_astra']['model'], 'gpt-6.3-astra')
            self.assertEqual(proposal['options']['openai_sol_r3']['model'], 'gpt-6.1-sol')
            self.assertNotIn('openai_sol', proposal['options'])
            current = self.controller.read()
            self.controller.resolve_case(current['case']['id'], 'select_model', current['revision'],
                                         {'profile': 'equivalent_fixture'})
            (self.controller.directory/'config.json').write_text(json.dumps(
                {'schema_version': 1, 'mode': 'active', 'scopes': ['planning_return', 'leader']}))
            env = {'WFC_JEV_STATE_DIR': str(self.controller.directory), 'WFC_JEV_JOB_ID': j['job_id']}
            from jev.engine import resolve_run
            with patch.dict(os.environ, env):
                route = resolve_run(policy, {'role': 'review', 'risk': 'R3', 'complexity': 'medium'})
            self.assertEqual((route['provider'], route['model'], route['never_downgrade'], route['fallback']),
                             ('openai', 'equivalent-fixture', True, []))
            self.assertIsNone(quota.selected(policy, self.controller.directory, j['job_id'], 'code'))

    def test_astra_receipt_needs_the_leader_exception_and_is_rechecked_against_the_current_floor(self):
        import router
        from jev.production import check_dispatch
        policy = router.load()
        directory = self.root/'receipts'
        directory.mkdir()
        receipt = {'run_id': 'r1', 'attempt': 1, 'role': 'review_pinned', 'provider': 'openai', 'backend': 'opencode',
                   'model': 'gpt-6.3-astra', 'exit_code': 0, 'failure_class': 'success', 'resolved_models': []}
        (directory/'1.json').write_text(json.dumps(receipt))
        with self.assertRaisesRegex(ValueError, 'floor'):
            check_dispatch(policy, 'review_pinned', 'R3', directory)
        recovery = {'provider': 'openai', 'model': 'gpt-6.3-astra'}
        self.assertEqual(check_dispatch(policy, 'review_pinned', 'R3', directory, recovery)['model'], 'gpt-6.3-astra')
        with self.assertRaisesRegex(ValueError, 'floor'):
            check_dispatch(policy, 'review_pinned', 'R3', directory, {'provider': 'claude', 'model': 'sonnet'})
        # A removed equivalent is not grandfathered at finish.
        policy['quota_equivalents']['opus'].remove('openai_astra')
        with self.assertRaisesRegex(ValueError, 'floor'):
            check_dispatch(policy, 'review_pinned', 'R3', directory, recovery)

    def test_quota_accounting_cannot_lower_an_escalated_code_fix_floor(self):
        import router
        state = {'manifest': {'phases': [{'id': 'p', 'complexity': 'high', 'risk': 'R3'}]}, 'jobs': {}}
        # Third code attempt (fix_round=2) hit quota; its quota attempt is excluded from the repair budget.
        job = {'phase': 'p', 'attempts': 2, 'status': 'needs_decision'}
        self.assertEqual(set(quota.candidates(router.load(), state, job, 'code')), {'claude_opus55'})

    def test_only_matching_run_availability_can_type_a_failure_and_board_shows_the_case(self):
        from jev.availability import record
        from jev.artifacts import write_json
        self.controller.register(self.sprint([self.task('A1', footprint=['apps/a/'])]))
        write_json(self.controller.directory/'config.json', {'schema_version': 1, 'mode': 'active', 'scopes': ['model']})
        j = self.controller.choose()
        env = {'WFC_JEV_JOB_ID': j['job_id'], 'WFC_JEV_JOB_RUN': j['run_id']}
        with patch.dict(os.environ, env):
            record(self.controller.directory, 'dispatch1', 1, {'provider': 'claude', 'backend': 'claude',
                'model': 'sonnet', 'role': 'brainstorm', 'failure_class': 'quota', 'blocked': True})
        self.assertIsNone(quota.failure(self.controller.directory, j['job_id'], 'foreign'))
        receipt = quota.failure(self.controller.directory, j['job_id'], j['run_id'])
        state = self.controller.complete(j['job_id'], j['run_id'], receipt)
        self.assertIn('needs_decision', quota.board(state))
        self.assertIn(state['case']['id'], quota.board(state))

    def test_preflight_exhaustion_is_also_bound_to_the_failed_job_without_repaying_a_model(self):
        import router
        from jev.engine import resolve_run
        from jev.state import Store
        self.controller.register(self.sprint([self.task('A1', footprint=['apps/a/'])]))
        j = self.controller.choose()
        (self.controller.directory/'config.json').write_text(json.dumps(
            {'schema_version': 1, 'mode': 'active', 'scopes': ['model', 'leader']}))
        now = 1800000000
        for provider, model in (('claude', 'sonnet'), ('opencode-go', 'glm-5.3'), ('openai', 'gpt-6.1-sol'), ('claude', 'opus')):
            Store(self.controller.directory).event('seed:'+model, {'kind': 'model_availability',
                'provider': provider, 'backend': 'claude' if provider == 'claude' else 'opencode',
                'model': model, 'role': 'plan', 'failure_class': 'quota',
                'observed_at': now-10, 'expires_at': now+100})
        for role, risk in (('brainstorm', 'R1'), ('review', 'R3')):
            with self.subTest(role=role), patch.dict(os.environ, {'WFC_JEV_STATE_DIR': str(self.controller.directory),
                    'WFC_JEV_JOB_ID': j['job_id'], 'WFC_JEV_JOB_RUN': j['run_id']+role}):
                result = resolve_run(router.load(), {'role': role, 'complexity': 'medium', 'risk': risk}, clock=lambda: now)
                self.assertTrue(result.get('availability', {}).get('all_unavailable'))
                receipt = quota.failure(self.controller.directory, j['job_id'], j['run_id']+role)
                self.assertIsNotNone(receipt, 'known quota must not become a generic helper exit-1 failure')
                self.assertEqual(receipt['availability']['expires_at'], now+100)

    def test_legacy_quota_case_is_recovered_only_from_its_own_native_receipts(self):
        from jev.artifacts import write_json
        from jev.state import Store
        self.controller.register(self.sprint([self.task('A1', footprint=['apps/a/'])]))
        j = self.controller.choose()
        state = self.controller.complete(j['job_id'], j['run_id'],
                                         {'outcome': 'failed', 'reason': 'registered helper failed with exit 3'})
        self.assertFalse(quota.upgrade_legacy(self.controller, state['case']['id']))
        fact = {'provider': 'claude', 'backend': 'claude', 'model': 'sonnet', 'role': 'brainstorm',
                'failure_class': 'quota', 'expires_at': 200, 'observed_at': 100}
        Store(self.controller.directory).event('model-availability:dispatch1:1', fact)
        write_json(self.controller.directory/'jobs'/j['run_id']/'model-receipts'/'1.json',
                   {**fact, 'run_id': 'dispatch1', 'attempt': 1, 'exit_code': 1})
        self.assertTrue(quota.upgrade_legacy(self.controller, state['case']['id']))
        current = self.controller.read()
        self.assertEqual(current['case']['reason'], quota.REASON)
        self.assertEqual(current['jobs'][j['job_id']]['receipt']['outcome'], 'quota')
        self.assertEqual(current['jobs'][j['job_id']]['quota_attempts'], 1)

    def test_explicit_resume_reopens_only_a_proven_quota_and_preserves_terminal_history(self):
        from jev.artifacts import write_json
        from jev.state import Store
        self.controller.register(self.sprint([self.task('A1', footprint=['apps/a/'])]))
        j = self.controller.choose()
        state = self.controller.complete(j['job_id'], j['run_id'],
                                         {'outcome': 'failed', 'reason': 'registered helper failed with exit 3'})
        self.controller.choose()
        state = self.controller.read()
        old_id = state['case']['id']
        state = self.controller.resolve_case(old_id, 'escalate', state['revision'])
        with self.assertRaisesRegex(Conflict, 'quota'):
            quota.reopen(self.controller, old_id, state['revision'])
        fact = {'provider': 'claude', 'backend': 'claude', 'model': 'sonnet', 'role': 'brainstorm',
                'failure_class': 'quota', 'expires_at': 200, 'observed_at': 100}
        Store(self.controller.directory).event('model-availability:dispatch1:1', fact)
        write_json(self.controller.directory/'jobs'/j['run_id']/'model-receipts'/'1.json',
                   {**fact, 'run_id': 'dispatch1', 'attempt': 1, 'exit_code': 1})
        before = self.controller.read()
        with self.assertRaises(Conflict):
            quota.reopen(self.controller, old_id, before['revision']-1)
        resumed = quota.reopen(self.controller, old_id, before['revision'])
        self.assertNotEqual(resumed['case']['id'], old_id)
        self.assertEqual(resumed['cases'][0]['status'], 'escalated')
        self.assertEqual(resumed['case']['evidence']['reopened_from'], old_id)
        self.assertEqual(resumed['jobs'][j['job_id']]['status'], 'needs_decision')
        self.assertEqual(resumed['jobs']['S9-A1:plan']['status'], 'pending')

    def test_successful_semantic_turn_is_not_repaid_after_a_later_turn_hits_quota(self):
        from jev.semantic import model
        self.controller.register(self.sprint([self.task('A1', footprint=['apps/a/'])]))
        j = self.controller.choose()
        owner = self
        calls = []

        class ExternalModel:
            directory = owner.controller.directory
            controller = owner.controller
            head = 'a'*40

            def git(self, *args):
                return self.head

            def call(self, argv, env, log):
                calls.append(argv)
                Path(argv[argv.index('--log')+1]).write_text(json.dumps(
                    {'type': 'result', 'result': '{"analysis":"preserved"}'}))

        ex = ExternalModel()
        env = {'WFC_JEV_JOB_ID': j['job_id'], 'WFC_JEV_JOB_RUN': j['run_id']}
        for i in range(2):
            run = self.root/str(i)
            run.mkdir()
            self.assertEqual(model(ex, 'brainstorm', 'same request', run, env), {'analysis': 'preserved'})
        self.assertEqual(len(calls), 1, 'a successful earlier turn must survive the failed job retry')
        ex.head = 'b'*40
        run = self.root/'changed-source'
        run.mkdir()
        model(ex, 'brainstorm', 'same request', run, env)
        self.assertEqual(len(calls), 2, 'changed source must invalidate the old semantic checkpoint')


class DispatcherQuotaSeam(unittest.TestCase):
    def test_real_dispatcher_returns_typed_quota_to_the_exact_workflow_not_the_assessment_store(self):
        from jev_prodfix import World
        from jev.executor import Executor
        from jev.artifacts import write_json
        with tempfile.TemporaryDirectory() as tmp:
            w = World(tmp)
            j = w.controller.choose()
            fake_claude = w.bin/'quota-model'
            fake_claude.write_text('#!/usr/bin/env python3\nimport json\n'
                'print(json.dumps({"type":"result","is_error":True,"api_error_status":429,'
                '"result":"Claude AI usage limit reached"}))\nraise SystemExit(1)\n')
            fake_claude.chmod(0o755)
            forbidden = w.bin/'fallback'
            forbidden.write_text('#!/usr/bin/env python3\nimport pathlib\n'
                                 'pathlib.Path(".cook2/forbidden-fallback").touch()\nraise SystemExit(1)\n')
            forbidden.chmod(0o755)
            assessment = w.directory/'task-assessments'/w.target
            write_json(assessment/'config.json', {'schema_version': 1, 'mode': 'active', 'scopes': ['model']})
            prompt = w.directory/'test-prompt'
            prompt.write_text('Return a plan.')
            run = w.directory/'jobs'/j['run_id']
            run.mkdir(parents=True)
            env = {**w.env, 'WFC_CLAUDE_BIN': str(fake_claude), 'WFC_OPENCODE_SH': str(forbidden),
                   'WFC_JEV_STATE_DIR': str(w.directory), 'WFC_JEV_WORKFLOW_STATE_DIR': str(w.directory),
                   'WFC_JEV_JOB_ID': j['job_id'], 'WFC_JEV_JOB_RUN': j['run_id']}
            with self.assertRaises(quota.QuotaExhausted) as caught:
                Executor(w.root, w.directory).call(['bash', 'scripts/wfcoc/dispatch.sh', 'plan',
                    '--complexity', 'high', '--jev-state', str(assessment), '--prompt-file', str(prompt),
                    '--log', str(run/'semantic.log'), '--receipts', str(run/'model-receipts')], env, run/'dispatch.log')
            self.assertEqual(caught.exception.receipt['outcome'], 'quota')
            self.assertEqual(caught.exception.receipt['availability']['job_id'], j['job_id'])
            self.assertFalse((w.root/'.cook2/forbidden-fallback').exists(), 'leader selection must precede any fallback')


if __name__ == '__main__':
    unittest.main()
