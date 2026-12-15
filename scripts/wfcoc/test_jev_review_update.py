"""Accepted trial findings return to the writer; real git/GitHub-fixture publication and R3 gates."""
import copy
import json
from unittest.mock import patch

from jev import production
from jev.executor import Executor, pin_context
from jev.state import Conflict
from test_jev_trial import TrialBase, NOTE


class ReviewUpdate(TrialBase):
    def findings(self, kind='review', **kwargs):
        w = self.tworld(**kwargs)
        grant = self.tgrant(w)
        production.register(w.root, w.directory, grant, w.controller.read())
        w.claude_script(**{kind: 'findings'})
        rt = self.start(w, grant)
        self.until(w, rt, lambda s: s['jobs'][w.phase_id + ':' + kind]['status'] == 'needs_decision')
        rt.tick(wait=0)  # deliver the decision once
        return w, rt, grant

    def accept(self, w):
        state = w.controller.read()
        return w.controller.resolve_case(state['case']['id'], 'fix', state['revision'], {
            'reviewed_sha': w.head(), 'findings': [{'path': NOTE, 'finding': 'The note is incorrect.',
                'verification': NOTE + ':1 inspected on this SHA; regression must assert corrected text.'}]})

    def write_fix(self, w, grant, fix=lambda w: w.write(NOTE, 'corrected note\n')):
        action = w.controller.choose()
        self.assertEqual(action['job_id'], w.phase_id + ':write')
        executor = Executor(w.root, w.directory, grant)
        run = w.directory / 'jobs' / action['run_id']
        run.mkdir(parents=True)

        def writer(argv, env, log):
            self.assertEqual(argv[1], 'scripts/wfcoc/phase-wfcoc.sh')
            self.assertEqual(env['WFC_FIX_ROUND'], '1')
            context = pin_context(w.root, w.directory, action['job_id'], action['run_id'])
            with open(context) as stream:
                self.assertIn('The note is incorrect.', stream.read())
            fix(w)
            return 'VERIFY: pass after writer\n'

        with patch.object(executor, 'call', side_effect=writer):
            receipt = executor.execute(action['job_id'], action['run_id'])
        w.controller.complete(action['job_id'], action['run_id'], receipt)

    def test_accepted_findings_update_same_pr_and_rerun_all_exact_head_gates(self):
        w, rt, grant = self.findings('security')  # all earlier R3 reviews already succeeded
        old = w.head()
        before = copy.deepcopy(w.controller.read())
        state = self.accept(w)
        self.assertEqual(state['ready'], [w.phase_id + ':write'])
        self.assertEqual(state['review_updates'][0]['jobs'], before['jobs'])
        for kind in ('ship', 'spec', 'review', 'risk', 'security', 'finish'):
            job = state['jobs'][w.phase_id + ':' + kind]
            self.assertEqual(job['status'], 'pending')
            self.assertNotIn('receipt', job)
            self.assertEqual(job['attempts'], before['jobs'][job['id']]['attempts'])
        self.write_fix(w, grant)
        w.claude_script()
        state = self.until(w, rt, lambda s: s['status'] == 'done' or bool(s.get('case')))
        self.assertEqual(state['status'], 'done', state.get('case'))
        shipped = w.job('ship')['receipt']
        new = shipped['head_sha']
        self.assertNotEqual(old, new)
        self.assertEqual(w.git('rev-parse', new + '^'), old)
        self.assertEqual(shipped['pr'], 1)
        self.assertEqual(len(w.gh_calls('pr', 'create')), 1)
        for kind in ('spec', 'review', 'risk', 'security', 'finish'):
            self.assertEqual(w.job(kind)['receipt']['reviewed_sha'], new)
        self.assertEqual(state['jobs'][w.target + ':task_gate']['receipt']['head_sha'], self.feature_tip(w))
        rows = w.ledger_rows()
        self.assertTrue(any(r['effect'] == 'update' and r['stage'] == 'outcome' and r['settled'] for r in rows))

    def test_fix_denies_ambiguous_authorization_pr_or_ancestry_before_reset(self):
        for bad in ('revoked', 'changed_grant', 'remote_moved', 'duplicate_pr', 'closed_pr', 'local_dirty', 'no_intent'):
            with self.subTest(bad):
                w, _, grant = self.findings()
                if bad == 'revoked':
                    production.revoke(w.directory)
                elif bad == 'changed_grant':
                    doc = json.loads(grant.read_text())
                    doc['phases'][w.phase_id]['effects'] = ['finish']
                    grant.write_text(json.dumps(doc))
                elif bad == 'remote_moved':
                    sha = w.git('commit-tree', w.head() + '^{tree}', '-p', w.head(), '-m', 'external')
                    w.git('push', '-q', 'origin', sha + ':refs/heads/' + w.branch)
                elif bad in ('duplicate_pr', 'closed_pr'):
                    facts = w.gh_state()
                    if bad == 'duplicate_pr':
                        facts['prs'].append({**facts['prs'][0], 'number': 2})
                    else:
                        facts['prs'][0]['state'] = 'CLOSED'
                    (w.bin / 'gh-state.json').write_text(json.dumps(facts))
                elif bad == 'local_dirty':
                    w.write(NOTE, 'unaccepted edit\n')
                else:
                    w.ledger.unlink()
                before = w.controller.read()
                with self.assertRaises((ValueError, Conflict)):
                    self.accept(w)
                self.assertEqual(w.controller.read(), before)
                self.assertEqual(len(w.gh_calls('pr', 'create')), 1)

    def test_fix_is_cas_bound_and_requires_verified_in_scope_findings(self):
        w, _, _ = self.findings()
        state = w.controller.read()
        for decision in (None, {'reviewed_sha': '0' * 40, 'findings': []},
                         {'reviewed_sha': w.head(), 'findings': [{'path': 'docs/other.md',
                          'finding': 'bad', 'verification': 'checked'}]}):
            with self.assertRaises((ValueError, Conflict)):
                w.controller.resolve_case(state['case']['id'], 'fix', state['revision'], decision)
        with self.assertRaises(Conflict):
            w.controller.resolve_case(state['case']['id'], 'fix', state['revision'] - 1, {})
        self.assertEqual(w.controller.read(), state)

    def test_fix_preserves_retry_guard_and_attempt_budget(self):
        w, _, _ = self.findings()
        state = w.controller.read()
        with self.assertRaisesRegex(Conflict, 'new reviewed head'):
            w.controller.resolve_case(state['case']['id'], 'retry', state['revision'])
        with w.controller.store._lock():
            data = w.controller.store._read()
            data['jobs'][w.phase_id + ':write']['attempts'] = 3
            w.controller.store._write(data)
        with self.assertRaisesRegex(Conflict, 'budget'):
            self.accept(w)

    def test_writer_rechecks_grant_and_exact_pr_before_running(self):
        w, _, grant = self.findings()
        self.accept(w)
        action = w.controller.choose()
        grant.unlink()
        executor = Executor(w.root, w.directory, grant)
        with patch.object(executor, 'call') as writer:
            with self.assertRaises((ValueError, OSError)):
                executor.execute(action['job_id'], action['run_id'])
            writer.assert_not_called()

    def interrupted_fix(self):
        from jev.quota import QuotaExhausted
        w, _, grant = self.findings()
        self.accept(w)
        first = w.controller.choose()
        (w.directory/'jobs'/first['run_id']).mkdir(parents=True)
        executor = Executor(w.root, w.directory, grant)

        def interrupted(argv, env, log):
            pin_context(w.root, w.directory, first['job_id'], first['run_id'])
            w.write(NOTE, 'partial repair before quota\n')
            raise QuotaExhausted({'outcome': 'quota', 'availability': {
                'provider': 'claude', 'model': 'sonnet', 'role': 'code', 'observed_at': 100,
                'expires_at': 200, 'job_id': first['job_id'], 'job_run_id': first['run_id']}})

        with patch.object(executor, 'call', side_effect=interrupted), self.assertRaises(QuotaExhausted) as failed:
            executor.execute(first['job_id'], first['run_id'])
        w.controller.complete(first['job_id'], first['run_id'], failed.exception.receipt)
        w.controller.clock = lambda: 100
        w.controller.choose()
        state = w.controller.read()
        w.controller.resolve_case(state['case']['id'], 'wait_quota', state['revision'])
        w.controller.clock = lambda: 201
        resumed = w.controller.choose()
        (w.directory/'jobs'/resumed['run_id']).mkdir(parents=True)
        return w, grant, executor, resumed

    def test_quota_interrupted_repair_resumes_the_exact_partial_tree_without_spending_a_fix_round(self):
        w, _, executor, resumed = self.interrupted_fix()

        def continued(argv, env, log):
            self.assertEqual(env['COOK2_RESUME_KIND'], 'continue')
            self.assertEqual(env['WFC_FIX_ROUND'], '1')
            pin_context(w.root, w.directory, resumed['job_id'], resumed['run_id'])
            self.assertEqual((w.root/NOTE).read_text(), 'partial repair before quota\n')
            w.write(NOTE, 'completed repair\n')
            return 'VERIFY: pass after writer\n'

        with patch.object(executor, 'call', side_effect=continued):
            receipt = executor.execute(resumed['job_id'], resumed['run_id'])
        state = w.controller.complete(resumed['job_id'], resumed['run_id'], receipt)
        self.assertEqual(state['jobs'][resumed['job_id']]['status'], 'done')
        self.assertEqual(state['jobs'][resumed['job_id']]['attempts'], 2)
        self.assertEqual(len(state['review_updates']), 1)
        self.assertEqual(state['jobs'][w.phase_id+':finish']['status'], 'pending')

    def test_interrupted_repair_still_rejects_contamination_or_changed_authority_at_both_boundaries(self):
        for bad in ('partial_changed', 'out_of_scope', 'staged', 'remote_moved', 'revoked', 'missing_checkpoint'):
            with self.subTest(bad=bad):
                w, grant, executor, action = self.interrupted_fix()
                if bad == 'partial_changed':
                    w.write(NOTE, 'unrelated change after quota\n')
                elif bad == 'out_of_scope':
                    w.write('docs/other.md', 'outside footprint\n')
                elif bad == 'staged':
                    w.git('add', NOTE)
                elif bad == 'remote_moved':
                    sha = w.git('commit-tree', w.head()+'^{tree}', '-p', w.head(), '-m', 'external')
                    w.git('push', '-q', 'origin', sha+':refs/heads/'+w.branch)
                elif bad == 'revoked':
                    grant.unlink()
                else:
                    with w.controller.store._lock():
                        data = w.controller.store._read()
                        previous = data['jobs'][action['job_id']]['quota_resume_from']
                        data['receipts'][previous].pop('writer_checkpoint')
                        w.controller.store._write(data)
                with patch.object(executor, 'call') as writer:
                    with self.assertRaises((ValueError, OSError, Conflict)):
                        executor.execute(action['job_id'], action['run_id'])
                    writer.assert_not_called()
                with self.assertRaises((ValueError, OSError, Conflict)):
                    pin_context(w.root, w.directory, action['job_id'], action['run_id'])
                self.assertEqual(w.job('finish')['status'], 'pending')

    def ship_fix(self, w, grant):
        action = w.controller.choose()
        self.assertEqual(action['job_id'], w.phase_id + ':ship')
        run = w.directory / 'jobs' / action['run_id']
        run.mkdir(parents=True)
        return Executor(w.root, w.directory, grant), w.controller.read(), run, action

    def test_repair_can_remove_an_added_path_from_the_pr_diff(self):
        replacement = 'docs/qa/replacement.md'
        w, _, grant = self.findings(allowed=(NOTE, replacement))
        self.accept(w)
        self.write_fix(w, grant, lambda w: (w.root / NOTE).rename(w.root / replacement))
        executor, state, run, _ = self.ship_fix(w, grant)
        receipt = production.ship(executor, state, w.phase, run, grant)
        self.assertEqual(receipt['changed_files'], [replacement])
        self.assertEqual(receipt['pr'], 1)

    def test_push_response_loss_adopts_only_exact_prepared_head_without_second_push(self):
        w, _, grant = self.findings()
        self.accept(w)
        self.write_fix(w, grant)
        executor, state, run, _ = self.ship_fix(w, grant)
        original = production.Tools.run
        pushes = []

        def lost_response(tools, argv, **kwargs):
            result = original(tools, argv, **kwargs)
            if argv[:2] == ['git', 'push']:
                pushes.append(argv)
                raise ValueError('connection lost after push')
            return result

        with patch.object(production.Tools, 'run', new=lost_response):
            with self.assertRaisesRegex(ValueError, 'connection lost'):
                production.ship(executor, state, w.phase, run, grant)
        new = w.head()
        self.assertEqual(w.remote_branch(), new)
        with patch.object(production.Tools, 'run', new=lost_response):
            receipt = production.ship(executor, state, w.phase, run, grant)
        self.assertEqual((receipt['head_sha'], receipt['pr'], receipt['adopted']), (new, 1, True))
        self.assertEqual(len(pushes), 1)
        self.assertNotIn('--force', pushes[0])
        self.assertFalse(any(arg.startswith('+') for arg in pushes[0]))
        # Receipt collection after settlement is also idempotent.
        self.assertEqual(production.ship(executor, state, w.phase, run, grant)['head_sha'], new)

    def test_unknown_update_intent_never_repeats_even_when_nothing_is_visible(self):
        w, _, grant = self.findings()
        self.accept(w)
        self.write_fix(w, grant)
        executor, state, run, _ = self.ship_fix(w, grant)
        update = state['review_updates'][-1]
        history = production.Ledger(w.directory, w.phase_id)
        history.intent('update', 'lost-run', case_id=update['case_id'], pr=1,
                       from_head=update['shipped']['head_sha'], **update['binding'])
        old = w.head()
        with patch.object(production.Tools, 'git', wraps=production.Tools(executor.root, w.env).git) as git:
            receipt = production.ship(executor, state, w.phase, run, grant)
        self.assertEqual(receipt['outcome'], 'ambiguous')
        self.assertEqual(w.head(), old)
        self.assertFalse(any(c.args[0] in ('add', 'commit', 'push') for c in git.call_args_list))

    def test_unchanged_writer_result_and_remote_movement_cannot_update(self):
        for bad in ('unchanged', 'remote_moved', 'non_descendant'):
            with self.subTest(bad):
                w, _, grant = self.findings()
                self.accept(w)
                if bad == 'unchanged':
                    action = w.controller.choose()
                    w.controller.complete(action['job_id'], action['run_id'], {
                        'outcome': 'success', 'head_sha': w.head(), 'verified_light': True, 'changed_files': [NOTE]})
                else:
                    self.write_fix(w, grant)
                if bad == 'remote_moved':
                    sha = w.git('commit-tree', w.head() + '^{tree}', '-p', w.head(), '-m', 'external')
                    w.git('push', '-q', 'origin', sha + ':refs/heads/' + w.branch)
                elif bad == 'non_descendant':
                    w.git('reset', '--hard', w.base_sha)
                    w.write(NOTE, 'replacement history\n')
                    w.commit_all()
                    with w.controller.store._lock():
                        data = w.controller.store._read()
                        data['jobs'][w.phase_id + ':write']['receipt']['head_sha'] = w.head()
                        w.controller.store._write(data)
                executor, state, run, _ = self.ship_fix(w, grant)
                before = (w.head(), w.remote_branch())
                with self.assertRaises((ValueError, Conflict)):
                    production.ship(executor, state, w.phase, run, grant)
                self.assertEqual((w.head(), w.remote_branch()), before)

    def test_task_lifetime_fix_budget_cannot_be_reset_by_job_retries(self):
        w, _, _ = self.findings()
        with w.controller.store._lock():
            data = w.controller.store._read()
            data['review_updates'] = [{'phase': 'previous-phase'}, {'phase': 'previous-phase'}]
            w.controller.store._write(data)
        with self.assertRaisesRegex(Conflict, 'budget'):
            self.accept(w)

    def test_registration_revocation_blocks_an_already_selected_writer(self):
        w, _, grant = self.findings()
        self.accept(w)
        action = w.controller.choose()
        production.revoke(w.directory)
        executor = Executor(w.root, w.directory, grant)
        with patch.object(executor, 'call') as writer:
            with self.assertRaisesRegex((ValueError, Conflict), 'registered'):
                executor.execute(action['job_id'], action['run_id'])
            writer.assert_not_called()
