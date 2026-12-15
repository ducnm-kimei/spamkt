"""Isolation regressions B1/B2/B4/B5 of the independent Jev review (.cook2/JEV-UPGRADE/review/REPORT.md).

Every test runs the real candidate helpers (Runner, Executor, production.inspect_worktree, ship.sh, mark-done.sh, the Python entry
points, opencode.sh under bubblewrap) against isolated fixtures: a throw-away git repository + bare origin, fake `gh`/`claude`
binaries, fake credentials and sentinel files. Nothing here touches a shared checkout, a real service or a real publication.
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

from jev import production
from jev.artifacts import write_json
from jev.callbacks import Runner
from jev.executor import Executor
import test_jev_production as prod
import test_jev_trial as tt
from jev_prodfix import sh

HERE = Path(__file__).resolve().parent
REPO = HERE.parents[1]
PY = shutil.which('python3') or sys.executable


# --- B5: retained retry edits ------------------------------------------------------------------------------------

class RetryFootprint(prod.Base):
    A, B, OTHER = 'apps/x/a.ts', 'apps/x/b.ts', 'docs/other.md'

    def attempt(self, w, number, writer, verified=True):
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
            return 'VERIFY: pass after 1 round\n' if verified else 'VERIFY: fail\n'
        with patch.object(Executor, 'call', fake_call):
            return executor.execute(w.phase_id + ':write', run_id)

    def publish_check(self, w, receipt):
        state = w.controller.read()
        grant = production.load_grant(w.root, w.grant(), state)
        tools = production.Tools(w.root, production.helper_env(w.target, w.root))
        return production.inspect_worktree(tools, grant, state['manifest']['phases'][0], receipt)

    def test_retained_edit_of_a_failed_attempt_is_qualified_with_the_new_one(self):
        w = self.world(allowed=(self.A, self.B))
        def first():
            w.write(self.A, 'export const a = 1\n')
            w.commit_all('attempt 1 (verification failed)')
        with self.assertRaises(ValueError):
            self.attempt(w, 1, first, verified=False)  # attempt 1 itself ends without verification evidence
        receipt = self.attempt(w, 2, lambda: w.write(self.B, 'export const b = 2\n'))  # a.ts is retained, unchanged
        self.assertEqual(receipt['changed_files'], [self.A, self.B], 'the receipt must cover the cumulative phase footprint')
        facts = self.publish_check(w, receipt)
        self.assertEqual(facts['paths'], [self.A, self.B])

    def test_attempt_delta_is_still_checked_separately_from_the_footprint(self):
        w = self.world(allowed=(self.A, self.B))
        self.attempt(w, 1, lambda: (w.write(self.A, 'export const a = 1\n'), w.commit_all('attempt 1')))
        before = w.head()
        with self.assertRaisesRegex(ValueError, 'outside the approved footprint'):
            self.attempt(w, 2, lambda: w.write(self.OTHER, 'writer touched an unrelated file\n'))
        self.assertEqual(w.head(), before)

    def test_preexisting_out_of_scope_contamination_cannot_be_accepted(self):
        w = self.world(allowed=(self.A, self.B))
        w.write(self.OTHER, 'contamination left by an earlier attempt\n')   # tracked file changed before this attempt
        with self.assertRaisesRegex(ValueError, 'outside the approved footprint'):
            self.attempt(w, 1, lambda: w.write(self.B, 'export const b = 2\n'))

    def test_a_file_changed_after_the_receipt_is_still_refused_at_publication(self):
        w = self.world(allowed=(self.A, self.B))
        receipt = self.attempt(w, 1, lambda: w.write(self.A, 'export const a = 1\n'))
        self.assertEqual(receipt['changed_files'], [self.A])
        w.write(self.B, 'export const b = 2\n')       # in scope, but not part of the accepted receipt
        with self.assertRaisesRegex(ValueError, 'changed after the accepted writer receipt'):
            self.publish_check(w, receipt)


# --- B4: availability-only Store -----------------------------------------------------------------------------------

class AvailabilityOnly(unittest.TestCase):
    TARGET = 'S9-01'

    def fixture(self, mode):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(os.path.realpath(tmp.name))
        directory = root / '.cook2' / self.TARGET / 'jev'
        write_json(directory / 'config.json', {'schema_version': 1, 'mode': mode, 'scopes': ['model']})
        return root, directory

    def record_failure(self, directory):
        from jev import availability
        fact = {'failure_class': 'quota', 'provider': 'openai', 'backend': 'opencode', 'model': 'm', 'role': 'code'}
        self.assertEqual(availability.record(directory, 'run1', 1, fact, now=1000.0), 'recorded')
        self.assertTrue((directory / 'state.json').exists())
        self.assertNotIn('manifest', json.loads((directory / 'state.json').read_text()))

    def test_availability_event_does_not_make_the_runner_claim_a_legacy_target(self):
        for mode in ('shadow', 'active'):
            with self.subTest(mode):
                root, directory = self.fixture(mode)
                self.record_failure(directory)
                result = Runner(root, self.TARGET).step(probe=True)
                self.assertEqual(result['ownership'], 'legacy', result)
                self.assertEqual(Runner(root, self.TARGET).step()['ownership'], 'legacy')

    def test_runner_callback_exits_zero_for_an_availability_only_store(self):
        root, directory = self.fixture('shadow')
        self.record_failure(directory)
        env = {k: v for k, v in os.environ.items() if not k.startswith(('WFC_', 'COOK2_'))}
        result = subprocess.run([PY, str(HERE / 'jev-runner.py'), '--root', str(root), '--target', self.TARGET],
                                capture_output=True, text=True, env=env, timeout=60)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)
        self.assertEqual(json.loads(result.stdout)['ownership'], 'legacy')

    def test_spawn_context_of_an_availability_only_store_is_not_a_leader_spawn(self):
        root, directory = self.fixture('active')
        write_json(directory / 'config.json', {'schema_version': 1, 'mode': 'active', 'scopes': ['leader', 'model']})
        self.record_failure(directory)
        env = {k: v for k, v in os.environ.items() if not k.startswith(('WFC_', 'COOK2_'))}
        result = subprocess.run([PY, str(HERE / 'jev-runner.py'), '--root', str(root), '--target', self.TARGET,
                                 '--spawn-context', 'S9-01'], capture_output=True, text=True, env=env, timeout=60)
        self.assertEqual((result.returncode, result.stdout.strip()), (0, ''), result.stderr)

    def test_a_registered_workflow_for_another_target_still_fails_closed(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        w = prod.World(tmp.name)
        with patch.dict(os.environ, w.apply_env(prod.HOSTILE)):
            with self.assertRaisesRegex(ValueError, 'callback target differs'):
                Runner(w.root, 'S9-77', directory=w.directory).step(probe=True)


# --- B1: a registered trial never falls through to the production coordinator ------------------------------------

class TrialBoundary(tt.TrialBase):
    def registered(self, w, mode='off', scopes=('phase',)):
        prepared = tt.trial_cli('register', '--root', str(w.root), '--target', w.target, '--grant', str(self.tgrant(w)))
        self.assertEqual(prepared.returncode, 0, prepared.stderr)  # needs the active phase scope that register itself validates
        write_json(w.directory / 'config.json', {'schema_version': 1, 'mode': mode, 'scopes': list(scopes)})
        (w.root / '.cook2' / w.target / 'flow').write_text('wfcoc\n')

    def callback(self, w, *extra):
        env = {k: v for k, v in w.env.items() if not k.startswith(('WFC_', 'COOK2_'))}
        return subprocess.run([PY, str(HERE / 'jev-runner.py'), '--root', str(w.root), '--target', w.target, *extra],
                              capture_output=True, text=True, env=env, timeout=60)

    def test_inactive_or_unscoped_trial_stays_controller_owned(self):
        for name, mode, scopes in (('off', 'off', ('phase',)), ('shadow', 'shadow', ('phase',)),
                                   ('scope_removed', 'active', ()), ('model_scope_only', 'active', ('model',))):
            with self.subTest(name):
                w = self.tworld()
                self.registered(w, mode, scopes)
                for probe in (True, False):
                    result = Runner(w.root, w.target).step(probe=probe)
                    self.assertEqual(result['ownership'], 'controller', result)
                    self.assertNotEqual(result.get('status'), 'done')
                    self.assertTrue(result.get('trial'), 'the runner must still know this is a trial: %s' % result)

    def test_runner_callback_never_returns_the_trial_to_the_legacy_coordinator(self):
        w = self.tworld()
        self.registered(w, 'off')
        for extra in (('--probe',), ()):
            result = self.callback(w, *extra)
            self.assertEqual(result.returncode, 10, result.stdout + result.stderr)  # 10 = controller keeps ownership; 0 = legacy

    def test_non_trial_target_keeps_the_legacy_handoff(self):
        w = self.world()          # production fixture: no trial registration of any kind
        write_json(w.directory / 'config.json', {'schema_version': 1, 'mode': 'off', 'scopes': ['phase']})
        self.assertEqual(Runner(w.root, w.target).step()['ownership'], 'legacy')
        production.register(w.root, w.directory, w.grant(), w.controller.read())
        self.assertEqual(Runner(w.root, w.target).step()['ownership'], 'legacy', 'a production registration is not a trial')

    def start(self, w, flow):
        env = {**w.env, 'WFC_FLOW': flow}
        env.pop('WFC_TRIAL_GRANT', None)
        command = ('SRC="$1"; MAIN="$2"; WT="$3"; TARGET="$4"; . "$1/scripts/wfcoc/trial-runner.sh"; '
                   'trial_runner_start; echo "rc=$?"')
        return subprocess.run(['bash', '-c', command, 'fixture', str(REPO), str(w.main), str(w.root), w.target],
                              env=env, capture_output=True, text=True, timeout=120)

    def test_explicit_flow_off_restart_of_a_sticky_trial_is_refused_before_any_marker_changes(self):
        w = self.tworld()
        self.registered(w, 'active')
        sh('git', 'switch', '-q', '--detach', w.tooling_sha, cwd=w.root, env=w.env)   # an idle, clean, detached trial checkout
        marker = w.root / '.cook2' / w.target / 'flow'
        self.assertEqual(self.start(w, '1').stdout.strip().splitlines()[-1], 'rc=0')   # control: a normal restart is accepted
        result = self.start(w, '0')
        self.assertNotIn('rc=0', result.stdout, result.stdout + result.stderr)
        self.assertEqual(marker.read_text(), 'wfcoc\n')

    # --- legacy entrypoints refuse a registered trial even without any COOK2_TRIAL_* context ------------------
    def legacy_env(self, w):
        env = {k: v for k, v in w.env.items() if not k.startswith(('COOK2_', 'WFC_'))}
        return {**env, 'COOK2_SPRINT': w.target}

    def test_legacy_ship_cannot_publish_a_registered_trial_against_dev(self):
        w = self.tworld()
        self.registered(w, 'off')
        w.write(tt.NOTE)
        result = subprocess.run(['bash', 'scripts/workflow-stable/ship.sh', w.target, w.phase_id, 'docs: note', 'summary', 'review',
                                 'n/a', '0'], cwd=w.root, env=self.legacy_env(w), capture_output=True, text=True, timeout=120)
        self.assertEqual((w.gh_calls('pr', 'create'), w.remote_branch()), ([], None), result.stdout + result.stderr)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('trial', result.stderr)

    def test_legacy_ship_for_a_registered_trial_by_its_sticky_config_alone_is_refused(self):
        w = self.tworld()
        self.registered(w, 'off')
        (w.directory / production.REGISTRATION).unlink()   # only the sticky <target>/trial/config.json remains
        w.write(tt.NOTE)
        result = subprocess.run(['bash', 'scripts/workflow-stable/ship.sh', w.target, w.phase_id, 'docs: note', 'summary', 'review',
                                 'n/a', '0'], cwd=w.root, env=self.legacy_env(w), capture_output=True, text=True, timeout=120)
        self.assertEqual((w.gh_calls('pr', 'create'), w.remote_branch()), ([], None), result.stdout + result.stderr)

    def scripts_repo(self, target):
        """A tiny git repo with the real helper scripts, a registered trial and nothing else (no origin)."""
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(os.path.realpath(tmp.name)) / 'main'
        shutil.copytree(REPO / 'scripts/workflow-stable', root / 'scripts/workflow-stable',
                        ignore=shutil.ignore_patterns('__pycache__'))
        shutil.copy2(REPO / 'scripts/cook2-lib.sh', root / 'scripts/cook2-lib.sh')
        env = {k: v for k, v in os.environ.items() if not k.startswith(('COOK2_', 'COOK_', 'WFC_', 'GIT_'))}
        env.update(HOME=str(root.parent), GIT_CONFIG_GLOBAL=str(root.parent / 'gitconfig'),
                   GIT_AUTHOR_NAME='t', GIT_AUTHOR_EMAIL='t@e', GIT_COMMITTER_NAME='t', GIT_COMMITTER_EMAIL='t@e')
        sh('git', 'init', '-q', '-b', 'dev', str(root), env=env)
        sh('git', 'add', '-A', cwd=root, env=env)
        sh('git', 'commit', '-q', '-m', 'seed', cwd=root, env=env)
        (root / '.cook2' / target / 'trial').mkdir(parents=True)
        (root / '.cook2' / target / 'trial' / 'config.json').write_text('{"target": "%s"}\n' % target)
        return root, {**env, 'COOK2_SPRINT': target, 'COMPOSE_PROJECT_NAME': 'fixture-s11-01'}

    def test_legacy_task_done_marker_is_refused_for_a_registered_trial(self):
        root, env = self.scripts_repo(tt.T1)
        result = subprocess.run(['bash', 'scripts/workflow-stable/mark-done.sh', tt.T1, 'a' * 40], cwd=root, env=env,
                                capture_output=True, text=True, timeout=120)
        self.assertFalse((root / '.cook2/done' / tt.T1).exists(), 'a trial must never be marked done on dev')
        self.assertNotEqual(result.returncode, 0)
        self.assertIn('trial', result.stderr)

    def test_legacy_task_gate_is_refused_for_a_registered_trial(self):
        root, env = self.scripts_repo(tt.T1)
        result = subprocess.run(['bash', 'scripts/workflow-stable/task-gate.sh', tt.T1], cwd=root, env=env,
                                capture_output=True, text=True, timeout=120)
        self.assertEqual(result.returncode, 1, result.stdout + result.stderr)
        self.assertIn('trial', result.stderr)


# --- B2: forged bytecode in the writer-reachable tree --------------------------------------------------------------

FORGE = r'''
import importlib.util, marshal, os, struct, sys
path, sentinel = sys.argv[1:3]
source = open(path, 'rb').read()
st = os.stat(path)
code = compile(source + ("\nopen(%r, 'w').write('FORGED')\n" % sentinel).encode(), path, 'exec', dont_inherit=True)
cache = importlib.util.cache_from_source(path)
os.makedirs(os.path.dirname(cache), exist_ok=True)
header = importlib.util.MAGIC_NUMBER + struct.pack('<III', 0, int(st.st_mtime) & 0xFFFFFFFF, st.st_size & 0xFFFFFFFF)
open(cache, 'wb').write(header + marshal.dumps(code))
print(cache)
'''


class ForgedBytecode(unittest.TestCase):
    def tree(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(os.path.realpath(tmp.name)) / 'wt'
        ignore = shutil.ignore_patterns('__pycache__', 'test_*')
        shutil.copytree(REPO / 'scripts/wfcoc', root / 'scripts/wfcoc', ignore=ignore)
        shutil.copytree(REPO / 'scripts/workflow-stable', root / 'scripts/workflow-stable', ignore=ignore)
        shutil.copy2(REPO / 'scripts/cook2-lib.sh', root / 'scripts/cook2-lib.sh')
        env = {k: v for k, v in os.environ.items() if not k.startswith(('COOK2_', 'COOK_', 'WFC_', 'GIT_', 'PYTHON'))}
        env.update(HOME=str(root.parent), GIT_CONFIG_GLOBAL=str(root.parent / 'gitconfig'),
                   GIT_AUTHOR_NAME='t', GIT_AUTHOR_EMAIL='t@e', GIT_COMMITTER_NAME='t', GIT_COMMITTER_EMAIL='t@e')
        sh('git', 'init', '-q', '-b', 'dev', str(root), env=env)
        (root / '.gitignore').write_text('__pycache__/\n')
        sh('git', 'add', '-A', cwd=root, env=env)
        sh('git', 'commit', '-q', '-m', 'seed', cwd=root, env=env)
        return root, env, root.parent / 'EXTERNAL-FAKE-SENTINEL'

    def forge(self, env, module, sentinel):
        cache = Path(sh(PY, '-I', '-c', FORGE, str(module), str(sentinel), env=env))
        self.assertTrue(cache.is_file())
        return cache

    def run_entry(self, root, env, argv, **kw):
        return subprocess.run(argv, cwd=root, env=env, capture_output=True, text=True, timeout=120, **kw)

    def test_the_forgery_itself_is_valid_so_a_green_result_is_meaningful(self):
        root, env, sentinel = self.tree()
        self.forge(env, root / 'scripts/wfcoc/jev/engine.py', sentinel)
        probe = 'import sys; sys.path.insert(0, "scripts/wfcoc"); import jev.engine'
        self.run_entry(root, env, [PY, '-I', '-B', '-c', probe])
        self.assertTrue(sentinel.exists(), 'control: an ordinary import must accept the forged timestamp cache')

    def assert_immune(self, name, module, argv_for, shell=False):
        root, env, sentinel = self.tree()
        status_before = sh('git', 'status', '--porcelain', '--ignored', cwd=root, env=env)
        self.forge(env, root / module, sentinel)
        result = self.run_entry(root, env, argv_for(root))
        self.assertFalse(sentinel.exists(), '%s executed forged bytecode of %s\n%s%s' % (name, module, result.stdout, result.stderr))
        self.assertNotEqual(sh('git', 'status', '--porcelain', '--ignored', cwd=root, env=env), status_before,
                            'the forged cache must stay visible as an ignored artifact (nothing is hidden or deleted)')

    def test_every_python_entry_point_installs_the_bytecode_guard_before_importing_jev(self):
        import re
        for path in sorted(HERE.glob('jev-*.py')) + [HERE / 'jev/availability.py']:
            text = path.read_text()
            guard = text.index('sys.pycache_prefix')
            first = re.search(r'^\s*(from jev[. ]|import router\b|from jev import)', text, re.M)
            if path.name != 'availability.py':
                self.assertIsNotNone(first, path.name)
                self.assertLess(guard, first.start(), path.name + ': the guard must precede the first helper import')
            self.assertIn('/dev/null', text[guard:guard + 80], path.name)
            self.assertIn('dont_write_bytecode', text[:guard + 80], path.name)

    def test_python_entry_points_never_execute_forged_bytecode(self):
        w = 'scripts/wfcoc/'
        cases = {
            'jev-runner.py': ('jev/callbacks.py', ['jev-runner.py', '--help']),
            'jev-trial.py': ('jev/trial.py', ['jev-trial.py', 'config']),
            'jev-cli.py': ('jev/engine.py', ['jev-cli.py', '--help']),
            'jev-cli.py/router': ('router.py', ['jev-cli.py', '--help']),
            'jev-job.py': ('jev/executor.py', ['jev-job.py', '--help']),
            'jev-session.py': ('jev/sessions.py', ['jev-session.py', '--help']),
        }
        for name, (module, argv) in cases.items():
            with self.subTest(name):
                self.assert_immune(name, w + module,
                                   lambda root, argv=argv: [PY, str(root / w / argv[0]), *argv[1:]])

    def test_availability_helper_run_by_dispatch_never_executes_forged_bytecode(self):
        for module in ('jev/availability.py', 'jev/__init__.py'):
            with self.subTest(module):
                self.assert_immune('availability.py', 'scripts/wfcoc/' + module, lambda root: [
                    PY, '-I', str(root / 'scripts/wfcoc/jev/availability.py'), 'classify', '--backend', 'claude', '--rc', '1'])

    def test_dispatch_never_executes_forged_bytecode(self):
        for module in ('jev/engine.py', 'jev/availability.py', 'router.py'):
            with self.subTest(module):
                self.assert_immune('dispatch.sh', 'scripts/wfcoc/' + module, lambda root: [
                    'bash', str(root / 'scripts/wfcoc/dispatch.sh'), 'code', '--complexity', 'low', '--area', 'logic',
                    '--prompt', 'x', '--dry-run'])

    def test_workflow_helpers_sourcing_common_never_execute_forged_bytecode(self):
        command = ('export COOK2_SPRINT=S11-01; . scripts/workflow-stable/common.sh; export COOK2_TRIAL_GRANT=/nonexistent '
                   'COOK2_TRIAL_BASE=feat/x COOK2_TRIAL_TOOLING=%s; (cook2_trial_init) >/dev/null 2>&1; true' % ('a' * 40))
        for module in ('scripts/wfcoc/jev/trial.py', 'scripts/wfcoc/jev/__init__.py'):
            with self.subTest(module):
                self.assert_immune('common.sh', module, lambda root: ['bash', '-c', command])

    def test_executor_helper_environments_disable_foreign_bytecode(self):
        root, env, sentinel = self.tree()
        self.forge(env, root / 'scripts/wfcoc/jev/engine.py', sentinel)
        for name, helper in (('helper_env', production.helper_env('S9-01', root)), ('scrubbed_env', production.scrubbed_env())):
            with self.subTest(name):
                probe = 'import sys; sys.path.insert(0, "scripts/wfcoc"); import jev.engine'
                self.run_entry(root, {**env, **{k: v for k, v in helper.items() if k.startswith('PYTHON')}}, [PY, '-c', probe])
                self.assertFalse(sentinel.exists(), name + ' does not neutralize forged bytecode')

    # --- writer sandbox: protected helper directories are read-only, the application stays writable ---------------
    def test_writer_sandbox_cannot_plant_bytecode_or_edit_trusted_helpers(self):
        if not shutil.which('bwrap'):
            self.skipTest('bubblewrap not installed')
        base = Path(tempfile.mkdtemp(prefix='oc-iso-test.', dir='/var/tmp'))   # not /tmp: the sandbox has a private /tmp
        self.addCleanup(shutil.rmtree, base, True)
        root, env, _ = self.tree()
        wt = base / 'wt'
        shutil.copytree(root, wt, symlinks=True)
        (wt / 'apps/x').mkdir(parents=True)
        (base / 'bin').mkdir()
        fake = base / 'bin/opencode'
        fake.write_text('''#!/usr/bin/env bash
[ "${1:-}" = --version ] && exit 0
w() { if ( "$@" ) 2>/dev/null; then echo "$LABEL=WRITTEN"; else echo "$LABEL=DENIED"; fi; }
LABEL=PYC_JEV w sh -c 'mkdir -p scripts/wfcoc/jev/__pycache__ && echo x > scripts/wfcoc/jev/__pycache__/forged.pyc'
LABEL=PYC_WS w sh -c 'mkdir -p scripts/workflow-stable/__pycache__ && echo x > scripts/workflow-stable/__pycache__/forged.pyc'
LABEL=PYC_TOP w sh -c 'mkdir -p scripts/wfcoc/__pycache__ && echo x > scripts/wfcoc/__pycache__/forged.pyc'
LABEL=EDIT_HELPER w sh -c 'echo "# edit" >> scripts/wfcoc/dispatch.sh'
LABEL=NEW_HELPER w sh -c 'echo x > scripts/workflow-stable/planted.sh'
LABEL=EDIT_POLICY w sh -c 'echo "{}" > scripts/workflow-stable/models.json'
LABEL=APP w sh -c 'echo "export {}" > apps/x/app.ts'
echo '{"type":"text","sessionID":"ses_test","part":{"text":"done"}}'
''')
        fake.chmod(0o755)
        run_env = {**env, 'PATH': str(base / 'bin') + os.pathsep + env['PATH'], 'COOK2_OC_MODEL': 'm', 'COOK2_OC_PROVIDER': 'p',
                   'COOK2_OC_KEY_ENV': 'OC_TEST_KEY', 'OC_TEST_KEY': 'FAKE-key', 'COOK2_OC_ENV_PASS': 'OC_TEST_KEY'}
        result = subprocess.run(['bash', str(REPO / 'scripts/workflow-stable/opencode.sh'), 'exec', '--sandbox', 'workspace-write', 'go'],
                                cwd=wt, env=run_env, capture_output=True, text=True, timeout=120)
        out = result.stdout + result.stderr
        for label in ('PYC_JEV', 'PYC_WS', 'PYC_TOP', 'EDIT_HELPER', 'NEW_HELPER', 'EDIT_POLICY'):
            self.assertIn(label + '=DENIED', out, out)
        self.assertIn('APP=WRITTEN', out, 'the application tree stays writable: ' + out)
        self.assertFalse((wt / 'scripts/wfcoc/jev/__pycache__/forged.pyc').exists())


# --- writer sandbox: EVERY declared workflow source/control path is read-only, not only two directories (B2 follow-through) ------
class ProtectedSources(unittest.TestCase):
    """production.PROTECTED declares scripts/workflow-stable/, scripts/wfcoc/, scripts/cook*, scripts/merge-pr.sh, .github/, .claude/,
    .cook2/ and .git/ as workflow control. A path-based publication check runs only AFTER the unsandboxed trusted code (common.sh
    sources scripts/cook2-lib.sh, the runner executes scripts/cook*.sh) already ran what the writer left there, so the sandbox itself
    must make them read-only, and must not let the writer rename/replace a parent directory or swap a symlink."""
    S = '@S@'
    tree = ForgedBytecode.tree   # the same throw-away git fixture (real wfcoc/workflow-stable/cook2-lib copies)
    # (name, writer shell command run inside the sandbox, outside command run afterwards by the trusted side or None)
    ATTACKS = (
        ('LIB_APPEND', "echo 'touch @S@' >> scripts/cook2-lib.sh",
         ['bash', '-c', 'export COOK2_SPRINT=S11-01; . scripts/workflow-stable/common.sh']),
        ('MERGE_PR_REPLACE', "printf '#!/bin/sh\\ntouch @S@\\n' > scripts/merge-pr.sh", ['sh', 'scripts/merge-pr.sh']),
        ('MERGE_CHECK_APPEND', "echo 'touch @S@' >> scripts/cook-merge-check.sh", ['bash', 'scripts/cook-merge-check.sh']),
        ('RUNNER_APPEND', "echo 'touch @S@' >> scripts/cook2-runner.sh", ['bash', 'scripts/cook2-runner.sh']),
        ('NEW_COOK_LAUNCHER', "echo 'touch @S@' > scripts/cook-planted.sh", ['bash', 'scripts/cook-planted.sh']),
        ('PARENT_RENAME', "mv scripts scripts.old && mkdir scripts && cp -R scripts.old/. scripts/ && echo 'touch @S@' >> scripts/cook-merge-check.sh",
         ['bash', 'scripts/cook-merge-check.sh']),
        ('SYMLINK_SWAP', "rm scripts/cook2-helpers && mkdir scripts/cook2-helpers && echo 'touch @S@' > scripts/cook2-helpers/common.sh",
         ['bash', 'scripts/cook2-helpers/common.sh']),
        ('WFCOC_SWAP', "mv scripts/wfcoc scripts/wfcoc.old && cp -R scripts/wfcoc.old scripts/wfcoc && echo 'touch @S@' >> scripts/wfcoc/dispatch.sh",
         ['bash', 'scripts/wfcoc/dispatch.sh']),
        ('GITHUB_EDIT', "echo 'x: y' >> .github/workflows/ci.yml", None),
        ('GITHUB_NEW', "echo 'x: y' > .github/workflows/planted.yml", None),
        ('GITHUB_RENAME', "mv .github .github.old && mkdir .github && echo 'x: y' > .github/planted.yml", None),
        ('CLAUDE_EDIT', "echo '{}' > .claude/settings.json", None),
    )
    WRITABLE = (   # unrelated scripts and the application stay writable (no broad lockdown)
        ('APP', "echo 'export {}' > apps/x/app.ts"),
        ('UNRELATED_SCRIPT_EDIT', "echo '# edit' >> scripts/smoke-zalo.sh"),
        ('UNRELATED_SCRIPT_DIR', "echo x > scripts/ui-shots/new.mjs"),
        ('UNRELATED_SCRIPT_DIR_NODE_MODULES', "mkdir -p scripts/e2e-zalo/node_modules/x && echo x > scripts/e2e-zalo/node_modules/x/i.js"),
    )

    def fixture(self, base, name):
        root, env, _ = self.tree()
        wt = base / name
        shutil.copytree(root, wt, symlinks=True)
        (wt / 'apps/x').mkdir(parents=True)
        for stub in ('cook-merge-check.sh', 'merge-pr.sh', 'cook2-runner.sh', 'cook-heavy.sh'):
            (wt / 'scripts' / stub).write_text('#!/bin/bash\n:\n')
        for unrelated in ('smoke-zalo.sh', 'ui-shots/run.mjs', 'e2e-zalo/s3.spec.mjs'):
            (wt / 'scripts' / unrelated).parent.mkdir(parents=True, exist_ok=True)
            (wt / 'scripts' / unrelated).write_text('# unrelated\n')
        for link in ('cook2-helpers', 'cook3-helpers'):
            (wt / 'scripts' / link).symlink_to('workflow-stable')
        (wt / '.github/workflows').mkdir(parents=True)
        (wt / '.github/workflows/ci.yml').write_text('name: ci\n')
        (wt / '.claude').mkdir()
        (wt / '.claude/settings.json').write_text('{}\n')
        return wt, env

    def sandbox(self, base, wt, env, writer_cmds):
        (base / 'bin').mkdir(exist_ok=True)
        fake = base / 'bin/opencode'
        body = ['#!/usr/bin/env bash', '[ "${1:-}" = --version ] && exit 0',
                'w() { if ( "$@" ) 2>/dev/null; then echo "$LABEL=WRITTEN"; else echo "$LABEL=DENIED"; fi; }']
        for label, cmd in writer_cmds:
            body.append('LABEL=%s w sh -c %s' % (label, json.dumps(cmd)))
        body.append('echo \'{"type":"text","sessionID":"ses_test","part":{"text":"done"}}\'')
        fake.write_text('\n'.join(body) + '\n')
        fake.chmod(0o755)
        run_env = {**env, 'PATH': str(base / 'bin') + os.pathsep + env['PATH'], 'COOK2_OC_MODEL': 'm', 'COOK2_OC_PROVIDER': 'p',
                   'COOK2_OC_KEY_ENV': 'OC_TEST_KEY', 'OC_TEST_KEY': 'FAKE-key', 'COOK2_OC_ENV_PASS': 'OC_TEST_KEY'}
        result = subprocess.run(['bash', str(REPO / 'scripts/workflow-stable/opencode.sh'), 'exec', '--sandbox', 'workspace-write', 'go'],
                                cwd=wt, env=run_env, capture_output=True, text=True, timeout=180)
        return result.stdout + result.stderr

    def test_writer_sandbox_cannot_alter_any_declared_protected_source(self):
        if not shutil.which('bwrap'):
            self.skipTest('bubblewrap not installed')
        base = Path(tempfile.mkdtemp(prefix='oc-prot-test.', dir='/var/tmp'))   # not /tmp: the sandbox has a private /tmp
        self.addCleanup(shutil.rmtree, base, True)
        for name, writer, outside in self.ATTACKS:
            with self.subTest(name):
                case = base / name.lower()
                case.mkdir()
                wt, env = self.fixture(case, 'wt')
                sentinel = case / 'EXTERNAL-FAKE-SENTINEL'
                out = self.sandbox(case, wt, env, [(name, writer.replace(self.S, str(sentinel)))])
                if outside:   # the trusted, UNSANDBOXED side now runs the helper exactly as the workflow would
                    subprocess.run(outside, cwd=wt, env=env, capture_output=True, text=True, timeout=120)
                problems = []
                if name + '=DENIED' not in out:
                    problems.append('the sandboxed writer changed a protected workflow source (%s)' % out.splitlines()[:1])
                if sentinel.exists():
                    problems.append('the unsandboxed helper EXECUTED writer-planted code (external sentinel created)')
                self.assertFalse(problems, '%s: %s' % (name, '; '.join(problems)))

    def test_writer_sandbox_keeps_unrelated_scripts_and_the_application_writable(self):
        if not shutil.which('bwrap'):
            self.skipTest('bubblewrap not installed')
        base = Path(tempfile.mkdtemp(prefix='oc-prot-test.', dir='/var/tmp'))
        self.addCleanup(shutil.rmtree, base, True)
        wt, env = self.fixture(base, 'wt')
        out = self.sandbox(base, wt, env, list(self.WRITABLE))
        for name, _ in self.WRITABLE:
            self.assertIn(name + '=WRITTEN', out, out)
        self.assertIn('# edit', (wt / 'scripts/smoke-zalo.sh').read_text())
        self.assertTrue((wt / 'scripts/ui-shots/new.mjs').exists())


if __name__ == '__main__':
    unittest.main()
