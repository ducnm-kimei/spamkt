"""Controller + real detached processes + durable receipts; only external jobs are fake."""
import json
import os
from pathlib import Path
import sys
import tempfile
import textwrap
import unittest
from unittest.mock import patch

from jev.controller import Controller
from jev.context import digest
from jev.runtime import Runtime
from jev.state import Store

WORKER = '''
import argparse,json,pathlib
p=argparse.ArgumentParser()
for k in ('root','state-dir','job-id','run-id'): p.add_argument('--'+k,required=True)
a=p.parse_args(); d=pathlib.Path(a.state_dir)
s=json.loads((d/'state.json').read_text()); j=s['jobs'][a.job_id]
with (pathlib.Path(a.root)/'executions.txt').open('a') as f: f.write(a.job_id+'\\n')
r={'outcome':'success'}; k=j['kind']; sha='1'*40
if k=='write': r.update(head_sha=sha,verified_light=True)
elif k=='ship': r.update(head_sha=sha,pr=19,risk='R1',changed_files=['apps/example/'+j['phase'][-1]+'.ts'])
elif k in ('spec','review','security','risk'):
 r.update(reviewed_sha=sha,verdict='clean',findings=[],checked_acceptance=['AC-'+j['phase'][-1]],
          files_checked=['apps/example/'+j['phase'][-1]+'.ts'],decision='approve',review_markdown='Actual review')
 if k=='spec' and (pathlib.Path(a.root)/'fail-review-once').exists():
  (pathlib.Path(a.root)/'fail-review-once').unlink(); r['reviewed_sha']='2'*40
elif k=='finish': r.update(merged=True,reviewed_sha=sha)
elif k=='task_gate': r.update(gate_passed=True)
out=d/'jobs'/a.run_id/'result.json'
out.write_text(json.dumps({'job_id':a.job_id,'run_id':a.run_id,'receipt':r}))
'''


class First:
    def choose(self, state, options, instructions):
        return {'source': 'test', 'choice': next(iter(options)), 'usage': None}


class RuntimeSeams(unittest.TestCase):
    def setUp(self):
        t = tempfile.TemporaryDirectory()
        self.addCleanup(t.cleanup)
        self.root = Path(os.path.realpath(t.name))
        self.directory = self.root / '.cook2/S9-01/jev'
        self.worker = self.root / 'fake_external_job.py'
        self.worker.write_text(textwrap.dedent(WORKER))
        self.phases = []
        for letter in 'ab':
            prompt = self.root / ('prompt-' + letter + '.md')
            prompt.write_text('Approved phase ' + letter)
            self.phases.append({'id': 'S9-01' + letter, 'branch': 'cook2/S9-01' + letter,
                                'base': 'origin/dev', 'prompt': {'path': prompt.name, 'sha256': digest(prompt.read_bytes())},
                                'allowed_paths': ['apps/example/' + letter + '.ts'], 'inputs': [],
                                'acceptance': ['AC-' + letter], 'title': 'feat: phase ' + letter,
                                'complexity': 'low', 'risk': 'R1'})
        self.controller = Controller(self.root, self.directory, client=First())
        self.controller.register({'schema_version': 1, 'kind': 'task', 'target': 'S9-01', 'plan_revision': 1,
                                  'execution_authorized': True, 'semantic_approval': 'checked-plan',
                                  'requirements_hash': 'a'*64, 'phases': self.phases})
        (self.directory / 'config.json').write_text(json.dumps({'schema_version': 1,'mode':'active','scopes':['phase']}))
        self.runtime = Runtime(self.root, self.directory, controller=self.controller, worker=self.worker)
        self.addCleanup(self.runtime.stop)

    def run_to_boundary(self):
        for _ in range(50):
            result = self.runtime.tick(wait=10)
            if result['status'] in ('done', 'needs_task_decision', 'needs_leader_decision', 'escalated'):
                return result
        self.fail('workflow did not reach a boundary')

    def test_two_real_process_phases_finish_without_coordinator_wakes_or_duplicate_effects(self):
        result = self.run_to_boundary()
        self.assertEqual(result['status'], 'done', result)
        state = self.controller.read()
        self.assertEqual(state['coordinator_wakes'], 0)
        executions = (self.root / 'executions.txt').read_text().splitlines()
        self.assertEqual(len(executions), 11)
        self.assertEqual(len(executions), len(set(executions)))
        self.assertLess(executions.index('S9-01a:finish'), executions.index('S9-01b:write'))
        self.runtime.tick(wait=1)
        self.assertEqual((self.root / 'executions.txt').read_text().splitlines(), executions)

    def test_bad_result_wakes_once_and_only_failed_job_retries_after_a_directive(self):
        (self.root / 'fail-review-once').touch()
        result = self.run_to_boundary()
        self.assertEqual(result['status'], 'needs_task_decision')
        state = self.controller.read()
        case = state['case']
        self.runtime.tick(wait=1)
        self.assertEqual(self.controller.read()['coordinator_wakes'], 1)
        self.controller.resolve_case(case['id'], 'retry', self.controller.read()['revision'])
        self.assertEqual(self.run_to_boundary()['status'], 'done')
        executions = (self.root / 'executions.txt').read_text().splitlines()
        self.assertEqual(executions.count('S9-01a:write'), 1)
        self.assertEqual(executions.count('S9-01a:spec'), 2)

    def test_off_or_shadow_never_executes_jobs_or_claims_a_workflow_action(self):
        for mode in ('off','shadow'):
            (self.directory / 'config.json').write_text(json.dumps({'schema_version':1,'mode':mode,'scopes':['phase']}))
            revision = self.controller.read()['revision']
            result = self.runtime.tick(wait=1)
            self.assertEqual(result['status'], mode)
            self.assertEqual(self.controller.read()['revision'], revision)
            self.assertFalse((self.root/'executions.txt').exists())

    def test_environment_off_switch_prevents_execution_of_active_persisted_config(self):
        with patch.dict(os.environ, {'WFC_JEV_MODE': 'off'}):
            result = self.runtime.tick(wait=1)
        self.assertEqual(result['status'], 'off')
        self.assertFalse((self.root/'executions.txt').exists())


if __name__ == '__main__':
    unittest.main()
