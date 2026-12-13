"""Liveness/correctness regressions of the independent Jev review: pinned attempt base, provable publication refusal and
terminal native-coordinator failure. Real git (bare origin + worktree), real Executor/Controller/Supervisor/Runner and
the real ship/finish helpers; only `gh`, `claude` and `opencode` are fakes. No live service, no real publication.
"""
import json
import os
from pathlib import Path
import subprocess
import time
import unittest
from unittest.mock import patch

from jev.artifacts import write_json
from jev.executor import Executor
import test_jev_production as prod
from jev_prodfix import sh


class PinnedAttemptBase(prod.Base):
    A, B, OTHER, REMOTE = 'apps/x/a.ts', 'apps/x/b.ts', 'docs/other.md', 'docs/d.md'

    def attempt(self, w, number, writer):
        """Run the real Executor 'write' job; only the model/phase helper is replaced by `writer` (the seam)."""
        executor = Executor(w.root, w.directory, w.grant())
        run_id = '%032x' % number
        with w.controller.store._lock():
            state = w.controller.store._read()
            state['jobs'][w.phase_id + ':write'].update(status='running', attempts=number, run_id=run_id)
            w.controller.store._write(state)
        run = w.directory / 'jobs' / run_id
        run.mkdir(parents=True)

        def fake_call(_self, argv, env, log=None):
            writer()
            write_json(run / 'context.json', {'sha256': 'c' * 64})
            return 'VERIFY: pass after 1 round\n'
        with patch.object(Executor, 'call', fake_call):
            return executor.execute(w.phase_id + ':write', run_id)

    def advance_origin_dev(self, w, files):
        """Another lane lands on origin/dev while the attempt runs; the attempt's own `git fetch` then sees it."""
        for rel, text in files.items():
            (w.main / rel).parent.mkdir(parents=True, exist_ok=True)
            (w.main / rel).write_text(text)
        sh('git', 'add', '-A', cwd=w.main, env=w.env)
        sh('git', 'commit', '-q', '-m', 'another lane lands', cwd=w.main, env=w.env)
        sh('git', 'push', '-q', 'origin', 'dev', cwd=w.main, env=w.env)
        w.git('fetch', '-q', 'origin')

    def test_remote_base_advance_during_the_attempt_is_not_the_writers_change(self):
        w = self.world(allowed=(self.A, self.B))
        x = w.git('rev-parse', 'origin/dev')

        def writer():
            w.write(self.A, 'export const a = 1\n')
            self.advance_origin_dev(w, {self.REMOTE: 'new on dev\n', self.OTHER: 'changed on dev\n'})
        receipt = self.attempt(w, 1, writer)
        self.assertNotEqual(w.git('rev-parse', 'origin/dev'), x, 'fixture: the remote base really moved')
        self.assertEqual(receipt['changed_files'], [self.A])

    def test_retry_after_remote_advance_qualifies_only_the_phase_branch_footprint(self):
        w = self.world(allowed=(self.A, self.B))
        self.attempt(w, 1, lambda: (w.write(self.A, 'export const a = 1\n'), w.commit_all('attempt 1')))
        self.advance_origin_dev(w, {self.OTHER: 'changed on dev\n'})
        receipt = self.attempt(w, 2, lambda: w.write(self.B, 'export const b = 2\n'))
        self.assertEqual(receipt['changed_files'], [self.A, self.B])

    def test_a_genuine_out_of_scope_write_is_still_refused_when_the_base_also_moved(self):
        w = self.world(allowed=(self.A, self.B))

        def writer():
            w.write(self.OTHER, 'writer touched an unrelated file\n')
            self.advance_origin_dev(w, {self.REMOTE: 'new on dev\n'})
        with self.assertRaisesRegex(ValueError, 'outside the approved footprint') as caught:
            self.attempt(w, 1, writer)
        self.assertIn(self.OTHER, str(caught.exception))
        self.assertNotIn(self.REMOTE, str(caught.exception))

    def test_committed_out_of_scope_contamination_is_refused_when_the_base_also_moved(self):
        w = self.world(allowed=(self.A, self.B))
        w.write(self.OTHER, 'contamination committed on the phase branch\n')
        w.commit_all('contamination')

        def writer():
            w.write(self.B, 'export const b = 2\n')
            self.advance_origin_dev(w, {self.REMOTE: 'new on dev\n'})
        with self.assertRaisesRegex(ValueError, 'phase footprint contains paths outside') as caught:
            self.attempt(w, 1, writer)
        self.assertEqual(str(caught.exception).split(': ', 1)[1], self.OTHER)


class PreEffectRefusal(prod.Base):
    """finish.sh refusing at its own gate (here: the PREP-mode barrier, exit 3) happens before any merge request exists."""
    TARGET = 'S9-01'

    def finish_world(self):
        w = self.world(target=self.TARGET)
        w.write('docs/qa/prod-note.md')
        w.mark_write_done()
        prep = w.main / '.cook2/prep/S9'            # the trusted gate reads this marker in the main checkout
        prep.parent.mkdir(parents=True)
        prep.touch()
        rt = self.runtime(w, w.grant())
        self.until(w, rt, lambda s: s['jobs'][w.phase_id + ':finish']['status'] in ('done', 'needs_decision'))
        return w, rt, prep

    def finish_rows(self, w):
        return [r for r in w.ledger_rows() if r['effect'] == 'finish']

    def test_a_gate_refusal_before_any_merge_request_does_not_poison_the_retry(self):
        w, rt, prep = self.finish_world()
        job = w.job('finish')
        self.assertEqual(job['status'], 'needs_decision', job.get('receipt'))
        self.assertNotEqual(job.get('receipt', {}).get('outcome'), 'ambiguous')
        self.assertEqual((w.gh_state()['prs'][0]['state'], len(w.gh_calls('pr', 'merge'))), ('OPEN', 0))
        prep.unlink()                                # the owner-visible condition cleared; the retry is an ordinary retry
        self.retry(w, rt, 'finish')
        done = w.job('finish')
        self.assertEqual(done['status'], 'done', done.get('receipt'))
        self.assertEqual((w.gh_state()['prs'][0]['state'], len(w.gh_calls('pr', 'merge'))), ('MERGED', 1))
        self.assertFalse(done['receipt']['adopted'], 'a fresh merge, not an adoption of an unknown earlier request')

    def test_a_refusal_records_no_merge_intent_but_an_unknown_merge_after_it_still_blocks_repetition(self):
        w, rt, prep = self.finish_world()
        self.assertEqual(self.finish_rows(w), [], 'a refused helper left no unresolved merge intent behind')
        prep.unlink()
        w.inject(merge='noop')                       # the merge request is now genuinely unknown: exit 0, PR still OPEN
        self.retry(w, rt, 'finish')
        self.assertEqual(w.job('finish')['status'], 'needs_decision')
        self.assertEqual(len([r for r in self.finish_rows(w) if r['stage'] == 'intent']), 1)
        w.inject()
        w.age_ledger()                               # time and an OPEN read are not evidence
        self.retry(w, rt, 'finish')
        self.assertEqual((w.job('finish')['status'], self.receipt(w, 'finish')['outcome']), ('needs_decision', 'ambiguous'))
        self.assertEqual((len(w.gh_calls('pr', 'merge')), w.gh_state()['prs'][0]['state']), (1, 'OPEN'))


class NativeTerminalFailure(unittest.TestCase):
    """The existing Jev native-failure protocol, end to end through the real Runner: a completed failed/timed-out coordinator turn
    is terminal for its episode. The legacy coordinator's own model fallback is out of scope and untouched here."""
    LIMIT = {'type': 'error', 'sessionID': 'ses_coordinator123',
             'error': {'name': 'APIError', 'data': {'message': 'Usage limit reached for this account', 'statusCode': 429}}}
    START = {'type': 'step_start', 'sessionID': 'ses_coordinator123', 'part': {'id': 'initial'}}

    def setUp(self):
        import test_jev_executor as fixtures
        fixtures.ExecutorBoundary.setUp(self)

    def fixture(self, body):
        """(worktree, directory, controller, calls): a real task worktree whose `opencode` is a fake CLI; `calls` counts turns."""
        import test_jev_native as native
        script = ('#!/usr/bin/env python3\nimport json,sys,time,os\n'
                  'if sys.argv[1:2] != ["run"]:\n print("fixture-1") if "--version" in sys.argv else None\n sys.exit(0)\n'
                  'open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "turns.log"), "a").write("turn\\n")\n' + body)
        worktree, directory, controller, binary_dir = native.CoordinatorSeam.native_fixture(self, script)
        (worktree / '.cook2/DEMO-01/flow').write_text('wfcoc\n')
        chosen = controller.choose()
        controller.complete(chosen['job_id'], chosen['run_id'], {'outcome': 'failed', 'reason': 'fixture semantic gap'})
        controller.choose()
        patcher = patch.dict(os.environ, {'PATH': str(binary_dir) + os.pathsep + os.environ['PATH']})
        patcher.start()
        self.addCleanup(patcher.stop)
        self.addCleanup(lambda: ((binary_dir / 'release').touch(), time.sleep(1)))   # a hanging fake CLI never outlives its fixture
        return worktree, directory, controller, lambda: len((binary_dir / 'turns.log').read_text().split()) \
            if (binary_dir / 'turns.log').exists() else 0

    HANG = ('rel = os.path.join(os.path.dirname(os.path.abspath(__file__)), "release")\n'
            'for _ in range(600):\n if os.path.exists(rel): break\n time.sleep(0.1)\n')

    def started(self, turns, directory):
        """Wait until the fake CLI really runs under a registered worker child (wake(wait=0) returns earlier)."""
        for _ in range(200):
            files = list((directory / 'coordinator-jobs').glob('*/worker.json'))
            if turns() >= 1 and files and (json.loads(files[0].read_text()).get('child') or {}).get('pid'):
                return files[0].parent
            time.sleep(0.1)
        self.fail('native turn never started')

    @staticmethod
    def printing(*events, code=1):
        return 'for line in %r: print(line)\nsys.exit(%d)\n' % ([json.dumps(e) for e in events], code)

    def drive(self, worktree, times=3, wait=10):
        from jev.callbacks import Runner
        return [Runner(worktree, 'DEMO-01').step(wait=wait) for _ in range(times)]

    def assertHaltedOnce(self, worktree, directory, controller, turns, results):
        """A terminal native failure escalates once; production then returns the task to the legacy leader
        (owner decision 14/12/2026) instead of idling: one handback, then plain legacy ownership."""
        view = controller.read()
        self.assertEqual((results[0]['ownership'], results[0]['status']), ('legacy', 'handed_back'), results)
        self.assertEqual({r['ownership'] for r in results}, {'legacy'}, results)
        results = results[:1]
        self.assertEqual(view['status'], 'escalated')
        self.assertEqual(view['escalated'], next(c['id'] for c in view['cases'] if c['status'] == 'escalated'))
        self.assertEqual(turns(), 1, 'a terminal native failure is never retried: no further paid turn')
        self.assertEqual(len(list((directory / 'coordinator-jobs').glob('*/intent.json'))), 1)
        notes = [r['attention'] for r in results]
        self.assertEqual(len({n['id'] for n in notes}), 1, 'one stable, idempotent notification identity')
        self.assertIn(view['escalated'], notes[0]['detail'])
        return notes[0]

    def test_a_failed_native_turn_escalates_the_case_instead_of_repeating_the_same_wake(self):
        worktree, directory, controller, turns = self.fixture(self.printing(self.START, self.LIMIT))
        results = self.drive(worktree)
        note = self.assertHaltedOnce(worktree, directory, controller, turns, results)
        self.assertIn('quota', note['detail'])               # the structured, CLI-reported failure class, not prose
        facts = [k for k in controller.read()['events'] if k.startswith('model-availability:')]
        self.assertEqual(len(facts), 1, 'the pending quota fact is still reported exactly once')

    def test_an_unstructured_failure_also_escalates_without_a_retry(self):
        worktree, directory, controller, turns = self.fixture(self.printing(self.START))
        self.assertHaltedOnce(worktree, directory, controller, turns, self.drive(worktree))

    def test_a_timed_out_native_turn_escalates_and_is_not_relaunched(self):
        from jev.jobs import Supervisor
        worktree, directory, controller, turns = self.fixture(self.HANG)
        submit = Supervisor.submit
        patch.object(Supervisor, 'submit', lambda self, run_id, argv, cwd, timeout, **kw: submit(self, run_id, argv, cwd, 2, **kw)).start()
        self.addCleanup(patch.stopall)
        results = self.drive(worktree, times=1, wait=0)
        self.assertEqual(results[0]['status'], 'waiting_task_decision', 'the turn is still running within its time limit')
        run = next(p for p in (directory / 'coordinator-jobs').iterdir() if p.is_dir())
        self.assertEqual(Supervisor(worktree, directory / 'coordinator-jobs').wait(run.name, 30)['receipt']['outcome'], 'timed_out')
        results = self.drive(worktree)
        self.assertHaltedOnce(worktree, directory, controller, turns, results)
        self.assertIn('timeout', results[0]['attention']['detail'])

    def test_a_vanished_native_worker_is_surfaced_once_and_never_relaunched_or_escalated(self):
        import signal
        from jev.jobs import Supervisor
        worktree, directory, controller, turns = self.fixture(self.HANG)
        first = self.drive(worktree, times=1, wait=0)[0]
        self.assertEqual(first['status'], 'waiting_task_decision')
        run = self.started(turns, directory)
        reg = json.loads((run / 'worker.json').read_text())
        for pid in (reg['child']['pid'], reg['pid']):
            os.kill(pid, signal.SIGKILL)
        for _ in range(100):
            if Supervisor(worktree, directory / 'coordinator-jobs').status(run.name)['state'] == 'reconciliation_required':
                break
            time.sleep(0.1)
        results = self.drive(worktree)
        self.assertEqual({r['status'] for r in results}, {'native_reconciliation_required'}, results)
        self.assertEqual(len({r['attention']['id'] for r in results}), 1)
        self.assertEqual(turns(), 1, 'an unknown outcome is never executed again automatically')
        self.assertIsNone(controller.read().get('escalated'), 'unknown is not a failure: the case stays open for reconciliation')
        self.assertEqual(len(list((directory / 'coordinator-jobs').glob('*/intent.json'))), 1)

    def test_a_deliberate_stop_is_not_a_failure(self):
        from jev.runtime import Runtime
        worktree, directory, controller, turns = self.fixture(self.HANG)
        self.drive(worktree, times=1, wait=0)
        self.started(turns, directory)
        Runtime(worktree, directory).stop()
        results = self.drive(worktree, times=2)
        self.assertEqual({r['status'] for r in results}, {'paused'}, results)
        self.assertIsNone(controller.read().get('escalated'))
        self.assertEqual(turns(), 1)

    def test_the_runner_loop_notifies_the_owner_exactly_once_and_stays_alive_without_paid_retries(self):
        worktree, directory, controller, turns = self.fixture(self.printing(self.START, self.LIMIT))
        repo = Path(__file__).resolve().parents[2]
        runner = directory.parent / 'runner'
        runner.mkdir(parents=True, exist_ok=True)
        count = runner / 'ticks'
        command = ('SRC="$1"; WT="$2"; TARGET="$3"; DIR="$4"; POLL=0; log() { echo "LOG $*"; }; notify() { echo "NOTIFY $*"; }; '
                   'close_lane() { echo "CLOSE $*"; }; trial_complete() { echo "TRIAL"; }; '
                   'wt_orphaned() { n=$(( $(cat "$DIR/ticks" 2>/dev/null || echo 0) + 1 )); echo $n > "$DIR/ticks"; [ "$n" -ge 4 ]; }; '
                   '. "$1/scripts/wfcoc/jev-runner.sh"; jev_runner_loop')
        done = subprocess.run(['bash', '-c', command, 'fixture', str(repo), str(worktree), 'DEMO-01', str(runner)],
                              env=dict(os.environ), capture_output=True, text=True, timeout=300)
        self.assertEqual(done.returncode, 0, done.stdout + done.stderr)
        self.assertEqual(done.stdout.count('NOTIFY'), 1, done.stdout)
        self.assertIn('returned to the legacy leader', done.stdout)
        self.assertNotIn('CLOSE', done.stdout)
        self.assertEqual(turns(), 1)
        self.assertEqual(controller.read()['status'], 'escalated')
