"""A native question result, bound to this leader turn, resumes only the exhausted job."""
import unittest
from unittest.mock import patch
import test_jev_sprint as fixtures
from jev.artifacts import write_json
from jev import quota_ui


class QuotaUI(unittest.TestCase):
    task = fixtures.SprintController.task
    sprint = fixtures.SprintController.sprint

    def setUp(self):
        fixtures.SprintController.setUp(self)
        self.controller.register(self.sprint([self.task('A1', footprint=['apps/a/'])]))
        self.job = self.controller.choose()
        self.controller.complete(self.job['job_id'], self.job['run_id'], {'outcome': 'quota', 'availability': {
            'provider': 'claude', 'model': 'sonnet', 'role': 'brainstorm', 'expires_at': 9999999999}})
        self.controller.choose()
        write_json(self.controller.directory.parent/'runner'/'leader-native.json', {
            'target': 'S9', 'session': {'sid': 'ses_leader123456', 'compat': {
                'provider': 'opencode-go', 'model': 'deepseek-v4.1-flash'}}})
        self.posts = []
        self.messages = []

    def api(self, method, path, body=None):
        if method == 'PATCH':
            return None
        if path == '/question':
            return getattr(self, 'pending_questions', [])
        if method == 'POST':
            self.posts.append((path, body))
            return None
        if path == '/session/status': return {}
        if path == '/experimental/tool/ids': return ['bash', 'question']
        if path.startswith('/session/') and '/message' not in path:
            return {'id': 'ses_leader123456', 'directory': str(self.root)}
        if '/message?' in path:
            result = []
            for message in self.messages:
                if message['info'].get('role') == 'assistant':
                    message = {**message, 'parts': [{'type': 'tool', 'tool': 'question', 'state': {
                        'status': 'completed', 'input': self.form, 'metadata': {'answers': self.answer}}}]}
                result.append(message)
            return result
        raise AssertionError(path)

    def start(self):
        result = quota_ui.step(self.controller, self.api)
        self.assertEqual(result['status'], 'quota_model_choice')
        self.assertEqual(len(self.posts), 1)
        path, body = self.posts[0]
        self.assertIn('ses_leader123456', path)
        self.assertEqual(body['agent'], 'plan')
        self.assertNotIn('tools', body, 'legacy tools overrides change permissions of the retained leader')
        self.form = self.controller.read()['case']['native_model_question']['form']
        self.message_id = body['messageID']

    def test_existing_leader_form_answer_resumes_exact_job_once(self):
        self.start()
        quota_ui.step(self.controller, self.api)
        self.assertEqual(len(self.posts), 1, 'a pending form must not create another leader turn')
        self.messages = [{'info': {'id': 'msg_response', 'parentID': self.message_id, 'role': 'assistant'}}]
        self.answer = [['openai_sol']]
        result = quota_ui.step(self.controller, self.api)
        self.assertEqual(result['status'], 'quota_model_selected')
        state = self.controller.read()
        self.assertIsNone(state['case'])
        self.assertEqual(state['jobs'][self.job['job_id']]['model_selection']['profile'], 'openai_sol')
        self.assertEqual(len(self.posts), 1)

    def test_runner_keeps_quota_case_owned_and_invokes_native_form(self):
        from types import SimpleNamespace
        from jev.callbacks import Runner
        write_json(self.controller.directory/'config.json', {
            'schema_version': 1, 'mode': 'active', 'scopes': ['planning_return', 'leader']})
        (self.controller.directory.parent/'flow').write_text('wfcoc')
        runner = Runner(self.root, 'S9', runtime=SimpleNamespace(controller=self.controller))
        native_step = quota_ui.step
        with patch('jev.quota_ui.step', side_effect=lambda controller: native_step(controller, self.api)):
            self.assertEqual(runner.step(probe=True)['ownership'], 'controller')
            self.assertEqual(len(self.posts), 0, 'a probe must never submit a paid leader turn')
            self.assertEqual(runner.step()['status'], 'quota_model_choice')
            self.assertEqual(len(self.posts), 1)

    def test_quota_created_during_tick_is_handled_before_task_coordinator(self):
        from types import SimpleNamespace
        from jev.callbacks import Runner
        write_json(self.controller.directory/'config.json', {
            'schema_version': 1, 'mode': 'active', 'scopes': ['planning_return', 'leader', 'phase']})
        (self.controller.directory.parent/'flow').write_text('wfcoc')
        (self.controller.directory/'state.json').unlink()
        self.controller.register(self.sprint([self.task('B1', footprint=['apps/b/'])]))
        def tick(_):
            job = self.controller.choose()
            self.controller.complete(job['job_id'], job['run_id'], {'outcome': 'quota', 'availability': {
                'provider': 'claude', 'model': 'sonnet', 'role': 'brainstorm', 'expires_at': 9999999999}})
            return {'status': 'needs_task_decision'}
        runner = Runner(self.root, 'S9', runtime=SimpleNamespace(controller=self.controller, tick=tick))
        native_step = quota_ui.step
        with patch('jev.quota_ui.step', side_effect=lambda controller: native_step(controller, self.api)):
            with patch('jev.coordinator.wake', side_effect=AssertionError('task coordinator must not wake')):
                self.assertEqual(runner.step()['status'], 'quota_model_choice')
        self.assertEqual(len(self.posts), 1)

    def test_unrelated_parent_does_not_get_a_model_question(self):
        with self.controller.store._lock():
            state = self.controller.store._read()
            state['parent_origin'] = {'parent_directory': str(self.root/'.cook2/S10/jev'), 'parent_target': 'S10'}
            self.controller.store._write(state)
        with self.assertRaisesRegex(ValueError, 'not the task sprint'):
            quota_ui.step(self.controller, self.api)
        self.assertEqual(self.posts, [])

    def test_rescue_profiles_cannot_be_selected_by_normal_jev_routing(self):
        import router
        from jev.routing import eligible, ordinary_routes
        policy = router.load()
        self.assertNotIn('codex_sol62', eligible(policy, 'code', 'medium'))
        self.assertNotIn(('codex', 'gpt-6.2-sol'), ordinary_routes(policy))

    def test_leader_can_use_go_reserve_when_workers_are_blocked(self):
        from jev.state import Store
        now = self.controller.clock()
        Store(self.controller.directory).event('shared-go-reserve', {'kind': 'model_availability',
            'failure_class': 'quota', 'provider': 'opencode-go', 'model': 'deepseek-v4.1-flash',
            'reason': 'leader_reserve', 'observed_at': now, 'expires_at': now + 60})
        self.start()
        self.assertEqual(self.posts[0][1]['model']['providerID'], 'opencode-go')
        self.assertNotIn('go_glm53', {option['label'] for option in self.form['questions'][0]['options']})

    def test_form_can_reopen_when_an_option_runs_out_after_admission(self):
        from jev.state import Store
        self.start()
        now = self.controller.clock()
        Store(self.controller.directory).event('option-quota', {'kind': 'model_availability',
            'failure_class': 'quota', 'provider': 'openai', 'model': 'gpt-6.1-sol',
            'observed_at': now, 'expires_at': now + 3600})
        self.messages = [{'info': {'id': 'msg_response', 'parentID': self.message_id, 'role': 'assistant'}}]
        self.answer = [['openai_sol']]
        self.assertEqual(quota_ui.step(self.controller, self.api)['status'], 'quota_model_refresh')
        self.assertEqual(quota_ui.step(self.controller, self.api)['status'], 'quota_model_choice')
        self.assertEqual(len(self.posts), 2)
        self.assertNotEqual(self.message_id, self.posts[-1][1]['messageID'])

    def test_chat_text_is_never_a_model_selection(self):
        self.start()
        self.messages = [{'info': {'id': 'msg_chat', 'parentID': self.message_id, 'role': 'user'},
                          'parts': [{'type': 'text', 'text': 'openai_sol'}]}]
        self.assertEqual(quota_ui.step(self.controller, self.api)['status'], 'quota_model_choice')
        self.assertIsNotNone(self.controller.read()['case'])

    def test_wait_is_a_native_option_and_preserves_the_failed_job(self):
        self.start()
        self.assertIn('WAIT', {o['label'] for o in self.form['questions'][0]['options']})
        self.messages = [{'info': {'id': 'msg_response', 'parentID': self.message_id, 'role': 'assistant'}}]
        self.answer = [['WAIT']]
        result = quota_ui.step(self.controller, self.api)
        self.assertEqual(result['status'], 'quota_model_selected')
        self.assertEqual(self.controller.read()['jobs'][self.job['job_id']]['status'], 'waiting_quota')

    def test_rejected_admission_can_retry_after_backoff(self):
        from urllib.error import HTTPError
        self.api('PATCH', '/session/ses_leader123456')
        def rejected(method, path, body=None):
            if path.endswith('/prompt_async'):
                raise HTTPError('http://localhost', 409, 'busy', {}, None)
            return self.api(method, path, body)
        with self.assertRaises(HTTPError):
            quota_ui.step(self.controller, rejected)
        record = self.controller.read()['case']['native_model_question']
        self.assertTrue(record['refresh'])
        with patch('jev.quota_ui.time.time', return_value=record['retry_at'] + 1):
            self.assertEqual(quota_ui.step(self.controller, self.api)['status'], 'quota_model_choice')

    def test_resolved_case_releases_native_question_and_permissions(self):
        self.start()
        self.messages = [{'info': {'id': 'msg_response', 'parentID': self.message_id, 'role': 'assistant'}}]
        self.answer = [['WAIT']]
        self.pending_questions = [
            {'id': 'que_ours', 'sessionID': 'ses_leader123456', 'tool': {'messageID': 'msg_response'}},
            {'id': 'que_owner', 'sessionID': 'ses_leader123456', 'tool': {'messageID': 'msg_other'}}]
        state = self.controller.read()
        self.controller.resolve_case(state['case']['id'], 'wait_quota', state['revision'])
        self.assertIsNone(quota_ui.step(self.controller, self.api))
        self.assertFalse((self.controller.directory.parent/'runner/native-question.json').exists())
        rejected = [path for path, _ in self.posts if path.endswith('/reject')]
        self.assertEqual(rejected, ['/question/que_ours/reject'])

    def test_multiple_or_unknown_answers_preserve_case(self):
        self.start()
        self.messages = [{'info': {'id': 'msg_response', 'parentID': self.message_id, 'role': 'assistant'}}]
        for answer in [[['openai_sol', 'go_glm53']], [['invented']], [[]]]:
            self.answer = answer
            with self.assertRaises(ValueError): quota_ui.step(self.controller, self.api)
            self.assertIsNotNone(self.controller.read()['case'])

    def test_changed_form_cannot_authorize_selection(self):
        self.start()
        self.messages = [{'info': {'id': 'msg_response', 'parentID': self.message_id, 'role': 'assistant'}}]
        self.answer = [['openai_sol']]
        self.form = {'questions': []}
        with self.assertRaises(ValueError): quota_ui.step(self.controller, self.api)
        self.assertIsNotNone(self.controller.read()['case'])

    def leader_ended_without_question(self, method, path, body=None):
        if '/message?' in path:
            return [{'info': {'id': 'msg_response', 'parentID': self.message_id, 'role': 'assistant',
                              'time': {'completed': 1}}, 'parts': []}]
        return QuotaUI.api(self, method, path, body)

    def test_unanswerable_form_auto_rescues_in_policy_order(self):
        """A non-interactive leader cannot show the form: the fixed policy order picks the first available profile."""
        self.start()
        self.api = self.leader_ended_without_question
        result = quota_ui.step(self.controller, self.api)
        self.assertEqual(result['status'], 'quota_auto_rescued')
        self.assertIn(result['profile'], ('claude_sonnet55', 'openai_luna', 'openai_sol', 'go_glm53'))
        self.assertEqual(self.controller.read()['jobs'][self.job['job_id']].get('model_selection', {}).get('profile'),
                         result['profile'])

    def test_auto_rescue_off_keeps_the_case_for_the_owner(self):
        self.start()
        self.api = self.leader_ended_without_question
        import router
        policy = router.load()
        policy['quota_auto_rescue'] = {'enabled': False}
        with patch('jev.quota._dispatch_policy', return_value=policy), self.assertRaises(ValueError):
            quota_ui.step(self.controller, self.api)
        self.assertIsNotNone(self.controller.read()['case'])
