"""Pre-spawn amendment of one commissioned task inside a sprint controller (issue #1931, part A)."""
import copy
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from jev import amend  # noqa: E402
from jev.context import digest, reference  # noqa: E402
from jev.controller import Controller  # noqa: E402
from jev.state import Conflict  # noqa: E402

PLAN = 'b' * 64
NEW_PLAN = 'c' * 64
OLD_BRIEF = '## S9-02: old contract\nforbids a RED checkpoint\n'
NEW_BRIEF = '## S9-02: amended contract\ntest-only, RED in Docker, then implement\n'


class First:
    def choose(self, state, options, instructions):
        return {'source': 'test', 'choice': next(iter(options)), 'usage': None}


class Amendment(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        self.directory = self.root / '.cook2/S9/jev'
        self.controller = Controller(self.root, self.directory, client=First())
        self.controller.register(self.sprint())

    def task(self, suffix, body, depends=(), footprint=None):
        path = Path('.cook2/S9/jev/briefs/S9-%s.md' % suffix)
        (self.root / path).parent.mkdir(parents=True, exist_ok=True)
        (self.root / path).write_text(body)
        return {'id': 'S9-' + suffix, 'depends': ['S9-' + d for d in depends],
                'brief': {'path': str(path), 'sha256': digest(body.encode())},
                'complexity': 'high', 'risk': 'R3', 'footprint': footprint or ['apps/' + suffix.lower() + '/']}

    def sprint(self):
        return {'schema_version': 1, 'kind': 'sprint', 'target': 'S9', 'plan_revision': 1,
                'execution_authorized': False, 'semantic_approval': 'leader commission', 'max_lanes': 3,
                'requirements_hash': 'd' * 64,
                'tasks': [self.task('01', '## S9-01: other\n'), self.task('02', OLD_BRIEF),
                          self.task('03', '## S9-03: after\n', depends=('02',))]}

    def run_job(self, receipt_for=None, only=None):
        """Complete jobs with fake receipts until the barrier/blocked state; returns the last choose()."""
        receipts = {'brainstorm': {}, 'plan': {'plan_sha256': PLAN},
                    'plan_check': {'verdict': 'approve', 'plan_sha256': PLAN}}
        receipts.update(receipt_for or {})
        while True:
            choice = self.controller.choose()
            if choice['status'] != 'launch':
                return choice
            state = self.controller.read()
            kind = state['jobs'][choice['job_id']]['kind']
            self.controller.complete(choice['job_id'], choice['run_id'], {'outcome': 'success', **receipts[kind]})

    def authorized(self):
        barrier = self.run_job()
        self.assertEqual(barrier['status'], 'planning_barrier')
        self.controller.authorize(barrier['authorization_hash'])
        return barrier['authorization_hash']

    def request(self, **over):
        state = self.controller.read()
        task = next(t for t in state['manifest']['tasks'] if t['id'] == 'S9-02')
        base = {'schema_version': 1, 'task': 'S9-02', 'base_state_revision': state['revision'],
                'base_manifest_hash': state['manifest_hash'], 'base_plan_revision': state['manifest']['plan_revision'],
                'base_brief_sha256': task['brief']['sha256'], 'reason': 'brief forbade the RED checkpoint',
                'owner_decision': 'owner 15/12/2026 https://github.com/ducnm-kimei/spamkt/issues/1931',
                'brief': NEW_BRIEF}
        base.update(over)
        return base

    def unchanged(self, before):
        self.assertEqual(self.controller.read(), before)

    # --- stale / unsafe states are refused and leave the state byte-identical ---------------------------

    def test_stale_state_revision_manifest_plan_or_brief_hash_is_refused(self):
        self.run_job()
        before = self.controller.read()
        for key, value in (('base_state_revision', before['revision'] - 1), ('base_manifest_hash', 'e' * 64),
                           ('base_plan_revision', 7), ('base_brief_sha256', 'f' * 64)):
            with self.assertRaisesRegex(Conflict, 'stale'):
                amend.amend_task(self.controller, self.request(**{key: value}))
        self.unchanged(before)

    def test_unknown_task_noop_empty_and_malformed_requests_are_refused(self):
        before = self.controller.read()
        for over in ({'task': 'S9-09'}, {'brief': OLD_BRIEF}, {'brief': '  \n'}, {'reason': ''}, {'owner_decision': ''},
                     {'brief': 'x' * (128 * 1024 + 1)}, {'schema_version': 2}):
            with self.assertRaises((Conflict, ValueError)):
                amend.amend_task(self.controller, self.request(**over))
        extra = self.request()
        extra['command'] = 'rm -rf /'
        with self.assertRaises(ValueError):
            amend.amend_task(self.controller, extra)
        self.unchanged(before)

    def test_task_controller_and_unregistered_workflows_cannot_be_amended(self):
        other = Controller(self.root, self.root / '.cook2/S9-02/jev')
        with self.assertRaises(Conflict):
            amend.amend_task(other, self.request())

    def test_an_active_job_blocks_the_amendment(self):
        choice = self.controller.choose()
        self.assertEqual(choice['status'], 'launch')
        before = self.controller.read()
        with self.assertRaisesRegex(Conflict, 'active job'):
            amend.amend_task(self.controller, self.request())
        self.unchanged(before)

    def test_a_spawned_task_cannot_be_amended(self):
        self.authorized()
        choice = self.controller.choose()   # first spawn is S9-01 (free footprint); S9-02 is next
        self.assertEqual(choice['job_id'], 'S9-01:spawn')
        self.controller.complete(choice['job_id'], choice['run_id'], {'outcome': 'success'})
        choice = self.controller.choose()
        self.assertEqual(choice['job_id'], 'S9-02:spawn')
        before = self.controller.read()
        with self.assertRaisesRegex(Conflict, 'active job'):
            amend.amend_task(self.controller, self.request())
        self.controller.complete(choice['job_id'], choice['run_id'], {'outcome': 'success'})
        before = self.controller.read()
        with self.assertRaisesRegex(Conflict, 'spawn'):
            amend.amend_task(self.controller, self.request())
        self.unchanged(before)

    def test_amending_a_spawned_neighbour_leaves_it_untouched_but_blocks_further_spawns_until_reauthorized(self):
        self.authorized()
        choice = self.controller.choose()
        self.controller.complete(choice['job_id'], choice['run_id'], {'outcome': 'success'})   # S9-01 spawned
        amend.amend_task(self.controller, self.request())
        state = self.controller.read()
        self.assertEqual(state['jobs']['S9-01:spawn']['status'], 'done')
        self.assertIsNone(state['authorization'])
        self.assertFalse(state['manifest']['execution_authorized'])
        again = self.controller.choose()
        self.assertEqual(again['job_id'], 'S9-02:brainstorm')                       # replanning first, never a spawn
        self.controller.complete(again['job_id'], again['run_id'], {'outcome': 'success'})
        self.assertEqual(self.run_job()['status'], 'planning_barrier')             # and nothing spawns unauthorized

    # --- effects -----------------------------------------------------------------------------------------

    def test_amendment_binds_new_content_addressed_brief_and_keeps_history_immutable(self):
        self.run_job()
        old_path = self.root / '.cook2/S9/jev/briefs/S9-02.md'
        old_bytes = old_path.read_bytes()
        view = amend.amend_task(self.controller, self.request())
        task = next(t for t in view['manifest']['tasks'] if t['id'] == 'S9-02')
        self.assertEqual(task['brief']['sha256'], digest(NEW_BRIEF.encode()))
        self.assertIn(task['brief']['sha256'], task['brief']['path'])
        self.assertEqual(reference(self.root, task['brief']).read_text(), NEW_BRIEF)
        self.assertEqual(old_path.read_bytes(), old_bytes)   # never overwritten
        record = view['amendments'][-1]
        self.assertEqual(record['task'], 'S9-02')
        self.assertEqual(record['old_brief']['sha256'], digest(old_bytes))
        self.assertEqual(record['new_brief']['sha256'], digest(NEW_BRIEF.encode()))
        self.assertEqual(record['to_plan_revision'], view['manifest']['plan_revision'])
        self.assertEqual(record['to_plan_revision'], record['from_plan_revision'] + 1)
        self.assertIn('1931', record['owner_decision'])
        self.assertEqual(record['id'], __import__('jev.routing', fromlist=['policy_hash']).policy_hash(
            {k: v for k, v in record.items() if k != 'id'}))

    def test_only_the_amended_tasks_proofs_are_invalidated_and_history_keeps_them(self):
        self.run_job()
        before = self.controller.read()
        view = amend.amend_task(self.controller, self.request())
        for suffix in ('brainstorm', 'plan', 'plan_check'):
            job = view['jobs']['S9-02:' + suffix]
            self.assertEqual(job['status'], 'pending')
            for key in ('receipt', 'run_id', 'decision'):
                self.assertNotIn(key, job)
        for name, job in before['jobs'].items():
            if not name.startswith('S9-02:') or name.split(':')[1] in ('spawn', 'task_done'):
                self.assertEqual(view['jobs'][name], job, name)   # unrelated + execution jobs byte-identical
        archived = view['amendments'][-1]['invalidated']
        self.assertEqual(archived['S9-02:plan']['receipt']['plan_sha256'], PLAN)
        self.assertEqual(set(archived), {'S9-02:brainstorm', 'S9-02:plan', 'S9-02:plan_check'})
        self.assertEqual(view['receipts'], before['receipts'])   # per-run receipts stay append-only
        other = next(t for t in view['manifest']['tasks'] if t['id'] == 'S9-01')
        self.assertEqual(other, next(t for t in before['manifest']['tasks'] if t['id'] == 'S9-01'))

    def fail_and_retry(self):
        job = self.controller.choose()
        self.assertEqual(job['status'], 'launch', job)
        self.controller.complete(job['job_id'], job['run_id'], {'outcome': 'failed', 'reason': 'boom'})
        case = self.controller.choose()['case']
        state = self.controller.read()
        return job['job_id'], lambda: self.controller.resolve_case(case['id'], 'retry', state['revision'])

    def test_attempt_and_repair_counters_are_preserved_and_the_new_revision_is_still_bounded(self):
        self.run_job()
        state_file = self.directory / 'state.json'
        state = json.loads(state_file.read_text())
        state['repair_count'] = 2
        for suffix in ('brainstorm', 'plan', 'plan_check'):
            state['jobs']['S9-02:' + suffix]['attempts'] = 3
        state['jobs']['S9-02:plan']['quota_attempts'] = 1
        state_file.write_text(json.dumps(state))
        view = amend.amend_task(self.controller, self.request())
        self.assertEqual(view['repair_count'], 2)
        for suffix in ('brainstorm', 'plan', 'plan_check'):
            self.assertEqual(view['jobs']['S9-02:' + suffix]['attempts'], 3)
            self.assertEqual(view['jobs']['S9-02:' + suffix]['attempt_base'], 3)
        self.assertEqual(view['jobs']['S9-02:plan']['quota_attempts'], 1)
        # three exhausted attempts must not strand the new revision, yet nothing was reset: a window of 3 more
        for window in (1, 2):
            job_id, retry = self.fail_and_retry()
            self.assertEqual(job_id, 'S9-02:brainstorm')
            self.assertEqual(self.controller.read()['jobs'][job_id]['attempts'], 3 + window)
            retry()
        job_id, retry = self.fail_and_retry()
        self.assertEqual(self.controller.read()['jobs'][job_id]['attempts'], 6)
        with self.assertRaisesRegex(Conflict, 'budget'):
            retry()

    def test_an_exhausted_window_opens_the_budget_case_instead_of_launching(self):
        self.run_job()
        amend.amend_task(self.controller, self.request())
        state_file = self.directory / 'state.json'
        state = json.loads(state_file.read_text())
        state['jobs']['S9-02:brainstorm']['attempts'] = state['jobs']['S9-02:brainstorm']['attempt_base'] + 3
        state_file.write_text(json.dumps(state))
        result = self.controller.choose()
        self.assertNotEqual(result['status'], 'launch')
        self.assertEqual(self.controller.read()['jobs']['S9-02:brainstorm']['status'], 'needs_decision')

    def test_amendments_per_task_are_capped_and_repair_count_is_not_used_as_their_budget(self):
        self.run_job()
        for index in range(amend.MAX_AMENDMENTS):
            amend.amend_task(self.controller, self.request(brief=NEW_BRIEF + 'rev %d\n' % index))
            self.run_job()
        before = self.controller.read()
        with self.assertRaisesRegex(Conflict, 'budget'):
            amend.amend_task(self.controller, self.request(brief=NEW_BRIEF + 'one too many\n'))
        self.unchanged(before)
        self.assertEqual(before.get('repair_count', 0), 0)

    def test_old_authorization_cannot_be_used_and_a_fresh_plan_check_is_required(self):
        old = self.authorized()
        self.assertTrue(self.controller.read()['manifest']['execution_authorized'])
        view = amend.amend_task(self.controller, self.request())
        self.assertIsNone(view['authorization'])
        self.assertFalse(view['manifest']['execution_authorized'])
        with self.assertRaisesRegex(Conflict, 'plan check'):
            self.controller.authorize(old)
        again = self.controller.choose()
        self.assertEqual(again['job_id'], 'S9-02:brainstorm')   # re-brainstorm, not a spawn
        self.controller.complete(again['job_id'], again['run_id'], {'outcome': 'success'})
        barrier = self.run_job({'plan': {'plan_sha256': NEW_PLAN}, 'plan_check': {'verdict': 'approve', 'plan_sha256': NEW_PLAN}})
        self.assertEqual(barrier['status'], 'planning_barrier')
        self.assertNotEqual(barrier['authorization_hash'], old)
        with self.assertRaisesRegex(Conflict, 'stale'):
            self.controller.authorize(old)
        self.controller.authorize(barrier['authorization_hash'])
        self.assertEqual(self.controller.choose()['job_id'], 'S9-01:spawn')

    def test_a_plan_check_of_the_old_plan_cannot_approve_the_amended_revision(self):
        self.run_job()
        amend.amend_task(self.controller, self.request())
        state = self.controller.read()
        self.assertEqual(state['jobs']['S9-02:plan_check']['depends'], ['S9-02:plan'])
        self.assertNotIn('receipt', state['jobs']['S9-02:plan'])

    def test_open_cases_of_the_amended_task_are_superseded_but_other_cases_stay(self):
        runs = [self.controller.choose() for _ in range(3)]
        self.assertEqual([r['job_id'] for r in runs], ['S9-01:brainstorm', 'S9-02:brainstorm', 'S9-03:brainstorm'])
        self.controller.complete(runs[0]['job_id'], runs[0]['run_id'], {'outcome': 'failed', 'reason': 'other task'})
        self.controller.complete(runs[1]['job_id'], runs[1]['run_id'], {'outcome': 'failed', 'reason': 'amended task'})
        self.controller.complete(runs[2]['job_id'], runs[2]['run_id'], {'outcome': 'success'})
        cases = {c['job_id']: c for c in self.controller.read()['cases']}
        self.assertEqual(set(cases), {'S9-01:brainstorm', 'S9-02:brainstorm'})
        view = amend.amend_task(self.controller, self.request())
        status = {c['job_id']: c['status'] for c in view['cases']}
        self.assertEqual(status, {'S9-01:brainstorm': 'open', 'S9-02:brainstorm': 'superseded'})
        self.assertEqual(view['jobs']['S9-01:brainstorm']['status'], 'needs_decision')
        self.assertEqual(view['jobs']['S9-03:brainstorm']['status'], 'done')

    def test_an_escalated_case_of_the_amended_task_is_cleared(self):
        runs = [self.controller.choose() for _ in range(3)]
        for run in runs:
            ok = run['job_id'] != 'S9-02:brainstorm'
            self.controller.complete(run['job_id'], run['run_id'],
                                     {'outcome': 'success'} if ok else {'outcome': 'failed', 'reason': 'x'})
        case = self.controller.choose()['case']
        self.controller.resolve_case(case['id'], 'escalate', self.controller.read()['revision'])
        self.assertTrue(self.controller.read()['escalated'])
        view = amend.amend_task(self.controller, self.request())
        self.assertFalse(view['escalated'])
        self.assertEqual(view['jobs']['S9-02:brainstorm']['status'], 'pending')

    def test_authorization_hash_binds_the_amended_manifest(self):
        self.run_job()
        before = self.controller.read()['manifest_hash']
        view = amend.amend_task(self.controller, self.request())
        self.assertNotEqual(view['manifest_hash'], before)
        self.assertEqual(view['registration_hash'], before)   # the commissioning identity is immutable

    def test_crash_between_content_and_state_is_retried_without_conflict_or_partial_state(self):
        self.run_job()
        before = self.controller.read()
        request = self.request()
        with patch.object(self.controller.store, '_write', side_effect=OSError('crash')):
            with self.assertRaises(OSError):
                amend.amend_task(self.controller, request)
        self.unchanged(before)
        view = amend.amend_task(self.controller, request)   # same request still valid: content-addressed retry
        self.assertEqual(len(view['amendments']), 1)

    def test_existing_content_with_a_different_body_is_a_conflict_not_an_overwrite(self):
        self.run_job()
        target = self.directory / 'amendments' / 'S9-02' / (digest(NEW_BRIEF.encode()) + '.md')
        target.parent.mkdir(parents=True)
        target.write_text('tampered')
        before = self.controller.read()
        with self.assertRaises((Conflict, ValueError)):
            amend.amend_task(self.controller, self.request())
        self.unchanged(before)
        self.assertEqual(target.read_text(), 'tampered')

    def test_symlinked_amendment_directory_is_refused(self):
        self.run_job()
        outside = Path(tempfile.mkdtemp())
        self.addCleanup(lambda: __import__('shutil').rmtree(outside, ignore_errors=True))
        (self.directory / 'amendments').symlink_to(outside)
        with self.assertRaises((Conflict, ValueError)):
            amend.amend_task(self.controller, self.request())
        self.assertEqual(list(outside.iterdir()), [])

    def test_red_checkpoint_flag_is_part_of_the_amended_commission(self):
        self.run_job()
        view = amend.amend_task(self.controller, self.request(red_checkpoint=True))
        task = next(t for t in view['manifest']['tasks'] if t['id'] == 'S9-02')
        self.assertIs(task['red_checkpoint'], True)
        self.assertNotIn('red_checkpoint', next(t for t in view['manifest']['tasks'] if t['id'] == 'S9-01'))

    def test_the_second_amendment_chains_from_the_first(self):
        self.run_job()
        first = amend.amend_task(self.controller, self.request())
        self.run_job()
        second = amend.amend_task(self.controller, self.request(brief=NEW_BRIEF + 'second\n'))
        self.assertEqual(len(second['amendments']), 2)
        self.assertEqual(second['amendments'][0], first['amendments'][0])
        self.assertEqual(second['amendments'][1]['previous'], first['amendments'][0]['id'])
        self.assertEqual(second['amendments'][1]['old_brief'], first['amendments'][0]['new_brief'])


class Cli(unittest.TestCase):
    """jev-commission.py amend: the official leader command; partial commissions keep the sprint-gate hold."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / 'docs/plan/tasks').mkdir(parents=True)
        (self.root / 'docs/plan/tasks/S9.md').write_text(
            '| ID | Task | Phụ thuộc | Rủi ro | Độ phức tạp | Trạng thái |\n'
            '| S9-01 | one | - | - | R2 | thấp | todo |\n'
            '| S9-02 | two | - | - | R3 | cao | todo |\n'
            '| S9-03 | three | - | - | R1 | thấp | todo |\n\n'
            '## S9-01: one\nbody one\n\n## S9-02: two\n' + OLD_BRIEF + '\n## S9-03: three\nbody three\n')
        self.sprint = self.root / '.cook2/S9/jev'

    def cli(self, *args):
        return subprocess.run([sys.executable, str(HERE / 'jev-commission.py'), *args, '--root', str(self.root),
                               '--target', 'S9'], capture_output=True, text=True)

    def test_partial_commission_amend_keeps_the_hold_and_the_unrelated_task(self):
        done = self.cli('commission', '--tasks', 'S9-02', '--footprint', 'S9-02=apps/b/')
        self.assertEqual(done.returncode, 0, done.stderr)
        hold = self.sprint / 'hold-sprint-gate'
        self.assertTrue(hold.exists())
        held = hold.read_text()
        view = Controller(self.root, self.sprint).read()
        brief = self.root / 'new-brief.md'
        brief.write_text(NEW_BRIEF)
        result = self.cli('amend', '--task', 'S9-02', '--brief-file', str(brief),
                          '--expect-revision', str(view['revision']), '--expect-manifest-hash', view['manifest_hash'],
                          '--expect-plan-revision', '1', '--expect-brief-sha',
                          view['manifest']['tasks'][0]['brief']['sha256'],
                          '--reason', 'brief forbade the RED checkpoint',
                          '--owner-decision', 'owner 15/12/2026 https://github.com/ducnm-kimei/spamkt/issues/1931',
                          '--red-checkpoint')
        self.assertEqual(result.returncode, 0, result.stderr)
        report = json.loads(result.stdout)
        self.assertEqual(report['task'], 'S9-02')
        self.assertEqual(report['plan_revision'], 2)
        self.assertEqual(hold.read_text(), held)
        after = Controller(self.root, self.sprint).read()
        self.assertEqual([t['id'] for t in after['manifest']['tasks']], ['S9-02'])
        self.assertEqual(after['jobs']['S9-02:brainstorm']['status'], 'pending')
        self.assertIs(after['manifest']['tasks'][0]['red_checkpoint'], True)

    def test_commission_can_opt_a_task_in_to_the_red_checkpoint_and_rejects_unknown_names(self):
        bad = self.cli('commission', '--tasks', 'S9-02', '--footprint', 'S9-02=apps/b/', '--red-tasks', 'S9-01')
        self.assertEqual(bad.returncode, 2)
        self.assertFalse((self.sprint / 'state.json').exists())
        done = self.cli('commission', '--tasks', 'S9-01,S9-02', '--footprint', 'S9-01=apps/a/',
                        '--footprint', 'S9-02=apps/b/', '--red-tasks', 'S9-02')
        self.assertEqual(done.returncode, 0, done.stderr)
        tasks = {t['id']: t for t in Controller(self.root, self.sprint).read()['manifest']['tasks']}
        self.assertIs(tasks['S9-02']['red_checkpoint'], True)
        self.assertNotIn('red_checkpoint', tasks['S9-01'])

    def test_stale_expectation_exits_nonzero_and_leaves_state_alone(self):
        self.assertEqual(self.cli('commission', '--tasks', 'S9-02', '--footprint', 'S9-02=apps/b/').returncode, 0)
        before = (self.sprint / 'state.json').read_bytes()
        brief = self.root / 'new-brief.md'
        brief.write_text(NEW_BRIEF)
        result = self.cli('amend', '--task', 'S9-02', '--brief-file', str(brief), '--expect-revision', '999',
                          '--expect-manifest-hash', 'a' * 64, '--expect-plan-revision', '1',
                          '--expect-brief-sha', 'b' * 64, '--reason', 'r', '--owner-decision', 'owner')
        self.assertEqual(result.returncode, 2)
        self.assertIn('stale', result.stderr)
        self.assertEqual((self.sprint / 'state.json').read_bytes(), before)


if __name__ == '__main__':
    unittest.main()
