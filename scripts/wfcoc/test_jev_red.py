"""Controller-enforced RED checkpoint before implementation (issue #1931, part B)."""
import copy
import json
from pathlib import Path
import re
import sys
import tempfile
import unittest
from unittest.mock import patch

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE))
from jev import red  # noqa: E402
from jev.context import digest, render, ContextGap  # noqa: E402
from jev.controller import Controller  # noqa: E402
from jev.executor import Executor  # noqa: E402
from jev.manifest import jobs, validate  # noqa: E402
from jev.routing import policy_hash  # noqa: E402

REPO = HERE.parents[1]
TEST_FILE = 'apps/portal/test/booking.test.ts'
TEST_FILE_2 = 'apps/portal/test/booking-rules.test.ts'
HEAD = '1' * 40
SNAP = '2' * 64


def report(files, failed=(), passed=(), pending=(), message='AssertionError: expected 1 to be 2 // Object.is equality'):
    """A Vitest --reporter=json document for `files` (absolute /repo paths, as the container reports them)."""
    results = []
    for index, file in enumerate(files):
        assertions = []
        for name in failed if index == 0 else ():
            assertions.append({'fullName': name, 'title': name, 'status': 'failed', 'failureMessages': [message]})
        for name in passed:
            assertions.append({'fullName': file + ' ' + name, 'title': name, 'status': 'passed', 'failureMessages': []})
        for name in pending:
            assertions.append({'fullName': name, 'title': name, 'status': 'pending', 'failureMessages': []})
        results.append({'name': '/repo/' + file, 'status': 'failed' if any(a['status'] == 'failed' for a in assertions) else 'passed',
                        'message': '', 'assertionResults': assertions})
    total = sum(len(r['assertionResults']) for r in results)
    bad = sum(a['status'] == 'failed' for r in results for a in r['assertionResults'])
    return json.dumps({'numTotalTestSuites': len(results), 'numTotalTests': total, 'numFailedTests': bad,
                       'numPassedTests': total - bad, 'success': not bad, 'testResults': results})


SPEC = {'tests': [TEST_FILE], 'expect': ['rejects an overlapping booking']}


class Spec(unittest.TestCase):
    ALLOWED = ['apps/portal/']

    def ok(self, spec):
        return red.validate_spec(spec, self.ALLOWED)

    def test_a_valid_spec_is_normalized(self):
        self.assertEqual(self.ok({'tests': [TEST_FILE]}), {'tests': [TEST_FILE], 'expect': []})
        self.assertEqual(self.ok(SPEC), SPEC)

    def test_every_unsafe_or_out_of_scope_spec_is_refused(self):
        bad = [None, [], 'make test', {}, {'tests': []}, {'tests': TEST_FILE}, {'tests': [TEST_FILE], 'command': 'make x'},
               {'tests': [TEST_FILE], 'env': {'A': '1'}}, {'tests': [TEST_FILE], 'cwd': '/'}, {'tests': [TEST_FILE], 'profile': 'x'},
               {'tests': ['/abs/a.test.ts']}, {'tests': ['../a.test.ts']}, {'tests': ['apps/portal/./a.test.ts']},
               {'tests': ['apps/portal/src/booking.ts']}, {'tests': ['apps/other/test/a.test.ts']},
               {'tests': ['-u']}, {'tests': ['--config=evil.test.ts']}, {'tests': ['apps/portal/test/a b.test.ts']},
               {'tests': ['apps/portal/test/a;rm.test.ts']}, {'tests': ['apps/portal/test/$(x).test.ts']},
               {'tests': ['apps/portal/test/`x`.test.ts']}, {'tests': ['apps/portal/test/a.test.ts\n']},
               {'tests': [TEST_FILE, TEST_FILE]}, {'tests': ['apps/portal/test/t%d.test.ts' % i for i in range(17)]},
               {'tests': [TEST_FILE], 'expect': 'x'}, {'tests': [TEST_FILE], 'expect': ['']},
               {'tests': [TEST_FILE], 'expect': [1]}, {'tests': [TEST_FILE], 'expect': ['x' * 201]},
               {'tests': [TEST_FILE], 'expect': ['x'] * 17}]
        for spec in bad:
            with self.assertRaises(ValueError, msg=repr(spec)):
                self.ok(spec)

    def test_command_is_fixed_and_never_model_controlled(self):
        spec = self.ok({'tests': [TEST_FILE, TEST_FILE_2]})
        self.assertEqual(red.argv(spec, 'a' * 32),
                         ['make', 'test-red', 'P=%s %s' % (TEST_FILE, TEST_FILE_2), 'RED_REPORT=.test-tmp/red/%s.json' % ('a' * 32)])
        with self.assertRaises(ValueError):
            red.argv(spec, '../escape')


class Manifest(unittest.TestCase):
    def phase(self, **extra):
        return {'id': 'S9-01a', 'branch': 'cook2/S9-01a', 'base': 'origin/dev',
                'prompt': {'path': 'prompt.md', 'sha256': digest(b'x')}, 'allowed_paths': ['apps/portal/'],
                'acceptance': ['AC'], 'title': 't', 'complexity': 'low', 'risk': 'R1', **extra}

    def manifest(self, *phases):
        return {'schema_version': 1, 'kind': 'task', 'target': 'S9-01', 'plan_revision': 1, 'execution_authorized': True,
                'semantic_approval': 'ok', 'requirements_hash': 'a' * 64, 'phases': list(phases)}

    def root(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        (root / 'prompt.md').write_text('x')
        return root

    def test_graph_without_red_is_exactly_the_legacy_graph(self):
        names = list(jobs(self.manifest(self.phase())))
        self.assertEqual(names, ['S9-01a:write', 'S9-01a:ship', 'S9-01a:spec', 'S9-01a:review', 'S9-01a:risk',
                                 'S9-01a:security', 'S9-01a:finish', 'S9-01:task_gate'])

    def test_graph_with_red_puts_a_test_only_stage_and_the_red_check_before_implementation(self):
        graph = jobs(self.manifest(self.phase(red=SPEC)))
        self.assertEqual(graph['S9-01a:red_write']['depends'], [])
        self.assertEqual(graph['S9-01a:red_check']['depends'], ['S9-01a:red_write'])
        self.assertEqual(graph['S9-01a:write']['depends'], ['S9-01a:red_check'])
        self.assertEqual(graph['S9-01a:ship']['depends'], ['S9-01a:write'])
        later = jobs(self.manifest(self.phase(red=SPEC), {**self.phase(id='S9-01b', branch='cook2/S9-01b', red=SPEC)}))
        self.assertEqual(later['S9-01b:red_write']['depends'], ['S9-01a:finish'])

    def test_validate_accepts_the_red_key_and_refuses_a_broken_one(self):
        root = self.root()
        validate(root, self.manifest(self.phase(red=SPEC)))
        with self.assertRaises(ValueError):
            validate(root, self.manifest(self.phase(red={'tests': [TEST_FILE], 'command': 'make x'})))
        with self.assertRaises(ValueError):
            validate(root, self.manifest(self.phase(red={'tests': ['apps/other/test/a.test.ts']})))

    def test_a_sprint_task_may_only_carry_a_boolean_red_checkpoint_flag(self):
        root = self.root()
        sprint = {'schema_version': 1, 'kind': 'sprint', 'target': 'S9', 'plan_revision': 1, 'execution_authorized': False,
                  'semantic_approval': 'ok', 'requirements_hash': 'a' * 64, 'tasks': [
                      {'id': 'S9-01', 'brief': {'path': 'prompt.md', 'sha256': digest(b'x')}, 'complexity': 'low',
                       'risk': 'R1', 'footprint': ['apps/portal/'], 'red_checkpoint': True}]}
        validate(root, sprint)
        sprint['tasks'][0]['red_checkpoint'] = 'yes'
        with self.assertRaises(ValueError):
            validate(root, sprint)


class Evaluate(unittest.TestCase):
    def evaluate(self, text, code=1, spec=SPEC):
        return red.evaluate(spec, text, code)

    def test_assertion_failure_of_the_expected_behavior_is_a_valid_red(self):
        result = self.evaluate(report([TEST_FILE], failed=['booking rejects an overlapping booking'], passed=['keeps old behavior']))
        self.assertTrue(result['ok'], result)
        self.assertEqual(result['failed'][0]['file'], TEST_FILE)
        self.assertEqual(len(result['failed'][0]['message_sha256']), 64)
        self.assertEqual(result['collected'], 2)

    def refused(self, text, code, reason, spec=SPEC):
        result = self.evaluate(text, code, spec)
        self.assertFalse(result['ok'], result)
        self.assertEqual(result['reason'], reason, result)

    def test_green_run_is_not_red(self):
        self.refused(report([TEST_FILE], passed=['a']), 0, 'green')
        self.refused(report([TEST_FILE], failed=['x rejects an overlapping booking']), 0, 'green')

    def test_infra_or_unreadable_evidence_is_not_red(self):
        self.refused('', 1, 'no_report')
        self.refused('{not json', 1, 'no_report')
        self.refused('[]', 1, 'no_report')
        self.refused(report([TEST_FILE], passed=['a']), 137, 'infra')    # killed container: nonzero but nothing failed
        self.refused(report([TEST_FILE], passed=['a']), 1, 'infra')

    def test_no_tests_found_or_a_missing_file_is_not_red(self):
        self.refused(json.dumps({'numTotalTests': 0, 'testResults': []}), 1, 'no_tests')
        self.refused(report([TEST_FILE], failed=['f rejects an overlapping booking']).replace(TEST_FILE, 'apps/portal/test/other.test.ts'),
                     1, 'foreign_files')
        two = {'tests': [TEST_FILE, TEST_FILE_2], 'expect': []}
        self.refused(report([TEST_FILE], failed=['f']), 1, 'missing_test_file', two)

    def test_collection_error_syntax_or_missing_import_is_not_red(self):
        broken = json.loads(report([TEST_FILE]))
        broken['testResults'][0].update(status='failed', message='Error: Failed to resolve import "../src/booking"')
        broken['numFailedTestSuites'] = 1
        self.refused(json.dumps(broken), 1, 'no_tests')               # the usual shape: nothing collected at all
        broken['numTotalTests'] = 1                                   # another file collected: still this file's error
        self.refused(json.dumps(broken), 1, 'no_tests_in_file')
        for message in ('SyntaxError: Unexpected token', 'ReferenceError: x is not defined', 'Error: Cannot find module "./x"',
                        'TypeError: booking.reserve is not a function', 'Error: Test timed out in 30000ms.',
                        'Error: connect ECONNREFUSED 127.0.0.1:5432', 'Error: Hook timed out in 10000ms.'):
            self.refused(report([TEST_FILE], failed=['f rejects an overlapping booking'], message=message), 1, 'not_assertion')

    def test_one_non_assertion_failure_taints_the_whole_run(self):
        mixed = json.loads(report([TEST_FILE], failed=['a rejects an overlapping booking']))
        mixed['testResults'][0]['assertionResults'].append(
            {'fullName': 'b', 'title': 'b', 'status': 'failed', 'failureMessages': ['TypeError: x is not a function']})
        self.refused(json.dumps(mixed), 1, 'not_assertion')

    def test_skipped_or_todo_tests_are_not_red(self):
        self.refused(report([TEST_FILE], failed=['f rejects an overlapping booking'], pending=['p']), 1, 'skipped_tests')

    def test_expected_behavior_names_must_be_among_the_failures(self):
        self.refused(report([TEST_FILE], failed=['something unrelated'], passed=['rejects an overlapping booking']), 1,
                     'expected_missing')

    def test_the_evidence_is_deterministic(self):
        text = report([TEST_FILE], failed=['f rejects an overlapping booking'])
        self.assertEqual(self.evaluate(text), self.evaluate(text))


def red_phase(**extra):
    return {'id': 'S9-01a', 'branch': 'cook2/S9-01a', 'base': 'origin/dev', 'red': dict(SPEC),
            'prompt': {'path': 'prompt-a.md', 'sha256': ''}, 'inputs': [], 'allowed_paths': ['apps/portal/'],
            'acceptance': ['AC-a'], 'title': 'feat', 'complexity': 'low', 'risk': 'R1', **extra}


class First:
    def choose(self, state, options, instructions):
        return {'source': 'test', 'choice': next(iter(options)), 'usage': None}


class Gate(unittest.TestCase):
    """The controller never offers or accepts implementation before a valid, bound RED."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        (self.root / 'prompt-a.md').write_text('approved')
        phase = red_phase()
        phase['prompt']['sha256'] = digest(b'approved')
        self.controller = Controller(self.root, self.root / '.cook2/S9-01/jev', client=First())
        self.controller.register({'schema_version': 1, 'kind': 'task', 'target': 'S9-01', 'plan_revision': 1,
                                  'execution_authorized': True, 'semantic_approval': 'ok', 'requirements_hash': 'a' * 64,
                                  'phases': [phase]})
        self.files = {TEST_FILE: digest(b'test body')}

    def write_receipt(self, **over):
        return {'outcome': 'success', 'head_sha': HEAD, 'verified_light': True, 'changed_files': [TEST_FILE],
                'test_files': dict(self.files), 'snapshot_sha256': SNAP, **over}

    def red_receipt(self, job, **over):
        base = {'outcome': 'success', 'phase': 'S9-01a', 'job_id': job['job_id'], 'run_id': job['run_id'],
                'write_run_id': self.write_run, 'head_sha': HEAD, 'snapshot_sha256': SNAP, 'test_files': dict(self.files),
                'command': 'make test-red', 'compose_project': 'spa-s9-01', 'exit_code': 1,
                'report_sha256': digest(b'report'), 'log_sha256': digest(b'log'), 'collected': 2,
                'failed_tests': [{'file': TEST_FILE, 'name': 'booking rejects an overlapping booking',
                                  'message_sha256': digest(b'm')}]}
        base.update(over)
        return base

    def to_red_check(self):
        first = self.controller.choose()
        self.assertEqual(first['job_id'], 'S9-01a:red_write')
        self.write_run = first['run_id']
        self.controller.complete(first['job_id'], first['run_id'], self.write_receipt())
        second = self.controller.choose()
        self.assertEqual(second['job_id'], 'S9-01a:red_check')
        return second

    def test_the_first_job_is_the_test_only_stage_and_implementation_is_not_ready(self):
        self.assertEqual(self.controller.read()['ready'], ['S9-01a:red_write'])
        first = self.controller.choose()
        self.assertEqual(first['job_id'], 'S9-01a:red_write')
        self.assertNotIn('S9-01a:write', self.controller.read()['ready'])

    def test_a_valid_red_opens_implementation_and_nothing_else_does(self):
        check = self.to_red_check()
        self.assertNotIn('S9-01a:write', self.controller.read()['ready'])
        state = self.controller.complete(check['job_id'], check['run_id'], self.red_receipt(check))
        self.assertEqual(state['jobs']['S9-01a:red_check']['status'], 'done')
        self.assertEqual(self.controller.choose()['job_id'], 'S9-01a:write')

    def refuse(self, **over):
        check = self.to_red_check()
        state = self.controller.complete(check['job_id'], check['run_id'], self.red_receipt(check, **over))
        self.assertEqual(state['jobs']['S9-01a:red_check']['status'], 'needs_decision', over)
        self.assertNotIn('S9-01a:write', state['ready'])
        self.assertNotEqual(self.controller.choose().get('job_id'), 'S9-01a:write')

    def test_stale_foreign_replayed_or_green_red_evidence_never_opens_implementation(self):
        # each variant runs on a fresh controller via subTest
        for over in ({'head_sha': '9' * 40}, {'snapshot_sha256': '9' * 64}, {'test_files': {TEST_FILE: '9' * 64}},
                     {'test_files': {}}, {'job_id': 'S9-01a:write'}, {'run_id': 'f' * 32}, {'phase': 'S9-01b'},
                     {'write_run_id': 'e' * 32}, {'exit_code': 0}, {'exit_code': None}, {'failed_tests': []},
                     {'failed_tests': [{'file': 'apps/portal/test/other.test.ts', 'name': 'n', 'message_sha256': 'a' * 64}]},
                     {'command': 'make test'}, {'command': 'bash -c true'}, {'compose_project': 'spamkt'},
                     {'compose_project': ''}, {'report_sha256': 'nothex'}, {'log_sha256': ''}, {'collected': 0},
                     {'outcome': 'failed', 'reason': 'infra'}):
            with self.subTest(over=over):
                self.setUp()
                self.refuse(**over)

    def test_a_log_replayed_from_another_red_check_is_refused(self):
        check = self.to_red_check()
        state = json.loads((self.root / '.cook2/S9-01/jev/state.json').read_text())
        state['jobs']['S9-01a:red_check']['receipt'] = {}
        state['receipts']['other-run'] = {'log_sha256': digest(b'log')}
        (self.root / '.cook2/S9-01/jev/state.json').write_text(json.dumps(state))
        result = self.controller.complete(check['job_id'], check['run_id'], self.red_receipt(check))
        self.assertEqual(result['jobs']['S9-01a:red_check']['status'], 'needs_decision')

    def test_red_write_must_be_test_only_and_cover_every_declared_test(self):
        first = self.controller.choose()
        for over in ({'changed_files': [TEST_FILE, 'apps/portal/src/booking.ts']}, {'test_files': {}},
                     {'snapshot_sha256': 'x'}, {'verified_light': False}, {'head_sha': 'short'},
                     {'changed_files': ['apps/other/test/a.test.ts']}):
            self.setUp()
            first = self.controller.choose()
            state = self.controller.complete(first['job_id'], first['run_id'], self.write_receipt(**over))
            self.assertEqual(state['jobs']['S9-01a:red_write']['status'], 'needs_decision', over)
            self.assertNotIn('S9-01a:red_check', state['ready'])

    def finish_red(self):
        check = self.to_red_check()
        self.controller.complete(check['job_id'], check['run_id'], self.red_receipt(check))
        self.check_run = check['run_id']
        return self.controller.choose()

    def test_implementation_must_attest_the_red_tests_unchanged(self):
        write = self.finish_red()
        attest = {'run_id': self.check_run, 'test_files': dict(self.files)}
        for over in ({}, {'red': {'run_id': 'f' * 32, 'test_files': dict(self.files)}},
                     {'red': {'run_id': self.check_run, 'test_files': {TEST_FILE: '9' * 64}}}):
            self.setUp()
            write = self.finish_red()
            receipt = {'outcome': 'success', 'head_sha': HEAD, 'verified_light': True, 'changed_files': [TEST_FILE], **over}
            state = self.controller.complete(write['job_id'], write['run_id'], receipt)
            self.assertEqual(state['jobs']['S9-01a:write']['status'], 'needs_decision', over)
            self.assertNotIn('S9-01a:ship', state['ready'])
        self.setUp()
        write = self.finish_red()
        attest = {'run_id': self.check_run, 'test_files': dict(self.files)}
        state = self.controller.complete(write['job_id'], write['run_id'], {
            'outcome': 'success', 'head_sha': HEAD, 'verified_light': True,
            'changed_files': [TEST_FILE, 'apps/portal/src/booking.ts'], 'red': attest})
        self.assertEqual(state['jobs']['S9-01a:write']['status'], 'done')
        self.assertEqual(self.controller.choose()['job_id'], 'S9-01a:ship')

    def test_pause_resume_and_a_fresh_controller_cannot_bypass_the_gate(self):
        check = self.to_red_check()
        (self.root / '.cook2/S9-01/jev/jobs').mkdir(parents=True, exist_ok=True)
        again = Controller(self.root, self.root / '.cook2/S9-01/jev', client=First())   # crash/restart
        self.assertEqual(again.read()['jobs']['S9-01a:red_check']['status'], 'starting')
        self.assertNotIn('S9-01a:write', again.read()['ready'])
        self.assertEqual(again.choose()['status'], 'running')                           # red_check still owns the lane
        with self.assertRaises(Exception):
            again.complete('S9-01a:write', check['run_id'], {'outcome': 'success'})

    def test_a_non_red_phase_is_untouched_by_the_checkpoint(self):
        plain = red_phase()
        del plain['red']
        plain['prompt']['sha256'] = digest(b'approved')
        other = Controller(self.root, self.root / '.cook2/S9-01-plain/jev', client=First())
        other.register({'schema_version': 1, 'kind': 'task', 'target': 'S9-01', 'plan_revision': 1,
                        'execution_authorized': True, 'semantic_approval': 'ok', 'requirements_hash': 'a' * 64,
                        'phases': [plain]})
        self.assertEqual(other.choose()['job_id'], 'S9-01a:write')
        done = other.read()
        self.assertEqual(done['jobs']['S9-01a:write']['status'], 'starting')


class PatchAddsRed(unittest.TestCase):
    """A graph patch may add the checkpoint to a phase that has not started (no KeyError on the missing old red jobs)."""

    def test_patch_adds_red_to_an_unstarted_phase_and_keeps_attempt_counters(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        (root / 'prompt-a.md').write_text('approved')
        plain = red_phase()
        del plain['red']
        plain['prompt']['sha256'] = digest(b'approved')
        manifest = {'schema_version': 1, 'kind': 'task', 'target': 'S9-01', 'plan_revision': 1, 'execution_authorized': True,
                    'semantic_approval': 'ok', 'requirements_hash': 'a' * 64, 'phases': [plain]}
        controller = Controller(root, root / '.cook2/S9-01/jev', client=First())
        controller.register(manifest)
        first = controller.choose()
        controller.complete(first['job_id'], first['run_id'], {'outcome': 'failed', 'reason': 'x'})   # attempts == 1
        state = controller.read()
        revised = copy.deepcopy(manifest)
        revised['plan_revision'] = 2
        revised['phases'][0]['red'] = dict(SPEC)
        view = controller.patch(state['revision'], revised)
        self.assertIn('S9-01a:red_write', view['jobs'])
        self.assertEqual(view['jobs']['S9-01a:write']['depends'], ['S9-01a:red_check'])
        self.assertEqual(view['jobs']['S9-01a:write']['attempts'], 1)
        self.assertEqual(view['ready'], ['S9-01a:red_write'])


class ReviewRepair(Gate):
    """A post-publication review repair resets the implementation chain but never the RED proof."""

    def test_repair_resets_the_phase_jobs_except_the_red_checkpoint(self):
        from jev.review_update import repair_jobs
        state = self.controller.read()
        phase = state['manifest']['phases'][0]
        selected = repair_jobs(state, phase)
        self.assertNotIn('S9-01a:red_write', selected)
        self.assertNotIn('S9-01a:red_check', selected)
        self.assertEqual(selected, {'S9-01a:write', 'S9-01a:ship', 'S9-01a:spec', 'S9-01a:review', 'S9-01a:risk',
                                    'S9-01a:security', 'S9-01a:finish', 'S9-01:task_gate'})
        plain = {k: v for k, v in phase.items() if k != 'red'}
        self.assertEqual(repair_jobs(state, plain), selected | {'S9-01a:red_write', 'S9-01a:red_check'})


class ExecutorStage(unittest.TestCase):
    """Executor.check_red: fixed command, lane's own Compose project, evidence bound to the exact tree."""

    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name).resolve()
        self.directory = self.root / '.cook2/S9-01/jev'
        (self.root / 'prompt-a.md').write_text('approved')
        (self.root / 'apps/portal/test').mkdir(parents=True)
        (self.root / TEST_FILE).write_text('test body')
        self.phase = red_phase()
        self.phase['prompt']['sha256'] = digest(b'approved')
        self.controller = Controller(self.root, self.directory, client=First())
        self.controller.register({'schema_version': 1, 'kind': 'task', 'target': 'S9-01', 'plan_revision': 1,
                                  'execution_authorized': True, 'semantic_approval': 'ok', 'requirements_hash': 'a' * 64,
                                  'phases': [self.phase]})
        (self.directory / 'config.json').write_text(json.dumps({'schema_version': 1, 'mode': 'active', 'scopes': ['phase']}))
        self.executor = Executor(self.root, self.directory)
        self.snapshot = {TEST_FILE: digest(b'test body')}
        self.write_run = 'a' * 32
        state = json.loads((self.directory / 'state.json').read_text())
        state['jobs']['S9-01a:red_write'].update(status='done', run_id=self.write_run, receipt={
            'outcome': 'success', 'head_sha': HEAD, 'verified_light': True, 'changed_files': [TEST_FILE],
            'test_files': {TEST_FILE: digest(b'test body')}, 'snapshot_sha256': policy_hash(self.snapshot)})
        state['jobs']['S9-01a:red_check'].update(status='running', run_id='b' * 32)
        (self.directory / 'state.json').write_text(json.dumps(state))
        self.run = self.directory / 'jobs' / ('b' * 32)
        self.run.mkdir(parents=True)

    def go(self, code=1, text=None, snapshot=None, head=HEAD, env=None):
        text = report([TEST_FILE], failed=['booking rejects an overlapping booking']) if text is None else text
        calls = []

        def fake(argv, env_, log):
            calls.append((argv, env_))
            if text:
                target = self.root / next(a for a in argv if a.startswith('RED_REPORT=')).split('=', 1)[1]
                target.parent.mkdir(parents=True, exist_ok=True)
                target.write_text(text)
            log.write_text('vitest output\n')
            return code

        state = self.controller.read()
        job = state['jobs']['S9-01a:red_check']
        with patch.object(Executor, 'run_red', side_effect=fake), \
                patch.object(Executor, 'snapshot', return_value=snapshot or self.snapshot), \
                patch.object(Executor, 'git', side_effect=lambda *a: head if a[:2] == ('rev-parse', 'HEAD') else 'cook2/S9-01a'):
            receipt = self.executor.check_red(state, job, state['manifest']['phases'][0], self.run,
                                              env if env is not None else {'COMPOSE_PROJECT_NAME': 'spa-s9-01'})
        return receipt, calls

    def test_a_correct_red_yields_receipt_bound_to_job_run_head_snapshot_and_log(self):
        receipt, calls = self.go()
        self.assertEqual(calls[0][0][:2], ['make', 'test-red'])
        self.assertEqual(calls[0][1]['COMPOSE_PROJECT_NAME'], 'spa-s9-01')
        self.assertEqual((receipt['job_id'], receipt['run_id'], receipt['phase']), ('S9-01a:red_check', 'b' * 32, 'S9-01a'))
        self.assertEqual((receipt['write_run_id'], receipt['head_sha']), (self.write_run, HEAD))
        self.assertEqual(receipt['snapshot_sha256'], policy_hash(self.snapshot))
        self.assertEqual(receipt['test_files'], {TEST_FILE: digest(b'test body')})
        self.assertEqual(receipt['log_sha256'], digest((self.run / 'red.log').read_bytes()))
        self.assertEqual(receipt['command'], 'make test-red')
        self.assertEqual(receipt['exit_code'], 1)
        state = self.controller.complete('S9-01a:red_check', 'b' * 32, receipt)
        self.assertEqual(state['jobs']['S9-01a:red_check']['status'], 'done')

    def test_green_infra_and_syntax_runs_raise_and_never_produce_a_receipt(self):
        for code, text in ((0, report([TEST_FILE], passed=['a'])), (1, ''), (1, '{bad'),
                           (1, report([TEST_FILE], failed=['f rejects an overlapping booking'], message='SyntaxError: x')),
                           (137, report([TEST_FILE], passed=['a']))):
            with self.subTest(code=code, text=text[:30]):
                with self.assertRaises(ValueError):
                    self.go(code=code, text=text)

    def test_the_lane_must_use_its_own_compose_project_never_the_dev_stack(self):
        for env in ({}, {'COMPOSE_PROJECT_NAME': 'spamkt'}, {'COMPOSE_PROJECT_NAME': 'SPAMKT'}):
            with self.assertRaisesRegex(ValueError, 'compose project'):
                self.go(env=env)

    def test_head_tree_or_test_changes_since_the_test_only_stage_refuse_the_run(self):
        with self.assertRaisesRegex(ValueError, 'head'):
            self.go(head='9' * 40)
        with self.assertRaisesRegex(ValueError, 'snapshot'):
            self.go(snapshot={TEST_FILE: digest(b'test body'), 'apps/portal/src/x.ts': digest(b'prod')})
        (self.root / TEST_FILE).write_text('edited after the stage')
        with self.assertRaisesRegex(ValueError, 'test file'):
            self.go()

    def test_a_report_left_by_an_earlier_run_is_never_reused(self):
        stale = self.root / '.test-tmp/red' / ('b' * 32 + '.json')
        stale.parent.mkdir(parents=True)
        stale.write_text(report([TEST_FILE], failed=['f rejects an overlapping booking']))
        with self.assertRaises(ValueError):
            self.go(text='')    # the runner wrote nothing: a leftover report must not count
        self.assertFalse(stale.exists())

    def test_implementation_guard_needs_a_done_red_check_bound_to_the_unchanged_tests(self):
        state = self.controller.read()
        with self.assertRaisesRegex(ValueError, 'RED'):
            self.executor.red_attestation(state, self.phase)
        raw = json.loads((self.directory / 'state.json').read_text())
        raw['jobs']['S9-01a:red_check'].update(status='done', run_id='b' * 32, receipt={
            'test_files': {TEST_FILE: digest(b'test body')}, 'run_id': 'b' * 32})
        (self.directory / 'state.json').write_text(json.dumps(raw))
        state = self.controller.read()
        self.assertEqual(self.executor.red_attestation(state, self.phase),
                         {'run_id': 'b' * 32, 'test_files': {TEST_FILE: digest(b'test body')}})
        (self.root / TEST_FILE).write_text('weakened')
        with self.assertRaisesRegex(ValueError, 'test file'):
            self.executor.red_attestation(state, self.phase)


class Context(unittest.TestCase):
    def render(self, stage):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        (root / 'prompt.md').write_text('Approved prompt.')
        contract = {'schema_version': 1, 'task_id': 'S9-01', 'phase_id': 'S9-01a', 'plan_revision': 1,
                    'semantic_approval': 'ok', 'prompt': {'path': 'prompt.md', 'sha256': digest(b'Approved prompt.')}}
        facts = {'plan_revision': 1, 'branch': 'cook2/S9-01a', 'head_sha': HEAD, 'base_ref': 'origin/dev'}
        if stage:
            facts['stage'] = stage
            facts['red'] = SPEC
        return render(root, contract, facts)['text']

    def test_stages_add_explicit_instructions_and_default_is_unchanged(self):
        plain = self.render(None)
        self.assertNotIn('RED checkpoint', plain)
        stage = self.render('red_write')
        self.assertIn('RED checkpoint', stage)
        self.assertIn('test-only', stage)
        self.assertIn(TEST_FILE, stage)
        self.assertIn('Do not edit production code', stage)
        impl = self.render('implement')
        self.assertIn('already failed for the right reason', impl)
        self.assertIn('Do not edit, rename, skip or delete', impl)

    def test_an_unknown_stage_is_refused(self):
        with self.assertRaises(ContextGap):
            self.render('anything else')


class Wiring(unittest.TestCase):
    makefile = (REPO / 'Makefile').read_text()

    def recipe(self):
        match = re.search(r'^test-red:[^\n]*\n((?:\t[^\n]*\n|\n(?=\t))+)', self.makefile, re.M)
        self.assertIsNotNone(match, 'Makefile target test-red is missing')
        return match.group(0)

    def test_make_target_is_fixed_phony_docker_only_and_refuses_unsafe_report_paths(self):
        recipe = self.recipe()
        self.assertIn('test-red', re.search(r'^\.PHONY:.*$', self.makefile, re.M | re.S).group(0) + ''.join(
            line for line in self.makefile.splitlines() if line.startswith('.PHONY')))
        self.assertIn('test-db', recipe.splitlines()[0])
        self.assertIn('$(TOOLS)', recipe)
        self.assertIn('--reporter=json', recipe)
        self.assertIn('--outputFile=$(RED_REPORT)', recipe)
        self.assertIn('.test-tmp/red/', recipe)
        self.assertIn('P is empty', recipe)
        self.assertNotIn('$(CMD)', recipe)
        self.assertNotIn('sh -c', recipe)

    def test_cli_status_and_docs_announce_the_capabilities(self):
        cli = (HERE / 'jev-cli.py').read_text()
        self.assertIn("'red_checkpoint'", cli)
        self.assertIn("'sprint_task_amendment'", cli)


if __name__ == '__main__':
    unittest.main()
