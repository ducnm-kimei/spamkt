"""Three independent planning intents, with per-task ordering and the execution barrier intact."""
import unittest
import json
import time

import test_jev_sprint as fixtures


class ParallelPlanning(unittest.TestCase):
    setUp = fixtures.SprintController.setUp
    task = fixtures.SprintController.task
    sprint = fixtures.SprintController.sprint
    def test_three_tasks_can_plan_in_parallel_but_never_a_fourth(self):
        self.controller.register(self.sprint([self.task('A'+str(i), footprint=['apps/shared/'])
                                              for i in range(1, 5)], max_lanes=3))
        launches = [self.controller.choose() for _ in range(3)]
        self.assertEqual([r['status'] for r in launches], ['launch']*3)
        self.assertEqual(len({r['job_id'] for r in launches}), 3)
        self.assertTrue(all(r['job_id'].endswith(':brainstorm') for r in launches))
        self.assertEqual(self.controller.choose()['status'], 'running')
        # A free slot may run this task's plan alongside other tasks' brainstorms.
        first = launches[0]
        self.controller.complete(first['job_id'], first['run_id'], {'outcome': 'success'})
        next_job = self.controller.choose()
        self.assertEqual(next_job['status'], 'launch')
        self.assertNotIn(next_job['job_id'], {r['job_id'] for r in launches[1:]})
        self.assertFalse(next_job['job_id'].endswith(':spawn'))

    def test_runtime_starts_three_real_workers_before_any_job_completes(self):
        from jev.runtime import Runtime
        self.controller.register(self.sprint([self.task('A'+str(i), footprint=['apps/shared/'])
                                              for i in range(1, 5)], max_lanes=3))
        directory = self.controller.directory
        (directory/'config.json').write_text(json.dumps({'schema_version': 1, 'mode': 'active',
                                                         'scopes': ['planning_return', 'leader']}))
        worker = self.root/'external_worker.py'
        worker.write_text('''import argparse,pathlib,time,json
p=argparse.ArgumentParser()
for k in ('root','state-dir','job-id','run-id'): p.add_argument('--'+k, required=True)
a=p.parse_args(); root=pathlib.Path(a.root)
(root/a.run_id).write_text(a.job_id)
with (root/'executions').open('a') as f: f.write(a.job_id+'\\n')
while not (root/'release').exists(): time.sleep(.02)
kind=a.job_id.split(':')[1]
receipt={'outcome':'success'}
if kind=='plan': receipt['plan_sha256']='b'*64
if kind=='plan_check': receipt.update(plan_sha256='b'*64, verdict='approve')
(pathlib.Path(a.state_dir)/'jobs'/a.run_id/'result.json').write_text(json.dumps(
    {'job_id':a.job_id,'run_id':a.run_id,'receipt':receipt}))
''')
        runtime = Runtime(self.root, directory, controller=self.controller, worker=worker)
        self.addCleanup(runtime.stop)
        for _ in range(3):
            runtime.tick()
        jobs = [j for j in self.controller.read()['jobs'].values() if j['status'] in ('starting', 'running')]
        self.assertEqual(len(jobs), 3)
        deadline = time.monotonic()+5
        while not all((self.root/j['run_id']).exists() for j in jobs) and time.monotonic() < deadline:
            time.sleep(.02)
        self.assertTrue(all((self.root/j['run_id']).exists() for j in jobs), 'three workers must really overlap')
        runtime.tick()
        self.assertEqual(sum(j['status'] in ('starting', 'running') for j in self.controller.read()['jobs'].values()), 3)
        # Restart adoption must reconcile every worker, then complete all planning without duplicate effects.
        (self.root/'release').touch()
        restarted = Runtime(self.root, directory, controller=self.controller, worker=worker)
        self.addCleanup(restarted.stop)
        deadline = time.monotonic()+10
        while time.monotonic() < deadline:
            result = restarted.tick(wait=.1)
            if result['status'] == 'planning_barrier':
                break
            time.sleep(.02)
        self.assertEqual(result['status'], 'planning_barrier')
        executions = (self.root/'executions').read_text().splitlines()
        self.assertEqual(len(executions), 12)
        self.assertEqual(len(set(executions)), 12)
        self.assertTrue(all(j['status'] == 'pending' for j in self.controller.read()['jobs'].values()
                            if j['kind'] == 'spawn'))


if __name__ == '__main__':
    unittest.main()
