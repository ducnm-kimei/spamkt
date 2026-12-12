import json
import os
import shutil
import subprocess
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

from jev.coordinator import wake
from jev.sessions import SessionRegistry
import test_jev_executor as fixtures

HERE = Path(__file__).resolve().parent


class NativeBackend(unittest.TestCase):
    def test_sweep_uses_worktree_registry_when_source_checkout_differs(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            registry = SessionRegistry(root/'.cook2/DEMO-01/jev/sessions', 'DEMO-01')
            compat = dict(backend='opencode', provider='openai', model='gpt-6.1-sol', version='test', data_dir_identity='test')
            registry.bootstrap('ses_retained123', compat, [])
            binary = root/'fake-opencode'
            binary.write_text('#!/bin/sh\ntouch "'+str(root/'deleted')+'"\n')
            binary.chmod(0o700)
            script = 'source "$1"; SRC="$2"; TARGET=DEMO-01; COOK2_OC_BIN="$3"; oc_session_delete ses_retained123'
            args = ['bash', '-c', script, 'fixture', str(HERE.parent/'workflow-stable/oc-backend.sh'),
                    str(HERE.parents[1]), str(binary)]
            run = subprocess.run(args, cwd=root, text=True, capture_output=True)
            self.assertEqual(run.returncode, 0, run.stderr)
            self.assertFalse((root/'deleted').exists(), 'a retained task session must survive sweep in its own worktree')
            registry.dispose(0, 0)
            subprocess.run(args, cwd=root, check=True, capture_output=True)
            self.assertTrue((root/'deleted').exists())

    def test_real_backend_passes_exact_sid_to_external_cli(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            binary = root/'fake-opencode'
            binary.write_text('#!/usr/bin/env python3\nimport json,os,sys\n'
                              'open(os.environ["NATIVE_TEST_ARGS"],"w").write(json.dumps(sys.argv[1:]))\n'
                              'print(json.dumps({"type":"step_start","sessionID":"ses_retained123"}))\n')
            binary.chmod(0o700)
            script = '''
set -e
source "$1"
log() { :; }
DIR="$2"; SRC="$3"; TARGET=DEMO-01
COOK2_OC_BIN="$4"; COOK2_OC_ENV=/dev/null
oc_start 'case packet' 'ses_retained123' || exit $?
wait "$(<"$DIR/oc/$SHORT.pid")"
'''
            env = {**os.environ, 'NATIVE_TEST_ARGS': str(root/'args.json')}
            run = subprocess.run(['bash', '-c', script, 'test',
                                  str(HERE.parent/'workflow-stable/oc-backend.sh'), directory,
                                  str(HERE.parents[1]), str(binary)], env=env, capture_output=True, text=True)
            self.assertEqual(run.returncode, 0, run.stderr)
            args = json.loads((root/'args.json').read_text())
            self.assertEqual(args[args.index('--session')+1], 'ses_retained123')
            self.assertNotIn('--continue', args)
            self.assertNotIn('--last', args)

    def test_backend_refuses_invalid_explicit_sid_before_starting_any_process(self):
        with tempfile.TemporaryDirectory() as directory:
            script = '''
source "$1"
log() { :; }
DIR="$2"; SRC="$3"; TARGET=DEMO-01
COOK2_OC_BIN=/bin/true; COOK2_OC_ENV=/dev/null
oc_start 'case packet' 'ses_other --continue'
'''
            run = subprocess.run(['bash', '-c', script, 'test',
                                  str(HERE.parent/'workflow-stable/oc-backend.sh'), directory,
                                  str(HERE.parents[1])], capture_output=True, text=True)
            self.assertEqual(run.returncode, 2, run.stderr)
            self.assertFalse((Path(directory)/'oc').exists())


class CoordinatorSeam(unittest.TestCase):
    def setUp(self):
        fixtures.ExecutorBoundary.setUp(self)

    def test_native_wake_uses_supervisor_then_resumes_same_sid_for_next_case(self):
        # A disposable fixture repo (never a commit in the project) gives the
        # production preflight a genuine isolated git worktree.
        repo = self.root/'fixture-repo'
        repo.mkdir()
        def git(*args):
            subprocess.run(['git', '-C', str(repo), *args], check=True, capture_output=True)
        git('init', '-q')
        (repo/'seed').write_text('fixture')
        git('add', 'seed')
        git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture')
        worktree = self.root/'spamkt-cook2-native'
        git('worktree', 'add', '--detach', str(worktree), 'HEAD')
        for relative in ('scripts/wfcoc', 'scripts/workflow-stable'):
            shutil.copytree(HERE.parents[1]/relative, worktree/relative,
                            ignore=shutil.ignore_patterns('__pycache__'))
        from jev.controller import Controller
        directory = worktree/'.cook2/DEMO-01/jev'
        (worktree/'prompt.md').write_text((self.root/'prompt.md').read_text())
        controller = Controller(worktree, directory)
        manifest = self.controller.read()['manifest']
        controller.register(manifest)
        (directory/'config.json').write_text(json.dumps({'schema_version': 1, 'mode': 'active', 'scopes': ['phase']}))
        binary_dir = self.root/'bin'
        binary_dir.mkdir()
        binary = binary_dir/'opencode'
        binary.write_text('''#!/usr/bin/env python3
import json,sys
if '--version' in sys.argv:
 print('fixture-1'); sys.exit(0)
sid='ses_coordinator123'
if '--session' in sys.argv:
 assert sys.argv[sys.argv.index('--session')+1]==sid
print(json.dumps({'type':'step_start','sessionID':sid,'part':{'id': 'resume' if '--session' in sys.argv else 'initial'}}))
print(json.dumps({'type':'text','sessionID':sid,'part':{'text':'Diagnosed fixture gap; request bounded patch.'}}))
''')
        binary.chmod(0o700)
        registry = SessionRegistry(directory/'sessions', 'DEMO-01')
        with patch.dict(os.environ, {'PATH': str(binary_dir)+os.pathsep+os.environ['PATH'], 'COOK2_OC_ENV': '/dev/null'}):
            for attempt in range(2):
                chosen = controller.choose()
                controller.complete(chosen['job_id'], chosen['run_id'], {'outcome': 'failed', 'reason': 'fixture semantic gap '+str(attempt)})
                controller.choose()
                result = wake(worktree, directory, wait=10)
                self.assertEqual(result['outcome'], 'succeeded', result)
                self.assertEqual(result['session_ids'], ['ses_coordinator123'])
                self.assertEqual(result['action'], 'reseed' if attempt == 0 else 'resume')
                self.assertEqual(result['usage']['calls'], attempt+1)
                again = wake(worktree, directory, wait=1)
                self.assertEqual(again['usage']['calls'], attempt+1)
                view = controller.read()
                case = view['case']
                controller.resolve_case(case['id'], 'retry', view['revision'])
                registry.park(case['id'], case['plan_revision'], case['id'])


if __name__ == '__main__':
    unittest.main()
