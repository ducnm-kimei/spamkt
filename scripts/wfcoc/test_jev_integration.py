"""Real store/process/runner callback seams; only external workflow jobs are fixtures."""
import copy
import json
import os
from pathlib import Path
import subprocess
import shutil
import unittest
from unittest.mock import patch

from jev.context import digest
from jev.state import Conflict
import test_jev_runtime as fixtures


class CallbackSeams(unittest.TestCase):
    def setUp(self):
        fixtures.RuntimeSeams.setUp(self)
        (self.directory.parent/'flow').write_text('wfcoc\n')

    def repair_candidate(self, controller=None):
        controller = controller or self.controller
        if not (self.root/'.git').exists():
            subprocess.run(['git', 'init', '-q', str(self.root)], check=True)
            subprocess.run(['git', '-C', str(self.root), '-c', 'user.name=Fixture', '-c',
                            'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture'], check=True)
        head = subprocess.check_output(['git', '-C', str(self.root), 'rev-parse', 'HEAD'], text=True).strip()
        view = controller.read()
        m = copy.deepcopy(view['manifest'])
        m['plan_revision'] += 1
        m['phases'][0]['id'] = 'S9-01x'
        text = 'Complete in-scope repaired instructions and unchanged AC-a.'
        m['phases'][0]['prompt'] = {'path': 'prompt-S9-01x.md', 'sha256': digest(text.encode())}
        candidate = {'schema_version': 1, 'target': 'S9-01', 'base_plan_revision': view['manifest']['plan_revision'],
                     'base_head_sha': head, 'reason': 'fixture verified repair', 'manifest': m,
                     'contents': {'plan.md': 'Revised full plan, retains AC-a and AC-b.', 'prompt-S9-01x.md': text}}
        return candidate

    @staticmethod
    def approval(candidate):
        return {'verdict': 'approve', 'candidate_sha256': digest(json.dumps(candidate, sort_keys=True).encode()),
                'reviewed_sha': candidate['base_head_sha'], 'findings': []}

    def test_repair_phase_rename_cannot_reset_exhausted_attempt_budget(self):
        from jev.repair import publish
        for attempt in range(3):
            job = self.controller.choose()
            self.controller.complete(job['job_id'], job['run_id'], {'outcome': 'failed', 'reason': 'verified failure'})
            self.controller.choose()
            if attempt < 2:
                state = self.controller.read()
                self.controller.resolve_case(state['case']['id'], 'retry', state['revision'])
        candidate = self.repair_candidate()
        result = publish(self.controller, self.controller.read()['revision'], candidate, self.approval(candidate))
        self.assertEqual(result['jobs']['S9-01x:write']['attempts'], 3)
        self.assertEqual(self.controller.choose()['status'], 'needs_task_decision')

    def test_plan_repair_cannot_lower_risk_floor_on_overlapping_renamed_phase(self):
        from jev.repair import publish
        from jev.controller import Controller
        m = copy.deepcopy(self.controller.read()['manifest'])
        m['phases'][0]['risk'] = 'R3'
        controller = Controller(self.root, self.root/'risk-state')
        controller.register(m)
        candidate = self.repair_candidate(controller)
        candidate['manifest']['phases'][0]['risk'] = 'R0'
        with self.assertRaises(ValueError):
            publish(controller, controller.read()['revision'], candidate, self.approval(candidate))

    def test_crash_before_atomic_pointer_keeps_old_graph_and_reuses_immutable_staging(self):
        from jev.repair import publish
        candidate = self.repair_candidate()
        before = self.controller.read()
        with patch.object(self.controller.store, '_write', side_effect=OSError('simulated crash before replace')):
            with self.assertRaises(OSError):
                publish(self.controller, before['revision'], candidate, self.approval(candidate))
        self.assertEqual(self.controller.read(), before)
        self.assertTrue((self.directory/'revisions').is_dir())
        result = publish(self.controller, before['revision'], candidate, self.approval(candidate))
        self.assertEqual(result['manifest']['plan_revision'], 2)
        self.assertEqual(result['repair_count'], 1)

    def test_current_unmerged_phase_can_be_repaired_without_reusing_old_review_proof(self):
        from jev.repair import publish
        self.runtime.tick(wait=10)  # fixture writer, real Runtime receipt
        self.runtime.tick(wait=10)  # fixture ship, no actual publication
        chosen = self.controller.choose()
        self.controller.complete(chosen['job_id'], chosen['run_id'], {'outcome': 'failed', 'reason': 'verified spec gap'})
        self.controller.choose()
        before = self.controller.read()
        candidate = self.repair_candidate()
        result = publish(self.controller, before['revision'], candidate, self.approval(candidate))
        self.assertEqual(result['ready'], ['S9-01x:write'])
        self.assertEqual(result['jobs']['S9-01x:spec']['status'], 'pending')
        self.assertEqual(result['receipts'], before['receipts'])
        self.assertTrue(result['phase_history'])
        self.assertIsNone(result['case'])

    def test_prep_wait_is_not_a_coordinator_wake_and_open_resumes_existing_intent(self):
        (self.directory.parent/'lane-of').write_text('S9\n')
        prep = self.root/'.cook2/prep/S9'
        prep.parent.mkdir()
        prep.touch()
        self.assertEqual(self.runtime.tick(wait=1)['status'], 'waiting_preparation')
        self.assertEqual(self.controller.read()['coordinator_wakes'], 0)
        self.assertFalse((self.root/'executions.txt').exists())
        prep.unlink()
        self.assertEqual(self.runtime.tick(wait=10)['status'], 'progress')

    def test_parent_hold_and_global_slots_wait_without_reserving_a_spawn(self):
        from jev.controller import Controller
        from jev.runtime import Runtime
        brief = self.root/'parent-brief.md'
        brief.write_text('fixture')
        directory = self.root/'.cook2/S9/jev'
        c = Controller(self.root, directory, client=fixtures.First())
        c.register({'schema_version': 1, 'kind': 'sprint', 'target': 'S9', 'plan_revision': 1,
                    'execution_authorized': False, 'semantic_approval': 'leader commissioned', 'requirements_hash': 'a'*64,
                    'tasks': [{'id': 'S9-01', 'depends': [], 'complexity': 'low', 'risk': 'R1',
                               'footprint': ['apps/example/'], 'brief': {'path': brief.name, 'sha256': digest(brief.read_bytes())}}]})
        (directory/'config.json').write_text(json.dumps({'schema_version': 1, 'mode': 'active',
                                                       'scopes': ['leader', 'planning_return']}))
        for kind in ('brainstorm', 'plan', 'plan_check'):
            job = c.choose()
            c.complete(job['job_id'], job['run_id'], {'outcome': 'success', 'plan_sha256': 'b'*64, 'verdict': 'approve'})
        c.authorize(Controller._authorization_hash(c.read()))
        runtime = Runtime(self.root, directory, controller=c, worker=self.worker)
        self.addCleanup(runtime.stop)
        hold = directory.parent/'runner/hold'
        hold.parent.mkdir()
        hold.write_text(str(os.getpid()))
        self.assertEqual(runtime.tick(wait=10)['status'], 'waiting_hold')
        hold.unlink()
        helper = self.root/'scripts/cook2-lanes.sh'
        helper.parent.mkdir()
        helper.write_text('#!/bin/sh\nprintf "0 3 0\\n"\n')
        self.assertEqual(runtime.tick(wait=10)['status'], 'waiting_resources')
        self.assertEqual(c.read()['jobs']['S9-01:spawn']['attempts'], 0)
    def test_runner_callback_exact_identity_modes_stop_restart_no_duplicate(self):
        from jev.callbacks import Runner
        runner = Runner(self.root, 'S9-01', runtime=self.runtime)
        with self.assertRaises(ValueError):
            Runner(self.root, 'S9-02', directory=self.directory).step()
        for mode in ('off', 'shadow'):
            (self.directory/'config.json').write_text(json.dumps({'schema_version': 1, 'mode': mode, 'scopes': ['phase']}))
            self.assertEqual(runner.step()['ownership'], 'legacy')
        (self.directory/'config.json').write_text(json.dumps({'schema_version': 1, 'mode': 'active', 'scopes': ['phase']}))
        runner.runtime.stop()
        self.assertEqual(runner.step()['status'], 'paused')
        self.assertFalse((self.root/'executions.txt').exists())
        runner.runtime.supervisor.resume()
        for _ in range(40):
            result = Runner(self.root, 'S9-01', runtime=self.runtime).step(wait=10)
            if result['status'] == 'done':
                break
        self.assertEqual(result['status'], 'done', result)
        self.assertEqual(Runner(self.root, 'S9-01', runtime=self.runtime).step(probe=True)['status'], 'done')
        before = (self.root/'executions.txt').read_text()
        self.assertEqual(Runner(self.root, 'S9-01', runtime=self.runtime).step()['status'], 'done')
        self.assertEqual((self.root/'executions.txt').read_text(), before)

    def test_case_resolution_parks_registry_even_without_cli_and_restart(self):
        from jev.sessions import SessionRegistry
        chosen = self.controller.choose()
        self.controller.complete(chosen['job_id'], chosen['run_id'], {'outcome': 'failed', 'reason': 'gap'})
        self.controller.choose()
        view = self.controller.read()
        registry = SessionRegistry(self.directory/'sessions', 'S9-01')
        compat = dict(backend='opencode', provider='openai', model='gpt-6.1-sol', version='test', data_dir_identity='test')
        decision = registry.decide_wake(view['case']['id'], 1, compat, {'goal': 'fixture', 'plan': 'fixture', 'current_facts': 'gap'})
        registry.record_turn(decision['wake_id'], 'ses_fixture123', [{'type': 'step_start', 'part': {'id': 'call1'}}])
        self.controller.resolve_case(view['case']['id'], 'retry', view['revision'])
        self.assertEqual(registry.status(), 'asleep')
        self.assertEqual(registry.usage()['calls'], 1)

    def test_plan_content_revision_cas_hash_and_completed_history(self):
        from jev.repair import publish
        subprocess.run(['git', 'init', '-q', str(self.root)], check=True)
        subprocess.run(['git', '-C', str(self.root), '-c', 'user.name=Fixture', '-c',
                        'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'fixture'], check=True)
        head = subprocess.check_output(['git', '-C', str(self.root), 'rev-parse', 'HEAD'], text=True).strip()
        view = self.controller.read()
        manifest = copy.deepcopy(view['manifest'])
        manifest['plan_revision'] = 2
        text = 'Approved repaired phase b; retain AC-b and test expectations.'
        manifest['phases'][1]['prompt'] = {'path': 'prompt-S9-01b.md', 'sha256': digest(text.encode())}
        candidate = {'schema_version': 1, 'target': 'S9-01', 'base_plan_revision': 1,
                     'base_head_sha': head, 'reason': 'Verified missing instructions', 'manifest': manifest,
                     'contents': {'plan.md': 'Revised plan with unchanged requirements and AC-a, AC-b.', 'prompt-S9-01b.md': text}}
        approval = {'verdict': 'approve', 'candidate_sha256': digest(json.dumps(candidate, sort_keys=True).encode()),
                    'reviewed_sha': head, 'findings': []}
        with self.assertRaises(ValueError):
            publish(self.controller, view['revision'], candidate, {**approval, 'candidate_sha256': 'b'*64})
        self.assertEqual(self.controller.read()['revision'], view['revision'])
        result = publish(self.controller, view['revision'], candidate, approval)
        self.assertEqual(result['manifest']['plan_revision'], 2)
        active = result['active_plan']
        self.assertEqual((self.root/active['plan']['path']).read_text(), candidate['contents']['plan.md'])
        prompt = result['manifest']['phases'][1]['prompt']
        self.assertEqual((self.root/prompt['path']).read_text(), text)
        self.assertEqual(result['repair_count'], 1)
        self.assertEqual(result['manifest']['phases'][0], view['manifest']['phases'][0])
        with self.assertRaises(Conflict):
            publish(self.controller, view['revision'], candidate, approval)
        self.assertEqual(self.controller.read()['active_plan'], active)

    def test_disposal_keeps_durable_native_delete_intent_until_acknowledged(self):
        from jev.sessions import SessionRegistry
        r = SessionRegistry(self.directory/'sessions', 'S9-01')
        compat = dict(backend='opencode', provider='openai', model='gpt-6.1-sol', version='test', data_dir_identity='test')
        d = r.decide_wake('case1', 1, compat, {'goal': 'fixture', 'plan': 'fixture', 'current_facts': 'gap'})
        r.record_turn(d['wake_id'], 'ses_fixture123', [])
        r.park('case1', 1, 'event1')
        self.assertEqual(r.dispose(0, 0), 'ses_fixture123')
        again = SessionRegistry(self.directory/'sessions', 'S9-01')
        self.assertEqual(again.cleanup_requests(), [{'sid': 'ses_fixture123', 'compat': compat}])
        self.assertEqual(again.retained_ids(), [])
        again.deleted('ses_fixture123')
        self.assertEqual(again.cleanup_requests(), [])

    def test_prepared_task_inheritance_is_bound_to_authorized_parent_spawn(self):
        from jev.callbacks import inherit
        from jev.controller import Controller
        parent_dir = self.root/'.cook2/S9/jev'
        brief = self.root/'task-brief.md'
        brief.write_text('Task S9-01 fixture brief')
        manifest = {'schema_version': 1, 'kind': 'sprint', 'target': 'S9', 'plan_revision': 1,
                    'execution_authorized': False, 'semantic_approval': 'leader first', 'requirements_hash': 'b'*64,
                    'tasks': [{'id': 'S9-01', 'depends': [], 'complexity': 'low', 'risk': 'R1',
                               'brief': {'path': brief.name, 'sha256': digest(brief.read_bytes())}, 'footprint': ['apps/example/']}]}
        parent = Controller(self.root, parent_dir)
        parent.register(manifest)
        # Real controller transitions; external planning results are explicit fixtures.
        for kind in ('brainstorm', 'plan', 'plan_check'):
            j = parent.choose()
            receipt = {'outcome': 'success', 'plan_sha256': 'c'*64, 'verdict': 'approve'}
            parent.complete(j['job_id'], j['run_id'], receipt)
        parent_state = parent.read()
        with self.assertRaises(ValueError):
            inherit(self.root, 'S9-01', parent_dir, '0'*32)
        parent.authorize(Controller._authorization_hash(parent_state))
        selected = parent.choose()
        # Missing immutable plan evidence must never create a child registration/config.
        with self.assertRaises(ValueError):
            inherit(self.root, 'S9-01', parent_dir, selected['run_id'])
        self.assertEqual(self.controller.read()['manifest']['requirements_hash'], 'a'*64)

    def test_real_sourced_runner_probe_preserves_legacy_and_claims_only_scoped_active(self):
        script = Path(__file__).resolve().parent/'jev-runner.sh'
        source = script.parents[1].parent
        runner_dir = self.root/'.cook2/S9-01/runner'
        runner_dir.mkdir()
        command = 'SRC="$1"; WT="$2"; TARGET=S9-01; DIR="$3"; . "$1/scripts/wfcoc/jev-runner.sh"; jev_runner_probe'
        for scopes, expected in ((['model'], 0), (['phase'], 10)):
            (self.directory/'config.json').write_text(json.dumps({'schema_version': 1, 'mode': 'active', 'scopes': scopes}))
            result = subprocess.run(['bash', '-c', command, 'fixture', str(source), str(self.root), str(runner_dir)],
                                    text=True, capture_output=True)
            self.assertEqual(result.returncode, expected, result.stderr)
        self.assertFalse((self.root/'executions.txt').exists())

    def test_bootstrap_native_session_survives_normal_phase_boundary_without_wake(self):
        from jev.sessions import SessionRegistry
        registry = SessionRegistry(self.directory/'sessions', 'S9-01')
        compat = dict(backend='opencode', provider='openai', model='gpt-6.1-sol', version='test', data_dir_identity='test')
        registry.bootstrap('ses_bootstrap123', compat, [{'type': 'step_start', 'part': {'id': 'bootstrap'}}])
        self.runtime.tick(wait=10)
        self.assertEqual(registry.status(), 'asleep')
        self.assertEqual(registry.retained_ids(), ['ses_bootstrap123'])
        self.assertEqual(registry.usage()['calls'], 1)
        self.assertEqual(self.controller.read()['coordinator_wakes'], 0)
        self.assertEqual(self.controller.read()['jobs']['S9-01a:write']['attempts'], 1)
        with self.assertRaises(ValueError):
            registry.bootstrap('ses_wrong123', compat, [])

    def test_wfcoc_opt_out_and_native_rollback_do_not_launch_a_competing_coordinator(self):
        from jev.callbacks import Runner
        from jev.sessions import SessionRegistry
        runner = Runner(self.root, 'S9-01', runtime=self.runtime)
        (self.directory.parent/'flow').write_text('workflow-stable\n')
        self.assertEqual(runner.step()['ownership'], 'legacy')
        (self.directory.parent/'flow').write_text('wfcoc\n')
        registry = SessionRegistry(self.directory/'sessions', 'S9-01')
        compat = dict(backend='opencode', provider='openai', model='gpt-6.1-sol', version='test', data_dir_identity='test')
        wake = registry.decide_wake('case1', 1, compat, {'goal': 'fixture', 'plan': 'fixture', 'current_facts': 'gap'})
        from jev.jobs import Supervisor
        supervisor = Supervisor(self.root, self.directory/'coordinator-jobs')
        supervisor.submit(wake['wake_id'], ['/bin/sleep', '5'], str(self.root), timeout=10)
        supervisor.start(wake['wake_id'])
        self.addCleanup(lambda: supervisor.stop(wake['wake_id']))
        with patch.dict(os.environ, {'WFC_JEV_MODE': 'off'}):
            result = runner.step()
        self.assertEqual(result['ownership'], 'controller')
        self.assertEqual(result['status'], 'draining')
        self.assertFalse((self.root/'executions.txt').exists())

    def test_rollback_cancels_unsubmitted_intent_instead_of_stranding_or_starting_it(self):
        from jev.callbacks import Runner
        self.controller.choose()  # durable intent; simulated crash before Supervisor.submit
        with patch.dict(os.environ, {'WFC_JEV_MODE': 'off'}):
            runner = Runner(self.root, 'S9-01', runtime=self.runtime)
            runner.step()
            self.assertEqual(runner.step()['ownership'], 'legacy')
        self.assertFalse((self.root/'executions.txt').exists())

    def test_production_writer_consumes_immutable_prompt_after_real_branch_checkout(self):
        from jev.controller import Controller
        from jev.executor import Executor
        source = Path(__file__).resolve().parents[2]
        repo = self.root/'repo'
        repo.mkdir()
        def git(*args):
            return subprocess.check_output(['git', '-C', str(repo), *args], text=True, stderr=subprocess.DEVNULL).strip()
        git('init', '-q')
        git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-qm', 'seed')
        git('remote', 'add', 'origin', str(repo))
        head = git('rev-parse', 'HEAD')
        wt = self.root/'spamkt-cook2-context'
        git('worktree', 'add', '--detach', str(wt), head)
        for relative in ('scripts/wfcoc', 'scripts/workflow-stable'):
            shutil.copytree(source/relative, wt/relative, ignore=shutil.ignore_patterns('__pycache__'))
        shutil.copy2(source/'scripts/cook2-lib.sh', wt/'scripts/cook2-lib.sh')
        shutil.copy2(source/'scripts/smoke-zalo.sh', wt/'scripts/smoke-zalo.sh')
        shutil.copy2(source/'.gitignore', wt/'.gitignore')
        # Like cook2-runner.sh: the copied helper files are excluded (never footprint contamination of the phase).
        exclude = repo/'.git/info/exclude'
        exclude.parent.mkdir(parents=True, exist_ok=True)
        exclude.write_text('/scripts/\n/.gitignore\n')
        prompt = wt/'.cook2/DEMO-01/jev/revisions/r2/prompt-DEMO-01a.md'
        prompt.parent.mkdir(parents=True)
        prompt.write_text('Approved immutable prompt. Create demo.txt only.')
        phase = {**self.phases[0], 'id': 'DEMO-01a', 'branch': 'cook2/DEMO-01a', 'base': head,
                 'prompt': {'path': str(prompt.relative_to(wt)), 'sha256': digest(prompt.read_bytes())},
                 'allowed_paths': ['demo.txt']}
        directory = wt/'.cook2/DEMO-01/jev'
        c = Controller(wt, directory)
        c.register({**self.controller.read()['manifest'], 'target': 'DEMO-01', 'phases': [phase]})
        (directory/'config.json').write_text(json.dumps({'schema_version': 1, 'mode': 'active',
                                                       'scopes': ['phase', 'code_model'], 'profiles': ['claude_sonnet55']}))
        (directory/'task-brief.json').write_text(json.dumps({'task_id': 'DEMO-01', 'goal': 'fixture'}))
        job = c.choose()
        (directory/'jobs'/job['run_id']).mkdir(parents=True)
        binary_dir = self.root/'writer-bin'
        binary_dir.mkdir()
        (binary_dir/'claude').write_text('#!/usr/bin/env python3\nimport json,pathlib,sys\n'
            'assert "Approved immutable prompt" in sys.argv[sys.argv.index("-p")+1]\n'
            'pathlib.Path("demo.txt").write_text("fixture writer output")\n'
            'print(json.dumps({"type":"result","result":"fixture","usage":{},"is_error":False}))\n')
        (binary_dir/'make').write_text('#!/bin/sh\nexit 0\n')
        for file in binary_dir.iterdir():
            file.chmod(0o700)
        with patch.dict(os.environ, {'PATH': str(binary_dir)+os.pathsep+os.environ['PATH']}):
            try:
                result = Executor(wt, directory).execute(job['job_id'], job['run_id'])
            except ValueError:
                self.fail((directory/'jobs'/job['run_id']/'helper.log').read_text())
        self.assertEqual(result['outcome'], 'success')
        self.assertEqual(result['changed_files'], ['demo.txt'])
        context = json.loads((directory/'jobs'/job['run_id']/'context.json').read_text())
        self.assertEqual(context['phase_id'], 'DEMO-01a')
        self.assertEqual(subprocess.check_output(['git', '-C', str(wt), 'branch', '--show-current'], text=True).strip(), phase['branch'])
        self.assertFalse((wt/'.cook2/DEMO-01/prompt-DEMO-01a.md').exists())

    def test_completed_lane_reports_exact_gate_to_parent_once_and_keeps_other_events(self):
        from jev.callbacks import inherit, Runner
        from jev.controller import Controller
        from jev.planning import prepare
        from jev.routing import policy_hash
        parent_dir = self.root/'.cook2/S9/jev'
        brief = self.root/'commission.md'
        brief.write_text('Commissioned fixture task')
        task = {'id': 'S9-01', 'depends': [], 'complexity': 'low', 'risk': 'R1',
                'brief': {'path': brief.name, 'sha256': digest(brief.read_bytes())}, 'footprint': ['apps/example/']}
        parent = Controller(self.root, parent_dir)
        parent.register({'schema_version': 1, 'kind': 'sprint', 'target': 'S9', 'plan_revision': 1,
                         'execution_authorized': False, 'semantic_approval': 'leader commissioned',
                         'requirements_hash': 'b'*64, 'tasks': [task]})
        (parent_dir/'config.json').write_text(json.dumps({'schema_version': 1, 'mode': 'active',
            'scopes': ['leader', 'planning_return', 'phase']}))
        plan = copy.deepcopy(self.controller.read()['manifest'])
        plan.update(execution_authorized=False, requirements_hash=task['brief']['sha256'])
        contents = {'plan.md': 'Complete fixture plan'}
        for phase in plan['phases']:
            text = (self.root/phase['prompt']['path']).read_text()
            name = 'prompt-'+phase['id']+'.md'
            contents[name] = text
            phase['prompt'] = {'path': name, 'sha256': digest(text.encode())}
        planned = prepare(self.root, parent_dir, task, {'manifest': plan, 'contents': contents})
        for kind in ('brainstorm', 'plan', 'plan_check'):
            job = parent.choose()
            parent.complete(job['job_id'], job['run_id'], {'outcome': 'success', **planned, 'verdict': 'approve'})
        parent.authorize(Controller._authorization_hash(parent.read()))
        selected = parent.choose()
        child_root = self.root/'child'
        child_root.mkdir()
        child = inherit(child_root, 'S9-01', parent_dir, selected['run_id'])
        self.assertEqual(child['parent_origin']['spawn_run_id'], selected['run_id'])
        self.assertEqual(inherit(child_root, 'S9-01', parent_dir, selected['run_id'])['revision'], child['revision'])
        parent.complete(selected['job_id'], selected['run_id'], {'outcome': 'success'})
        parent.store.event('other-FIX', {'target': 'S9', 'task': 'S9-02', 'type': 'FIX'})
        (child_root/'.cook2/S9-01/flow').write_text('wfcoc\n')
        # Only the external helpers/gate are fixture results. Runtime, both
        # controllers, lane inheritance, parent callback and restart are real.
        worker = child_root/'fixture.py'
        worker.write_text(fixtures.WORKER.replace("r.update(gate_passed=True)",
            "r.update(gate_passed=True,head_sha=sha,gate_log_sha256='d'*64)"))
        from jev.runtime import Runtime
        c = Controller(child_root, child_root/'.cook2/S9-01/jev', client=fixtures.First())
        runtime = Runtime(child_root, c.directory, controller=c, worker=worker)
        self.addCleanup(runtime.stop)
        for _ in range(40):
            result = Runner(child_root, 'S9-01', runtime=runtime).step(wait=10)
            if result['status'] == 'done':
                break
        self.assertEqual(result['status'], 'done', result)
        state = parent.read()
        self.assertEqual(state['jobs']['S9-01:task_done']['status'], 'done')
        self.assertEqual(state['events']['other-FIX']['status'], 'pending')
        before = (child_root/'executions.txt').read_text()
        Runner(child_root, 'S9-01', runtime=runtime).step()
        self.assertEqual((child_root/'executions.txt').read_text(), before)

    def test_mixed_leader_slot_and_fix_are_selectively_consumed_and_replay_safe(self):
        from jev.callbacks import ingest_leader
        from jev.controller import Controller
        directory = self.root/'.cook2/S9/jev'
        brief = self.root/'brief.md'
        brief.write_text('fixture')
        c = Controller(self.root, directory)
        c.register({'schema_version': 1, 'kind': 'sprint', 'target': 'S9', 'plan_revision': 1,
                    'execution_authorized': False, 'semantic_approval': 'leader first', 'requirements_hash': 'a'*64,
                    'tasks': [{'id': 'S9-01', 'depends': [], 'brief': {'path': brief.name, 'sha256': digest(brief.read_bytes())},
                               'complexity': 'low', 'risk': 'R1', 'footprint': ['apps/example/']}]})
        lines = ['SLOT free=1 candidates=S9-01', 'FIX S9-02: verified external ownership gap']
        ingest_leader(c, lines)
        state = c.read()
        self.assertEqual(sorted(e['status'] for e in state['events'].values()), ['acked', 'pending'])
        self.assertEqual(len(state['cases']), 1)
        ingest_leader(c, lines)
        self.assertEqual(len(c.read()['cases']), 1)
        from jev.callbacks import Runner
        from jev.jobs import Supervisor
        (directory/'config.json').write_text(json.dumps({'schema_version': 1, 'mode': 'active',
                                                       'scopes': ['planning_return', 'leader']}))
        (directory.parent/'flow').write_text('wfcoc\n')
        supervisor = Supervisor(self.root, directory/'jobs')
        supervisor.drain()
        self.assertEqual(Runner(self.root, 'S9').step()['status'], 'paused')
        supervisor.resume()
        c.choose()
        state = c.read()
        c.resolve_case(state['case']['id'], 'resume', state['revision'])
        self.assertTrue(all(e['status'] == 'acked' for e in c.read()['events'].values()))


if __name__ == '__main__':
    unittest.main()
