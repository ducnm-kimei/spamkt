"""Production executor preflight and real CLI boundary tests."""
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from jev.context import digest
from jev.controller import Controller
from jev.runtime import Runtime
from jev.executor import Executor
from jev.artifacts import write_json

HERE = Path(__file__).resolve().parent


class ExecutorBoundary(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(os.path.realpath(self.tmp.name))
        self.directory = self.root / '.cook2/DEMO-01/jev'
        prompt = self.root / 'prompt.md'
        prompt.write_text('Create demo.txt only. No commit/push/PR/merge.')
        self.phase = {'id': 'DEMO-01a', 'branch': 'cook2/DEMO-01a', 'base': '1'*40,
                      'prompt': {'path': prompt.name, 'sha256': digest(prompt.read_bytes())},
                      'allowed_paths': ['demo.txt'], 'acceptance': ['demo exists'],
                      'title': 'Demo', 'complexity': 'low', 'risk': 'R1'}
        self.controller = Controller(self.root, self.directory)
        self.controller.register({'schema_version': 1, 'kind': 'task', 'target': 'DEMO-01',
                                  'plan_revision': 1, 'execution_authorized': True,
                                  'semantic_approval': 'owner demo', 'requirements_hash': 'a'*64,
                                  'phases': [self.phase]})
        (self.directory / 'config.json').write_text(json.dumps(
            {'schema_version': 1, 'mode': 'active', 'scopes': ['phase']}))

    def test_assessment_uses_the_policy_of_the_worktree_running_dispatch(self):
        from jev.routing import policy_hash

        policy = json.loads((HERE/'policy.json').read_text())
        policy['roles']['plan']['low']['default'] = ['claude', 'opus']
        path = self.root/'scripts/wfcoc/policy.json'
        path.parent.mkdir(parents=True)
        write_json(path, policy)
        write_json(self.directory/'config.json', {'schema_version': 1, 'mode': 'active', 'scopes': ['model']})
        write_json(self.directory/'task-brief.json', {'task_id': 'DEMO-01'})
        with patch('jev.engine.Client') as client:
            client.return_value.choose.return_value = {'source': 'jev', 'choice': 'claude_sonnet55'}
            result, _ = Executor(self.root, self.directory).assess('plan', 'DEMO-01', 'low', 'R1', ['demo.txt'])
        assessment = json.loads(Path(result['jev']['assessment']).read_text())
        self.assertEqual(assessment['policy_hash'], policy_hash(policy))

    def test_default_worker_returns_typed_preflight_failure_instead_of_missing_program(self):
        runtime = Runtime(self.root, self.directory)
        result = runtime.tick(wait=10)
        self.assertEqual(result['status'], 'needs_task_decision', result)
        state = self.controller.read()
        run = state['jobs']['DEMO-01a:write']['run_id']
        file = self.directory / 'jobs' / run / 'result.json'
        self.assertTrue(file.exists(), 'production executor must emit a typed result even on preflight failure')
        receipt = json.loads(file.read_text())['receipt']
        self.assertIn('isolated git worktree', receipt['reason'])

    def test_trial_layout_requires_a_linked_worktree_for_the_exact_target(self):
        main = self.root / 'checkout with spaces'
        root = self.root / 'checkout with spaces-wfcoc-jev-s11-01'
        subprocess.run(['git', 'init', '-q', str(main)], check=True)
        subprocess.run(['git', '-C', str(main), '-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
                        'commit', '-qm', 'fixture', '--allow-empty'], check=True)
        subprocess.run(['git', '-C', str(main), 'worktree', 'add', '-q', '--detach', str(root)], check=True)
        Executor(root, root / '.cook2/S11-01/jev').preflight()
        with self.assertRaisesRegex(ValueError, 'isolated git worktree'):
            Executor(root, root / '.cook2/S11-02/jev').preflight()
        with self.assertRaisesRegex(ValueError, 'isolated git worktree'):
            Executor(main, main / '.cook2/S11-01/jev').preflight()

    def test_cli_can_register_authorize_and_tick_off_without_side_effects(self):
        manifest = self.controller.read()['manifest']
        manifest['execution_authorized'] = False
        source = self.root / 'manifest.json'
        source.write_text(json.dumps(manifest))
        directory = self.root / 'cli-state'
        def cli(*args):
            return subprocess.run([sys.executable, str(HERE/'jev-cli.py'), *args,
                                   '--state-dir', str(directory), '--root', str(self.root)],
                                  capture_output=True, text=True)
        run = cli('register', '--manifest', str(source))
        self.assertEqual(run.returncode, 0, run.stderr)
        registered = json.loads(run.stdout)
        run = cli('authorize', '--plan-hash', registered['manifest_hash'])
        self.assertEqual(run.returncode, 0, run.stderr)
        run = cli('tick', '--wait', '1')
        self.assertEqual(run.returncode, 0, run.stderr)
        self.assertEqual(json.loads(run.stdout)['status'], 'off')

    def test_publication_permission_is_external_private_and_exactly_bound(self):
        permission = self.root.parent / (self.root.name + '-permission.json')
        self.addCleanup(lambda: permission.unlink(missing_ok=True))
        state = self.controller.read()
        grant = {'schema_version': 1, 'target': 'DEMO-01',
                 'manifest_hash': state['manifest_hash'], 'branch': self.phase['branch'],
                 'base_branch': 'feat/jev-controller-runtime', 'base_sha': '1'*40,
                 'files': {'demo.txt': 'a'*64}, 'action': 'one_demo_pr_close_without_merge'}
        write_json(permission, grant)
        permission.chmod(0o600)
        executor = Executor(self.root, self.directory, publication_file=permission)
        self.assertEqual(executor.publication_permission(state, self.phase), grant)
        for field, value in [('manifest_hash', 'b'*64), ('branch', 'cook2/OTHER'),
                             ('base_sha', '2'*40), ('files', {'other.md': 'a'*64}),
                             ('action', 'merge')]:
            with self.subTest(field=field):
                write_json(permission, {**grant, field: value})
                permission.chmod(0o600)
                with self.assertRaises(ValueError):
                    executor.publication_permission(state, self.phase)
        write_json(permission, grant)
        permission.chmod(0o644)
        with self.assertRaises(ValueError):
            executor.publication_permission(state, self.phase)

    def test_review_requires_model_json_covering_exact_head_and_acceptance(self):
        from jev.publication import review_result
        receipt = {'reviewed_sha': '1'*40, 'verdict': 'clean', 'findings': [],
                   'files_checked': ['demo.txt'], 'checked_acceptance': ['demo exists']}
        self.assertEqual(review_result(json.dumps(receipt), '1'*40, self.phase, 'spec'), receipt)
        for patch in ({'reviewed_sha': '2'*40}, {'files_checked': []},
                      {'checked_acceptance': []}, {'findings': ['unresolved']}, {'verdict': 'unknown'}):
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                review_result(json.dumps({**receipt, **patch}), '1'*40, self.phase, 'spec')

    def test_readonly_review_can_reconcile_closed_unmerged_exact_head(self):
        from jev.publication import review_target
        facts = {'headRefOid': '1'*40, 'state': 'CLOSED', 'mergedAt': None,
                 'files': [{'path': 'demo.txt'}]}
        review_target(facts, '1'*40, ['demo.txt'])
        for patch in ({'headRefOid': '2'*40}, {'mergedAt': '2026-12-12T00:00:00Z'},
                      {'state': 'MERGED'}, {'files': []}):
            with self.subTest(patch=patch), self.assertRaises(ValueError):
                review_target({**facts, **patch}, '1'*40, ['demo.txt'])

    def test_review_checks_actual_files_within_a_directory_footprint(self):
        from jev.publication import review_result
        phase = {**self.phase, 'allowed_paths': ['docs/qa/']}
        receipt = {'reviewed_sha': '1'*40, 'verdict': 'clean', 'findings': [],
                   'files_checked': ['docs/qa/actual.md'], 'checked_acceptance': ['demo exists']}
        self.assertEqual(review_result(json.dumps(receipt), '1'*40, phase, 'spec',
                                       files=['docs/qa/actual.md']), receipt)


if __name__ == '__main__':
    unittest.main()
