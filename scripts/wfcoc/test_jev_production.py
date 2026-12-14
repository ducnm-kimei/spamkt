"""Production ship/finish publication at the real helper/process boundary.

Real: git, bare origin, worktree, ship.sh, finish.sh, cook-merge-check.sh, pr_risk.py, dispatch.sh/router/receipts,
Jev controller/store/supervisor/worker processes. Fake: only the `gh` and `claude` binaries (external services).
"""
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

from jev.artifacts import write_json
from jev.context import digest
from jev_prodfix import BRANCH, PHASE, SLUG, TARGET, World, grant_phase, sh

HERE = Path(__file__).resolve().parent
HOSTILE = {'COOK2_GATE': '--owner', 'COOK2_NO_MERGE': '1', 'COOK2_PR_BASE': 'main', 'COOK2_REVIEWED': '0' * 40,
           'COOK2_HELPERS': '/nonexistent/evil', 'COOK_CI_PER_PR': '1', 'WFC_MODEL': 'haiku', 'WFC_PROVIDER': 'x',
           'COOK2_BASE': 'main', 'COOK2_TRAILER': 'x'}


# A trial only ever runs the two named S11 tasks (scripts/wfcoc/jev/trial.py TARGETS), so its fixtures use one of them.
TTARGET, TPHASE = 'S11-01', 'S11-01a'


class Base(unittest.TestCase):
    def world(self, **kw):
        if kw.get('trial'):
            kw.setdefault('target', TTARGET)
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        w = World(tmp.name, **kw)
        patcher = patch.dict(os.environ, w.apply_env(HOSTILE))
        patcher.start()
        self.addCleanup(patcher.stop)
        self.runtimes = getattr(self, 'runtimes', [])
        return w

    def runtime(self, w, grant):
        rt = w.runtime(grant)
        self.addCleanup(lambda: (rt.stop(), None))
        return rt

    def until(self, w, rt, done, limit=80):
        """Tick until `done(state)`; fail fast on a boundary that is not progress."""
        for _ in range(limit):
            state = w.controller.read()
            if done(state):
                return state
            result = rt.tick(wait=10)
            if result['status'] in ('escalated', 'needs_leader_decision', 'paused'):
                state = w.controller.read()
                if done(state):
                    return state
                raise AssertionError('stopped at %s: %s' % (result['status'], json.dumps(state.get('case'))[:600]))
            if result['status'] == 'needs_task_decision' and done(w.controller.read()):
                return w.controller.read()
        raise AssertionError('limit reached')

    def ship_done(self, w, rt):
        return self.until(w, rt, lambda s: s['jobs'][w.phase_id + ':ship']['status'] in ('done', 'needs_decision'))

    def receipt(self, w, kind):
        return w.job(kind).get('receipt', {})

    def retry(self, w, rt, kind):
        case = w.controller.read()['case']
        w.controller.resolve_case(case['id'], 'retry', w.controller.read()['revision'])
        return self.until(w, rt, lambda s: s['jobs'][w.phase_id + ':' + kind]['status'] in ('done', 'needs_decision'))

    def prepare(self, w):
        w.write('docs/qa/prod-note.md')
        w.mark_write_done()
        return w.head()


class ProductionShip(Base):
    def test_authorized_ship_runs_real_ship_sh_and_receipts_exact_github_facts(self):
        w = self.world()
        base = self.prepare(w)
        rt = self.runtime(w, w.grant())
        state = self.ship_done(w, rt)
        job = state['jobs'][w.phase_id + ':ship']
        self.assertEqual(job['status'], 'done', job.get('receipt'))
        receipt = job['receipt']
        head = w.head()
        self.assertNotEqual(head, base, 'real ship.sh must have committed the approved note')
        self.assertEqual((receipt['pr'], receipt['head_sha'], receipt['changed_files']), (1, head, ['docs/qa/prod-note.md']))
        self.assertEqual(w.remote_branch(), head)
        self.assertEqual((receipt['publication_mode'], receipt['repository'], receipt['branch']), ('production', SLUG, BRANCH))
        pr = w.gh_state()['prs'][0]
        self.assertEqual((pr['base'], pr['head'], pr['headRefOid']), ('dev', BRANCH, head),
                         'hostile COOK2_PR_BASE must not reach ship.sh')
        self.assertEqual(len(w.gh_calls('pr', 'create')), 1)

    def test_hostile_git_and_shell_environment_never_reaches_helpers_or_executor_git(self):
        w = self.world()
        self.prepare(w)
        evil = w.tmp / 'evil.sh'
        evil.write_text('touch %s/pwned\n' % w.tmp)
        with patch.dict(os.environ, {'GIT_DIR': '/nonexistent', 'GIT_WORK_TREE': '/nonexistent', 'BASH_ENV': str(evil),
                                     'GIT_SSH_COMMAND': 'false', 'GIT_CONFIG_COUNT': '1',
                                     'GIT_CONFIG_KEY_0': 'core.hooksPath', 'GIT_CONFIG_VALUE_0': str(w.tmp)}):
            rt = self.runtime(w, w.grant())
            job = self.ship_done(w, rt)['jobs'][w.phase_id + ':ship']
        self.assertEqual(job['status'], 'done', job.get('receipt'))
        self.assertFalse((w.tmp / 'pwned').exists())

    def test_no_grant_denies_ship_without_any_effect(self):
        w = self.world()
        base = self.prepare(w)
        rt = self.runtime(w, None)
        job = self.ship_done(w, rt)['jobs'][PHASE + ':ship']
        self.assertEqual(job['status'], 'needs_decision')
        self.assertIn('publication authorization required', job['receipt']['reason'])
        self.assertEqual((w.remote_branch(), w.head(), len(w.gh_calls('pr', 'create'))), (None, base, 0))

    def test_manifest_or_plan_authorization_alone_grants_nothing(self):
        w = self.world()
        base = self.prepare(w)
        self.assertTrue(w.controller.read()['manifest']['execution_authorized'])
        rt = self.runtime(w, None)
        self.assertEqual(self.ship_done(w, rt)['jobs'][PHASE + ':ship']['status'], 'needs_decision')
        self.assertEqual((w.remote_branch(), w.head()), (None, base))

    def test_mismatched_or_unsafe_grants_are_rejected_before_any_effect(self):
        cases = {
            'target': dict(target='OTHER-01'), 'manifest': dict(manifest_hash='b' * 64),
            'repository': dict(repository='evil/repo'), 'main_base': dict(base_branch='main'),
            'action': dict(action='one_demo_pr_close_without_merge'), 'schema': dict(schema_version=1),
            'extra_key': dict(extra='x'), 'no_phase': dict(phases={}),
            'branch': dict(phases={PHASE: grant_phase(branch='cook2/OTHER')}),
            'scope': dict(phases={PHASE: grant_phase(allowed_paths=['docs/'])}),
            'base': dict(phases={PHASE: grant_phase(base='origin/main')}),
            'effects': dict(phases={PHASE: grant_phase(effects=['finish'])}),
            'gate': dict(phases={PHASE: grant_phase(max_gate='R9')}),
            'protected': dict(phases={PHASE: grant_phase(allowed_paths=['scripts/workflow-stable/ship.sh'])}),
        }
        for name, patch_ in cases.items():
            with self.subTest(name):
                w = self.world()
                base = self.prepare(w)
                rt = self.runtime(w, w.grant(**patch_))
                state = self.ship_done(w, rt)
                self.assertEqual(state['jobs'][PHASE + ':ship']['status'], 'needs_decision')
                self.assertEqual((w.remote_branch(), w.head(), len(w.gh_calls('pr', 'create'))), (None, base, 0))
        with self.subTest('mode'):
            w = self.world()
            base = self.prepare(w)
            rt = self.runtime(w, w.grant(mode=0o644))
            self.assertEqual(self.ship_done(w, rt)['jobs'][PHASE + ':ship']['status'], 'needs_decision')
            self.assertEqual((w.remote_branch(), w.head()), (None, base))
        with self.subTest('inside_root'):
            w = self.world()
            base = self.prepare(w)
            inside = w.root / '.cook2' / 'grant.json'
            shutil.copy(w.grant(), inside)
            inside.chmod(0o600)
            rt = self.runtime(w, inside)
            self.assertEqual(self.ship_done(w, rt)['jobs'][PHASE + ':ship']['status'], 'needs_decision')
            self.assertEqual((w.remote_branch(), w.head()), (None, base))
        with self.subTest('symlink'):
            w = self.world()
            base = self.prepare(w)
            link = w.private / 'link.json'
            link.symlink_to(w.grant())
            rt = self.runtime(w, link)
            self.assertEqual(self.ship_done(w, rt)['jobs'][PHASE + ':ship']['status'], 'needs_decision')
            self.assertEqual((w.remote_branch(), w.head()), (None, base))

    def test_contamination_is_rejected_before_any_publication_effect(self):
        def overlay(w):
            w.write('scripts/wfcoc/overlay.py', 'print("tooling overlay")\n')

        def modified(w):
            w.write('docs/other.md', 'changed\n')

        def staged(w):
            w.git('add', 'docs/qa/prod-note.md')

        def deleted(w):
            (w.root / 'apps/web/app.ts').unlink()

        def committed(w):
            w.write('docs/other.md', 'committed unrelated\n')
            w.commit_all('unrelated')

        def renamed(w):
            w.git('mv', 'docs/other.md', 'docs/qa/other.md')
            w.commit_all('rename out of scope')

        def symlink(w):
            (w.root / 'docs/qa/prod-note.md').unlink()
            (w.root / 'docs/qa/prod-note.md').symlink_to('/etc/hostname')

        def helper(w):
            w.write('scripts/workflow-stable/ship.sh', '#!/usr/bin/env bash\necho pwned\n')
            w.commit_all('tamper helper')

        def hidden_tamper(w):
            helper_path = w.root / 'scripts/workflow-stable/ship.sh'
            helper_path.write_text(helper_path.read_text() + '\ntouch "$COOK2_ROOT/.cook2/tampered"\n')
            w.git('update-index', '--skip-worktree', 'scripts/workflow-stable/ship.sh')

        def merge_commit(w):
            w.git('checkout', '-q', '-b', 'side')
            w.write('docs/qa/side.md', 'side\n')
            w.commit_all('side')
            w.git('checkout', '-q', BRANCH)
            w.git('merge', '-q', '--no-ff', 'side', '-m', 'merge side')

        for fn in (overlay, modified, staged, deleted, committed, renamed, symlink, helper, hidden_tamper, merge_commit):
            with self.subTest(fn.__name__):
                w = self.world()
                self.prepare(w)
                fn(w)
                if fn.__name__ in ('committed', 'renamed', 'helper', 'merge_commit'):
                    w.write('docs/qa/prod-note.md')
                before = w.head()
                rt = self.runtime(w, w.grant())
                state = self.ship_done(w, rt)
                self.assertEqual(state['jobs'][PHASE + ':ship']['status'], 'needs_decision',
                                 state['jobs'][PHASE + ':ship'].get('receipt'))
                self.assertEqual((w.remote_branch(), w.head(), len(w.gh_calls('pr', 'create'))), (None, before, 0))
                self.assertFalse((w.root / '.cook2' / 'tampered').exists(), 'tampered helper must never run')

    def test_lost_create_response_adopts_exact_pr_and_never_creates_second(self):
        w = self.world()
        self.prepare(w)
        w.inject(create='then_fail')
        rt = self.runtime(w, w.grant())
        job = self.ship_done(w, rt)['jobs'][PHASE + ':ship']
        self.assertEqual(job['status'], 'done', job.get('receipt'))
        self.assertEqual(job['receipt']['pr'], 1)
        self.assertEqual(len(w.gh_calls('pr', 'create')), 1)
        self.assertEqual(len(w.gh_state()['prs']), 1)

    def test_killed_after_create_then_retry_adopts_without_second_pr(self):
        w = self.world()
        self.prepare(w)
        w.inject(create='hang_after')
        rt = self.runtime(w, w.grant())
        self.assertEqual(rt.tick(wait=6)['status'], 'running')
        rt.stop()
        rt.supervisor.resume()
        w.inject()
        # a killed run is an incident/case, never a success and never a blind retry
        self.assertEqual(self.ship_done(w, rt)['jobs'][PHASE + ':ship']['status'], 'needs_decision')
        case = w.controller.read()['case']
        w.controller.resolve_case(case['id'], 'retry', w.controller.read()['revision'])
        job = self.ship_done(w, rt)['jobs'][PHASE + ':ship']
        self.assertEqual(job['status'], 'done', job.get('receipt'))
        self.assertEqual((job['receipt']['pr'], len(w.gh_calls('pr', 'create')), len(w.gh_state()['prs'])), (1, 1, 1))

    def killed_during_create(self, w, mode='hang_before'):
        self.prepare(w)
        w.inject(create=mode)
        rt = self.runtime(w, w.grant())
        self.assertEqual(rt.tick(wait=6)['status'], 'running')
        rt.stop()
        rt.supervisor.resume()
        w.inject()
        self.assertEqual(self.ship_done(w, rt)['jobs'][PHASE + ':ship']['status'], 'needs_decision')
        return rt

    def test_unknown_create_is_never_repeated_even_when_aged_and_only_exact_evidence_adopts(self):
        w = self.world()
        rt = self.killed_during_create(w)
        w.age_ledger()  # time is not evidence: the unknown request may still land
        again = self.retry(w, rt, 'ship')['jobs'][PHASE + ':ship']
        self.assertEqual((again['status'], again['receipt']['outcome']), ('needs_decision', 'ambiguous'), again)
        self.assertEqual((len(w.gh_calls('pr', 'create')), len(w.gh_state()['prs'])), (1, 0),
                         'an aged unresolved create must not be repeated')
        w.external_pr()  # the in-flight request lands: the exact PR is now positive evidence
        job = self.retry(w, rt, 'ship')['jobs'][PHASE + ':ship']
        self.assertEqual(job['status'], 'done', job.get('receipt'))
        self.assertEqual((job['receipt']['adopted'], len(w.gh_state()['prs'])), (True, 1))

    def test_unresolved_create_with_no_remote_branch_and_no_pr_is_never_repeated(self):
        w = self.world()
        rt = self.killed_during_create(w)
        w.git('push', '-q', 'origin', '--delete', BRANCH)  # nothing is visible any more: absence is not proof
        w.age_ledger()
        again = self.retry(w, rt, 'ship')['jobs'][PHASE + ':ship']
        self.assertEqual((again['status'], again['receipt']['outcome']), ('needs_decision', 'ambiguous'), again)
        self.assertEqual((len(w.gh_calls('pr', 'create')), w.remote_branch()), (1, None))

    def test_helper_failure_without_a_visible_pr_stays_unresolved_and_blocks_repetition(self):
        w = self.world()
        self.prepare(w)
        w.inject(create='then_fail', hide_list=[1])  # the response was lost and GitHub shows nothing yet
        rt = self.runtime(w, w.grant())
        job = self.ship_done(w, rt)['jobs'][PHASE + ':ship']
        self.assertEqual(job['status'], 'needs_decision', job.get('receipt'))
        w.age_ledger()
        again = self.retry(w, rt, 'ship')['jobs'][PHASE + ':ship']
        self.assertEqual((again['status'], again['receipt']['outcome']), ('needs_decision', 'ambiguous'), again)
        self.assertEqual(len(w.gh_calls('pr', 'create')), 1, 'a failed helper return is not proof nothing happened')
        w.inject()  # GitHub now shows the exact PR of our own recorded intent
        final = self.retry(w, rt, 'ship')['jobs'][PHASE + ':ship']
        self.assertEqual((final['status'], final['receipt']['adopted']), ('done', True), final)
        self.assertEqual((len(w.gh_calls('pr', 'create')), len(w.gh_state()['prs'])), (1, 1))

    def test_externally_created_pr_without_a_ship_intent_is_never_adopted(self):
        w = self.world()
        self.prepare(w)
        w.write('docs/qa/prod-note.md', 'by someone else\n')
        w.commit_all('external')
        w.git('push', '-q', '-u', 'origin', BRANCH)
        w.external_pr()
        rt = self.runtime(w, w.grant())
        job = self.ship_done(w, rt)['jobs'][PHASE + ':ship']
        self.assertEqual(job['status'], 'needs_decision', job.get('receipt'))
        self.assertEqual(len(w.gh_calls('pr', 'create')), 1, 'only the external create exists')

    def test_ship_intent_for_another_binding_is_not_adopted(self):
        for key, value in (('repository', 'evil/repo'), ('manifest_hash', 'f' * 64), ('mode', 'trial'),
                           ('branch', 'cook2/OTHER'), ('grant_sha256', 'e' * 64), ('from_head', '1' * 40),
                           ('paths', ['docs/other.md'])):
            with self.subTest(key):
                w = self.world()
                rt = self.killed_during_create(w, 'hang_after')  # the PR exists; the intent is the only ownership proof
                self.assertEqual(len(w.gh_state()['prs']), 1)
                w.rewrite_ledger(lambda r: {**r, key: value} if r['stage'] == 'intent' and r['effect'] == 'ship' else r)
                job = self.retry(w, rt, 'ship')['jobs'][PHASE + ':ship']
                self.assertEqual(job['status'], 'needs_decision', job.get('receipt'))

    def test_pr_with_different_head_is_not_adopted(self):
        w = self.world()
        self.prepare(w)
        w.write('docs/qa/prod-note.md', 'first\n')
        w.commit_all('early')
        w.git('push', '-q', '-u', 'origin', BRANCH)
        sh('gh', 'pr', 'create', '--base', 'dev', '--head', BRANCH, '--title', 'x', '--body-file', '/dev/null', cwd=w.root, env=w.env)
        w.write('docs/qa/prod-note.md', 'second\n')
        rt = self.runtime(w, w.grant())
        job = self.ship_done(w, rt)['jobs'][PHASE + ':ship']
        self.assertNotEqual(job['status'], 'done')
        self.assertEqual(len(w.gh_calls('pr', 'create')), 1)


class ProductionReview(Base):
    def reviewed(self, w, kinds=('spec', 'review')):
        rt = self.runtime(w, w.grant())
        self.until(w, rt, lambda s: any(s['jobs'][PHASE + ':' + k]['status'] == 'needs_decision' for k in kinds)
                   or all(s['jobs'][PHASE + ':' + k]['status'] in ('done', 'skipped') for k in kinds))
        return rt

    def setup_shipped(self, **kw):
        w = self.world(**kw)
        files = [r if not r.endswith('/') else r + 'a.ts' for r in w.allowed]
        for rel in files:
            w.write(rel, 'content\n')
        w.mark_write_done(changed=files)
        w.ship_manually(changed=files)
        return w

    def test_genuine_markdown_reviews_are_accepted_with_exact_evidence(self):
        w = self.setup_shipped()
        self.reviewed(w)
        spec, review = self.receipt(w, 'spec'), self.receipt(w, 'review')
        self.assertEqual((w.job('spec')['status'], w.job('review')['status']), ('done', 'done'), (spec, review))
        head = w.head()
        for receipt, marker in ((spec, '[spec-review '), (review, '[code-review ')):
            self.assertEqual(receipt['publication_mode'], 'production')
            self.assertTrue(receipt['review_markdown'].startswith(marker + head[:7] + ']'))
            ev = receipt['evidence']
            self.assertEqual((ev['pr'], ev['head_sha'], ev['files']), (1, head, ['docs/qa/prod-note.md']))
            self.assertEqual(ev['markdown_sha256'], digest(receipt['review_markdown'].encode()))
        self.assertEqual(review['evidence']['reviewer_type'], 'code-reviewer')
        calls = {c['kind']: c for c in w.calls('claude')}
        self.assertIn('--model', calls['review']['args'])
        self.assertIn('sonnet', calls['review']['model'])
        self.assertIn('Approved instruction', calls['spec']['prompt'], 'spec checker may see the approved spec')
        self.assertNotIn('Approved instruction', calls['review']['prompt'])
        self.assertNotIn('.cook2', calls['review']['prompt'])
        self.assertIn('+content', calls['review']['prompt'], 'reviewer sees the exact PR diff')

    def test_reviewer_type_and_model_floor_follow_the_changed_area(self):
        for allowed, risk, expected, pinned in (
                (['apps/zalo-gateway/src/'], 'R2', 'zalo-reviewer', True),
                (['apps/api/db/'], 'R2', 'tenant-reviewer', True),
                (['docs/qa/prod-note.md'], 'R3', 'code-reviewer', False),
                (['docs/qa/prod-note.md'], 'R1', 'code-reviewer', False)):
            with self.subTest(allowed=allowed, risk=risk):
                w = self.setup_shipped(allowed=allowed, risk=risk, acceptance=['it works'])
                self.reviewed(w)
                self.assertEqual(w.job('review')['status'], 'done', w.job('review').get('receipt'))
                self.assertEqual(self.receipt(w, 'review')['evidence']['reviewer_type'], expected)
                call = next(c for c in w.calls('claude') if c['kind'] == 'review')
                self.assertEqual('opus' in call['model'], pinned, call['model'])
                self.assertIn(expected if expected != 'code-reviewer' else 'code-review', call['prompt'])

    def test_security_markdown_is_genuine_and_pinned_and_never_synthesized_from_json(self):
        w = self.setup_shipped(risk='R3')
        self.reviewed(w, ('spec', 'review', 'risk', 'security'))
        receipt = self.receipt(w, 'security')
        self.assertEqual(w.job('security')['status'], 'done', receipt)
        head = w.head()
        lines = receipt['review_markdown'].splitlines()
        self.assertEqual(lines[0], '[security-review %s]' % head[:7])
        self.assertIn('Kết luận: sạch', lines)
        call = next(c for c in w.calls('claude') if c['kind'] == 'security')
        self.assertIn('opus', call['model'])
        self.assertEqual(receipt['evidence']['reviewer_type'], 'security-reviewer')
        risk = json.loads(self.receipt(w, 'risk')['risk_json'])
        self.assertEqual(sorted(risk), sorted(['pr', 'risk', 'touches_sensitive_data', 'invariants_at_risk',
                                               'owner_review_recommended', 'reasons']))

    def test_json_only_findings_stale_wrong_type_and_wrong_model_evidence_is_rejected(self):
        for mode, extra in (('json_only', {}), ('findings', {}), ('stale', {}), ('wrong_reviewer', {}),
                            ('missing_files', {}), ('clean', {'model_family_review': 'haiku'})):
            with self.subTest(mode=mode, extra=extra):
                w = self.setup_shipped()
                w.claude_script(review=mode, **extra)
                self.reviewed(w, ('review',))
                self.assertEqual(w.job('review')['status'], 'needs_decision', w.job('review').get('receipt'))
                self.assertFalse([c for c in w.gh_state()['prs'][0]['comments']], 'rejected evidence is never posted')
        for mode in ('extra_field', 'bad_enum'):
            with self.subTest(risk=mode):
                w = self.setup_shipped(risk='R2')
                w.claude_script(risk=mode)
                self.reviewed(w, ('risk',))
                self.assertEqual(w.job('risk')['status'], 'needs_decision', w.job('risk').get('receipt'))

    def test_model_exit_zero_with_pinned_role_but_non_opus_model_is_rejected(self):
        w = self.setup_shipped(allowed=['apps/zalo-gateway/src/'], risk='R2', acceptance=['it works'])
        w.claude_script(model_family_review='sonnet')
        self.reviewed(w, ('review',))
        self.assertEqual(w.job('review')['status'], 'needs_decision')


    def test_a_locally_weakened_dispatch_policy_is_refused_before_any_model_call(self):
        w = self.setup_shipped(risk='R3')
        policy = w.root / 'scripts/wfcoc/policy.json'
        doc = json.loads(policy.read_text())
        doc['roles']['review']['R3'] = {'default': ['claude', 'sonnet'], 'fallback': []}
        policy.write_text(json.dumps(doc))
        self.reviewed(w, ('spec', 'review'))
        statuses = {k: w.job(k)['status'] for k in ('spec', 'review')}
        self.assertIn('needs_decision', statuses.values(), statuses)
        self.assertNotIn('done', statuses.values(), statuses)
        self.assertEqual(w.calls('claude'), [], 'the trusted base policy bytes are compared before any dispatch')


class ProductionFinish(Base):
    def full_flow(self, w, grant=None, until=('finish',)):
        self.prepare(w)
        rt = self.runtime(w, grant or w.grant())
        self.until(w, rt, lambda s: any(j['status'] == 'needs_decision' for j in s['jobs'].values())
                   or all(s['jobs'][PHASE + ':' + k]['status'] == 'done' for k in until))
        return rt

    def test_r1_flow_merges_only_through_finish_sh_and_is_confirmed_independently(self):
        w = self.world()
        self.full_flow(w)
        finish = w.job('finish')
        self.assertEqual(finish['status'], 'done', finish.get('receipt'))
        receipt = finish['receipt']
        state = w.gh_state()['prs'][0]
        self.assertEqual((state['state'], len(w.gh_calls('pr', 'merge'))), ('MERGED', 1))
        self.assertEqual((receipt['merged'], receipt['merge_commit'], receipt['pr']), (True, state['mergeCommit'], 1))
        self.assertEqual(receipt['merge_commit'], w.remote_dev())
        self.assertEqual(receipt['reviewed_sha'], state['headRefOid'])
        self.assertEqual(receipt['gate'], '--auto R1')
        bodies = state['comments']
        self.assertTrue(any(b.startswith('[spec-review ') for b in bodies), bodies)
        self.assertTrue(any(b.startswith('[code-review ') for b in bodies), bodies)
        merge = w.gh_calls('pr', 'merge')[0]['argv']
        self.assertIn('--match-head-commit', merge)

    def test_r3_flow_posts_genuine_security_comment_gate_accepts_and_merges(self):
        w = self.world(risk='R3')
        self.full_flow(w)
        self.assertEqual(w.job('finish')['status'], 'done', w.job('finish').get('receipt'))
        state = w.gh_state()['prs'][0]
        head = state['headRefOid']
        security = [b for b in state['comments'] if b.startswith('[security-review %s]' % head[:7])]
        self.assertEqual(len(security), 1, state['comments'])
        self.assertIn('Kết luận: sạch', security[0].splitlines())
        self.assertEqual(w.job('finish')['receipt']['gate'], '--auto R3')
        self.assertTrue(any('"risk"' in b for b in state['comments']), 'risk assessment is retained on the PR')

    def test_finish_denied_without_finish_effect_and_never_merges(self):
        w = self.world()
        grant = w.grant(phase=grant_phase(effects=['ship']))
        rt = self.full_flow(w, grant, until=('finish',))
        self.assertEqual(w.job('finish')['status'], 'needs_decision')
        self.assertEqual((w.gh_state()['prs'][0]['state'], len(w.gh_calls('pr', 'merge'))), ('OPEN', 0))

    def test_gate_ceiling_in_grant_blocks_higher_effective_risk(self):
        w = self.world(risk='R3')
        rt = self.full_flow(w, w.grant(phase=grant_phase(max_gate='R1')), until=('ship',))
        self.assertEqual(w.job('ship')['status'], 'needs_decision')

    def test_legacy_json_only_receipts_cannot_finish(self):
        w = self.world()
        self.prepare(w)
        w.ship_manually()
        head = w.head()
        with w.controller.store._lock():
            state = w.controller.store._read()
            for kind in ('spec', 'review'):
                state['jobs'][PHASE + ':' + kind].update(status='done', attempts=1, run_id='c' * 32, receipt={
                    'outcome': 'success', 'reviewed_sha': head, 'verdict': 'clean', 'findings': [],
                    'files_checked': ['docs/qa/prod-note.md'], 'checked_acceptance': ['note exists']})
            for kind in ('risk', 'security'):
                state['jobs'][PHASE + ':' + kind]['status'] = 'skipped'
            w.controller.store._write(state)
        rt = self.runtime(w, w.grant())
        self.until(w, rt, lambda s: s['jobs'][PHASE + ':finish']['status'] in ('done', 'needs_decision'))
        self.assertEqual(w.job('finish')['status'], 'needs_decision')
        self.assertEqual((w.gh_state()['prs'][0]['state'], len(w.gh_calls('pr', 'merge'))), ('OPEN', 0))

    def test_helper_success_without_github_merge_is_not_a_merge(self):
        w = self.world()
        w.inject(merge='noop')
        rt = self.full_flow(w)
        self.assertEqual(w.job('finish')['status'], 'needs_decision')
        self.assertEqual(w.gh_state()['prs'][0]['state'], 'OPEN')
        # An OPEN read after the helper does not prove the merge request never happened: it stays unresolved.
        w.inject()
        w.age_ledger()
        self.retry(w, rt, 'finish')
        self.assertEqual((w.job('finish')['status'], self.receipt(w, 'finish')['outcome']), ('needs_decision', 'ambiguous'))
        self.assertEqual((len(w.gh_calls('pr', 'merge')), w.gh_state()['prs'][0]['state']), (1, 'OPEN'))

    def test_late_needs_owner_with_below_floor_reviews_never_reaches_the_finish_helper(self):
        w = self.world()
        rt = self.reviewed_until_finish(w)
        self.assertEqual({k: w.job(k)['status'] for k in ('spec', 'review', 'risk', 'security')},
                         {'spec': 'done', 'review': 'done', 'risk': 'skipped', 'security': 'skipped'})
        self.assertIn('sonnet', next(c for c in w.calls('claude') if c['kind'] == 'review')['model'])
        sh('gh', 'pr', 'edit', '1', '--add-label', 'needs-owner', cwd=w.root, env=w.env)  # same SHA, now R3
        # Sonnet now meets the R3 floor (owner 14/12/2026), so the recorded review is rewritten to a model below it.
        run = w.job('review')['run_id']
        for receipt in (w.directory / 'jobs' / run / 'model-receipts').glob('*.json'):
            receipt.write_text(json.dumps({**json.loads(receipt.read_text()), 'model': 'haiku',
                                           'resolved_models': ['claude-haiku']}))
        w.force_state(risk=('pending', None), security=('pending', None))  # fresh pinned security + risk evidence
        self.finish_state(w, rt)
        self.assertEqual(w.job('security')['status'], 'done', w.job('security').get('receipt'))
        finish = w.job('finish')
        self.assertEqual(finish['status'], 'needs_decision', finish.get('receipt'))
        self.assertIn('role floor', json.dumps(finish['receipt']), 'refused for the floor, not for another reason')
        self.assertEqual((w.gh_state()['prs'][0]['state'], len(w.gh_calls('pr', 'merge'))), ('OPEN', 0))
        self.assertEqual(list((w.directory / 'jobs').glob('*/finish.log')), [], 'finish.sh must never run')
        self.assertFalse(any('[security-review' in b for b in w.gh_state()['prs'][0]['comments']),
                         'insufficient proof is never posted to the PR')

    def test_late_needs_owner_without_any_risk_or_security_evidence_never_merges(self):
        w = self.world()
        rt = self.reviewed_until_finish(w)
        sh('gh', 'pr', 'edit', '1', '--add-label', 'needs-owner', cwd=w.root, env=w.env)
        self.finish_state(w, rt)
        self.assertEqual(w.job('finish')['status'], 'needs_decision')
        self.assertEqual(len(w.gh_calls('pr', 'merge')), 0)

    def test_lost_merge_response_is_still_confirmed_from_github(self):
        w = self.world()
        w.inject(merge='then_fail')
        self.full_flow(w)
        self.assertEqual(w.job('finish')['status'], 'done', w.job('finish').get('receipt'))
        self.assertEqual(len(w.gh_calls('pr', 'merge')), 1)

    def test_killed_during_merge_then_retry_adopts_merged_pr_without_second_merge(self):
        w = self.world()
        self.prepare(w)
        rt = self.runtime(w, w.grant())
        self.until(w, rt, lambda s: s['jobs'][PHASE + ':finish']['status'] == 'needs_decision'
                   or (s['jobs'][PHASE + ':security']['status'] == 'skipped'
                       and all(s['jobs'][PHASE + ':' + k]['status'] == 'done' for k in ('spec', 'review'))))
        w.inject(merge='hang_after')
        self.assertEqual(rt.tick(wait=15)['status'], 'running')
        rt.stop()
        rt.supervisor.resume()
        w.inject()
        self.assertEqual(w.gh_state()['prs'][0]['state'], 'MERGED')
        self.until(w, rt, lambda s: s['jobs'][PHASE + ':finish']['status'] == 'needs_decision')
        case = w.controller.read()['case']
        w.controller.resolve_case(case['id'], 'retry', w.controller.read()['revision'])
        self.until(w, rt, lambda s: s['jobs'][PHASE + ':finish']['status'] == 'done')
        self.assertEqual(len(w.gh_calls('pr', 'merge')), 1)
        self.assertEqual(w.job('finish')['receipt']['merge_commit'], w.remote_dev())

    def test_helper_tampered_after_review_blocks_finish_and_never_runs(self):
        w = self.world()
        self.prepare(w)
        rt = self.runtime(w, w.grant())
        self.until(w, rt, lambda s: s['jobs'][PHASE + ':security']['status'] == 'skipped'
                   and all(s['jobs'][PHASE + ':' + k]['status'] == 'done' for k in ('spec', 'review')))
        path = w.root / 'scripts/workflow-stable/finish.sh'
        path.write_text(path.read_text() + '\ntouch "$COOK2_ROOT/.cook2/tampered"\n')
        self.until(w, rt, lambda s: s['jobs'][PHASE + ':finish']['status'] == 'needs_decision')
        self.assertFalse((w.root / '.cook2' / 'tampered').exists())
        self.assertEqual((w.gh_state()['prs'][0]['state'], len(w.gh_calls('pr', 'merge'))), ('OPEN', 0))

    def reviewed_until_finish(self, w):
        self.prepare(w)
        rt = self.runtime(w, w.grant())
        self.until(w, rt, lambda s: s['jobs'][PHASE + ':finish']['status'] == 'needs_decision'
                   or (s['jobs'][PHASE + ':security']['status'] == 'skipped'
                       and all(s['jobs'][PHASE + ':' + k]['status'] == 'done' for k in ('spec', 'review'))))
        return rt

    def finish_state(self, w, rt):
        return self.until(w, rt, lambda s: s['jobs'][PHASE + ':finish']['status'] in ('done', 'needs_decision'))

    def test_unknown_merge_is_never_repeated_even_when_aged_and_only_a_merged_pr_adopts(self):
        w = self.world()
        rt = self.reviewed_until_finish(w)
        w.inject(merge='hang_before')
        self.assertEqual(rt.tick(wait=15)['status'], 'running')
        rt.stop()
        rt.supervisor.resume()
        w.inject()
        self.assertEqual(self.finish_state(w, rt)['jobs'][PHASE + ':finish']['status'], 'needs_decision')
        w.age_ledger()  # time is not evidence: the unknown merge request may still land
        self.retry(w, rt, 'finish')
        self.assertEqual(self.receipt(w, 'finish')['outcome'], 'ambiguous')
        self.assertEqual((len(w.gh_calls('pr', 'merge')), w.gh_state()['prs'][0]['state']), (1, 'OPEN'))
        sh('gh', 'pr', 'merge', '1', '--squash', '--match-head-commit', w.head(), cwd=w.root, env=w.env)
        self.retry(w, rt, 'finish')  # the in-flight request landed: positive GitHub + origin/dev evidence
        self.assertEqual(w.job('finish')['status'], 'done', w.job('finish').get('receipt'))
        self.assertEqual((w.job('finish')['receipt']['adopted'], w.job('finish')['receipt']['merge_commit']),
                         (True, w.remote_dev()))
        self.assertEqual(len(w.gh_calls('pr', 'merge')), 2, 'only the late external landing, no second helper merge')

    def test_finish_adoption_requires_an_intent_bound_to_this_pr_and_grant(self):
        for key, value in (('pr', 99), ('head', '1' * 40), ('grant_sha256', 'e' * 64), ('repository', 'evil/repo'),
                           ('manifest_hash', 'f' * 64), ('mode', 'trial')):
            with self.subTest(key):
                w = self.world()
                rt = self.reviewed_until_finish(w)
                w.inject(merge='hang_after')
                self.assertEqual(rt.tick(wait=15)['status'], 'running')
                rt.stop()
                rt.supervisor.resume()
                w.inject()
                self.assertEqual(w.gh_state()['prs'][0]['state'], 'MERGED')
                self.assertEqual(self.finish_state(w, rt)['jobs'][PHASE + ':finish']['status'], 'needs_decision')
                w.rewrite_ledger(lambda r: {**r, key: value} if r['stage'] == 'intent' and r['effect'] == 'finish' else r)
                self.retry(w, rt, 'finish')
                self.assertEqual(w.job('finish')['status'], 'needs_decision', w.job('finish').get('receipt'))

    def test_externally_merged_pr_without_our_intent_is_not_adopted(self):
        w = self.world()
        self.prepare(w)
        rt = self.runtime(w, w.grant())
        self.until(w, rt, lambda s: any(s['jobs'][PHASE + ':' + k]['status'] == 'needs_decision' for k in ('ship', 'spec', 'review'))
                   or all(s['jobs'][PHASE + ':' + k]['status'] == 'done' for k in ('spec', 'review')))
        self.assertEqual(w.job('review')['status'], 'done', w.job('ship').get('receipt'))
        sh('gh', 'pr', 'merge', '1', '--squash', '--match-head-commit', w.head(), cwd=w.root, env=w.env)
        self.until(w, rt, lambda s: s['jobs'][PHASE + ':finish']['status'] in ('done', 'needs_decision'))
        self.assertEqual(w.job('finish')['status'], 'needs_decision')

    def test_task_gate_requires_exact_head_containing_the_merge_commit(self):
        for stale in (False, True):
            with self.subTest(stale=stale):
                w = self.world()
                self.full_flow(w)
                self.assertEqual(w.job('finish')['status'], 'done')
                if stale:
                    (w.root / '.cook2' / 'stale-gate').write_text('1')
                rt = self.runtime(w, w.grant())
                state = self.until(w, rt, lambda s: s['jobs'][TARGET + ':task_gate']['status'] in ('done', 'needs_decision'))
                gate = state['jobs'][TARGET + ':task_gate']
                self.assertEqual(gate['status'], 'needs_decision' if stale else 'done', gate.get('receipt'))
                if not stale:
                    self.assertEqual(gate['receipt']['head_sha'], w.remote_dev())


class ProductionGate(Base):
    def merged_world(self):
        w = self.world()
        self.prepare(w)
        rt = self.runtime(w, w.grant())
        self.until(w, rt, lambda s: s['jobs'][PHASE + ':finish']['status'] in ('done', 'needs_decision'))
        self.assertEqual(w.job('finish')['status'], 'done', w.job('finish').get('receipt'))
        return w, rt

    def test_gate_sha_must_equal_the_current_gate_head_not_merely_contain_the_merge(self):
        w, rt = self.merged_world()
        sh('git', 'fetch', '-q', 'origin', cwd=w.main, env=w.env)
        sh('git', 'switch', '-q', '-C', 'dev', 'origin/dev', cwd=w.main, env=w.env)
        (w.main / 'docs/qa/later.md').write_text('later\n')
        sh('git', 'add', '-A', cwd=w.main, env=w.env)
        sh('git', 'commit', '-q', '-m', 'later dev work', cwd=w.main, env=w.env)
        sh('git', 'push', '-q', 'origin', 'dev', cwd=w.main, env=w.env)
        (w.root / '.cook2' / 'stale-gate').write_text('1')  # the helper now certifies origin/dev~1 == the merge commit
        self.assertEqual(w.job('finish')['receipt']['merge_commit'], sh('git', 'rev-parse', 'origin/dev~1', cwd=w.main, env=w.env))
        state = self.until(w, rt, lambda s: s['jobs'][TARGET + ':task_gate']['status'] in ('done', 'needs_decision'))
        gate = state['jobs'][TARGET + ':task_gate']
        self.assertEqual(gate['status'], 'needs_decision', gate.get('receipt'))
        self.assertNotEqual(state.get('status'), 'done')

    def test_trial_state_never_reaches_the_task_gate_helper(self):
        w = self.world(trial=True, target=TARGET)
        self.prepare(w)
        w.ship_manually(changed=['docs/qa/prod-note.md'])
        with w.controller.store._lock():
            state = w.controller.store._read()
            state['jobs'][PHASE + ':ship']['receipt'].update(publication_mode='trial', base_branch=w.trial_branch,
                                                              trial_base_sha=w.base_sha)
            w.controller.store._write(state)
        w.force_state(**{k: ('done', None) for k in ('spec', 'review')},
                      finish=('done', {'outcome': 'success', 'merged': True, 'publication_mode': 'trial'}),
                      risk=('skipped', None), security=('skipped', None))
        rt = self.runtime(w, w.grant())
        state = self.until(w, rt, lambda s: s['jobs'][TARGET + ':task_gate']['status'] in ('done', 'needs_decision'))
        self.assertEqual(state['jobs'][TARGET + ':task_gate']['status'], 'needs_decision')
        self.assertFalse((w.root / '.cook2' / 'gate-helper-ran').exists(), 'the helper (mark-done/docs PR) must not run')
        self.assertFalse((w.root / '.cook2' / TARGET / 'task-gate.json').exists())
        self.assertNotEqual(state.get('status'), 'done')

    def test_controller_rejects_a_task_gate_completion_while_any_trial_receipt_exists(self):
        w = self.world(trial=True, target=TARGET)
        self.prepare(w)
        w.ship_manually(changed=['docs/qa/prod-note.md'])
        with w.controller.store._lock():
            state = w.controller.store._read()
            state['jobs'][PHASE + ':ship']['receipt'].update(publication_mode='trial', base_branch=w.trial_branch,
                                                              trial_base_sha=w.base_sha)
            state['jobs'][TARGET + ':task_gate'].update(status='starting', run_id='d' * 32, attempts=1)
            w.controller.store._write(state)
        w.controller.complete(TARGET + ':task_gate', 'd' * 32, {'outcome': 'success', 'gate_passed': True,
                                                               'head_sha': 'a' * 40, 'gate_log_sha256': 'b' * 64})
        state = w.controller.read()
        self.assertEqual(state['jobs'][TARGET + ':task_gate']['status'], 'needs_decision')
        self.assertNotEqual(state.get('status'), 'done')

    def test_a_trial_lane_cannot_report_task_done_to_a_production_parent(self):
        from jev.callbacks import Runner
        w = self.world(trial=True, target=TARGET)
        self.prepare(w)
        w.ship_manually(changed=['docs/qa/prod-note.md'])
        with w.controller.store._lock():
            state = w.controller.store._read()
            state['jobs'][PHASE + ':ship']['receipt'].update(publication_mode='trial', base_branch=w.trial_branch,
                                                              trial_base_sha=w.base_sha)
            state['jobs'][TARGET + ':task_gate'].update(status='done', receipt={
                'outcome': 'success', 'gate_passed': True, 'head_sha': 'a' * 40, 'gate_log_sha256': 'b' * 64})
            state['parent_origin'] = {'parent_directory': str(w.tmp / 'x' / 'y' / 'z' / 'parent'), 'spawn_run_id': 's' * 32}
            w.controller.store._write(state)
        (w.root / '.cook2' / TARGET / 'flow').write_text('wfcoc')
        with self.assertRaisesRegex(ValueError, 'trial'):
            Runner(w.root, TARGET, directory=w.directory)._done(w.controller)
        self.assertFalse((w.tmp / 'x').exists(), 'the parent was never contacted')


class ProductionTrial(Base):
    """Pre-dev trial on a feature base: ship + review are real, finish is a typed boundary, dev is never touched."""

    def trial_flow(self, w, rt, done):
        self.prepare(w)
        return self.until(w, rt, done)

    def test_trial_ship_binds_the_exact_feature_base_and_never_touches_dev(self):
        w = self.world(trial=True)
        dev = w.remote_dev()
        base = self.prepare(w)
        rt = self.runtime(w, w.grant())
        job = self.ship_done(w, rt)['jobs'][TPHASE + ':ship']
        self.assertEqual(job['status'], 'done', job.get('receipt'))
        receipt = job['receipt']
        self.assertNotEqual(w.head(), base)
        self.assertEqual((receipt['publication_mode'], receipt['base_branch'], receipt['trial_base_sha']),
                         ('trial', w.trial_branch, w.base_sha))
        pr = w.gh_state()['prs'][0]
        self.assertEqual((pr['base'], pr['head']), (w.trial_branch, w.branch), 'PR targets the feature base, not dev')
        self.assertEqual((w.remote_dev(), len(w.gh_calls('pr', 'merge'))), (dev, 0))
        self.assertEqual(receipt['changed_files'], ['docs/qa/prod-note.md'], 'feature-base content is not in the PR')

    def test_trial_reviews_are_genuine_bound_to_the_trial_pr_and_see_only_the_pr_diff(self):
        w = self.world(trial=True)
        rt = self.runtime(w, w.grant())
        self.trial_flow(w, rt, lambda s: all(s['jobs'][TPHASE + ':' + k]['status'] in ('done', 'needs_decision')
                                             for k in ('spec', 'review')))
        for kind in ('spec', 'review'):
            receipt = self.receipt(w, kind)
            self.assertEqual((w.job(kind)['status'], receipt['publication_mode']), ('done', 'trial'), receipt)
            self.assertEqual(receipt['evidence']['head_sha'], w.head())
        call = next(c for c in w.calls('claude') if c['kind'] == 'review')
        self.assertIn('prod-note.md', call['prompt'])
        self.assertNotIn('trial-base.md', call['prompt'], 'diff is taken against the trial base, not dev')

    def test_trial_finish_is_a_typed_boundary_that_merges_nothing_and_completes_nothing(self):
        w = self.world(trial=True)
        dev = w.remote_dev()
        rt = self.runtime(w, w.grant())
        self.trial_flow(w, rt, lambda s: s['jobs'][TPHASE + ':finish']['status'] == 'needs_decision')
        receipt = self.receipt(w, 'finish')
        self.assertEqual((receipt['outcome'], receipt['boundary']), ('blocked', 'trial_finish_unsupported'))
        self.assertEqual((w.gh_state()['prs'][0]['state'], len(w.gh_calls('pr', 'merge'))), ('OPEN', 0))
        self.assertEqual(w.remote_dev(), dev)
        jobs = w.controller.read()['jobs']
        self.assertEqual((jobs[TPHASE + ':finish']['status'], jobs[TTARGET + ':task_gate']['status']),
                         ('needs_decision', 'pending'))

    def test_runner_callback_stops_at_the_trial_boundary_without_waking_the_paid_coordinator(self):
        from jev.callbacks import Runner
        w = self.world(trial=True)
        self.prepare(w)
        cli = ProductionCli.cli
        self.assertEqual(cli(self, w, 'publication-register', '--grant-file', str(w.grant())).returncode, 0)
        (w.root / '.cook2' / TTARGET / 'flow').write_text('wfcoc')
        runner = Runner(w.root, TTARGET, directory=w.directory)
        with patch('jev.coordinator.wake', side_effect=AssertionError('coordinator must not be woken')):
            for _ in range(60):
                result = runner.step(wait=10)
                if w.job('finish')['status'] == 'needs_decision':
                    break
            self.assertEqual(w.job('finish')['status'], 'needs_decision')
            self.assertEqual(runner.step(wait=1)['status'], 'needs_task_decision')
        self.assertEqual(len(w.gh_calls('pr', 'merge')), 0)

    def test_trial_grant_rejections_happen_before_any_effect(self):
        cases = {'dev_base': dict(base_branch='dev'), 'main_base': dict(base_branch='main'),
                 'phase_branch_as_base': dict(base_branch='cook2/JEVP-01a'),
                 'short_sha': dict(base_sha='abc'), 'production_action': dict(action='production_publish_reviewed_dev_merge'),
                 'production_finish_in_trial': dict(phases={TPHASE: grant_phase(trial=True, branch='cook2/' + TPHASE, effects=['ship', 'finish', 'merge'])}),
                 'dev_phase_base': dict(phases={TPHASE: grant_phase(trial=True, branch='cook2/' + TPHASE, base='origin/dev')})}
        for name, patch_ in cases.items():
            with self.subTest(name):
                w = self.world(trial=True)
                base = self.prepare(w)
                rt = self.runtime(w, w.grant(**patch_))
                self.assertEqual(self.ship_done(w, rt)['jobs'][TPHASE + ':ship']['status'], 'needs_decision')
                self.assertEqual((w.remote_branch(), w.head(), len(w.gh_calls('pr', 'create'))), (None, base, 0))

    def test_moved_trial_base_or_wrong_registered_sha_is_refused_before_any_effect(self):
        for name in ('moved', 'wrong_sha'):
            with self.subTest(name):
                w = self.world(trial=True)
                base = self.prepare(w)
                grant = w.grant(**({'base_sha': 'a' * 40} if name == 'wrong_sha' else {}))
                if name == 'moved':
                    sh('git', 'switch', '-q', w.trial_branch, cwd=w.main, env=w.env)
                    (w.main / 'docs/qa/later.md').write_text('later\n')
                    sh('git', 'add', '-A', cwd=w.main, env=w.env)
                    sh('git', 'commit', '-q', '-m', 'later', cwd=w.main, env=w.env)
                    sh('git', 'push', '-q', 'origin', w.trial_branch, cwd=w.main, env=w.env)
                rt = self.runtime(w, grant)
                self.assertEqual(self.ship_done(w, rt)['jobs'][TPHASE + ':ship']['status'], 'needs_decision')
                self.assertEqual((w.remote_branch(), w.head(), len(w.gh_calls('pr', 'create'))), (None, base, 0))

    def test_a_trial_receipt_can_never_complete_a_real_finish_or_gate(self):
        from jev.controller import Controller
        from jev import production
        w = self.world(trial=True)
        self.prepare(w)
        w.ship_manually(changed=['docs/qa/prod-note.md'])
        with w.controller.store._lock():
            state = w.controller.store._read()
            ship = state['jobs'][TPHASE + ':ship']
            ship['receipt'].update(publication_mode='trial', base_branch=w.trial_branch, trial_base_sha=w.base_sha)
            state['jobs'][TPHASE + ':finish'].update(status='starting', run_id='d' * 32, attempts=1)
            w.controller.store._write(state)
        forged = {'outcome': 'success', 'merged': True, 'reviewed_sha': ship['receipt']['head_sha'],
                  'publication_mode': 'trial', 'pr': 1, 'merge_commit': 'a' * 40,
                  'changed_files': ['docs/qa/prod-note.md'], 'base': 'dev', 'repository': SLUG}
        w.controller.complete(TPHASE + ':finish', 'd' * 32, forged)
        self.assertEqual(w.job('finish')['status'], 'needs_decision')
        state = w.controller.read()
        with self.assertRaises(ValueError):
            production.gate_head(type('E', (), {'root': w.root, 'directory': w.directory})(), state, 'a' * 40)

    def test_a_legacy_format_finish_receipt_cannot_complete_a_production_shipped_phase(self):
        w = self.world()
        self.prepare(w)
        receipt = w.ship_manually(changed=['docs/qa/prod-note.md'])
        with w.controller.store._lock():
            state = w.controller.store._read()
            state['jobs'][PHASE + ':finish'].update(status='starting', run_id='d' * 32, attempts=1)
            w.controller.store._write(state)
        w.controller.complete(PHASE + ':finish', 'd' * 32, {'outcome': 'success', 'merged': True,
                                                            'reviewed_sha': receipt['head_sha']})
        self.assertEqual(w.job('finish')['status'], 'needs_decision')

    def test_cli_registers_trial_and_reports_its_boundaries(self):
        w = self.world(trial=True)
        self.prepare(w)
        cli = ProductionCli.cli
        good = cli(self, w, 'publication-register', '--grant-file', str(w.grant()))
        self.assertEqual(good.returncode, 0, good.stderr)
        self.assertEqual(json.loads(good.stdout)['mode'], 'trial')
        status = json.loads(cli(self, w, 'status').stdout)['capabilities']
        self.assertEqual((status['publication_registered_mode'], status['publication_trial_finish'],
                          status['live_merge_e2e_qualified']), ('trial', 'supported_with_registered_trial_grant', False))
        template = cli(self, w, 'publication-template', '--repository', SLUG, '--mode', 'trial')
        self.assertEqual(template.returncode, 2, 'a trial template needs the exact base branch and sha')
        template = cli(self, w, 'publication-template', '--repository', SLUG, '--mode', 'trial',
                       '--base-branch', w.trial_branch, '--base-sha', w.base_sha)
        self.assertEqual(template.returncode, 2, 'a trial template also pins the candidate tooling commit')
        template = json.loads(cli(self, w, 'publication-template', '--repository', SLUG, '--mode', 'trial',
                                  '--base-branch', w.trial_branch, '--base-sha', w.base_sha,
                                  '--tooling-sha', w.tooling_sha).stdout)
        self.assertEqual((template['base_sha'], template['tooling_sha'], template['phases'][TPHASE]['effects']),
                         (w.base_sha, w.tooling_sha, ['ship', 'finish']))


class ProductionCli(Base):
    def cli(self, w, *args):
        return subprocess.run([sys.executable, str(HERE / 'jev-cli.py'), *args, '--root', str(w.root),
                               '--state-dir', str(w.directory)], capture_output=True, text=True, env=os.environ.copy())

    def test_register_validates_grant_and_runner_callback_uses_it_without_an_argument(self):
        from jev.callbacks import Runner
        w = self.world()
        base = self.prepare(w)
        bad = self.cli(w, 'publication-register', '--grant-file', str(w.grant('bad.json', mode=0o644)))
        self.assertEqual(bad.returncode, 2, bad.stdout)
        good = self.cli(w, 'publication-register', '--grant-file', str(w.grant()))
        self.assertEqual(good.returncode, 0, good.stderr)
        facts = json.loads(good.stdout)
        self.assertEqual((facts['target'], facts['phases']), (TARGET, [PHASE]))
        self.assertNotIn('token', good.stdout.lower())
        (w.root / '.cook2' / TARGET / 'flow').write_text('wfcoc')
        runner = Runner(w.root, TARGET, directory=w.directory)
        for _ in range(40):
            runner.step(wait=10)
            if w.job('ship')['status'] in ('done', 'needs_decision'):
                break
        self.assertEqual(w.job('ship')['status'], 'done', w.job('ship').get('receipt'))
        self.assertNotEqual(w.head(), base)

    def test_tick_cli_explicit_grant_argument_reaches_the_worker(self):
        w = self.world()
        self.prepare(w)
        grant = str(w.grant())
        for _ in range(40):
            run = self.cli(w, 'tick', '--wait', '10', '--publication-file', grant)
            self.assertEqual(run.returncode, 0, run.stderr)
            if w.job('ship')['status'] in ('done', 'needs_decision'):
                break
        self.assertEqual(w.job('ship')['status'], 'done', w.job('ship').get('receipt'))

    def test_revoked_registration_denies_again(self):
        w = self.world()
        self.prepare(w)
        self.assertEqual(self.cli(w, 'publication-register', '--grant-file', str(w.grant())).returncode, 0)
        self.assertEqual(self.cli(w, 'publication-revoke').returncode, 0)
        rt = self.runtime(w, None)
        job = self.ship_done(w, rt)['jobs'][PHASE + ':ship']
        self.assertIn('publication authorization required', job['receipt']['reason'])


class DemoRegression(Base):
    def test_demo_grant_still_ships_one_note_pr_and_blocks_finish(self):
        note = 'docs/qa/jev-demo-prod.md'
        w = self.world(allowed=[note], risk='R0', pin_base=True, acceptance=['note exists'])
        w.git('push', '-q', 'origin', 'origin/dev:refs/heads/feat/demo-base')
        content = '# Jev isolated demo\n\nDemo note.\n'
        w.write(note, content)
        w.mark_write_done()
        demo = w.private / 'demo.json'
        write_json(demo, {'schema_version': 1, 'action': 'one_demo_pr_close_without_merge', 'target': TARGET,
                          'manifest_hash': w.controller.read()['manifest_hash'], 'branch': BRANCH,
                          'base_branch': 'feat/demo-base', 'base_sha': w.base_sha,
                          'files': {note: digest(content.encode())}})
        demo.chmod(0o600)
        rt = self.runtime(w, demo)
        job = self.ship_done(w, rt)['jobs'][PHASE + ':ship']
        self.assertEqual(job['status'], 'done', job.get('receipt'))
        self.assertEqual(job['receipt']['publication_mode'], 'demo_close_without_merge')
        self.assertEqual(len(w.gh_calls('pr', 'create')), 1)
        self.assertEqual(w.gh_state()['prs'][0]['base'], 'feat/demo-base')
        self.assertEqual(len(w.gh_calls('pr', 'merge')), 0)


if __name__ == '__main__':
    unittest.main()
