"""Candidate-branch trial for S11-01 then S11-02 (serial, task-only), at the real helper/process boundary.

Real: git, bare origin, worktree, ship.sh, finish.sh, cook-merge-check.sh, trial-gate.sh, pr_risk.py, dispatch.sh/router/
receipts, jev-trial.py, jev-runner.sh, the Jev controller/store/supervisor/worker processes, and (TrialCorrection) the real
cook-local-ci.sh in COOK_CI_PLAN mode. Fake: only the `gh` and `claude` binaries (external services).
Honest seam: the flow tests (TrialFlow/TrialHelpers) replace the Docker-backed cook-local-ci.sh by a script stub that records the
COOK_CI_* arguments it was given; it does NOT prove a real task-tier verdict or result-file segregation. The real script is
exercised only for planning/refusal (COOK_CI_PLAN=1), which needs no Docker. The separate opt-in scripts/wfcoc/trial-docker-ci-check.sh runs the real task tier in Docker on an isolated fixture."""

import json
import os
from pathlib import Path
import subprocess
import sys
import unittest
from unittest.mock import patch

import test_jev_production as prod
from jev_prodfix import SLUG, grant_phase, sh

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
T1, T2 = 'S11-01', 'S11-02'
NOTE = 'docs/qa/prod-note.md'


def trial_cli(*args, env=None, cwd=None):
    return subprocess.run([sys.executable, str(HERE / 'jev-trial.py'), *args], capture_output=True, text=True,
                          env=env or os.environ.copy(), cwd=cwd, timeout=120)


class TrialBase(prod.Base):
    def tworld(self, target=T1, **kw):
        return self.world(trial=True, target=target, **kw)

    def tgrant(self, w, **over):
        return w.grant(phase=grant_phase(trial=True, branch=w.branch, allowed_paths=w.allowed,
                                         effects=['ship', 'finish']), **over)

    def start(self, w, grant=None):
        w.write(NOTE)
        w.mark_write_done()
        return self.runtime(w, grant or self.tgrant(w))

    def until_job(self, w, rt, name, statuses=('done', 'needs_decision')):
        return self.until(w, rt, lambda s: s['jobs'][w.phase_id + ':' + name]['status'] in statuses
                          or any(j['status'] == 'needs_decision' for j in s['jobs'].values()))

    def feature_tip(self, w):
        return sh('git', '--git-dir', str(w.bare), 'rev-parse', 'refs/heads/' + w.trial_branch, env=w.env)

    def trial_dir(self, w, target=None):
        return w.root / '.cook2' / (target or w.target) / 'trial'

    def ledger_rows(self, w):
        file = self.trial_dir(w) / 'merges.jsonl'
        return [json.loads(x) for x in file.read_text().splitlines()] if file.exists() else []

    def push_to_feature(self, w, name='later.md'):
        sh('git', 'fetch', '-q', 'origin', cwd=w.main, env=w.env)
        sh('git', 'switch', '-q', '-C', w.trial_branch, 'origin/' + w.trial_branch, cwd=w.main, env=w.env)
        (w.main / 'docs/qa' / name).write_text('later\n')
        sh('git', 'add', '-A', cwd=w.main, env=w.env)
        sh('git', 'commit', '-q', '-m', 'unrecorded work', cwd=w.main, env=w.env)
        sh('git', 'push', '-q', 'origin', w.trial_branch, cwd=w.main, env=w.env)
        sh('git', 'switch', '-q', 'dev', cwd=w.main, env=w.env)


class TrialFlow(TrialBase):
    def test_trial_task_ships_reviews_finishes_into_the_feature_base_and_gates_in_trial_mode(self):
        w = self.tworld()
        dev, base = w.remote_dev(), w.base_sha
        rt = self.start(w)
        state = self.until(w, rt, lambda s: s['status'] == 'done' or any(
            j['status'] == 'needs_decision' for j in s['jobs'].values()))
        self.assertEqual(state['status'], 'done', json.dumps(state.get('case'))[:500])
        finish = w.job('finish')
        self.assertEqual(finish['status'], 'done', finish.get('receipt'))
        receipt = finish['receipt']
        pr = w.gh_state()['prs'][0]
        tip = self.feature_tip(w)
        self.assertEqual((pr['state'], pr['base']), ('MERGED', w.trial_branch))
        self.assertEqual((receipt['publication_mode'], receipt['base'], receipt['merge_commit'], receipt['merged']),
                         ('trial', w.trial_branch, tip, True))
        self.assertEqual(w.remote_dev(), dev, 'a trial never writes dev')
        self.assertNotEqual(tip, base)
        self.assertEqual(sh('git', '--git-dir', str(w.bare), 'rev-parse', tip + '^', env=w.env), base)
        merges = w.gh_calls('pr', 'merge')
        self.assertEqual(len(merges), 1)
        self.assertIn('--match-head-commit', merges[0]['argv'])
        self.assertEqual(self.ledger_rows(w)[0]['merge_commit'], tip)
        self.assertEqual((self.ledger_rows(w)[0]['parent'], self.ledger_rows(w)[0]['pr']), (base, 1))

    def test_trial_gate_is_trial_mode_on_the_exact_feature_head_and_never_touches_production_state(self):
        w = self.tworld()
        rt = self.start(w)
        self.until(w, rt, lambda s: s['status'] == 'done' or any(j['status'] == 'needs_decision' for j in s['jobs'].values()))
        gate = w.controller.read()['jobs'][w.target + ':task_gate']
        self.assertEqual(gate['status'], 'done', gate.get('receipt'))
        tip = self.feature_tip(w)
        receipt = gate['receipt']
        self.assertEqual((receipt['publication_mode'], receipt['gate_mode'], receipt['head_sha']), ('trial', 'trial', tip))
        summary = json.loads((self.trial_dir(w) / 'task-gate.json').read_text())
        self.assertEqual((summary['mode'], summary['ok'], summary['sha'], summary['task']), ('trial', True, tip, T1))
        self.assertEqual((summary['tooling_sha'], summary['base_branch']), (w.tooling_sha, w.trial_branch))
        main = w.main
        for path in ('.cook2/done', '.cook/ci-red', '.cook/task-gate-green', '.cook/local-ci'):
            self.assertFalse((main / path).exists(), path)
        self.assertFalse((w.root / '.cook2' / 'gate-helper-ran').exists(), 'the production gate helper never ran')
        self.assertFalse((w.root / '.cook2' / T1 / 'task-gate.json').exists())
        log = (main / '.cook/trial-ci' / T1 / 'ci-calls.log').read_text().strip().splitlines()
        self.assertEqual(len(log), 1)
        tier, base_branch, sha, files = log[0].split('|')
        self.assertEqual((tier, base_branch, sha), ('task', w.trial_branch, tip))
        self.assertIn(NOTE, files)
        self.assertEqual(len(w.gh_calls('pr', 'create')), 1, 'no docs/done PR is opened by a trial')

    def test_trial_uses_the_r3_evidence_of_production_even_for_a_low_risk_phase(self):
        w = self.tworld(risk='R1')
        rt = self.start(w)
        self.until(w, rt, lambda s: s['jobs'][w.phase_id + ':finish']['status'] in ('done', 'needs_decision'))
        self.assertEqual((w.job('ship')['receipt']['risk'], w.job('finish')['status']), ('R3', 'done'))
        self.assertEqual(w.job('finish')['receipt']['gate'], '--auto R3')
        pr = w.gh_state()['prs'][0]
        head = pr['headRefOid']
        security = [b for b in pr['comments'] if b.startswith('[security-review %s]' % head[:7])]
        self.assertEqual(len(security), 1, pr['comments'])
        self.assertIn('Kết luận: sạch', security[0].splitlines())
        self.assertTrue(any('"risk"' in b for b in pr['comments']))
        self.assertEqual([w.job(k)['status'] for k in ('spec', 'review', 'risk', 'security')], ['done'] * 4)

    def test_unclean_or_missing_evidence_never_merges(self):
        for kind, mode in (('security', 'findings'), ('spec', 'findings'), ('risk', 'bad_enum'), ('review', 'stale')):
            with self.subTest(kind):
                w = self.tworld()
                w.claude_script(**{kind: mode})
                tip = self.feature_tip(w)
                rt = self.start(w)
                self.until(w, rt, lambda s: any(j['status'] == 'needs_decision' for j in s['jobs'].values())
                           or s['jobs'][w.phase_id + ':finish']['status'] == 'done')
                self.assertNotEqual(w.job('finish')['status'], 'done')
                self.assertEqual((len(w.gh_calls('pr', 'merge')), self.feature_tip(w), w.gh_state()['prs'][0]['state']),
                                 (0, tip, 'OPEN'))

    def test_unrecorded_descendant_of_the_feature_base_is_refused_before_any_merge(self):
        w = self.tworld()
        rt = self.start(w)
        self.until(w, rt, lambda s: all(s['jobs'][w.phase_id + ':' + k]['status'] == 'done'
                                        for k in ('spec', 'review', 'risk', 'security')))
        self.assertEqual(w.job('finish')['status'], 'pending')
        self.push_to_feature(w)
        moved = self.feature_tip(w)
        self.until(w, rt, lambda s: s['jobs'][w.phase_id + ':finish']['status'] in ('done', 'needs_decision'))
        self.assertEqual(w.job('finish')['status'], 'needs_decision')
        self.assertEqual((len(w.gh_calls('pr', 'merge')), self.feature_tip(w), self.ledger_rows(w)), (0, moved, []))
        self.assertIn('moved', json.dumps(w.job('finish').get('receipt')) + json.dumps(w.controller.read().get('case')))

    def test_a_landed_merge_is_adopted_after_a_crash_and_never_repeated(self):
        from jev import production
        from jev.executor import Executor
        w = self.tworld()
        rt = self.start(w)
        self.until(w, rt, lambda s: all(s['jobs'][w.phase_id + ':' + k]['status'] == 'done'
                                        for k in ('spec', 'review', 'risk', 'security')))
        grant = self.tgrant(w)
        state = w.controller.read()
        phase = state['manifest']['phases'][0]
        executor = Executor(w.root, w.directory, grant)
        for name in ('crash', 'again', 'third'):
            (w.directory / 'jobs' / name).mkdir(parents=True)
        with patch.object(production, '_merged_receipt', side_effect=RuntimeError('process died after the merge')):
            with self.assertRaises(RuntimeError):
                production.finish(executor, state, phase, w.directory / 'jobs' / 'crash', grant)
        self.assertEqual((w.gh_state()['prs'][0]['state'], len(w.gh_calls('pr', 'merge'))), ('MERGED', 1))
        self.assertEqual(self.ledger_rows(w), [], 'the crash happened before the merge was recorded')
        receipt = production.finish(executor, state, phase, w.directory / 'jobs' / 'again', grant)
        self.assertEqual((receipt['merged'], receipt['adopted'], receipt['publication_mode']), (True, True, 'trial'))
        again = production.finish(executor, state, phase, w.directory / 'jobs' / 'third', grant)
        self.assertEqual(again['merge_commit'], receipt['merge_commit'])
        self.assertEqual(len(w.gh_calls('pr', 'merge')), 1, 'the merge request is never repeated')
        self.assertEqual(len(self.ledger_rows(w)), 1)
        self.assertEqual(self.ledger_rows(w)[0]['merge_commit'], self.feature_tip(w))

    def test_a_merge_that_did_not_land_stays_ambiguous_and_is_never_repeated(self):
        w = self.tworld()
        w.inject(merge='noop')
        rt = self.start(w)
        self.until(w, rt, lambda s: s['jobs'][w.phase_id + ':finish']['status'] in ('done', 'needs_decision'))
        self.assertEqual(w.job('finish')['status'], 'needs_decision')
        self.assertEqual((len(w.gh_calls('pr', 'merge')), self.ledger_rows(w)), (1, []))
        case = w.controller.read()['case']
        w.controller.resolve_case(case['id'], 'retry', w.controller.read()['revision'])
        self.until(w, rt, lambda s: s['jobs'][w.phase_id + ':finish']['status'] in ('done', 'needs_decision')
                   and s['jobs'][w.phase_id + ':finish']['attempts'] >= 2)
        self.assertEqual(w.job('finish')['receipt']['outcome'], 'ambiguous')
        self.assertEqual((len(w.gh_calls('pr', 'merge')), w.gh_state()['prs'][0]['state']), (1, 'OPEN'))

    def test_trial_gate_refuses_an_inexact_head_or_failing_ci_without_marking_anything(self):
        for name in ('moved_head', 'red_ci'):
            with self.subTest(name):
                w = self.tworld()
                rt = self.start(w)
                self.until(w, rt, lambda s: s['jobs'][w.phase_id + ':finish']['status'] in ('done', 'needs_decision'))
                self.assertEqual(w.job('finish')['status'], 'done')
                if name == 'moved_head':
                    self.push_to_feature(w)
                else:
                    (w.main / '.cook').mkdir(exist_ok=True)
                    (w.main / '.cook/ci-fail').write_text('1')
                self.until(w, rt, lambda s: s['jobs'][w.target + ':task_gate']['status'] in ('done', 'needs_decision'))
                gate = w.controller.read()['jobs'][w.target + ':task_gate']
                self.assertEqual(gate['status'], 'needs_decision', gate.get('receipt'))
                self.assertNotEqual(w.controller.read().get('status'), 'done')
                for path in ('.cook2/done', '.cook/ci-red', '.cook/task-gate-green'):
                    self.assertFalse((w.main / path).exists(), path)
                if name == 'moved_head':
                    self.assertFalse((w.main / '.cook/trial-ci').exists(), 'CI never ran on an inexact head')

    def test_the_second_task_continues_from_the_first_tasks_merged_base(self):
        w = self.tworld(target=T2, trial_history=('docs/qa/s11-01-merged.md',))
        rt = self.start(w)
        state = self.until(w, rt, lambda s: s['status'] == 'done' or any(
            j['status'] == 'needs_decision' for j in s['jobs'].values()))
        self.assertEqual(state['status'], 'done', json.dumps(state.get('case'))[:500])
        tip = self.feature_tip(w)
        self.assertEqual(sh('git', '--git-dir', str(w.bare), 'rev-parse', tip + '^', env=w.env), w.base_sha)
        self.assertIn('docs/qa/s11-01-merged.md', sh('git', '--git-dir', str(w.bare), 'ls-tree', '-r', '--name-only', tip, env=w.env))
        self.assertEqual(self.ledger_rows(w)[0]['parent'], w.base_sha)

    def test_trial_phase_base_is_the_feature_base_not_origin_dev(self):
        from jev.executor import Executor
        w = self.tworld()
        executor = Executor(w.root, w.directory, self.tgrant(w))
        state = w.controller.read()
        phase = dict(state['manifest']['phases'][0])
        self.assertEqual(executor.phase_base(state, phase), 'origin/' + w.trial_branch)
        phase['base'] = 'origin/dev'  # a plan that never named a base inherits the explicit trial ref
        self.assertEqual(executor.phase_base(state, phase), 'origin/' + w.trial_branch)
        plain = Executor(w.root, w.directory, None)
        self.assertEqual(plain.phase_base(state, phase), 'origin/dev', 'production default is unchanged')


class TrialContext(TrialBase):
    def context(self, w, grant=None, **args):
        argv = ['context', '--root', str(w.root), '--target', w.target, '--grant', str(grant or self.tgrant(w))]
        for key, value in args.items():
            argv += ['--' + key, value]
        return trial_cli(*argv)

    def test_context_accepts_the_registered_base_and_reports_the_exact_tip(self):
        w = self.tworld()
        result = self.context(w, base=w.trial_branch, tooling=w.tooling_sha)
        self.assertEqual(result.returncode, 0, result.stderr)
        doc = json.loads(result.stdout)
        self.assertEqual((doc['tip'], doc['base_branch'], doc['tooling_sha']), (w.base_sha, w.trial_branch, w.tooling_sha))

    def test_context_refuses_unsafe_or_mismatched_trials(self):
        w = self.tworld()
        grant = self.tgrant(w)
        cases = {'base_arg': dict(base='dev'), 'tooling_arg': dict(tooling='a' * 40), 'other_branch': dict(base='feat/other')}
        for name, args in cases.items():
            with self.subTest(name):
                result = self.context(w, grant, **args)
                self.assertEqual(result.returncode, 2, result.stdout)
        other = self.tworld(target='S11-09')
        self.assertEqual(self.context(other).returncode, 2, 'only the known S11-01/S11-02 tasks')
        prod_world = self.world(target=T1)
        self.assertEqual(self.context(prod_world, prod_world.grant()).returncode, 2, 'a production grant is no trial context')

    def test_unrecorded_descendant_or_changed_tooling_are_refused(self):
        w = self.tworld()
        grant = self.tgrant(w)
        self.assertEqual(self.context(w, grant).returncode, 0)
        self.push_to_feature(w)
        result = self.context(w, grant)
        self.assertEqual(result.returncode, 2)
        self.assertIn('moved', result.stderr)
        w2 = self.tworld()
        sh('git', 'switch', '-q', w2.trial_branch, cwd=w2.main, env=w2.env)
        (w2.main / '.github/scripts/pr_risk.py').write_text('print("weakened")\n')
        sh('git', 'add', '-A', cwd=w2.main, env=w2.env)
        sh('git', 'commit', '-q', '-m', 'weaken the classifier', cwd=w2.main, env=w2.env)
        sh('git', 'push', '-q', 'origin', w2.trial_branch, cwd=w2.main, env=w2.env)
        w2.base_sha = sh('git', 'rev-parse', 'HEAD', cwd=w2.main, env=w2.env)
        result = self.context(w2, w2.grant(base_sha=w2.base_sha, tooling_sha=w2.tooling_sha,
                                           phases={w2.phase_id: grant_phase(trial=True, branch=w2.branch, allowed_paths=w2.allowed,
                                                                           effects=['ship', 'finish'])}))
        self.assertEqual(result.returncode, 2)
        self.assertIn('protected', result.stderr)

    def forge(self, w, **row):
        """A recorded trial merge on a REAL commit chain: parent -> one more commit on the feature base."""
        sh('git', 'switch', '-q', w.trial_branch, cwd=w.main, env=w.env)
        files = row.pop('files_on_disk', ['docs/qa/merged-1.md'])
        for name in files:
            (w.main / name).parent.mkdir(parents=True, exist_ok=True)
            (w.main / name).write_text('merged\n')
        sh('git', 'add', '-A', cwd=w.main, env=w.env)
        sh('git', 'commit', '-q', '-m', 'squash of PR 1 (#1)', cwd=w.main, env=w.env)
        sh('git', 'push', '-q', 'origin', w.trial_branch, cwd=w.main, env=w.env)
        merge = sh('git', 'rev-parse', 'HEAD', cwd=w.main, env=w.env)
        sh('git', 'switch', '-q', 'dev', cwd=w.main, env=w.env)
        entry = {'pr': 1, 'phase': w.phase_id, 'head': 'b' * 40, 'parent': w.base_sha, 'merge_commit': merge,
                 'files': sorted(files), 'mode': 'trial'}
        entry.update(row)
        directory = self.trial_dir(w)
        directory.mkdir(parents=True, exist_ok=True)
        (directory / 'merges.jsonl').write_text(json.dumps(entry) + '\n')
        return merge

    def test_base_movement_is_accepted_only_through_a_recorded_authorized_merge(self):
        w = self.tworld(allowed=('docs/qa/merged-1.md',))
        grant = self.tgrant(w)
        merge = self.forge(w)
        result = self.context(w, grant)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout)['tip'], merge)
        bad = {'parent_mismatch': dict(parent='c' * 40), 'files_not_the_commit': dict(files=['docs/qa/other.md']),
               'out_of_scope': dict(files_on_disk=['docs/qa/outside.md'], files=['docs/qa/outside.md']),
               'protected_file': dict(files_on_disk=['scripts/workflow-stable/ship.sh'], files=['scripts/workflow-stable/ship.sh'])}
        for name, change in bad.items():
            with self.subTest(name):
                w2 = self.tworld(allowed=('docs/qa/merged-1.md',))
                self.forge(w2, **change)
                result = self.context(w2, self.tgrant(w2))
                self.assertEqual(result.returncode, 2, result.stdout)

    def test_a_ledger_row_that_is_not_the_plain_child_of_the_previous_tip_is_refused(self):
        w = self.tworld(allowed=('docs/qa/merged-1.md',))
        grant = self.tgrant(w)
        merge = self.forge(w)
        sh('git', 'switch', '-q', w.trial_branch, cwd=w.main, env=w.env)
        (w.main / 'docs/qa/merged-2.md').write_text('x\n')
        sh('git', 'add', '-A', cwd=w.main, env=w.env)
        sh('git', 'commit', '-q', '-m', 'unrecorded', cwd=w.main, env=w.env)
        sh('git', 'push', '-q', 'origin', w.trial_branch, cwd=w.main, env=w.env)
        sh('git', 'switch', '-q', 'dev', cwd=w.main, env=w.env)
        self.assertEqual(self.context(w, grant).returncode, 2, 'the recorded merge is no longer the tip')


class TrialHelpers(TrialBase):
    def helper_env(self, w, **extra):
        env = {**w.env, 'COOK2_SPRINT': w.target, 'COOK2_TRIAL_GRANT': str(self.tgrant(w)),
               'COOK2_TRIAL_BASE': w.trial_branch, 'COOK2_TRIAL_TOOLING': w.tooling_sha}
        env.update(extra)
        return {k: v for k, v in env.items() if v is not None}

    def trial_ship(self, w):
        w.write(NOTE)
        env = self.helper_env(w, COOK2_PR_BASE=w.trial_branch)
        sh('bash', 'scripts/workflow-stable/ship.sh', w.target, w.phase_id, 'docs: add production note', 'summary',
           'review', 'n/a', '0', cwd=w.root, env=env)
        return w.gh_state()['prs'][-1]

    def run_check(self, w, args, **kw):
        sh('git', 'fetch', '-q', 'origin', cwd=w.root, env=w.env)
        script = sh('git', 'show', w.tooling_sha + ':scripts/cook-merge-check.sh', cwd=w.root, env=w.env)
        path = w.tmp / 'merge-check.sh'
        path.write_text(script)
        return subprocess.run(['bash', str(path), *args], cwd=w.root, env={**w.env, **kw}, capture_output=True, text=True,
                              timeout=120)

    def approve(self, w, pr):
        head = pr['headRefOid']
        state = w.gh_state()
        state['prs'][0]['comments'].append('[security-review %s]\nOK\nKết luận: sạch' % head[:7])
        (w.bin / 'gh-state.json').write_text(json.dumps(state))
        return head

    def test_ship_sh_in_trial_context_opens_a_pr_against_the_feature_base_and_diffs_against_it(self):
        w = self.tworld()
        pr = self.trial_ship(w)
        self.assertEqual((pr['base'], pr['head']), (w.trial_branch, w.branch))
        self.assertIn('Quy mô: 1 file', pr['body'], 'the size is measured against the feature base, not dev')

    def test_trial_ship_refuses_a_forged_or_partial_trial_context_before_any_effect(self):
        w = self.tworld()
        w.write(NOTE)
        cases = {'no_tooling': dict(COOK2_TRIAL_TOOLING=None), 'dev_base': dict(COOK2_TRIAL_BASE='dev'),
                 'main_base': dict(COOK2_TRIAL_BASE='main'), 'phase_branch': dict(COOK2_TRIAL_BASE='cook2/x'),
                 'wrong_tooling': dict(COOK2_TRIAL_TOOLING='a' * 40), 'wrong_pr_base': dict(COOK2_PR_BASE='dev'),
                 'other_target': dict(COOK2_SPRINT='S11-02')}
        for name, extra in cases.items():
            with self.subTest(name):
                env = self.helper_env(w, **{'COOK2_PR_BASE': w.trial_branch, **extra})
                result = subprocess.run(['bash', 'scripts/workflow-stable/ship.sh', w.target, w.phase_id, 't', 's', 'r',
                                         'n/a', '0'], cwd=w.root, env=env, capture_output=True, text=True, timeout=120)
                self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertEqual((len(w.gh_calls('pr', 'create')), w.remote_branch()), (0, None))

    def test_finish_sh_refuses_an_invalid_trial_context_before_any_github_call(self):
        w = self.tworld()
        for name, extra in {'dev_base': dict(COOK2_TRIAL_BASE='dev'), 'partial': dict(COOK2_TRIAL_TOOLING=None),
                            'other_target': dict(COOK2_SPRINT='S11-02')}.items():
            with self.subTest(name):
                env = self.helper_env(w, COOK2_GATE='--auto R3', COOK2_REVIEWED='a' * 40, **extra)
                result = subprocess.run(['bash', 'scripts/workflow-stable/finish.sh', w.target, w.phase_id, '1', 'review'],
                                        cwd=w.root, env=env, capture_output=True, text=True, timeout=120)
                self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertEqual(w.gh_calls('pr', 'merge') + w.gh_calls('pr', 'comment'), [])

    def test_merge_check_in_trial_mode_requires_the_feature_base_the_pinned_tooling_and_the_r3_evidence(self):
        w = self.tworld()
        pr = self.trial_ship(w)
        head = self.approve(w, pr)
        base = ['1', '--auto', 'R3', '--reviewed', head]
        tip = ['--base-tip', self.feature_tip(w)]
        ok = self.run_check(w, base + ['--base', w.trial_branch, '--tooling', w.tooling_sha] + tip)
        self.assertEqual(ok.returncode, 0, ok.stdout + ok.stderr)
        self.assertRegex(ok.stdout, r'^OK #1 ')
        cases = {'default_base_is_dev': base, 'base_mismatch': base + ['--base', 'feat/other', '--tooling', w.tooling_sha] + tip,
                 'no_tooling': base + ['--base', w.trial_branch] + tip,
                 'bad_tooling': base + ['--base', w.trial_branch, '--tooling', 'f' * 40] + tip,
                 'dev_as_trial_base': base + ['--base', 'dev', '--tooling', w.tooling_sha] + tip,
                 'not_r3': ['1', '--auto', 'R2', '--reviewed', head, '--base', w.trial_branch, '--tooling', w.tooling_sha] + tip}
        for name, args in cases.items():
            with self.subTest(name):
                result = self.run_check(w, args)
                self.assertNotEqual(result.returncode, 0, result.stdout)
                self.assertNotRegex(result.stdout, r'^OK ')

    def test_merge_check_trial_refuses_a_pr_that_touches_protected_tooling(self):
        w = self.tworld()
        w.write(NOTE)
        w.write('.github/protected-probe.yml', 'x: 1\n')
        env = self.helper_env(w, COOK2_PR_BASE=w.trial_branch)
        sh('bash', 'scripts/workflow-stable/ship.sh', w.target, w.phase_id, 't', 's', 'r', 'n/a', '0', cwd=w.root, env=env)
        head = self.approve(w, w.gh_state()['prs'][0])
        result = self.run_check(w, ['1', '--auto', 'R3', '--reviewed', head, '--base', w.trial_branch, '--tooling', w.tooling_sha,
                                    '--base-tip', self.feature_tip(w)])
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('protected', result.stdout)

    def test_merge_check_default_is_unchanged_for_production(self):
        w = self.world(target=T1)
        w.ship_manually()
        head = w.head()
        state = w.gh_state()
        state['prs'][0]['comments'].append('[security-review %s]\nOK\nKết luận: sạch' % head[:7])
        (w.bin / 'gh-state.json').write_text(json.dumps(state))
        ok = subprocess.run(['bash', 'scripts/cook-merge-check.sh', '1', '--auto', 'R3', '--reviewed', head], cwd=w.root,
                            env=w.env, capture_output=True, text=True, timeout=120)
        self.assertEqual(ok.returncode, 0, ok.stdout + ok.stderr)
        refused = subprocess.run(['bash', 'scripts/cook-merge-check.sh', '1', '--auto', 'R3', '--reviewed', head, '--base', 'dev'],
                                 cwd=w.root, env=w.env, capture_output=True, text=True, timeout=120)
        self.assertNotEqual(refused.returncode, 0, 'production never accepts an explicit trial argument set')

    def test_local_ci_is_parameterised_without_changing_its_defaults(self):
        w = self.tworld()
        plan = {**w.env, 'COOK_CI_PLAN': '1', 'COOK_CI_TIER': 'task', 'COOK_CI_FILES': NOTE}
        out = w.main / '.cook/trial-ci/x'
        trial = subprocess.run(['bash', str(REPO / 'scripts/cook-local-ci.sh'), w.base_sha], cwd=w.main,
                               env={**plan, 'COOK_CI_BASE_BRANCH': w.trial_branch, 'COOK_CI_OUT': str(out)},
                               capture_output=True, text=True, timeout=120)
        self.assertEqual(trial.returncode, 0, trial.stdout + trial.stderr)
        self.assertTrue(out.is_dir())
        self.assertFalse((w.main / '.cook/local-ci').exists(), 'trial results never share the production cache')
        bad = subprocess.run(['bash', str(REPO / 'scripts/cook-local-ci.sh'), w.base_sha], cwd=w.main,
                             env={**plan, 'COOK_CI_OUT': '/tmp/elsewhere'}, capture_output=True, text=True, timeout=120)
        self.assertNotEqual(bad.returncode, 0, 'an output directory outside the checkout cache is refused')
        default = subprocess.run(['bash', str(REPO / 'scripts/cook-local-ci.sh'), w.base_sha], cwd=w.main, env=plan,
                                 capture_output=True, text=True, timeout=120)
        self.assertEqual(default.returncode, 0, default.stdout + default.stderr)
        self.assertTrue((w.main / '.cook/local-ci').is_dir())


class TrialRunner(TrialBase):
    def test_new_layout_is_discoverable_and_preserves_registered_legacy_trial(self):
        w = self.tworld()
        dedicated = w.main.with_name(w.main.name + '-wfcoc-jev-s11-01')
        legacy = w.main.with_name(w.main.name + '-cook2-s11-01')
        def locate(*args):
            return sh('bash', '-c', '. "$1"; shift; cook2_control_wt "$@"', 'fixture',
                      str(REPO / 'scripts/cook2-lib.sh'), T1, *args, cwd=w.main, env=w.env)
        self.assertEqual(locate(), str(legacy))
        self.assertEqual(locate('explicit-grant'), str(dedicated))
        config = legacy / '.cook2' / T1 / 'trial/config.json'
        config.parent.mkdir(parents=True, exist_ok=True)
        config.write_text('{}')
        self.assertEqual(locate('explicit-grant'), str(legacy))
        w.git('worktree', 'add', '-q', '--detach', str(dedicated), w.tooling_sha)
        self.assertEqual(locate(), str(dedicated))
        result = trial_cli('reuse', '--main', str(w.main), '--wt', str(dedicated), '--target', T1,
                           '--ref', w.base_sha)
        self.assertEqual(result.returncode, 0, result.stderr)

    def src(self):
        return str(REPO)

    def run_start(self, w, wt, extra_env=None, target=None, grant=None):
        env = {**w.env, **(extra_env or {})}
        env.setdefault('WFC_TRIAL_GRANT', str(grant or self.tgrant(w)))
        env.setdefault('WFC_FLOW', '1')
        command = ('SRC="$1"; MAIN="$2"; WT="$3"; TARGET="$4"; . "$1/scripts/wfcoc/trial-runner.sh"; '
                   'trial_runner_start || exit $?; printf "REF=%s GRANT=%s\\n" "$TRIAL_REF" "$TRIAL_GRANT"')
        return subprocess.run(['bash', '-c', command, 'fixture', self.src(), str(w.main), str(wt), target or w.target],
                              env=env, capture_output=True, text=True, timeout=120)

    def test_new_trial_target_picks_the_candidate_base_from_the_grant_not_origin_dev(self):
        w = self.tworld()
        result = self.run_start(w, w.tmp / 'spamkt-cook2-s11-01-new')
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('REF=' + w.base_sha, result.stdout)

    def test_trial_refuses_an_arbitrary_cook2_base_other_targets_and_lanes(self):
        w = self.tworld()
        wt = w.tmp / 'spamkt-cook2-s11-01-new'
        cases = {'cook2_base': ({'COOK2_BASE': 'dev'}, None), 'lane': ({'COOK2_LANE_OF': 'S11'}, None),
                 'not_wfcoc': ({'WFC_FLOW': ''}, None), 'other_target': ({}, 'S11-03')}
        for name, (env, target) in cases.items():
            with self.subTest(name):
                result = self.run_start(w, wt, env, target)
                self.assertNotEqual(result.returncode, 0, result.stdout)
        self.assertFalse(wt.exists())

    def prepared(self, w, **cfg):
        """Run register on the existing fixture worktree like the runner does after the checkout exists."""
        w.directory.joinpath('config.json').write_text(json.dumps({'schema_version': 1, 'mode': 'active',
                                                                    'scopes': cfg.get('scopes', ['phase'])}))
        return trial_cli('register', '--root', str(w.root), '--target', w.target, '--grant', str(self.tgrant(w)))

    def test_register_binds_the_grant_and_writes_the_sticky_trial_namespace(self):
        w = self.tworld()
        result = self.prepared(w)
        self.assertEqual(result.returncode, 0, result.stderr)
        config = json.loads((self.trial_dir(w) / 'config.json').read_text())
        self.assertEqual((config['target'], config['base_branch'], config['tooling_sha']), (T1, w.trial_branch, w.tooling_sha))
        self.assertEqual(Path(trial_cli('config', '--root', str(w.root), '--target', w.target).stdout.strip()),
                         Path(config['grant_file']))
        self.assertEqual(self.prepared(w).returncode, 0, 'idempotent')
        self.assertTrue((w.directory / 'publication-registration.json').exists())

    def test_register_refuses_an_inactive_phase_scope_and_a_different_existing_trial(self):
        w = self.tworld()
        self.assertEqual(self.prepared(w, scopes=['model']).returncode, 2)
        self.assertEqual(self.prepared(w).returncode, 0)
        grant = w.grant('other.json', phase=grant_phase(trial=True, branch=w.branch, allowed_paths=w.allowed,
                                                         effects=['ship', 'finish']), tooling_sha=w.base_sha)
        changed = trial_cli('register', '--root', str(w.root), '--target', w.target, '--grant', str(grant))
        self.assertEqual(changed.returncode, 2, 'a target already running another trial is refused')

    def test_reuse_moves_a_clean_detached_ancestor_forward_and_preserves_existing_plans(self):
        w = self.tworld()
        sh('git', 'switch', '-q', '--detach', w.tooling_sha, cwd=w.root, env=w.env)
        plan = w.root / '.cook2' / T1 / 'plan.md'
        plan.write_text('existing plan\n')
        before = (w.directory / 'state.json').read_text()
        result = trial_cli('reuse', '--main', str(w.main), '--wt', str(w.root), '--target', T1, '--ref', w.base_sha)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(w.head(), w.base_sha)
        self.assertEqual((plan.read_text(), (w.directory / 'state.json').read_text()), ('existing plan\n', before))

    def test_reuse_refuses_dirty_live_or_mismatched_worktrees(self):
        def worktree(name):
            w = self.tworld()
            sh('git', 'switch', '-q', '--detach', w.tooling_sha, cwd=w.root, env=w.env)
            return w

        w = worktree('dirty')
        (w.root / 'docs/qa/dirty.md').write_text('x\n')
        self.assertEqual(trial_cli('reuse', '--main', str(w.main), '--wt', str(w.root), '--target', T1,
                                   '--ref', w.base_sha).returncode, 2)
        w = worktree('branch')
        sh('git', 'switch', '-q', w.branch, cwd=w.root, env=w.env)
        self.assertEqual(trial_cli('reuse', '--main', str(w.main), '--wt', str(w.root), '--target', T1,
                                   '--ref', w.base_sha).returncode, 2)
        w = worktree('live')
        lock = w.root / '.cook2' / T1 / 'runner' / 'lock'
        lock.mkdir(parents=True)
        (lock / 'pid').write_text(str(os.getpid()))
        self.assertEqual(trial_cli('reuse', '--main', str(w.main), '--wt', str(w.root), '--target', T1,
                                   '--ref', w.base_sha).returncode, 2)
        w = worktree('diverged')
        (w.root / 'docs/qa/own.md').write_text('own\n')
        sh('git', 'add', '-A', cwd=w.root, env=w.env)
        sh('git', 'commit', '-q', '-m', 'own work', cwd=w.root, env=w.env)
        self.assertEqual(trial_cli('reuse', '--main', str(w.main), '--wt', str(w.root), '--target', T1,
                                   '--ref', w.base_sha).returncode, 2, 'HEAD is not an ancestor of the candidate base')
        w = worktree('wrong_name')
        other = w.tmp / 'not-the-target'
        sh('git', 'worktree', 'add', '-q', '--detach', str(other), w.tooling_sha, cwd=w.main, env=w.env)
        self.assertEqual(trial_cli('reuse', '--main', str(w.main), '--wt', str(other), '--target', T1,
                                   '--ref', w.base_sha).returncode, 2)

    def test_runner_loop_reports_trial_completion_and_never_closes_the_lane_as_done(self):
        w = self.tworld()
        rt = self.start(w)
        self.until(w, rt, lambda s: s['status'] == 'done' or any(j['status'] == 'needs_decision' for j in s['jobs'].values()))
        self.assertEqual(w.controller.read()['status'], 'done')
        self.assertEqual(trial_cli('register', '--root', str(w.root), '--target', w.target, '--grant', str(self.tgrant(w))).returncode, 0)
        (w.root / '.cook2' / T1 / 'flow').write_text('wfcoc\n')
        (w.root / '.cook2' / T1 / 'runner').mkdir(parents=True, exist_ok=True)
        command = ('SRC="$1"; WT="$2"; TARGET="$3"; DIR="$4"; POLL=0; log() { echo "LOG $*"; }; '
                   'close_lane() { echo "CLOSE $*"; }; trial_complete() { echo "TRIAL $*"; exit 0; }; wt_orphaned() { return 1; }; '
                   '. "$1/scripts/wfcoc/jev-runner.sh"; jev_runner_loop')
        result = subprocess.run(['bash', '-c', command, 'fixture', str(REPO), str(w.root), T1, str(w.root / '.cook2' / T1 / 'runner')],
                                env={**w.env}, capture_output=True, text=True, timeout=120)
        self.assertIn('TRIAL', result.stdout, result.stdout + result.stderr)
        self.assertNotIn('CLOSE', result.stdout)
        complete = json.loads((self.trial_dir(w) / 'complete.json').read_text())
        self.assertEqual((complete['target'], complete['mode']), (T1, 'trial'))
        self.assertFalse((w.main / '.cook2/done').exists())

    def test_production_done_state_still_closes_the_lane_as_done(self):
        w = self.world(target=T1)
        with w.controller.store._lock():
            state = w.controller.store._read()
            for job in state['jobs'].values():
                job['status'] = 'done'
            state['status'] = 'done'
            w.controller.store._write(state)
        (w.root / '.cook2' / T1 / 'flow').write_text('wfcoc\n')
        (w.root / '.cook2' / T1 / 'runner').mkdir(parents=True, exist_ok=True)
        command = ('SRC="$1"; WT="$2"; TARGET="$3"; DIR="$4"; POLL=0; log() { echo "LOG $*"; }; '
                   'close_lane() { echo "CLOSE $*"; exit 0; }; trial_complete() { echo "TRIAL $*"; exit 0; }; wt_orphaned() { return 1; }; '
                   '. "$1/scripts/wfcoc/jev-runner.sh"; jev_runner_loop')
        result = subprocess.run(['bash', '-c', command, 'fixture', str(REPO), str(w.root), T1, str(w.root / '.cook2' / T1 / 'runner')],
                                env={**w.env}, capture_output=True, text=True, timeout=120)
        self.assertIn('CLOSE done', result.stdout, result.stdout + result.stderr)
        self.assertNotIn('TRIAL', result.stdout)

    def test_phase_wrapper_inherits_the_explicit_trial_ref_not_origin_dev(self):
        base = 'feat/jev-trial-base'
        script = str(REPO / 'scripts/wfcoc/phase-wfcoc.sh')
        env = {**os.environ, 'COOK2_SPRINT': T1}
        for given in ('', 'dev', 'origin/dev', 'origin/' + base):
            with self.subTest(given):
                result = subprocess.run(['bash', script, T1, T1 + 'a', 'cook2/x', given, '--print-base'], env={**env, 'WFC_TRIAL_BASE': base},
                                        capture_output=True, text=True, cwd=REPO, timeout=60)
                self.assertEqual((result.returncode, result.stdout.strip()), (0, 'origin/' + base), result.stderr)
        result = subprocess.run(['bash', script, T1, T1 + 'a', 'cook2/x', 'origin/main', '--print-base'],
                                env={**env, 'WFC_TRIAL_BASE': base}, capture_output=True, text=True, cwd=REPO, timeout=60)
        self.assertNotEqual(result.returncode, 0, 'a trial never branches from another base')
        result = subprocess.run(['bash', script, T1, T1 + 'a', 'cook2/x', '', '--print-base'], env=env, capture_output=True,
                                text=True, cwd=REPO, timeout=60)
        self.assertEqual(result.stdout.strip(), 'origin/dev', 'production default is unchanged')

    def test_runner_script_is_syntactically_valid_and_wires_the_trial_entry(self):
        for rel in ('scripts/cook2-runner.sh', 'scripts/cook2-launch.sh', 'scripts/wfcoc/trial-runner.sh', 'scripts/wfcoc/jev-runner.sh',
                    'scripts/workflow-stable/trial-gate.sh', 'scripts/workflow-stable/common.sh'):
            self.assertEqual(subprocess.run(['bash', '-n', str(REPO / rel)], capture_output=True, text=True).returncode, 0, rel)
        makefile = (REPO / 'Makefile').read_text()
        self.assertIn('WFC_TRIAL_GRANT', makefile)


class TrialCorrection(TrialBase):
    """Correction pass 1: template, restart of a registered post-ship phase, real local CI and base-tip binding."""

    def test_publication_template_for_a_low_risk_trial_phase_loads_back_as_a_grant(self):
        from jev import production
        w = self.tworld()
        state = w.controller.read()
        self.assertEqual(state['manifest']['phases'][0]['risk'], 'R1')
        doc = production.template(state, SLUG, production.TRIAL, w.trial_branch, w.base_sha, w.tooling_sha)
        self.assertEqual({p['max_gate'] for p in doc['phases'].values()}, {'R3'})
        file = w.private / 'template-grant.json'
        file.write_text(json.dumps(doc))
        file.chmod(0o600)
        grant = production.load_grant(w.root, str(file), state)
        self.assertEqual((grant['mode'], grant['target']), (production.TRIAL, w.target))
        prod = production.template(state, SLUG)
        self.assertEqual({p['max_gate'] for p in prod['phases'].values()}, {'R1'}, 'production keeps the phase risk')

    # --- restart of a registered trial -------------------------------------------------------------------
    def post_ship(self, w):
        rt = self.start(w)
        self.until(w, rt, lambda s: all(s['jobs'][w.phase_id + ':' + k]['status'] == 'done'
                                        for k in ('spec', 'review', 'risk', 'security')))
        self.assertEqual(w.job('finish')['status'], 'pending')  # the old process is simply gone: nothing of it is live
        self.assertEqual(trial_cli('register', '--root', str(w.root), '--target', w.target,
                                   '--grant', str(self.tgrant(w))).returncode, 0)
        return w.head()

    def restart(self, w):
        return TrialRunner.run_start(self, w, w.root)

    src = TrialRunner.src

    def test_restart_of_a_clean_registered_post_ship_phase_resumes_untouched_and_finishes_once(self):
        w = self.tworld()
        head = self.post_ship(w)
        self.assertEqual(w.git('branch', '--show-current'), w.branch)
        result = self.restart(w)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual((w.git('branch', '--show-current'), w.head()), (w.branch, head), 'approved phase work is never reset or detached')
        rt = self.runtime(w, self.tgrant(w))
        state = self.until(w, rt, lambda s: s['status'] == 'done' or any(j['status'] == 'needs_decision' for j in s['jobs'].values()))
        self.assertEqual(state['status'], 'done', json.dumps(state.get('case'))[:400])
        self.assertEqual(len(w.gh_calls('pr', 'merge')), 1)
        self.assertEqual(len(self.ledger_rows(w)), 1)

    def test_restart_refuses_attached_branches_that_do_not_match_the_registered_phase(self):
        def case(name):
            w = self.tworld()
            self.post_ship(w)
            return w

        w = case('dirty')
        (w.root / 'docs/qa/prod-note.md').write_text('edited after review\n')
        self.assertNotEqual(self.restart(w).returncode, 0)
        w = case('extra_commit')
        w.write('docs/qa/prod-note.md', 'changed after review\n')
        w.commit_all('after review')
        self.assertNotEqual(self.restart(w).returncode, 0, 'HEAD is no longer the shipped head')
        w = case('other_branch')
        sh('git', 'switch', '-q', '-c', 'cook2/arbitrary', cwd=w.root, env=w.env)
        self.assertNotEqual(self.restart(w).returncode, 0)
        w = case('no_state')
        grant = self.tgrant(w)
        (w.directory / 'state.json').unlink()
        self.assertNotEqual(TrialRunner.run_start(self, w, w.root, grant=grant).returncode, 0,
                            'no matching registered state: an attached branch is refused')

    def test_restart_refuses_live_helpers_at_the_real_marker_paths(self):
        marks = {
            'runner_lock': lambda w: ((w.root / '.cook2' / T1 / 'runner' / 'lock').mkdir(parents=True),
                                      (w.root / '.cook2' / T1 / 'runner' / 'lock' / 'pid').write_text(str(os.getpid()))),
            'running_marker': lambda w: ((w.root / '.cook2' / T1 / 'running').mkdir(parents=True),
                                         (w.root / '.cook2' / T1 / 'running' / str(os.getpid())).write_text('')),
            'single_lock_symlink': lambda w: ((w.root / '.cook2' / T1).mkdir(parents=True, exist_ok=True),
                                              os.symlink(str(os.getpid()), str(w.root / '.cook2' / T1 / 'lock-phase'))),
            'single_lock_dir': lambda w: ((w.root / '.cook2' / T1 / 'lock-phase').mkdir(parents=True),
                                          (w.root / '.cook2' / T1 / 'lock-phase' / 'pid').write_text(str(os.getpid()))),
        }
        for name, mark in marks.items():
            with self.subTest(name):
                w = self.tworld()
                self.post_ship(w)
                self.assertEqual(self.restart(w).returncode, 0, 'baseline: idle restart is accepted')
                mark(w)
                refused = self.restart(w)
                self.assertNotEqual(refused.returncode, 0, name)
                self.assertIn('live', refused.stderr)

    # --- real cook-local-ci.sh ---------------------------------------------------------------------------
    def real_ci(self, w, sha, **env):
        return subprocess.run(['bash', str(REPO / 'scripts/cook-local-ci.sh'), sha], cwd=w.main, capture_output=True, text=True,
                              env={**w.env, 'COOK_CI_PLAN': '1', **env}, timeout=120)

    def test_real_local_ci_plans_against_the_candidate_base_and_refuses_one_sided_overrides(self):
        w = self.tworld()
        sh('git', 'fetch', '-q', 'origin', cwd=w.main, env=w.env)
        sh('git', 'switch', '-q', '-C', w.trial_branch, 'origin/' + w.trial_branch, cwd=w.main, env=w.env)
        (w.main / 'scripts').mkdir(exist_ok=True)
        (w.main / 'scripts/feature-only.sh').write_text('echo feature\n')
        sh('git', 'add', '-A', cwd=w.main, env=w.env)
        sh('git', 'commit', '-q', '-m', 'feature work already in the candidate base', cwd=w.main, env=w.env)
        sh('git', 'push', '-q', 'origin', w.trial_branch, cwd=w.main, env=w.env)
        (w.main / 'docs/qa/trial-note.md').write_text('note\n')
        sh('git', 'add', '-A', cwd=w.main, env=w.env)
        sh('git', 'commit', '-q', '-m', 'docs only task work', cwd=w.main, env=w.env)
        sha = sh('git', 'rev-parse', 'HEAD', cwd=w.main, env=w.env)
        out = w.main / '.cook/trial-ci/x'
        trial = {'COOK_CI_BASE_BRANCH': w.trial_branch, 'COOK_CI_OUT': str(out)}
        on_feature = self.real_ci(w, sha, **trial)
        self.assertEqual(on_feature.returncode, 0, on_feature.stdout + on_feature.stderr)
        self.assertIn('mode=docs', on_feature.stdout, 'against the candidate base only the docs file differs')
        on_dev = self.real_ci(w, sha)
        self.assertIn('mode=full', on_dev.stdout, 'against dev the feature script is part of the diff (production default unchanged)')
        task = self.real_ci(w, sha, COOK_CI_TIER='task', COOK_CI_FILES='docs/qa/trial-note.md', **trial)
        self.assertIn('mode=task', task.stdout)
        self.assertTrue(out.is_dir())
        self.assertEqual(sorted(p.name for p in (w.main / '.cook/local-ci').glob('*')) if (w.main / '.cook/local-ci').exists() else [], [],
                         'trial results never share the production cache')
        for name, env in {'base_without_out': {'COOK_CI_BASE_BRANCH': w.trial_branch}, 'out_without_base': {'COOK_CI_OUT': str(out)},
                          'dev_base': {'COOK_CI_BASE_BRANCH': 'dev', 'COOK_CI_OUT': str(out)}}.items():
            with self.subTest(name):
                refused = self.real_ci(w, sha, **env)
                self.assertEqual(refused.returncode, 2, refused.stdout)
                self.assertNotIn('mode=', refused.stdout)

    # --- the gate binds the validated accepted tip --------------------------------------------------------
    def finish_env(self, w, head):
        return self.helper_env(w, COOK2_GATE='--auto R3', COOK2_REVIEWED=head, COOK2_NO_MERGE=None)

    helper_env = TrialHelpers.helper_env
    trial_ship = TrialHelpers.trial_ship
    approve = TrialHelpers.approve
    run_check = TrialHelpers.run_check

    def test_unrecorded_base_movement_between_preflight_and_gate_refuses_before_any_merge(self):
        w = self.tworld()
        pr = self.trial_ship(w)
        head = self.approve(w, pr)
        before = self.feature_tip(w)
        w.inject(advance_base=True)
        result = subprocess.run(['bash', 'scripts/workflow-stable/finish.sh', w.target, w.phase_id, '1', 'review text'], cwd=w.root,
                                env=self.finish_env(w, head), capture_output=True, text=True, timeout=180)
        self.assertNotEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertNotEqual(self.feature_tip(w), before, 'the injected movement happened')
        self.assertEqual(w.gh_calls('pr', 'merge'), [], result.stdout + result.stderr)
        self.assertEqual(self.ledger_rows(w), [])

    def test_merge_check_requires_the_validated_tip_and_refuses_any_other_base_state(self):
        w = self.tworld()
        pr = self.trial_ship(w)
        head = self.approve(w, pr)
        base = ['1', '--auto', 'R3', '--reviewed', head, '--base', w.trial_branch, '--tooling', w.tooling_sha]
        self.assertNotEqual(self.run_check(w, base).returncode, 0, 'a trial check without the validated tip is refused')
        ok = self.run_check(w, base + ['--base-tip', self.feature_tip(w)])
        self.assertEqual(ok.returncode, 0, ok.stdout + ok.stderr)
        stale = self.run_check(w, base + ['--base-tip', w.tooling_sha])
        self.assertNotEqual(stale.returncode, 0)
        self.assertIn('tip', stale.stdout)



class TrialColdRestart(TrialBase):
    """Correction pass 2: a cold `make wfcoc` restart after GitHub merged but before the authorized-merge ledger row was
    appended. Bootstrap reconciles ONLY the recorded exact finish intent of this grant/manifest/PR/head/files/parent."""

    src = TrialRunner.src

    def crashed_after_merge(self, w):
        from jev import production
        from jev.executor import Executor
        rt = self.start(w)
        self.until(w, rt, lambda s: all(s['jobs'][w.phase_id + ':' + k]['status'] == 'done'
                                        for k in ('spec', 'review', 'risk', 'security')))
        grant = self.tgrant(w)  # the old process is simply gone (killed, not drained): nothing of it is live
        self.assertEqual(trial_cli('register', '--root', str(w.root), '--target', w.target, '--grant', str(grant)).returncode, 0)
        state = w.controller.read()
        (w.directory / 'jobs' / 'crash').mkdir(parents=True)
        with patch.object(production, '_merged_receipt', side_effect=RuntimeError('process died after the merge')):
            with self.assertRaises(RuntimeError):
                production.finish(Executor(w.root, w.directory, grant), state, state['manifest']['phases'][0],
                                  w.directory / 'jobs' / 'crash', grant)
        self.assertEqual((w.gh_state()['prs'][0]['state'], len(w.gh_calls('pr', 'merge')), self.ledger_rows(w)), ('MERGED', 1, []))
        return grant

    def cold_start(self, w, grant):
        return TrialRunner.run_start(self, w, w.root, extra_env={'WFC_TRIAL_GRANT': ''}, grant=grant)

    def intents(self, w):
        file = w.directory / 'publication' / (w.phase_id + '.jsonl')
        return file, [json.loads(x) for x in file.read_text().splitlines()]

    def test_cold_restart_after_merge_before_ledger_row_records_once_and_finishes_without_a_second_merge(self):
        w = self.tworld()
        grant = self.crashed_after_merge(w)
        merged = self.feature_tip(w)
        calls_before = len(w.gh_calls())
        result = self.cold_start(w, grant)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn('REF=' + merged, result.stdout)
        self.assertEqual([r['merge_commit'] for r in self.ledger_rows(w)], [merged])
        mutating = [c['argv'] for c in w.gh_calls()[calls_before:] if c['argv'][:2] not in (['pr', 'view'], ['repo', 'view'], ['pr', 'list'])]
        self.assertEqual(mutating, [], 'bootstrap reconciliation only reads GitHub')
        again = self.cold_start(w, grant)
        self.assertEqual(again.returncode, 0, again.stderr)
        self.assertEqual(len(self.ledger_rows(w)), 1, 'reconciled exactly once')
        rt = self.runtime(w, grant)
        state = self.until(w, rt, lambda s: s['status'] == 'done' or any(j['status'] == 'needs_decision' for j in s['jobs'].values()))
        self.assertEqual(state['status'], 'done', json.dumps(state.get('case'))[:400])
        self.assertTrue(w.job('finish')['receipt']['adopted'])
        self.assertEqual((len(w.gh_calls('pr', 'merge')), len(self.ledger_rows(w))), (1, 1), 'never re-merged, recorded once')

    def test_cold_restart_refuses_forged_mismatched_or_foreign_merges(self):
        def forge(field, value):
            def change(w):
                file, rows = self.intents(w)
                file.write_text(''.join(json.dumps({**r, field: value} if r.get('effect') == 'finish' else r) + '\n' for r in rows))
            return change

        def drop_intent(w):
            file, rows = self.intents(w)
            file.write_text(''.join(json.dumps(r) + '\n' for r in rows if r.get('effect') != 'finish'))

        cases = {
            'no_intent_foreign_merge': drop_intent,
            'other_head': forge('head', '0' * 40),
            'other_grant': forge('grant_sha256', 'f' * 64),
            'other_manifest': forge('manifest_hash', 'e' * 64),
            'other_parent': forge('from_tip', '1' * 40),
            'other_files': forge('paths', ['docs/qa/other.md']),
            'descendant_on_top': lambda w: self.push_to_feature(w),
        }
        for name, change in cases.items():
            with self.subTest(name):
                w = self.tworld()
                grant = self.crashed_after_merge(w)
                change(w)
                result = self.cold_start(w, grant)
                self.assertNotEqual(result.returncode, 0, name)
                self.assertIn('not adopted', result.stderr, name)
                self.assertEqual(self.ledger_rows(w), [], name)
                self.assertEqual(len(w.gh_calls('pr', 'merge')), 1, name)


if __name__ == '__main__':
    unittest.main()
